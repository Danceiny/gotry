/**
 * The real-boot proof of warming once per replica instead of once per port (AaaS, #674;
 * docs/ops/aaas-capacity-baseline.md §2.3).
 *
 * The capacity baseline measured that a burst of 32 turns with a warm-up tree on every port cannot start on this
 * class of host: 32 of 32 miss the planner's own 5 s boot budget. Warming once per replica process starts one extra
 * tree for the whole burst instead of one per port. This proof replays the burst on the same host with the real
 * planner and no model call, each state in its own process so that its replica state is its own:
 *
 *   once          the new production default (the environment variable unset), 32 ports at once, no gate.
 *   once-gated    the same burst behind the boot gate (maxConcurrentBoots trees start at once, the rest queue
 *                 first-come-first-served for at most maxWaitMs). Expected: every port boots and none times out.
 *   once-gated-64 the same behind the gate at 64 ports, and only if this host can still hand out the memory for it.
 *   per-port      `GOTRY_BOOKING_COPILOT_WARMUP=always`, the behaviour before this change, 32 ports at once, no gate.
 *                 Expected: the burst the baseline measured — the ports miss their boot budget.
 *
 * The arms run in that order, so the state that pushes a small host into swap runs last and distorts nothing before
 * it. Port 0 of a burst is created first, in the same synchronous loop as the rest: the replica's one warm-up attempt
 * is claimed before the first await, so port 0 is the warming port by construction and its own task-tree handshake is
 * what "the first round" means here. Every arm reports that handshake next to the median of the ports after it.
 *
 * A sampling loop watches the host's reclaimable memory and the process trees below the arm; when memory falls under
 * the floor the arm stops, closes everything, and reports `aborted` instead of pretending it measured anything.
 *
 * Run: cd ts && npx tsx scripts/planner-boot-warmup-proof.ts [--ports 32] [--ports-64 64]
 *        [--max-concurrent-boots 4] [--max-wait-ms 30000] [--memory-floor-mib 1024]
 *        [--only once|once-gated|once-gated-64|per-port] [--json <file>]
 */

import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, freemem, platform } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

import { createRealRunPort, replicaWarmupAttempted } from '../src/booking-surface/dsh-planner.ts'
import { PlannerBootAdmissionRefused, PlannerBootGate } from '../src/tenant-seam/boot-admission.ts'
import { parsePsTable, treeOf } from '../src/tenant-seam/process-governor.ts'

const MIB = 1024 * 1024
const flagValue = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}
const numberFlag = (name: string, fallback: number): number => {
  const raw = flagValue(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`--${name} must be a positive integer`)
  return value
}

const PORTS = numberFlag('ports', 32)
const PORTS_64 = numberFlag('ports-64', 64)
const MAX_CONCURRENT_BOOTS = numberFlag('max-concurrent-boots', 4)
const MAX_WAIT_MS = numberFlag('max-wait-ms', 30_000)
const MEMORY_FLOOR_MIB = numberFlag('memory-floor-mib', 1_024)
const ONLY = flagValue('only')
const ARM = flagValue('arm')

/** What the baseline measured for a tree of this class at its peak, before this host has measured one itself. */
const PER_TREE_PEAK_MIB_FALLBACK = 260

/** What this host can still hand out without swapping: free, inactive, speculative and purgeable pages (the capacity probe's measure). */
function availableMiB(): number {
  if (platform() !== 'darwin') return Math.round(freemem() / MIB)
  try {
    const text = execFileSync('/usr/bin/vm_stat', [], { encoding: 'utf8' })
    const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096)
    const pages = (name: string): number => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1] ?? 0)
    return Math.round((pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * pageSize / MIB)
  } catch {
    return Math.round(freemem() / MIB)
  }
}

/** Swap in use right now, in MiB. */
function swapUsedMiB(): number {
  try {
    const text = execFileSync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' })
    return Math.round(Number(/used = (\d+(?:\.\d+)?)M/.exec(text)?.[1] ?? 0))
  } catch {
    return 0
  }
}

/** The trees below this process, right now: every process in them and the resident memory they hold (the capacity probe's measure). */
function ownTree(): { processes: number; rssMiB: number } {
  const text = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,command='], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
  const withoutPs = text.split('\n').filter((line) => !/^\s*\d+\s+\d+\s+\d+\s+\S+\s+(?:\S*\/)?ps(?:\s|$)/.test(line)).join('\n')
  const table = parsePsTable(withoutPs.replace(/^(\s*\d+\s+\d+\s+\d+\s+\S+)\s+.*$/gm, '$1'))
  let processes = 0
  let rssBytes = 0
  for (const child of table.filter((row) => row.ppid === process.pid)) {
    const tree = treeOf(table, { rootPid: child.pid, parentPid: process.pid })
    if (!tree) continue
    processes += tree.pids.length
    rssBytes += tree.rssBytes
  }
  return { processes, rssMiB: Math.round(rssBytes / MIB) }
}

/** Waits until no descendant of this process is left, within `ms`. */
async function waitForQuietTree(ms: number): Promise<number> {
  const deadline = Date.now() + ms
  let last = ownTree().processes
  while (Date.now() < deadline) {
    last = ownTree().processes
    if (last === 0) return 0
    await sleep(250)
  }
  return last
}

const median = (values: number[]): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]!
}

interface ArmOutcome {
  readonly index: number
  readonly outcome: 'booted' | 'refused' | 'failed'
  /** The task tree's own measured initialize handshake, when it came up. */
  readonly initializeMs?: number
  /** From the port being created to its task tree's handshake being settled. */
  readonly bootMs?: number
  readonly waitedMs?: number
  readonly retryAfterMs?: number
  readonly reason?: string
  readonly error?: string
}

type ArmName = 'once' | 'once-gated' | 'once-gated-64' | 'per-port'

const portsOf = (name: ArmName): number => (name === 'once-gated-64' ? PORTS_64 : PORTS)
const gated = (name: ArmName): boolean => name === 'once-gated' || name === 'once-gated-64'

async function runArm(name: ArmName): Promise<number> {
  const ports = portsOf(name)
  const gate = gated(name)
    ? new PlannerBootGate({
      maxConcurrentBoots: MAX_CONCURRENT_BOOTS,
      maxWaitMs: MAX_WAIT_MS,
      onEvent: (event) => { if (event.outcome === 'refused') console.log(`PROOF_REFUSAL ${JSON.stringify({ waitedMs: event.waitedMs, queueDepth: event.queueDepth, retryAfterMs: event.retryAfterMs, reason: event.reason })}`) },
    })
    : undefined
  // The production default is the environment variable unset; the arm that replays the old default sets it. Nothing
  // points at a listening provider, so no model call is made.
  if (name === 'per-port') process.env.GOTRY_BOOKING_COPILOT_WARMUP = 'always'
  else delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
  const ENV = {
    PATH: process.env.PATH,
    DEEPSEEK_API_KEY: 'probe-key-not-used',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:9/v1',
    DEEPSEEK_PROVIDER: 'gateway-chat',
    DEEPSEEK_MODEL: 'probe-model',
  }
  const stateRoot = mkdtempSync(join(tmpdir(), 'gotry-boot-warmup-proof-'))
  const opened: Awaited<ReturnType<typeof createRealRunPort>>[] = []
  const started = performance.now()
  const availableAtStart = availableMiB()
  const swapAtStart = swapUsedMiB()
  let aborted: string | undefined
  let peakProcesses = 0
  let peakRssMiB = 0
  let minAvailableMiB = availableAtStart
  let done = false
  const sampler = (async () => {
    while (!done) {
      const tree = ownTree()
      if (tree.processes > peakProcesses) peakProcesses = tree.processes
      if (tree.rssMiB > peakRssMiB) peakRssMiB = tree.rssMiB
      const available = availableMiB()
      if (available < minAvailableMiB) minAvailableMiB = available
      if (available < MEMORY_FLOOR_MIB && !aborted) aborted = `reclaimable memory fell to ${available} MiB under the ${MEMORY_FLOOR_MIB} MiB floor`
      await sleep(1_000)
    }
  })()

  // One synchronous loop: every port is created in the same tick, and port 0 — the one that claims the replica's one
  // warm-up attempt — is created first.
  const created = Array.from({ length: ports }, (_value, index) => createRealRunPort({
    stateRoot, env: ENV, ...(gate ? { bootAdmission: gate } : {}),
  }))
  const claimedAfterBurst = replicaWarmupAttempted()

  const outcomes: ArmOutcome[] = await Promise.all(created.map((promise, index): Promise<ArmOutcome> => (async () => {
    const requestedAt = performance.now()
    try {
      const port = await promise
      opened.push(port)
      await port.warmup!()
      const observation = port.bootObservation?.()
      return { index, outcome: 'booted', initializeMs: observation?.initializeMs, bootMs: Math.round(performance.now() - requestedAt) }
    } catch (error) {
      if (error instanceof PlannerBootAdmissionRefused) {
        return { index, outcome: 'refused', waitedMs: error.waitedMs, retryAfterMs: error.retryAfterMs, reason: error.reason }
      }
      return { index, outcome: 'failed', error: `${(error as Error).name}: ${(error as Error).message}`.slice(0, 160) }
    }
  })()))
  done = true
  await sampler
  const elapsedMs = Math.round(performance.now() - started)
  const booted = outcomes.filter((outcome) => outcome.outcome === 'booted')
  const bootTimeouts = outcomes.filter((outcome) => outcome.outcome === 'failed' && (outcome.error ?? '').includes('HARNESS_BOOT_TIMEOUT')).length
  const refused = outcomes.filter((outcome) => outcome.outcome === 'refused')
  const otherFailures = outcomes.filter((outcome) => outcome.outcome === 'failed' && !(outcome.error ?? '').includes('HARNESS_BOOT_TIMEOUT'))
  await Promise.allSettled(opened.map((port) => port.close()))
  const residualProcesses = await waitForQuietTree(10_000)
  rmSync(stateRoot, { recursive: true, force: true })
  const gateSnapshot = gate?.snapshot()
  // What each arm has to show for itself. The `per-port` arm is the one the baseline measured failing: it holds when
  // the burst really cannot start, whatever the exact count of timeouts on this host today.
  const holds = aborted === undefined
    && residualProcesses === 0
    && (name === 'per-port'
      ? bootTimeouts >= 1
      : bootTimeouts === 0 && booted.length === ports)
  console.log(`WARMUP_PROOF_ARM ${JSON.stringify({
    arm: name,
    ports,
    warmup: name === 'per-port' ? 'always' : 'once',
    ...(gate ? { maxConcurrentBoots: MAX_CONCURRENT_BOOTS, maxWaitMs: MAX_WAIT_MS } : {}),
    claimedAfterBurst,
    booted: booted.length,
    bootTimeouts,
    refused: refused.length,
    refusedWaitedMs: refused.map((outcome) => outcome.waitedMs),
    retryAfterMs: [...new Set(refused.map((outcome) => outcome.retryAfterMs))],
    otherFailures: otherFailures.map((outcome) => outcome.error),
    elapsedMs,
    // The first round against the rounds after it: the task tree's own handshake, and the whole wait behind it.
    firstPortInitializeMs: booted.find((outcome) => outcome.index === 0)?.initializeMs ?? null,
    firstPortBootMs: booted.find((outcome) => outcome.index === 0)?.bootMs ?? null,
    laterPortsInitializeMsMedian: median(booted.filter((outcome) => outcome.index > 0).map((outcome) => outcome.initializeMs!)),
    laterPortsBootMsMedian: median(booted.filter((outcome) => outcome.index > 0).map((outcome) => outcome.bootMs!)),
    peakProcesses,
    peakRssMiB,
    availableAtStartMiB: availableAtStart,
    minAvailableMiB,
    swapUsedAtStartMiB: swapAtStart,
    swapUsedAtEndMiB: swapUsedMiB(),
    residualProcesses,
    ...(gateSnapshot ? { gate: { admitted: gateSnapshot.admitted, refused: gateSnapshot.refused, longestWaitMs: gateSnapshot.longestWaitMs, meanBootMs: gateSnapshot.meanBootMs } } : {}),
    ...(aborted ? { aborted } : {}),
    holds,
  })}`)
  return holds ? 0 : 1
}

async function runChild(arm: ArmName): Promise<{ code: number; report: Record<string, unknown> | null }> {
  // The arm is this same file under tsx (the source is TypeScript), each one in its own process, with the same numbers.
  const child = spawn(process.execPath, [
    '--import', createRequire(import.meta.url).resolve('tsx/esm'), process.argv[1]!, '--arm', arm,
    '--ports', String(PORTS), '--ports-64', String(PORTS_64), '--max-concurrent-boots', String(MAX_CONCURRENT_BOOTS),
    '--max-wait-ms', String(MAX_WAIT_MS), '--memory-floor-mib', String(MEMORY_FLOOR_MIB),
  ], { stdio: ['ignore', 'pipe', 'inherit'] })
  let report: Record<string, unknown> | null = null
  let buffered = ''
  for await (const chunk of child.stdout) {
    buffered += String(chunk)
    const line = buffered.lastIndexOf('\n')
    if (line < 0) continue
    for (const complete of buffered.slice(0, line).split('\n')) {
      if (complete.startsWith('WARMUP_PROOF_ARM ')) report = JSON.parse(complete.slice('WARMUP_PROOF_ARM '.length)) as Record<string, unknown>
    }
    buffered = buffered.slice(line + 1)
  }
  const code: number = await new Promise((resolve) => child.on('close', resolve))
  return { code, report }
}

if (ARM !== undefined) {
  if (ARM !== 'once' && ARM !== 'once-gated' && ARM !== 'once-gated-64' && ARM !== 'per-port') throw new RangeError(`unknown arm ${ARM}`)
  process.exit(await runArm(ARM))
}

const ARMS: ArmName[] = ['once', 'once-gated', 'once-gated-64', 'per-port']
const arms = ARMS.filter((arm) => ONLY === undefined || ONLY === arm)
if (arms.length === 0) throw new RangeError(`--only takes ${ARMS.join(', ')}, got ${ONLY}`)
console.log(`planner boot warm-up proof: the production default warms once per replica, no model call; gate maxConcurrentBoots=${MAX_CONCURRENT_BOOTS}, maxWaitMs=${MAX_WAIT_MS}; memory floor ${MEMORY_FLOOR_MIB} MiB; ${availableMiB()} MiB reclaimable and ${swapUsedMiB()} MiB of swap in use right now`)

const reports: Array<Record<string, unknown>> = []
const skipped: Array<Record<string, unknown>> = []
let failed = false
for (const arm of arms) {
  // A step whose projected peak does not fit what this host can still hand out is not run: a swapped-out tree reports
  // a resident size that is not its size, and the host would pay for the measurement itself.
  if (arm === 'once-gated-64') {
    const perTreePeakMiB = (() => {
      const measured = reports.find((report) => report.arm === 'once-gated')
      if (!measured || typeof measured.peakRssMiB !== 'number' || typeof measured.ports !== 'number') return PER_TREE_PEAK_MIB_FALLBACK
      return Math.round(measured.peakRssMiB / (measured.ports + 1))
    })()
    const projectedPeakMiB = (PORTS_64 + 1) * perTreePeakMiB
    const available = availableMiB()
    if (projectedPeakMiB > available) {
      const reason = `not run: ${PORTS_64} ports with one warm-up tree is ${PORTS_64 + 1} trees, a projected peak of ${projectedPeakMiB} MiB at ${perTreePeakMiB} MiB per tree, which does not fit the ${available} MiB this host can hand out (${swapUsedMiB()} MiB of swap already in use)`
      console.log(`once-gated-64: ${reason}`)
      skipped.push({ arm, ports: PORTS_64, projectedPeakMiB, perTreePeakMiB, availableMiB: available, swapUsedMiB: swapUsedMiB(), reason })
      continue
    }
  }
  const { code, report } = await runChild(arm)
  const holds = code === 0 && report !== null && report.holds === true
  failed = failed || !holds
  if (report !== null) reports.push(report)
  console.log(`${arm}: ${JSON.stringify(report)}`)
  // Let what the arm left behind settle before the next one measures this host.
  const settledAt = Date.now() + 20_000
  while (Date.now() < settledAt && availableMiB() < (reports[0]?.availableAtStartMiB as number ?? 0) * 0.9) await sleep(1_000)
}

const jsonPath = flagValue('json')
if (jsonPath !== undefined) writeFileSync(jsonPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), host: { availableMiB: availableMiB(), swapUsedMiB: swapUsedMiB() }, arms: reports, skipped }, null, 2)}\n`, { encoding: 'utf8' })
if (failed) {
  console.error('PROOF FAILED: an arm missed its expectation')
  process.exit(1)
}
console.log('PROOF HELD: warming once per replica starts every port of the burst, where a warm-up tree per port could not')
process.exit(0)
