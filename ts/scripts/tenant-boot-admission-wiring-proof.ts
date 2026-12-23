/**
 * The real-boot proof of the production composition root (AaaS, #674; docs/ops/aaas-capacity-baseline.md §2.6 and §3).
 *
 * The gate and the warm-up mode existed before this lane, but nothing built a gate, so a replica was whatever the
 * deployment remembered to pass in. This proof does not construct a gate, a planner or a port itself: it calls
 * `createDshTenantPlannerProvider` the way a deployment does, lets that build one planner per tenant with the real dsh
 * runtime, and drives one real turn per tenant at once. The route points at an address nothing listens on, so the trees
 * boot for real and no model call is made.
 *
 *   default  the environment says nothing: the gate is on at `maxConcurrentBoots: 4` and `maxWaitMs: 8000`, and the
 *            replica warms once. Expected: every turn's tree boots, none times out, none is refused.
 *   off      `GOTRY_BOOKING_COPILOT_BOOT_ADMISSION=off`: the same burst with no gate, which is what the replica did
 *            before this lane. This state is measured, not judged: the capacity baseline's ungated 32-port burst sat
 *            against the 5 s boot budget, and what it does today is reported as it comes out.
 *
 * Each state is its own process, so the replica state it measures (the warm-up claim, the gate) is its own. A sampling
 * loop watches the host's reclaimable memory and the process trees below this process; when memory falls under the
 * floor the state stops, closes everything and reports `aborted` instead of pretending it measured anything.
 *
 * Run: cd ts && npx tsx scripts/tenant-boot-admission-wiring-proof.ts [--tenants 32]
 *        [--memory-floor-mib 1024] [--only default|off] [--json <file>]
 */

import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, freemem, platform } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { createDshTenantPlannerProvider } from '../src/booking-surface/startup.ts'
import type { DshPlannerTurnMetric } from '../src/booking-surface/dsh-planner.ts'
import type { BookingCopilotTaskState, BookingPlannerDecision } from '../src/booking-surface/runtime.ts'
import type { TenantPlannerContext } from '../src/booking-surface/tenancy.ts'
import { startLlmCredentialBroker } from '../src/tenant-seam/llm-broker.ts'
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

const TENANTS = numberFlag('tenants', 32)
const MEMORY_FLOOR_MIB = numberFlag('memory-floor-mib', 1_024)
const ONLY = flagValue('only')
const STATE = flagValue('state')

type StateName = 'default' | 'off'
const STATES: StateName[] = ['default', 'off']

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

function taskOf(taskId: string): BookingCopilotTaskState {
  const contextRef = `ctx-${taskId}`
  const task: BookingCopilotTaskState = {
    schemaVersion: 'booking.surface',
    taskId,
    contextRef,
    surface: 'tenant',
    revision: 0,
    allowedActions: ['search.patch', 'search.run'],
    userTurnCount: 1,
    lastTurnId: `turn-${taskId}`,
    operationCount: 0,
    phase: 'planning',
    lastSequence: 0,
    availability: { initialized: true, recoveryStarted: false, availabilityPhase: 'need_offers', activeHotelOrdinal: 0, hotelRefs: [], hotels: {}, attempts: [], queryReservations: [] },
  }
  task.workspaceSnapshot = {
    schemaVersion: 'booking.surface',
    contextRef,
    surface: 'tenant',
    revision: 0,
    locale: 'zh-CN',
    currency: 'AED',
    searchDraft: {},
    results: { status: 'idle' },
    visibleHotels: [],
    loadedOffers: [],
    shortlistedOfferRefs: [],
    capabilities: { surface: 'tenant', allowedActions: ['search.patch', 'search.run'] },
  }
  return task
}

function turnOf(task: BookingCopilotTaskState) {
  return {
    schemaVersion: 'booking.surface' as const,
    kind: 'user.turn' as const,
    taskId: task.taskId,
    turnId: task.lastTurnId!,
    workspace: task.workspaceSnapshot!,
    request: { text: 'Find hotels' },
  }
}

interface TurnOutcome {
  readonly index: number
  /** What the turn ended as, by the planner's own facts; `booted` is a turn whose tree came up and then met a provider that is not listening. */
  readonly outcome: DshPlannerTurnMetric['outcome'] | 'booted' | 'threw'
  readonly errorCode?: string
  readonly bootMs?: number
  readonly bootMode?: DshPlannerTurnMetric['bootMode']
  readonly bootWaitMs?: number
  readonly retryAfterMs?: number
  readonly elapsedMs: number
  readonly message?: string
}

async function runState(name: StateName): Promise<number> {
  const stateRoot = mkdtempSync(join(tmpdir(), 'gotry-boot-admission-wiring-proof-'))
  const availableAtStart = availableMiB()
  const swapAtStart = swapUsedMiB()
  let aborted: string | undefined
  if (availableAtStart < MEMORY_FLOOR_MIB) aborted = `reclaimable memory was ${availableAtStart} MiB before anything started, under the ${MEMORY_FLOOR_MIB} MiB floor`
  if (aborted !== undefined) {
    rmSync(stateRoot, { recursive: true, force: true })
    console.log(`WIRING_PROOF_STATE ${JSON.stringify({ state: name, tenants: TENANTS, aborted, holds: false })}`)
    return 1
  }

  // The broker is the tenant form's own credential custody: the child never holds an upstream key, and the upstream is
  // an address nothing listens on, so a tree boots for real and no model call is made.
  const broker = await startLlmCredentialBroker({ upstreamBaseUrl: 'http://127.0.0.1:9/v1', upstreamApiKey: 'unused-key' })
  // The gate's configuration comes from this process's environment, which is where the state was set: nothing else is
  // passed to the composition root. The one observer the caller brings is its own `onMetric`: a replica without a gate
  // is left exactly as it was, hook included, so a caller's observer is the only way to read handshake times in that
  // state. It changes nothing about what is started.
  const observed: DshPlannerTurnMetric[] = []
  const provider = createDshTenantPlannerProvider({
    llmTickets: broker,
    env: { PATH: process.env.PATH, DEEPSEEK_PROVIDER: 'gateway-chat', DEEPSEEK_MODEL: 'probe-model' },
    onMetric: (metric) => observed.push(metric),
  })
  const metrics: Array<{ index: number; metric: DshPlannerTurnMetric }> = []
  const contexts: TenantPlannerContext[] = Array.from({ length: TENANTS }, (_value, index) => {
    const tenantRoot = join(stateRoot, `tenant-${index}`)
    mkdirSync(tenantRoot, { recursive: true })
    return {
      tenantRoot,
      cachePartition: `pc-${index.toString(16).padStart(32, '0')}`,
      reportUsage: () => undefined,
      reportTurnMetric: (metric) => metrics.push({ index, metric }),
    }
  })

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

  // Every tenant's planner exists before the burst: building a planner starts nothing, and the burst below is the
  // moment the replica is asked for 32 turns at once.
  const sessions = await Promise.all(contexts.map(async (context, index) => {
    const factory = await provider.forTenant(context)
    const task = taskOf(`tenant-${index}`)
    return { task, session: factory(task) }
  }))

  const started = performance.now()
  const outcomes: TurnOutcome[] = await Promise.all(sessions.map(({ task, session }, index): Promise<TurnOutcome> => (async () => {
    const requestedAt = performance.now()
    try {
      const decisions: readonly BookingPlannerDecision[] = await session.next({ task, turn: turnOf(task) })
      const decision = decisions[0]
      const errorCode = decision?.kind === 'error' ? decision.error.code : undefined
      return { index, outcome: errorCode === 'PLANNER_BOOT_ADMISSION_REFUSED' ? 'boot_refused' : errorCode === 'PLANNER_BOOT_TIMEOUT' ? 'boot_timeout' : 'booted', errorCode, elapsedMs: Math.round(performance.now() - requestedAt) }
    } catch (error) {
      return { index, outcome: 'threw', elapsedMs: Math.round(performance.now() - requestedAt), message: `${(error as Error).name}: ${(error as Error).message}`.slice(0, 160) }
    }
  })()))
  const elapsedMs = Math.round(performance.now() - started)
  done = true
  await sampler

  for (const { session } of sessions) await session.close?.().catch(() => undefined)
  await provider.close().catch(() => undefined)
  await broker.close().catch(() => undefined)
  const residualProcesses = await waitForQuietTree(15_000)
  rmSync(stateRoot, { recursive: true, force: true })

  const metricOf = (index: number): DshPlannerTurnMetric | undefined => metrics.filter((entry) => entry.index === index).at(-1)?.metric
  const facts = outcomes.map((outcome) => {
    const metric = metricOf(outcome.index)
    // How the turn's own tree fared: by the planner's facts for that turn where the composition root wired them
    // (a replica with a gate), and by the typed decision it answered with otherwise. What the turn then did about the
    // provider, which is not listening, is `metricOutcomes` below and is not a boot fact.
    const boot = metric === undefined
      ? outcome.outcome
      : metric.outcome === 'boot_refused' || metric.outcome === 'boot_timeout' ? metric.outcome : 'booted'
    return {
      index: outcome.index,
      outcome: boot,
      errorCode: outcome.errorCode ?? null,
      bootMs: metric?.bootMs ?? null,
      bootMode: metric?.bootMode ?? null,
      bootWaitMs: metric?.bootWaitMs ?? null,
      retryAfterMs: metric?.retryAfterMs ?? null,
      elapsedMs: outcome.elapsedMs,
      ...(outcome.message === undefined ? {} : { message: outcome.message }),
    }
  })
  const booted = facts.filter((fact) => fact.outcome !== 'boot_refused' && fact.outcome !== 'boot_timeout' && fact.outcome !== 'threw')
  const bootTimeouts = facts.filter((fact) => fact.outcome === 'boot_timeout')
  const refused = facts.filter((fact) => fact.outcome === 'boot_refused')
  const threw = facts.filter((fact) => fact.outcome === 'threw')
  const gate = provider.snapshot?.() ?? null
  // The initialize handshake the 5 s boot budget governs, as the planner measured it for every turn whose tree came up.
  const handshakes = observed.map((metric) => metric.bootMs).filter((value): value is number => typeof value === 'number')
  const metricOutcomes: Record<string, number> = {}
  for (const metric of observed) metricOutcomes[metric.outcome] = (metricOutcomes[metric.outcome] ?? 0) + 1
  const bootModes: Record<string, number> = {}
  for (const metric of observed) if (metric.bootMode !== undefined) bootModes[metric.bootMode] = (bootModes[metric.bootMode] ?? 0) + 1
  // The default state has to show what this lane promises: every turn's tree boots, none times out, none is refused.
  // The `off` state is the before-picture and is reported as it comes out.
  const holds = aborted === undefined && residualProcesses === 0 && threw.length === 0
    && (name === 'default' ? booted.length === TENANTS && bootTimeouts.length === 0 && refused.length === 0 : true)
  console.log(`WIRING_PROOF_STATE ${JSON.stringify({
    state: name,
    tenants: TENANTS,
    gate: gate ? { maxConcurrentBoots: gate.maxConcurrentBoots, maxWaitMs: gate.maxWaitMs, admitted: gate.admitted, refused: gate.refused, longestWaitMs: gate.longestWaitMs, meanBootMs: gate.meanBootMs } : null,
    booted: booted.length,
    bootTimeouts: bootTimeouts.length,
    refused: refused.length,
    threw: threw.map((fact) => fact.message ?? 'unknown'),
    elapsedMs,
    handshakeMs: handshakes.length === 0 ? null : { min: Math.min(...handshakes), median: median(handshakes), max: Math.max(...handshakes), trees: handshakes.length },
    bootModes,
    metricOutcomes,
    longestQueueMs: gate?.longestWaitMs ?? null,
    turnElapsedMsMedian: median(facts.map((fact) => fact.elapsedMs)),
    peakProcesses,
    peakRssMiB,
    availableAtStartMiB: availableAtStart,
    minAvailableMiB,
    swapUsedAtStartMiB: swapAtStart,
    swapUsedAtEndMiB: swapUsedMiB(),
    residualProcesses,
    outcomes: facts.map((fact) => ({ index: fact.index, outcome: fact.outcome, errorCode: fact.errorCode, bootMs: fact.bootMs, bootWaitMs: fact.bootWaitMs })),
    ...(aborted ? { aborted } : {}),
    holds,
  })}`)
  return holds ? 0 : 1
}

async function runChild(state: StateName): Promise<{ code: number; report: Record<string, unknown> | null }> {
  // The state is this same file under tsx (the source is TypeScript), each one in its own process, with the same numbers
  // and with the environment variable that names the state — which is how a deployment would configure it.
  const child = spawn(process.execPath, [
    '--import', createRequire(import.meta.url).resolve('tsx/esm'), process.argv[1]!, '--state', state,
    '--tenants', String(TENANTS), '--memory-floor-mib', String(MEMORY_FLOOR_MIB),
  ], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, ...(state === 'off' ? { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION: 'off' } : {}) },
  })
  let report: Record<string, unknown> | null = null
  let buffered = ''
  for await (const chunk of child.stdout) {
    buffered += String(chunk)
    const line = buffered.lastIndexOf('\n')
    if (line < 0) continue
    for (const complete of buffered.slice(0, line).split('\n')) {
      if (complete.startsWith('WIRING_PROOF_STATE ')) report = JSON.parse(complete.slice('WIRING_PROOF_STATE '.length)) as Record<string, unknown>
    }
    buffered = buffered.slice(line + 1)
  }
  const code: number = await new Promise((resolve) => child.on('close', resolve))
  return { code, report }
}

if (STATE !== undefined) {
  if (STATE !== 'default' && STATE !== 'off') throw new RangeError(`unknown state ${STATE}`)
  process.exit(await runState(STATE))
}

const states = STATES.filter((state) => ONLY === undefined || ONLY === state)
if (states.length === 0) throw new RangeError(`--only takes ${STATES.join(', ')}, got ${ONLY}`)
console.log(`tenant boot admission wiring proof: the production composition root, no model call; ${TENANTS} tenants a state; memory floor ${MEMORY_FLOOR_MIB} MiB; ${availableMiB()} MiB reclaimable and ${swapUsedMiB()} MiB of swap in use right now`)

const reports: Array<Record<string, unknown>> = []
let failed = false
for (const state of states) {
  const { code, report } = await runChild(state)
  const holds = code === 0 && report !== null && report.holds === true
  failed = failed || !holds
  if (report !== null) reports.push(report)
  console.log(`${state}: ${JSON.stringify(report)}`)
  // Let what the state left behind settle before the next one measures this host.
  const settledAt = Date.now() + 20_000
  while (Date.now() < settledAt && availableMiB() < (reports[0]?.availableAtStartMiB as number ?? 0) * 0.9) await sleep(1_000)
}

const jsonPath = flagValue('json')
if (jsonPath !== undefined) writeFileSync(jsonPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), host: { availableMiB: availableMiB(), swapUsedMiB: swapUsedMiB() }, states: reports }, null, 2)}\n`, { encoding: 'utf8' })
if (failed) {
  console.error('PROOF FAILED: a state missed its expectation')
  process.exit(1)
}
console.log('PROOF HELD: the production composition root starts every tree of a 32-tenant burst')
process.exit(0)
