/**
 * The 32-port burst proof of the planner boot gate (AaaS, docs/rfc/aaas-capacity-baseline.md §2.3 and §3).
 *
 * The capacity baseline measured that a burst of 32 turns with a warm-up tree on every port cannot start on this class
 * of host: every tree's start pays for every other tree's start, and the whole burst misses the planner's own 5 s boot
 * budget. This proof replays that burst in two states on the same host, with the real planner and no model call:
 *
 *   ungated     the burst with a warm-up tree on every port (`GOTRY_BOOKING_COPILOT_WARMUP=always`, what the
 *               production default was before a replica warmed once): every port starts its trees at once. Expected:
 *               at least one tree fails its boot budget (the worker reports HARNESS_BOOT_TIMEOUT) — the burst is real.
 *   gated       the same burst behind the gate (maxConcurrentBoots trees start at once, the rest queue first-come-
 *               first-served for at most maxWaitMs). Expected: every port either boots or is turned away by a typed,
 *               retryable refusal — not one reports a boot timeout.
 *   gated-tight the same gate with a wait budget far below what the queue needs. Expected: the ports split between
 *               booted and refused, and still not one boot timeout.
 *
 * Each arm runs in its own process, so its gate is its own and its tree sample is its own; the parent runs them in
 * sequence and fails if any arm misses its expectation. A sampling loop watches the host's reclaimable memory and the
 * process trees below the arm; when memory falls under the floor the arm stops, closes everything, and reports
 * `aborted` instead of pretending it measured anything.
 *
 * Run: cd ts && npx tsx scripts/planner-boot-admission-proof.ts [--ports 32] [--max-concurrent-boots 4]
 *        [--max-wait-ms 30000] [--tight-max-wait-ms 2000] [--memory-floor-mib 1024] [--only ungated|gated|gated-tight]
 *        [--json <file>]
 */

import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, freemem, platform } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

import { createRealRunPort } from '../src/booking-surface/dsh-planner.ts'
import { PlannerBootAdmissionRefused, PlannerBootGate } from '../src/tenant-seam/boot-admission.ts'
import { parsePsTable, treeOf } from '../src/tenant-seam/process-governor.ts'

const MIB = 1024 * 1024
const integer = (name: string, fallback: number): number => {
  const raw = process.env[`PROOF_${name.toUpperCase().replaceAll('-', '_')}`]
  return raw === undefined ? fallback : Number(raw)
}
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
const MAX_CONCURRENT_BOOTS = numberFlag('max-concurrent-boots', 4)
const MAX_WAIT_MS = numberFlag('max-wait-ms', 30_000)
const TIGHT_MAX_WAIT_MS = numberFlag('tight-max-wait-ms', 2_000)
const MEMORY_FLOOR_MIB = numberFlag('memory-floor-mib', 1_024)
const ONLY = flagValue('only')
const ARM = flagValue('arm')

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

interface ArmOutcome {
  readonly index: number
  readonly outcome: 'booted' | 'refused' | 'failed'
  readonly bootMs?: number
  readonly waitedMs?: number
  readonly retryAfterMs?: number
  readonly reason?: string
  readonly error?: string
}

async function runArm(name: 'ungated' | 'gated' | 'gated-tight'): Promise<number> {
  const maxWaitMs = name === 'gated-tight' ? TIGHT_MAX_WAIT_MS : MAX_WAIT_MS
  const gate = name === 'ungated'
    ? undefined
    : new PlannerBootGate({
      maxConcurrentBoots: MAX_CONCURRENT_BOOTS,
      maxWaitMs,
      onEvent: (event) => { if (event.outcome === 'refused') console.log(`PROOF_REFUSAL ${JSON.stringify({ waitedMs: event.waitedMs, queueDepth: event.queueDepth, retryAfterMs: event.retryAfterMs, reason: event.reason })}`) },
    })
  // A warm-up tree on every port: the configuration the baseline measured failing, which is no longer the production
  // default (`once` per replica, measured by planner-boot-warmup-proof.ts). Nothing points at a listening provider, so
  // no model call is made.
  process.env.GOTRY_BOOKING_COPILOT_WARMUP = 'always'
  const ENV = {
    PATH: process.env.PATH,
    DEEPSEEK_API_KEY: 'probe-key-not-used',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:9/v1',
    DEEPSEEK_PROVIDER: 'gateway-chat',
    DEEPSEEK_MODEL: 'probe-model',
  }
  const stateRoot = mkdtempSync(join(tmpdir(), 'gotry-boot-admission-proof-'))
  const ports: Awaited<ReturnType<typeof createRealRunPort>>[] = []
  const started = performance.now()
  const availableAtStart = availableMiB()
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

  const outcomes: ArmOutcome[] = await Promise.all(Array.from({ length: PORTS }, (_value, index): Promise<ArmOutcome> => (async () => {
    try {
      const port = await createRealRunPort({ stateRoot, env: ENV, ...(gate ? { bootAdmission: gate } : {}) })
      ports.push(port)
      const booting = performance.now()
      await port.warmup!()
      return { index, outcome: 'booted', bootMs: Math.round(performance.now() - booting) }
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
  const bootTimeouts = outcomes.filter((outcome) => outcome.outcome === 'failed' && (outcome.error ?? '').includes('HARNESS_BOOT_TIMEOUT')).length
  const refused = outcomes.filter((outcome) => outcome.outcome === 'refused')
  const otherFailures = outcomes.filter((outcome) => outcome.outcome === 'failed' && !(outcome.error ?? '').includes('HARNESS_BOOT_TIMEOUT'))
  await Promise.allSettled(ports.map((port) => port.close()))
  const residualProcesses = await waitForQuietTree(10_000)
  rmSync(stateRoot, { recursive: true, force: true })
  const gateSnapshot = gate?.snapshot()
  const holds = aborted === undefined
    && (name === 'ungated' ? bootTimeouts >= 1 : bootTimeouts === 0 && outcomes.length === PORTS)
  console.log(`PROOF_ARM ${JSON.stringify({
    arm: name,
    ports: PORTS,
    ...(gate ? { maxConcurrentBoots: MAX_CONCURRENT_BOOTS, maxWaitMs } : {}),
    booted: outcomes.length - refused.length - outcomes.filter((outcome) => outcome.outcome === 'failed').length,
    bootTimeouts,
    refused: refused.length,
    refusedWaitedMs: refused.map((outcome) => outcome.waitedMs),
    retryAfterMs: [...new Set(refused.map((outcome) => outcome.retryAfterMs))],
    otherFailures: otherFailures.map((outcome) => outcome.error),
    elapsedMs,
    peakProcesses,
    peakRssMiB,
    availableAtStartMiB: availableAtStart,
    minAvailableMiB,
    residualProcesses,
    ...(gateSnapshot ? { gate: { admitted: gateSnapshot.admitted, refused: gateSnapshot.refused, longestWaitMs: gateSnapshot.longestWaitMs, meanBootMs: gateSnapshot.meanBootMs } } : {}),
    ...(aborted ? { aborted } : {}),
    holds,
  })}`)
  return holds ? 0 : 1
}

async function runChild(arm: string): Promise<{ code: number; report: Record<string, unknown> | null }> {
  // The arm is this same file under tsx (the source is TypeScript), each one in its own process, with the same numbers.
  const child = spawn(process.execPath, [
    '--import', createRequire(import.meta.url).resolve('tsx/esm'), process.argv[1]!, '--arm', arm,
    '--ports', String(PORTS), '--max-concurrent-boots', String(MAX_CONCURRENT_BOOTS), '--max-wait-ms', String(MAX_WAIT_MS),
    '--tight-max-wait-ms', String(TIGHT_MAX_WAIT_MS), '--memory-floor-mib', String(MEMORY_FLOOR_MIB),
  ], { stdio: ['ignore', 'pipe', 'inherit'] })
  let report: Record<string, unknown> | null = null
  let buffered = ''
  for await (const chunk of child.stdout) {
    buffered += String(chunk)
    const line = buffered.lastIndexOf('\n')
    if (line < 0) continue
    for (const complete of buffered.slice(0, line).split('\n')) {
      if (complete.startsWith('PROOF_ARM ')) report = JSON.parse(complete.slice('PROOF_ARM '.length)) as Record<string, unknown>
    }
    buffered = buffered.slice(line + 1)
  }
  const code: number = await new Promise((resolve) => child.on('close', resolve))
  return { code, report }
}

if (ARM !== undefined) {
  if (ARM !== 'ungated' && ARM !== 'gated' && ARM !== 'gated-tight') throw new RangeError(`unknown arm ${ARM}`)
  process.exit(await runArm(ARM))
}

const arms = ['ungated', 'gated', 'gated-tight'].filter((arm) => ONLY === undefined || ONLY === arm)
if (arms.length === 0) throw new RangeError(`--only takes ungated, gated or gated-tight, got ${ONLY}`)
console.log(`planner boot admission proof: ${PORTS} ports per arm, a warm-up tree per port, no model call; gate maxConcurrentBoots=${MAX_CONCURRENT_BOOTS}, maxWaitMs=${MAX_WAIT_MS} (tight ${TIGHT_MAX_WAIT_MS} ms); memory floor ${MEMORY_FLOOR_MIB} MiB`)
const reports: Array<Record<string, unknown>> = []
let failed = false
for (const arm of arms) {
  const { code, report } = await runChild(arm)
  const holds = code === 0 && report !== null && report.holds === true
  failed = failed || !holds
  if (report !== null) reports.push(report)
  console.log(`${arm}: ${JSON.stringify(report)}`)
}
const jsonPath = flagValue('json')
if (jsonPath !== undefined) writeFileSync(jsonPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), arms: reports }, null, 2)}\n`, { encoding: 'utf8' })
if (failed) {
  console.error('PROOF FAILED: an arm missed its expectation')
  process.exit(1)
}
console.log('PROOF HELD: the burst is real ungated, and behind the gate no port reports a boot timeout')
process.exit(0)
