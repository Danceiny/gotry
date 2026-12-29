/**
 * Boot admission of the planner process trees (AaaS, docs/rfc/aaas-rfc.md §4.8; docs/ops/aaas-capacity-baseline.md).
 *
 * A burst of cold starts is not a stuck runtime: every tree in the burst pays for every other tree's start, and
 * past a few dozen trees none finishes inside the boot budget, so a burst gets boot timeouts instead of an answer.
 * The gate makes the replica's capacity for starting trees a bounded resource: a limited number of trees start at
 * once, the rest wait first-come-first-served, and a caller that is not served in time is turned away with a typed,
 * retryable refusal. These checks prove the gate, the ports behind it, the turns that end in it, what it means for
 * the quota a turn already holds, and that what it reports can be seen.
 *
 *   G  the gate: first come first served, the upper bound, the wait budget and its typed refusal, the retry hint,
 *      an abandoned wait, idempotent release, validation, a broken observer
 *   P  ports (real processes): a port without a gate unchanged; trees start only when admitted and never more than
 *      the bound; a tree that is admitted and cannot come up still reports its own boot timeout and gives its slot
 *      back; the warmer is a tree too; nothing is started for a refused caller; closing an unbooted port; the time
 *      limits that apply when nobody asks for others
 *   T  turns (real planner, real ports): a refused turn is a typed retryable refusal that started nothing and can be
 *      retried; a stuck tree is still a boot timeout; a turn whose deadline passes while it waits is refused rather
 *      than billed as a provider stall; closing the planner cancels a queued turn
 *   Q  quotas (real HTTP): a queued turn keeps its concurrency permit until the response is over, a permit has no
 *      deadline, a gate refusal is not a quota refusal and a quota refusal never reaches the gate
 *   O  observability: what the gate reports reaches the hub and the Prometheus text
 *
 * The 32-port two-state proof of the burst itself (gated against ungated, real planner boots, no model call) is a
 * separate script because its ungated arm is expected to push a small host into swap: planner-boot-admission-proof.ts.
 *
 * Everything is offline: real planner trees pointed at a provider of this run that refuses every call (no model is
 * asked), an isolated temporary directory for state and for the planner's own scratch directories, and nothing shared.
 *
 * Run: cd ts && npx tsx scripts/planner-boot-admission-tests.ts
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mock } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  createDshEmbeddedBookingPlanner,
  createRealRunPort,
  PLANNER_BOOT_BUDGET_MS,
  PLANNER_TURN_TIMEOUT_MS,
  type DshEmbeddedBookingPlannerHandle,
  type DshEmbeddedBookingPlannerOptions,
  type DshPlannerRunPort,
  type DshPlannerTurnMetric,
  type RealRunPortBoot,
} from '../src/booking-surface/dsh-planner.ts'
import { ManagedDshRunPort } from '../src/booking-surface/managed-dsh-run-port.ts'
import type { BookingCopilotTaskState, BookingPlannerDecision } from '../src/booking-surface/runtime.ts'
import type { TenantPlannerProvider } from '../src/booking-surface/tenancy.ts'
import { PlannerBootAdmissionRefused, PlannerBootGate, type BootAdmissionEvent } from '../src/tenant-seam/boot-admission.ts'
import { TenantQuotas } from '../src/tenant-seam/quotas.ts'
import { ObservabilityHub } from '../src/tenant-state/observability.ts'
import { MetricsSink } from '../src/tenant-state/metrics-sink.ts'
import { assertPrompt, HANG_GUARD_MS, UNHURRIED_PLANNER, until, within } from './busy-machine-helper.ts'
import { makeFleet, makeService, MODEL, PRICE_TABLE, ROOMY, sseEvents, tenantOf, userTurn } from './tenant-seam-test-kit.ts'

// Every managed port registers a process-exit hook.
process.setMaxListeners(100)
const HANGING_RUNTIME = fileURLToPath(new URL('./fixtures/boot-hang-dsh.mjs', import.meta.url))

let passed = 0
const only = process.env.GOTRY_TEST_ONLY
async function check(label: string, assertion: () => void | Promise<void>): Promise<void> {
  if (only && !label.startsWith(only)) return
  await assertion()
  passed += 1
  console.log(`  ok - ${label}`)
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new assert.AssertionError({ message: 'expected the promise to reject' })
}

/** Lets every pending microtask run, so a promise that was just resolved has been continued. */
const settled = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })

// ---- the real ports --------------------------------------------------------------------------

// The planner's own scratch directories live under the process's temporary directory; the suite gives it one of its
// own, so that "nothing was started" is a count of this run's directories and not of the machine's.
const scratch = mkdtempSync(join(tmpdir(), 'gotry-boot-admission-'))
const scratchTmp = join(scratch, 'tmp')
mkdirSync(scratchTmp, { recursive: true })
const previousTmpdir = process.env.TMPDIR
process.env.TMPDIR = scratchTmp
const previousWarmup = process.env.GOTRY_BOOKING_COPILOT_WARMUP

function warmup(on: boolean): void {
  if (on) delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
  else process.env.GOTRY_BOOKING_COPILOT_WARMUP = '0'
}

/**
 * A route that needs no model: a provider that refuses every call. A turn that reaches it is over at once, where the
 * runtime would try an address nothing listens on again and again for about 15 s.
 */
const refusingProvider = createServer((_request, response) => { response.writeHead(401).end() })
await once(refusingProvider.listen(0, '127.0.0.1'), 'listening')
refusingProvider.unref()

const PORT_ENV = {
  PATH: process.env.PATH,
  DEEPSEEK_API_KEY: 'unused-key',
  DEEPSEEK_BASE_URL: `http://127.0.0.1:${(refusingProvider.address() as AddressInfo).port}/v1`,
  DEEPSEEK_PROVIDER: 'gateway-chat',
  DEEPSEEK_MODEL: 'probe-model',
}

const ports: DshPlannerRunPort[] = []
const plannerHandles: DshEmbeddedBookingPlannerHandle[] = []
const cleanups: Array<() => void | Promise<void>> = []

const freshStateRoot = (): string => mkdtempSync(join(scratch, 'state-'))

/** What every port of this suite is made with. How long a closed tree takes to be gone is nowhere what is checked. */
const portOptions = (): DshEmbeddedBookingPlannerOptions => ({ stateRoot: freshStateRoot(), env: PORT_ENV, cleanupDeadlineMs: HANG_GUARD_MS })

async function realPort(extra: Partial<DshEmbeddedBookingPlannerOptions> = {}, boot?: RealRunPortBoot): Promise<DshPlannerRunPort> {
  const port = await createRealRunPort({ ...portOptions(), ...extra }, boot)
  ports.push(port)
  return port
}

/**
 * The workers that are this process's own children right now. Other children do not count: the product asks `ps` about
 * every new worker, and that `ps` is a child too, listed as `<defunct>` when it ends while this process waits for the table.
 */
function childCount(): number {
  const table = execFileSync('/bin/ps', ['-A', '-o', 'ppid=,command='], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
  const ownWorker = new RegExp(`^\\s*${process.pid}\\s.*dsh-worker`)
  return table.split('\n').filter((line) => ownWorker.test(line)).length
}

/** The planner's own scratch directories, which exist from the moment a port is created until it is closed. */
function scratchDirs(): number {
  return readdirSync(scratchTmp).filter((name) => name.startsWith('gotry-booking-dsh-')).length
}

function gateCounts(gate: PlannerBootGate): number[] {
  const snapshot = gate.snapshot()
  return [snapshot.admitted, snapshot.refused, snapshot.queued, snapshot.booting]
}

// ---- the turn --------------------------------------------------------------------------------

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

async function realPlanner(extra: Partial<DshEmbeddedBookingPlannerOptions> = {}): Promise<{ planner: DshEmbeddedBookingPlannerHandle; metrics: DshPlannerTurnMetric[] }> {
  const metrics: DshPlannerTurnMetric[] = []
  const planner = await createDshEmbeddedBookingPlanner({ ...portOptions(), onMetric: (metric) => metrics.push(metric), ...extra })
  plannerHandles.push(planner)
  return { planner, metrics }
}

function errorDecision(decisions: readonly BookingPlannerDecision[]): { code: string; message: string; retryable: boolean } {
  const decision = decisions[0]
  assert.ok(decision && decision.kind === 'error', `expected one typed error decision, got ${JSON.stringify(decisions)}`)
  return decision.error
}

function errorCode(decisions: readonly BookingPlannerDecision[]): string {
  return errorDecision(decisions).code
}

// ---- G: the gate ------------------------------------------------------------------------------

console.log('G  the gate')

await check('G1 first come, first served: a caller is admitted in the order it arrived, and never ahead of one already waiting', async () => {
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 5_000 })
  const order: string[] = []
  const first = await gate.acquire()
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 1])
  const second = gate.acquire().then((lease) => { order.push('second'); return lease })
  const third = gate.acquire().then((lease) => { order.push('third'); return lease })
  assert.deepEqual(gateCounts(gate), [1, 0, 2, 1])
  first.release()
  const secondLease = await second
  assert.deepEqual(order, ['second'])
  assert.deepEqual(gateCounts(gate), [2, 0, 1, 1])
  secondLease.release()
  const thirdLease = await third
  assert.deepEqual(order, ['second', 'third'])
  assert.deepEqual(gateCounts(gate), [3, 0, 0, 1])
  thirdLease.release()
  assert.deepEqual(gateCounts(gate), [3, 0, 0, 0])
})

await check('G2 a lease that needs more slots than are free holds the line: nobody jumps it, not even a caller whose trees would fit', async () => {
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 5_000 })
  const order: string[] = []
  const a = await gate.acquire(1)
  const b = await gate.acquire(1)
  const wide = gate.acquire(2).then((lease) => { order.push('wide'); return lease })
  const narrow = gate.acquire(1).then((lease) => { order.push('narrow'); return lease })
  assert.deepEqual(gateCounts(gate), [2, 0, 2, 2])
  a.release()
  await settled()
  assert.deepEqual(order, [], 'one slot is free and the narrow caller would fit, but the wide one was here first')
  assert.deepEqual(gateCounts(gate), [2, 0, 2, 1])
  b.release()
  const wideLease = await wide
  assert.deepEqual(order, ['wide'])
  assert.deepEqual(gateCounts(gate), [3, 0, 1, 2], 'the narrow caller still waits: its slot is taken')
  wideLease.release()
  const narrowLease = await narrow
  assert.deepEqual(order, ['wide', 'narrow'])
  narrowLease.release()
  assert.deepEqual(gateCounts(gate), [4, 0, 0, 0])
})

await check('G3 the upper bound holds under a burst: never more trees starting than maxConcurrentBoots, whatever order slots come back in', async () => {
  let peak = 0
  const gate = new PlannerBootGate({ maxConcurrentBoots: 3, maxWaitMs: 5_000, onEvent: (event) => { if (event.booting > peak) peak = event.booting } })
  // Forty callers arrive at once (fourteen of them for two trees); each gives its slots back a turn of the loop
  // after it is served, so the line drains in the order it was served in.
  const arrivals = Array.from({ length: 40 }, (_value, index) => gate.acquire(index % 3 === 0 ? 2 : 1))
  assert.deepEqual(gateCounts(gate), [2, 0, 38, 3], 'the first two leases fill the gate; the other thirty-eight are in line')
  let served = 0
  const drained = Promise.all(arrivals.map((arrival) => arrival.then((lease) => {
    served += 1
    assert.ok(gate.snapshot().booting <= 3)
    return new Promise<void>((resolve) => { setImmediate(() => { lease.release(); resolve() }) })
  })))
  await drained
  assert.equal(served, 40)
  assert.equal(peak, 3)
  assert.deepEqual(gateCounts(gate), [40, 0, 0, 0])
})

await check('G4 a caller that waits longer than maxWaitMs is turned away with a typed refusal carrying a retry hint, and holds nothing', async () => {
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 60 })
  const holder = await gate.acquire()
  const started = performance.now()
  const error = await rejection(gate.acquire())
  const waited = performance.now() - started
  assert.ok(error instanceof PlannerBootAdmissionRefused, `expected a boot admission refusal, got ${String(error)}`)
  assert.equal(error.reason, 'wait_budget')
  assert.equal(error.name, 'PlannerBootAdmissionRefused')
  assert.ok(waited >= 50 && waited < 5_000, `waited ${Math.round(waited)} ms for a 60 ms budget`)
  assert.ok(error.waitedMs >= 50 && error.waitedMs <= waited + 5, `the refusal reports ${error.waitedMs} ms`)
  assert.equal(error.maxWaitMs, 60)
  assert.equal(error.maxConcurrentBoots, 1)
  assert.equal(error.queueDepth, 0)
  assert.equal(error.retryAfterMs, 60, 'with no slot ever released there is nothing to go on: the hint is the whole wait')
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1], 'the refused caller left the queue; the holder is untouched')
  holder.release()
  await settled()
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 0])
  const after = await gate.acquire()
  assert.deepEqual(gateCounts(gate), [2, 1, 0, 1], 'the next caller is served at once')
  after.release()
})

await check('G5 the retry hint is the caller\'s place in line times the mean time a slot was held, shared between the trees that start at once, capped by the wait budget', async () => {
  let now = 0
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 1_000, clock: () => now })
  assert.equal(gate.refuse('wait_budget', 1_000).retryAfterMs, 1_000, 'nothing has been held yet: no basis for an estimate')
  const a = await gate.acquire(1)
  now = 100
  a.release()
  assert.equal(gate.snapshot().meanBootMs, 100)
  const b = await gate.acquire(1)
  const c = await gate.acquire(1)
  const first = gate.acquire(1)
  const second = gate.acquire(1)
  assert.deepEqual(gateCounts(gate), [3, 1, 2, 2])
  assert.equal(gate.refuse('wait_budget', 1_000).retryAfterMs, 150, 'third in line: 3 x 100 ms shared between 2 trees')
  now = 200
  b.release()
  c.release()
  const firstLease = await first
  const secondLease = await second
  assert.equal(gate.snapshot().meanBootMs, 100)
  assert.equal(gate.refuse('wait_budget', 1_000).retryAfterMs, 50, 'first in line: 1 x 100 ms shared between 2 trees')
  firstLease.release()
  secondLease.release()
  assert.deepEqual(gateCounts(gate), [5, 3, 0, 0])

  const narrow = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 120, clock: () => now })
  const holder = await narrow.acquire(1)
  const head = narrow.acquire(1)
  const tail = narrow.acquire(1)
  now = 300
  assert.equal(narrow.refuse('wait_budget', 120).retryAfterMs, 120, 'an estimate longer than the wait budget is capped at the budget')
  holder.release()
  const headLease = await head
  headLease.release()
  const tailLease = await tail
  tailLease.release()
  assert.deepEqual(gateCounts(narrow), [3, 1, 0, 0])
})

await check('G6 an abandoned wait leaves the queue at once and holds nothing; a signal that aborts after the lease was granted does not take it back', async () => {
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 5_000 })
  const holder = await gate.acquire()
  const controller = new AbortController()
  const waiting = gate.acquire(1, controller.signal)
  assert.deepEqual(gateCounts(gate), [1, 0, 1, 1])
  controller.abort()
  const error = await rejection(waiting)
  assert.ok(error instanceof PlannerBootAdmissionRefused)
  assert.equal(error.reason, 'caller_aborted')
  assert.equal(error.waitedMs >= 0, true)
  assert.equal(error.queueDepth, 0)
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1])
  const already = await rejection(gate.acquire(1, AbortSignal.abort()))
  assert.ok(already instanceof PlannerBootAdmissionRefused)
  assert.equal(already.reason, 'caller_aborted')
  assert.equal(already.waitedMs, 0)
  assert.deepEqual(gateCounts(gate), [1, 2, 0, 1], 'a caller that was never served queued for nothing')
  holder.release()
  const later = new AbortController()
  const granted = await gate.acquire(1, later.signal)
  later.abort()
  await settled()
  assert.deepEqual(gateCounts(gate), [2, 2, 0, 1], 'the lease is the caller\'s to release')
  granted.release()
  assert.deepEqual(gateCounts(gate), [2, 2, 0, 0])
})

await check('G7 a caller that leaves the head of the line lets the next one in without waiting for a slot to come back', async () => {
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 5_000 })
  const a = await gate.acquire(1)
  const controller = new AbortController()
  const wide = gate.acquire(2, controller.signal)
  const narrow = gate.acquire(1)
  assert.deepEqual(gateCounts(gate), [1, 0, 2, 1], 'one slot is free, but the wide lease was here first')
  controller.abort()
  assert.ok(await rejection(wide) instanceof PlannerBootAdmissionRefused)
  const lease = await narrow
  assert.deepEqual(gateCounts(gate), [2, 1, 0, 2], 'the narrow lease fits the free slot and is admitted at once')
  a.release()
  lease.release()
  assert.deepEqual(gateCounts(gate), [2, 1, 0, 0])
})

await check('G8 releasing is idempotent: a lease cannot give a slot back twice, and the count never goes below zero', async () => {
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 5_000 })
  const lease = await gate.acquire(2)
  assert.equal(lease.trees, 2)
  assert.equal(lease.waitedMs, 0)
  lease.releaseTree()
  assert.equal(lease.trees, 1)
  lease.release()
  assert.equal(lease.trees, 0)
  lease.release()
  lease.releaseTree()
  lease.releaseTree()
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 0])
  const next = await gate.acquire(2)
  assert.deepEqual(gateCounts(gate), [2, 0, 0, 2], 'a slot that was never really given back cannot be handed out twice')
  next.release()
})

await check('G9 the options are validated, and a lease this gate could never admit is refused before it queues', async () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, undefined]) {
    assert.throws(() => new PlannerBootGate({ maxConcurrentBoots: bad as number, maxWaitMs: 1_000 }), RangeError, `maxConcurrentBoots ${String(bad)}`)
    assert.throws(() => new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: bad as number }), RangeError, `maxWaitMs ${String(bad)}`)
  }
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 1_000 })
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.ok(await rejection(gate.acquire(bad)) instanceof RangeError, `trees ${String(bad)}`)
  }
  const impossible = await rejection(gate.acquire(3))
  assert.ok(impossible instanceof RangeError)
  assert.match((impossible as Error).message, /could never be admitted/)
  assert.deepEqual(gateCounts(gate), [0, 0, 0, 0], 'nothing that was refused at the door queued or was counted')
})

await check('G10 a broken observer never changes the outcome, and the snapshot says what happened', async () => {
  const seen: BootAdmissionEvent[] = []
  const gate = new PlannerBootGate({
    maxConcurrentBoots: 1,
    maxWaitMs: 30,
    onEvent: (event) => { seen.push(event); throw new Error('broken observer') },
  })
  const holder = await gate.acquire()
  const refused = await rejection(gate.acquire())
  assert.ok(refused instanceof PlannerBootAdmissionRefused)
  assert.deepEqual(gate.snapshot(), { maxConcurrentBoots: 1, maxWaitMs: 30, booting: 1, queued: 0, admitted: 1, refused: 1, lastWaitMs: 0, longestWaitMs: 0, meanBootMs: null })
  assert.deepEqual(seen.map((event) => event.outcome), ['admitted', 'queued', 'refused'])
  assert.deepEqual(seen[0], { outcome: 'admitted', waitedMs: 0, queueDepth: 0, booting: 1, retryAfterMs: null, reason: null })
  assert.deepEqual(seen[2], { outcome: 'refused', waitedMs: refused.waitedMs, queueDepth: 0, booting: 1, retryAfterMs: 30, reason: 'wait_budget' })
  holder.release()
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 0])
})

// ---- P: ports with real processes --------------------------------------------------------------

console.log('P  ports (real processes)')

await check('P1 a port built without a gate is not gated: its trees start at once, and a gate in the same process is never asked', async () => {
  warmup(false)
  const idle = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 10 })
  const before = childCount()
  const [a, b] = await Promise.all([realPort(UNHURRIED_PLANNER), realPort(UNHURRIED_PLANNER)])
  assert.ok(childCount() >= before + 2, 'both workers are up before either has booted')
  await Promise.all([a.warmup!(), b.warmup!()])
  assert.equal(a.bootObservation?.()?.mode, 'started')
  assert.equal(b.bootObservation?.()?.mode, 'started')
  assert.deepEqual(gateCounts(idle), [0, 0, 0, 0], 'the gate that was not passed knows nothing about them')
  await a.close()
  await b.close()
})

await check('P2 behind a gate real trees start only when admitted, and never more than maxConcurrentBoots at once', async () => {
  warmup(false)
  let peak = 0
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: HANG_GUARD_MS, onEvent: (event) => { if (event.booting > peak) peak = event.booting } })
  const first = realPort({ ...UNHURRIED_PLANNER, bootAdmission: gate })
  const second = realPort({ ...UNHURRIED_PLANNER, bootAdmission: gate })
  const third = realPort({ ...UNHURRIED_PLANNER, bootAdmission: gate })
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(gateCounts(gate), [2, 0, 1, 2], 'two ports hold the gate; the third waits')
  const children = childCount()
  const directories = scratchDirs()
  await sleep(150)
  assert.equal(childCount(), children, 'a port that waits for a slot has started no worker')
  assert.equal(scratchDirs(), directories, 'and owns no scratch directory')
  await Promise.all([a.warmup!(), b.warmup!()])
  assert.deepEqual(gateCounts(gate), [3, 0, 0, 1], 'the slots came back and the third port was admitted')
  const c = await third
  await c.warmup!()
  assert.equal(c.bootObservation?.()?.mode, 'started')
  assert.ok(peak <= 2, `${peak} trees were starting at once`)
  assert.deepEqual(gateCounts(gate), [3, 0, 0, 0])
  await Promise.all([a.close(), b.close(), c.close()])
})

await check('P3 a tree that is admitted and then cannot come up still reports its own boot timeout, and its slot goes back', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 30_000 })
  const stuck = await realPort({ bootAdmission: gate, dshBin: HANGING_RUNTIME })
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 1])
  const started = Date.now()
  const error = await within(rejection(stuck.warmup!()), 'a warmup whose runtime never answers', PLANNER_BOOT_BUDGET_MS + 15_000)
  const elapsed = Date.now() - started
  assert.ok(error instanceof Error)
  assert.equal(error.message, 'HARNESS_BOOT_TIMEOUT')
  assert.ok(elapsed >= PLANNER_BOOT_BUDGET_MS - 200, `it waited ${elapsed} ms: its whole boot budget, not one millisecond less for having queued`)
  assert.equal(stuck.bootObservation?.(), undefined)
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 0], 'the slot went back, and nothing was refused')
  const next = await realPort({ ...UNHURRIED_PLANNER, bootAdmission: gate })
  await next.warmup!()
  assert.equal(next.bootObservation?.()?.mode, 'started', 'the next caller is served')
  await Promise.all([stuck.close(), next.close()])
})

await check('P4 a refused caller has started nothing: no process, no scratch directory, no ticket, no slot', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 80 })
  const held = await realPort({ bootAdmission: gate })
  let issued = 0
  let revoked = 0
  const tickets = { issue: () => { issued += 1; return { token: 't', baseUrl: 'http://127.0.0.1:9/v1', expiresAtMs: Date.now() + 60_000, revoke: () => { revoked += 1 } } } }
  const children = childCount()
  const directories = scratchDirs()
  const error = await rejection(realPort({ bootAdmission: gate, llmTickets: tickets }))
  assert.ok(error instanceof PlannerBootAdmissionRefused, `expected a boot admission refusal, got ${String(error)}`)
  assert.equal(error.reason, 'wait_budget')
  assert.equal(childCount(), children, 'no worker was started')
  assert.equal(scratchDirs(), directories, 'no scratch directory was created')
  assert.deepEqual([issued, revoked], [0, 0], 'no ticket was issued')
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1])
  await held.close()
  const retry = await realPort({ ...UNHURRIED_PLANNER, bootAdmission: gate, llmTickets: tickets })
  await retry.warmup!()
  assert.equal(retry.bootObservation?.()?.mode, 'started', 'the same call, retried once the slot is free, is served')
  assert.equal(issued, 1)
  await retry.close()
  assert.equal(revoked, 1)
})

await check('P5 the production warmer is a tree too: a port takes two slots and gives each back when its own handshake settles; a gate that could never admit two refuses before anything starts', async () => {
  warmup(true)
  const tooSmall = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 1_000 })
  const children = childCount()
  const directories = scratchDirs()
  const error = await rejection(realPort({ bootAdmission: tooSmall }))
  assert.ok(error instanceof RangeError, `expected a configuration error, got ${String(error)}`)
  assert.equal(childCount(), children)
  assert.equal(scratchDirs(), directories)
  assert.deepEqual(gateCounts(tooSmall), [0, 0, 0, 0])
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 30_000 })
  const port = await realPort({ ...UNHURRIED_PLANNER, bootAdmission: gate })
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 2], 'the task tree and its warmer hold one slot each')
  await port.warmup!()
  await until(() => gate.snapshot().booting === 0, 'both slots to come back', 15_000)
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 0])
  await port.close()
  // The planner says so at startup rather than at the first turn.
  await assert.rejects(createDshEmbeddedBookingPlanner({ stateRoot: freshStateRoot(), env: PORT_ENV, bootAdmission: tooSmall }), /booking_planner_boot_admission_too_small/)
  warmup(false)
})

await check('P6 a creation that is abandoned while it waits starts nothing, then or later', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 30_000 })
  const held = await realPort({ bootAdmission: gate })
  const controller = new AbortController()
  const waiting = realPort({ bootAdmission: gate }, { signal: controller.signal })
  await until(() => gate.snapshot().queued === 1, 'the second creation to queue', 5_000)
  const children = childCount()
  const directories = scratchDirs()
  controller.abort()
  const error = await rejection(waiting)
  assert.ok(error instanceof PlannerBootAdmissionRefused)
  assert.equal(error.reason, 'caller_aborted')
  assert.equal(error.queueDepth, 0)
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1])
  await held.close()
  // The holder's own worker leaves, so the count falls by one. A tree started for the abandoned turn would take its
  // place and the count would not fall.
  await until(() => childCount() < children, 'the holder\'s worker to be gone with nothing in its place', 10_000)
  const after = childCount()
  const directoriesAfter = scratchDirs()
  await sleep(200)
  assert.equal(childCount(), after, 'and nothing was started later')
  assert.equal(scratchDirs(), directoriesAfter, 'and no scratch directory appeared')
})

await check('P7 closing a port that never booted gives its slot back', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 1_000 })
  const port = await realPort({ bootAdmission: gate })
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 1])
  await port.close()
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 0])
})

await check('P8 a tree has 5 s to come up and 2 s to be gone, and a turn 12 s in all, unless the caller says otherwise, and what it says reaches the task tree and the warm-up tree alike', async () => {
  assert.deepEqual([PLANNER_BOOT_BUDGET_MS, PLANNER_TURN_TIMEOUT_MS], [5_000, 12_000])
  warmup(true)
  // What each tree is told is read off the managed port it is asked through; no runtime has to come up for that. Then
  // that port gets its time to close: whether 2 s are enough on this machine is not the question.
  const told: unknown[] = []
  const original = ManagedDshRunPort.prototype.warmup
  ManagedDshRunPort.prototype.warmup = function (this: ManagedDshRunPort) {
    const managed = this as unknown as { harnessOptions: Record<string, unknown>; cleanupDeadlineMs: number }
    told.push([managed.harnessOptions.initializeTimeoutMs, managed.cleanupDeadlineMs])
    managed.cleanupDeadlineMs = HANG_GUARD_MS
    return Promise.resolve()
  }
  try {
    for (const extra of [{}, { bootBudgetMs: 90_000, cleanupDeadlineMs: 80_000 }]) {
      const port = await createRealRunPort({ stateRoot: freshStateRoot(), env: PORT_ENV, warmup: 'always', ...extra })
      ports.push(port)
      await port.warmup!()
      await port.close()
    }
  } finally {
    ManagedDshRunPort.prototype.warmup = original
    warmup(false)
  }
  assert.deepEqual(told, [[5_000, 2_000], [5_000, 2_000], [90_000, 80_000], [90_000, 80_000]], 'the warm-up tree and the task tree of each port, in the order they are asked')
})

await check('P9 a turn that is given no limits waits 8 s for a run that says nothing, which is longer than the 5 s a tree has to come up', async () => {
  // Were it shorter, it would end every start that needs its whole budget, and report it as a silent provider. No real
  // port is open here, so the clock of this process belongs to this check, and it moves only when the check says so.
  let runs = 0
  const silent: DshPlannerRunPort = { run: () => { runs += 1; return new Promise(() => undefined) }, close: async () => undefined }
  const planner = await createDshEmbeddedBookingPlanner({ runPortFactory: () => silent })
  const task = taskOf('p9')
  const ended: string[] = []
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    void planner.plannerFactory(task).next({ task, turn: turnOf(task) }).then((decisions) => { ended.push(errorCode(decisions)) })
    await settled()
    assert.equal(runs, 1, 'the run has begun')
    mock.timers.tick(7_999)
    await settled()
    assert.deepEqual(ended, [], 'after 7999 ms the turn still waits for it')
    mock.timers.tick(1)
    await settled()
    assert.deepEqual(ended, ['PLANNER_PROVIDER_TIMEOUT'], 'after 8000 ms it does not')
  } finally {
    mock.timers.reset()
  }
  await planner.close()
})

// ---- T: turns ---------------------------------------------------------------------------------

console.log('T  turns')

await check('T1 a turn the gate refuses is a typed, retryable refusal that started nothing, and the same turn retried once the slot is free gets a tree', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 300 })
  const held = await realPort({ bootAdmission: gate })
  const { planner, metrics } = await realPlanner({ ...UNHURRIED_PLANNER, bootAdmission: gate })
  const task = taskOf('t1')
  const session = planner.plannerFactory(task)
  const children = childCount()
  const directories = scratchDirs()
  const decisions = await within(session.next({ task, turn: turnOf(task) }), 'the turn that the gate refuses')
  const error = errorDecision(decisions)
  assert.equal(error.code, 'PLANNER_BOOT_ADMISSION_REFUSED')
  assert.equal(error.retryable, true)
  assert.match(error.message, /boot admission budget/)
  assert.equal(childCount(), children, 'the refused turn started no tree')
  assert.equal(scratchDirs(), directories)
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1], 'the holder is untouched and the queue is empty again')
  const metric = metrics.at(-1)!
  assert.equal(metric.outcome, 'boot_refused')
  assert.ok(metric.bootWaitMs! >= 250, `the metric says the turn waited ${metric.bootWaitMs} ms`)
  assert.ok(metric.retryAfterMs! >= 1)
  assert.equal(metric.bootMs, undefined, 'no tree booted, so there is no boot to report')
  await held.close()
  const again = await within(session.next({ task, turn: turnOf(task) }), 'the same turn, retried')
  const code = errorCode(again)
  assert.notEqual(code, 'PLANNER_BOOT_ADMISSION_REFUSED', 'the retry was admitted')
  assert.notEqual(code, 'PLANNER_BOOT_TIMEOUT', 'and its tree came up: the turn reached the provider, which refuses every call')
  assert.deepEqual(gateCounts(gate), [2, 1, 0, 0])
  assert.ok(metrics.at(-1)!.bootMs !== undefined, 'the retried turn booted a tree')
  await planner.close()
})

await check('T2 a tree that is admitted and cannot come up is still a boot timeout, not a refusal', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 30_000 })
  // The boot budget has to end this turn, and before the stall budget and the turn's deadline do, however late the worker starts.
  const { planner, metrics } = await realPlanner({ bootAdmission: gate, dshBin: HANGING_RUNTIME, bootBudgetMs: 1_000, stallSoftBudgetMs: HANG_GUARD_MS })
  const task = taskOf('t2')
  const decisions = await within(planner.plannerFactory(task).next({ task, turn: turnOf(task) }), 'the turn whose runtime never comes up')
  const error = errorDecision(decisions)
  assert.equal(error.code, 'PLANNER_BOOT_TIMEOUT')
  assert.equal(error.retryable, true)
  assert.equal(metrics.at(-1)!.outcome, 'boot_timeout')
  assert.deepEqual(gateCounts(gate), [1, 0, 0, 0], 'the slot went back and nothing was refused')
  await planner.close()
})

await check('T3 a turn whose own deadline passes while it waits for a slot is refused, not billed as a provider stall', async () => {
  warmup(false)
  const reasons: Array<BootAdmissionEvent['reason']> = []
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: HANG_GUARD_MS, onEvent: (event) => { if (event.outcome === 'refused') reasons.push(event.reason) } })
  const held = await realPort({ bootAdmission: gate })
  const { planner, metrics } = await realPlanner({ bootAdmission: gate, turnTimeoutMs: 1_500 })
  const task = taskOf('t3')
  const children = childCount()
  const started = Date.now()
  const decisions = await within(planner.plannerFactory(task).next({ task, turn: turnOf(task) }), 'the turn whose deadline passes')
  const elapsed = Date.now() - started
  assert.equal(errorCode(decisions), 'PLANNER_BOOT_ADMISSION_REFUSED')
  assert.deepEqual(reasons, ['caller_aborted'], 'its own deadline ended the wait, not the wait budget of the gate')
  assert.ok(elapsed >= 1_300, `the turn ended after ${elapsed} ms, not before its own deadline`)
  await assertPrompt(elapsed, 6_000, 'the turn ends at its own deadline')
  assert.equal(metrics.at(-1)!.outcome, 'boot_refused')
  assert.equal(childCount(), children, 'nothing was started for a turn that ran out of time')
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1])
  await held.close()
  await planner.close()
})

await check('T4 closing the planner while a turn waits for a slot cancels it: the turn fails as closed and nothing is started', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 60_000 })
  const held = await realPort({ bootAdmission: gate })
  const { planner } = await realPlanner({ bootAdmission: gate, turnTimeoutMs: 60_000 })
  const task = taskOf('t4')
  const turn = planner.plannerFactory(task).next({ task, turn: turnOf(task) })
  await until(() => gate.snapshot().queued === 1, 'the turn to wait for a slot', 5_000)
  const children = childCount()
  await planner.close()
  const error = await rejection(turn)
  assert.ok(error instanceof Error)
  assert.equal(error.message, 'planner_closed')
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1], 'the queued turn left the queue')
  await held.close()
  await until(() => childCount() < children, 'the holder\'s worker to be gone with nothing in its place', 10_000)
  const after = childCount()
  await sleep(200)
  assert.equal(childCount(), after, 'nothing was started for the cancelled turn')
})

// ---- Q: quotas --------------------------------------------------------------------------------

console.log('Q  quotas')

await check('Q1 a concurrency permit has no deadline: minutes after it was taken it is still held, until it is released', () => {
  let now = 0
  const quotas = new TenantQuotas({ policy: ROOMY, priceTable: PRICE_TABLE, model: MODEL, clock: () => now })
  const permit = quotas.admitTurn(tenantOf('cred-acme-alice'))
  now = 600_000
  const snapshot = quotas.snapshot()
  assert.equal(snapshot.globalActiveTurns, 1)
  assert.equal(snapshot.tenants[0]!.activeTurns, 1)
  assert.equal(snapshot.organizations[0]!.activeTurns, 1)
  assert.equal(snapshot.tenants[0]!.turnsInWindow, 0, 'only the rate-window entry aged out; the permit did not')
  permit.release()
  permit.release()
  assert.equal(quotas.snapshot().globalActiveTurns, 0)
})

function gateProvider(gate: PlannerBootGate, limits: Partial<DshEmbeddedBookingPlannerOptions>): TenantPlannerProvider {
  const handles: DshEmbeddedBookingPlannerHandle[] = []
  return {
    async forTenant(context) {
      const handle = await createDshEmbeddedBookingPlanner({ ...portOptions(), stateRoot: context.tenantRoot, bootAdmission: gate, ...limits })
      handles.push(handle)
      return handle.plannerFactory
    },
    async close() {
      for (const handle of handles.splice(0)) await handle.close()
    },
  }
}

await check('Q2 over real HTTP a turn waiting for a boot slot keeps its concurrency permit until the response is over, and a gate refusal is not a quota refusal', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 1_200 })
  const held = await realPort({ bootAdmission: gate })
  const fleet = makeFleet(join(scratch, 'q2'), cleanups)
  // A one-second rate window, so that time can be made to pass without outliving the tenant's ten-second lease.
  const policy = { ...ROOMY, tenant: { ...ROOMY.tenant, turns: { limit: 1_000, windowMs: 1_000 } } }
  const service = await makeService(fleet, 'q2', cleanups, { policy, provider: gateProvider(gate, { turnTimeoutMs: 30_000 }) })
  const reply = service.post(userTurn('task-q2', 'ctx-q2', 'find hotels as alice'), 'cred-acme-alice')
  await until(() => gate.snapshot().queued === 1, 'the turn to wait for a boot slot', 5_000)
  assert.equal(service.quotas.snapshot().globalActiveTurns, 1, 'the permit is held while the turn waits')
  service.clock.advance(5_000)
  const account = service.quotas.snapshot().tenants[0]!
  assert.equal(account.activeTurns, 1, 'five seconds later the permit is still held: it has no deadline')
  assert.equal(account.turnsInWindow, 0, 'what aged out is the rate-window entry, not the permit')
  const answered = await reply
  assert.equal(answered.status, 200)
  const error = sseEvents(answered.text).map((event) => event.data).find((data) => data.kind === 'error')
  assert.ok(error && error.kind === 'error', `expected an error event, got ${answered.text.slice(0, 400)}`)
  assert.equal(error.error.code, 'PLANNER_BOOT_ADMISSION_REFUSED')
  assert.equal(answered.headers['retry-after'], undefined, 'not a 429, so no Retry-After')
  assert.equal(service.quotas.snapshot().globalActiveTurns, 0, 'the permit is released when the response is over')
  for (const [dimension, count] of Object.entries(service.quotas.snapshot().tenants[0]!.rejected)) {
    assert.equal(count, 0, `the quota meter refused nothing on ${dimension}`)
  }
  assert.deepEqual(gateCounts(gate), [1, 1, 0, 1])
  await held.close()
})

await check('Q3 a turn the quota refuses never reaches the gate: it is a 429 with a retry hint while the gate has admitted nothing', async () => {
  warmup(false)
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: HANG_GUARD_MS })
  const held = await realPort({ bootAdmission: gate })
  const fleet = makeFleet(join(scratch, 'q3'), cleanups)
  const policy = { ...ROOMY, tenant: { ...ROOMY.tenant, concurrentTurns: 1 } }
  const service = await makeService(fleet, 'q3', cleanups, { policy, provider: gateProvider(gate, UNHURRIED_PLANNER) })
  const first = service.post(userTurn('task-q3', 'ctx-q3', 'find hotels as alice'), 'cred-acme-alice')
  await until(() => gate.snapshot().queued === 1, 'the first turn to wait for a boot slot', 5_000)
  const second = await service.post(userTurn('task-q3-b', 'ctx-q3-b', 'find hotels as alice'), 'cred-acme-alice')
  assert.equal(second.status, 429)
  assert.deepEqual(JSON.parse(second.text), { error: { code: 'quota_exceeded', scope: 'tenant', dimension: 'concurrent_turns', retryAfterSeconds: 1 } })
  assert.equal(second.headers['retry-after'], '1')
  assert.deepEqual(gateCounts(gate), [1, 0, 1, 1], 'the gate was never asked by the refused turn: only the holder and the first turn are its own')
  assert.equal(service.quotas.snapshot().tenants[0]!.rejected.concurrent_turns, 1)
  await held.close()
  const answered = await first
  assert.equal(answered.status, 200)
  assert.notEqual(errorCode(sseEvents(answered.text).map((event) => event.data).filter((data) => data.kind === 'error')), 'PLANNER_BOOT_ADMISSION_REFUSED', 'the turn that held the permit was admitted once the slot came free')
  assert.deepEqual(gateCounts(gate), [2, 0, 0, 0])
})

// ---- O: observability -------------------------------------------------------------------------

console.log('O  observability')

await check('O1 what the gate reports reaches the hub and the Prometheus text: queue depth, trees starting, waits, admissions and refusals, none of them labelled', async () => {
  const hub = new ObservabilityHub()
  const sink = new MetricsSink({ hub, maxTenants: 1 })
  const gate = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 40, onEvent: hub.onBootAdmission })
  const holder = await gate.acquire()
  const refused = await rejection(gate.acquire())
  assert.ok(refused instanceof PlannerBootAdmissionRefused)
  assert.match(sink.render(), /^gotry_aaas_planner_boot_refusals_total 1$/m)
  holder.release()
  const first = await gate.acquire()
  const queued = gate.acquire()
  let text = sink.render()
  assert.match(text, /^gotry_aaas_planner_boot_queue_depth 1$/m)
  assert.match(text, /^gotry_aaas_planner_boot_trees 1$/m)
  await sleep(20)
  first.release()
  const second = await queued
  second.release()
  text = sink.render()
  assert.match(text, /^gotry_aaas_planner_boot_admissions_total 3$/m)
  assert.match(text, /^gotry_aaas_planner_boot_refusals_total 1$/m)
  assert.doesNotMatch(text, /\{"unknown-key"\}/)
  assert.match(text, /^gotry_aaas_planner_boot_queue_depth 0$/m)
  assert.match(text, /^gotry_aaas_planner_boot_trees 0$/m)
  const waited = Number(/^gotry_aaas_planner_boot_wait_last_ms (\d+)$/m.exec(text)![1])
  assert.ok(waited >= 15, `the text says the last admission queued for ${waited} ms`)
  assert.match(text, new RegExp(`^gotry_aaas_planner_boot_wait_max_ms ${waited}$`, 'm'))
  for (const line of text.split('\n')) {
    if (line.startsWith('gotry_aaas_planner_boot_')) assert.doesNotMatch(line, /\{/, 'a boot family carries no label: the gate is about the replica')
  }
  assert.deepEqual(hub.snapshot().bootAdmission, { admitted: 3, refused: 1, queueDepth: 0, booting: 0, lastWaitMs: waited, maxWaitMs: waited })
  sink.unsubscribe()
})

// ---- cleanup ----------------------------------------------------------------------------------

for (const port of ports) {
  try { await port.close() } catch { /* best effort */ }
}
for (const planner of plannerHandles) {
  try { await planner.close() } catch { /* best effort */ }
}
for (const cleanup of [...cleanups].reverse()) {
  try { await cleanup() } catch { /* best effort */ }
}
if (previousTmpdir === undefined) delete process.env.TMPDIR
else process.env.TMPDIR = previousTmpdir
if (previousWarmup === undefined) delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
else process.env.GOTRY_BOOKING_COPILOT_WARMUP = previousWarmup
rmSync(scratch, { recursive: true, force: true })
console.log(`planner-boot-admission: ${passed} checks passed`)
process.exit(0)
