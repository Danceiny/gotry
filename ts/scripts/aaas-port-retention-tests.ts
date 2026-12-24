/**
 * What a replica keeps per turn (AaaS, #674; docs/ops/aaas-capacity-baseline.md §2.8).
 *
 * The sustained-load probe measured the sum: a replica that serves turns for minutes gains about 57 KB of retained
 * heap per turn and one `exit` listener per port. Three structures in the product's own code held one entry per turn
 * and none of them was pruned. This suite is the regression form of the three fixes, and it asserts the property
 * rather than the arithmetic:
 *
 * - the planner must not keep a port it has closed (`closingPorts` is weak on the port; a port nothing else reaches
 *   is collectable, and a port that is still reachable still answers `isRetiredPort`);
 * - a closed port must give its `exit` listener back, and a port that was never closed must keep it — that hook is
 *   what still terminates the worker tree when the process exits abnormally — and a constructor that throws must not
 *   leave one behind either, because nothing will ever close the port it was building;
 * - the server's planner session table must be bounded: a session that sits unused past the idle threshold, or beyond
 *   its tenant's cap, is released, a task whose receipt comes back inside the threshold still gets its own session,
 *   and a released task is served by a fresh session on its next turn with no other effect.
 *
 * Run: cd ts && NODE_OPTIONS=--expose-gc npx tsx scripts/aaas-port-retention-tests.ts
 *
 * The collectability assertions need the collector; a run without it fails by name instead of passing vacuously.
 * Everything here is offline: no model call, no cloud call, no request beyond the loopback interface, no credential
 * file, an isolated mkdtemp state root and an isolated temporary directory, and nothing written to shared state.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureLedger } from '../src/state-ledger.ts'
import {
  createDshEmbeddedBookingPlanner,
  type DshEmbeddedBookingPlannerOptions,
  type DshPlannerRunPort,
  type DshPlannerRunResult,
} from '../src/booking-surface/dsh-planner.ts'
import { ManagedDshRunPort } from '../src/booking-surface/managed-dsh-run-port.ts'
import {
  BookingCopilotTaskRuntime,
  type BookingCopilotTaskState,
  type BookingPlannerDecision,
  type BookingPlannerSessionFactory,
} from '../src/booking-surface/runtime.ts'
import { startBookingCopilotServer, type BookingCopilotServerHandle, type BookingCopilotSessionRetention } from '../src/booking-surface/server.ts'
import { BOOKING_SURFACE_SCHEMA_SHA256, BOOKING_SURFACE_SCHEMA_VERSION, type BookingSurfaceEvent } from '../src/booking-surface/contracts.ts'

const collect = (globalThis as { gc?: () => void }).gc
assert.equal(typeof collect, 'function', 'this suite needs --expose-gc: what it proves is that a closed port is collectable')

/** Gives the collector a few turns of the event loop; a WeakRef is cleared after the object is actually collected. */
async function collected(ref: WeakRef<object>): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    collect!()
    await new Promise((resolve) => setImmediate(resolve))
    if (ref.deref() === undefined) return true
  }
  return false
}

/** Waits, bounded, for the `exit` listeners to come back to `expected`: a teardown started inside a constructor is the
 *  context's own async work and settles on its own. */
async function exitListenersSettledAt(expected: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (process.listenerCount('exit') === expected) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return process.listenerCount('exit') === expected
}

// ---- 1. the planner does not keep a port it closed ----------------------------------------------------------

const availability: BookingCopilotTaskState['availability'] = {
  initialized: true, recoveryStarted: false, availabilityPhase: 'need_offers', activeHotelOrdinal: 0,
  hotelRefs: [], hotels: {}, attempts: [], queryReservations: [],
}
const workspace = {
  schemaVersion: 'booking.surface' as const,
  contextRef: 'ctx-retention-1',
  surface: 'tenant' as const,
  revision: 0,
  locale: 'zh-CN',
  currency: 'AED',
  searchDraft: {},
  results: { status: 'idle' as const },
  visibleHotels: [],
  loadedOffers: [],
  shortlistedOfferRefs: [],
  capabilities: { surface: 'tenant' as const, allowedActions: ['search.run' as const] },
}
const plannerTask = (taskId: string): BookingCopilotTaskState => ({
  schemaVersion: 'booking.surface',
  taskId,
  contextRef: workspace.contextRef,
  surface: 'tenant',
  revision: 0,
  allowedActions: ['search.run'],
  userTurnCount: 1,
  lastTurnId: `${taskId}-turn-1`,
  operationCount: 0,
  phase: 'planning',
  lastSequence: 0,
  availability,
  workspaceSnapshot: workspace,
})
const plannerTurn = (task: BookingCopilotTaskState) => ({
  schemaVersion: 'booking.surface' as const,
  kind: 'user.turn' as const,
  taskId: task.taskId,
  turnId: task.lastTurnId!,
  workspace: task.workspaceSnapshot!,
  request: { text: 'Find hotels' },
})

// A port whose run fails outright: the turn retires it, which is the path that closes a port in production. (A port
// whose run never settles would leave the planner's own stall timer armed for a second, and that timer is a reference
// to the port for as long as it is armed — the collectability this asserts is the planner's, not a race with a timer.)
const retiredPorts: WeakRef<object>[] = []
let retiredPortCount = 0
let retiredPortCloses = 0
const retentionPlanner = await createDshEmbeddedBookingPlanner({
  runPortFactory: () => {
    retiredPortCount += 1
    const port: DshPlannerRunPort = {
      run: () => Promise.reject(new Error('PLANNER_FAILED')),
      async close() { retiredPortCloses += 1 },
    }
    retiredPorts.push(new WeakRef(port))
    return port
  },
  turnTimeoutMs: 30_000,
} as DshEmbeddedBookingPlannerOptions & { turnTimeoutMs: number })

for (const taskId of ['task-retention-a', 'task-retention-b', 'task-retention-c']) {
  const task = plannerTask(taskId)
  await assert.rejects(
    retentionPlanner.plannerFactory(task).next({ task, turn: plannerTurn(task) }),
    /PLANNER_FAILED/,
    'a turn whose port fails settles as that failure',
  )
}
assert.equal(retiredPortCount, 3, 'three turns started three ports')
await new Promise((resolve) => setTimeout(resolve, 0))
assert.equal(retiredPortCloses, 3, 'each retired port was closed')
for (const ref of retiredPorts) {
  assert.ok(await collected(ref), 'a port the planner closed is collectable while the planner itself is still alive')
}
await retentionPlanner.close()

// The other half of the same structure: a port that is still reachable must still answer as retired. A factory that
// hands its own retired instance back cannot fund a fresh-port retry, and settles as the typed timeout it is.
let sharedFactoryCalls = 0
let sharedCloses = 0
const sharedPort: DshPlannerRunPort = {
  run: () => Promise.reject(new Error(sharedCloses > 0 ? 'booking_planner_run_port_closed' : 'HARNESS_BOOT_TIMEOUT')),
  async close() { sharedCloses += 1 },
  bootObservation: () => undefined,
}
const sharedPlanner = await createDshEmbeddedBookingPlanner({
  runPortFactory: () => { sharedFactoryCalls += 1; return sharedPort },
  turnTimeoutMs: 30_000,
} as DshEmbeddedBookingPlannerOptions & { turnTimeoutMs: number })
const sharedTask = plannerTask('task-retention-shared')
const sharedResult = await sharedPlanner.plannerFactory(sharedTask).next({ task: sharedTask, turn: plannerTurn(sharedTask) })
assert.equal((sharedResult[0] as { error?: { code?: string } })?.error?.code, 'PLANNER_BOOT_TIMEOUT', 'a reachable retired port is still known to be retired')
assert.equal(sharedFactoryCalls, 2, 'the retry asked for a fresh port once')
assert.equal(sharedCloses, 1, 'the retired port was closed exactly once')
await sharedPlanner.close()

// ---- 2. a closed port gives its `exit` listener back; an unclosed one keeps it ------------------------------

const workerPath = fileURLToPath(new URL('./fixtures/managed-dsh-worker-fixture.mjs', import.meta.url))
const baselineExitListeners = process.listenerCount('exit')

/**
 * Runs one real port through one request and closes it, and hands back nothing but a weak reference to it. The port
 * itself is created inside this function on purpose: a value that stays in the frame that is still running the
 * assertion is a reference the collector is right to keep, and the assertion would be about that frame instead of
 * about the product.
 */
async function openRunAndClosePort(): Promise<WeakRef<object>> {
  const port = new ManagedDshRunPort({ workerPath, graceMs: 50 })
  assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'a live port holds one exit listener')
  const result = await port.run('fixture', { sessionId: 'aaas-port-retention' })
  assert.equal(result.finalResponse, 'fixture', 'the fixture worker answers the port protocol')
  await port.close()
  assert.equal(process.listenerCount('exit'), baselineExitListeners, 'closing a port gives its exit listener back')
  return new WeakRef(port)
}

const closedPortRef = await openRunAndClosePort()
// A closed port's own cleanup deadline is an `AbortSignal.timeout`, and that timer keeps the port's handle reachable
// until it fires — at most `max(1 s, 4 × graceMs)`. That is a bounded wait, not a retention: the assertion waits past it
// instead of racing it.
await new Promise((resolve) => setTimeout(resolve, 1_500))
assert.ok(await collected(closedPortRef), 'a closed port is collectable: nothing of its runtime context is left behind')

// The guarantee that made the listener necessary: a port nobody closed still terminates its tree when this process
// exits abnormally. It is not closed here, so its listener must still be there.
const unclosedPort = new ManagedDshRunPort({ workerPath, graceMs: 50 })
assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'a port that was never closed keeps its exit listener')
await unclosedPort.close()
assert.equal(process.listenerCount('exit'), baselineExitListeners, 'and gives it back when it is closed')

// A constructor that throws hands back no port, so nobody will ever close it and its own runtime context would keep
// this process's `exit` hook for the rest of the process's life. `graceMs: 0` is refused by the installed subprocess
// runtime's own spec validation (`validateSubprocessSpec`), which throws synchronously — after the port has already
// built its context and its runtime. Nothing is faked here: the real runtime, the real port, the real validation.
{
  const before = process.listenerCount('exit')
  assert.throws(() => new ManagedDshRunPort({ workerPath, graceMs: 0 }), /graceMs/, 'a port that cannot start still throws the error it always threw')
  // The teardown a constructor starts is async and cannot be awaited there, so the hook is still on at this instant —
  // which is also what proves this construction got as far as building its own context.
  assert.equal(process.listenerCount('exit'), before + 1, 'the failed construction did hold an exit listener')
  assert.ok(await exitListenersSettledAt(before, 2_000), 'and the constructor that threw left none behind')
}

// ---- 3. the server's planner session table is bounded ------------------------------------------------------

const API_KEY = 'aaas-port-retention-key'
const SCHEMA_HEADERS = {
  'x-booking-surface-version': BOOKING_SURFACE_SCHEMA_VERSION,
  'x-booking-surface-schema-sha256': BOOKING_SURFACE_SCHEMA_SHA256,
}

interface SessionRecord { readonly taskId: string; turns: number; closes: number }

interface Harness {
  readonly endpoint: string
  readonly sessions: SessionRecord[]
  readonly server: BookingCopilotServerHandle
  post(body: unknown): Promise<{ status: number; events: BookingSurfaceEvent[] }>
  sessionsFor(taskId: string): SessionRecord[]
}

const operationDecision = (taskId: string, contextRef: string, revision: number): BookingPlannerDecision => ({
  kind: 'operation',
  action: {
    schemaVersion: 'booking.surface', kind: 'search.run', actionId: `action-${taskId}`, contextRef,
    expectedRevision: revision, reason: 'Run the authoritative workspace search', factRefs: [], input: {},
  },
  intent: { schemaVersion: 'booking.intent.v1', target: 'search.results' },
})

async function startHarness(retention?: BookingCopilotSessionRetention, gate?: (taskId: string, turn: number) => Promise<void>): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'gotry-aaas-retention-'))
  let nextId = 0
  const runtime = new BookingCopilotTaskRuntime(ensureLedger(root), {
    idFactory: (prefix) => `${prefix}-${++nextId}`,
    now: () => '2026-12-24T00:00:00.000Z',
  })
  const sessions: SessionRecord[] = []
  const plannerFactory: BookingPlannerSessionFactory = (initialTask) => {
    const record: SessionRecord = { taskId: initialTask.taskId, turns: 0, closes: 0 }
    sessions.push(record)
    return {
      async next({ turn, task }) {
        record.turns += 1
        await gate?.(record.taskId, record.turns)
        // What a session answers depends on the turn it is given, exactly as the real planner's does: a fresh session
        // on a receipt continuation answers that receipt, it does not start the task over.
        if (turn.kind === 'user.turn') return [operationDecision(task.taskId, task.contextRef, task.revision)]
        return [
          { kind: 'explanation', explanation: { text: 'the search ran', factRefs: [] } },
          { kind: 'terminal', terminal: { status: 'completed', summary: 'Stopped at the requested search result.', factRefs: [] } },
        ]
      },
      async close() { record.closes += 1 },
    }
  }
  const server = await startBookingCopilotServer({
    apiKey: API_KEY,
    runtime,
    plannerFactory,
    ...(retention === undefined ? {} : { sessionRetention: retention }),
  })
  const endpoint = `http://127.0.0.1:${server.port}/a2a/booking-copilot/turn`
  return {
    endpoint,
    sessions,
    server,
    sessionsFor: (taskId) => sessions.filter((record) => record.taskId === taskId),
    post: async (body) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json', accept: 'text/event-stream', ...SCHEMA_HEADERS },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      const events = text.trim() === '' ? [] : text.trim().split('\n\n').map((frame) => {
        const data = frame.split('\n').find((line) => line.startsWith('data: '))
        assert.ok(data, `SSE frame has data: ${frame}`)
        return JSON.parse(data.slice('data: '.length)) as BookingSurfaceEvent
      })
      return { status: response.status, events }
    },
  }
}

const userTurn = (taskId: string, contextRef: string) => ({
  schemaVersion: 'booking.surface',
  kind: 'user.turn',
  taskId,
  turnId: `${taskId}-turn-1`,
  workspace: { ...workspace, contextRef },
  request: { text: 'Find hotels' },
})

const receiptTurn = (taskId: string, contextRef: string) => ({
  schemaVersion: 'booking.surface',
  kind: 'action.receipt.continuation',
  taskId,
  workspace: { ...workspace, contextRef, revision: 1, results: { status: 'ready', resultCount: 2, searchSessionRef: `search-${taskId}` } },
  receipt: {
    schemaVersion: 'booking.surface',
    kind: 'action.receipt',
    actionId: `action-${taskId}`,
    contextRef,
    status: 'applied',
    revision: 1,
    observation: { kind: 'search.state', searchSessionRef: `search-${taskId}`, resultCount: 2 },
    resultContract: { outcome: 'complete', hardCriteriaMet: true, factRefs: [], gapCodes: [], blockers: [], relaxationsApplied: [] },
  },
})

const assertServedOperation = (answer: { status: number; events: BookingSurfaceEvent[] }, label: string): void => {
  assert.equal(answer.status, 200, `${label} is served`)
  assert.ok(answer.events.some((event) => event.kind === 'operation'), `${label} ends in the typed operation`)
  assert.ok(!answer.events.some((event) => event.kind === 'error'), `${label} carries no error event`)
}

// 3a. A receipt that comes back inside the threshold still gets the task's own session.
{
  const harness = await startHarness()
  const first = await harness.post(userTurn('task-keep-1', 'ctx-keep-1'))
  assertServedOperation(first, 'the first turn')
  assert.equal(harness.sessionsFor('task-keep-1').length, 1, 'the task holds one session while it waits for its receipt')
  const second = await harness.post(receiptTurn('task-keep-1', 'ctx-keep-1'))
  assert.equal(second.status, 200, 'the receipt continuation is served')
  assert.deepEqual(second.events.map((event) => event.kind), ['status', 'explanation', 'terminal'], 'and terminalizes the task')
  const sessions = harness.sessionsFor('task-keep-1')
  assert.equal(sessions.length, 1, 'no second session was created for the same task')
  assert.equal(sessions[0]!.turns, 2, 'the same session answered both turns')
  assert.equal(sessions[0]!.closes, 1, 'a durable terminal state releases it, exactly once')
  await harness.server.close()
  assert.deepEqual(harness.server.plannerSessions?.(), { active: 0, closing: 0 }, 'the table is empty once the server is closed')
}

// 3b. A session that sits unused past the idle threshold is released, and the task is served by a fresh one.
{
  const harness = await startHarness({ idleMs: 0 })
  assertServedOperation(await harness.post(userTurn('task-idle-1', 'ctx-idle-1')), 'the first turn')
  assert.equal(harness.sessionsFor('task-idle-1')[0]!.closes, 0, 'nothing releases it while no other session is taken')
  assertServedOperation(await harness.post(userTurn('task-idle-2', 'ctx-idle-2')), 'a second task')
  assert.equal(harness.sessionsFor('task-idle-1')[0]!.closes, 1, 'the idle session is released when the next one is taken')
  assert.equal(harness.server.plannerSessions?.().active, 1, 'and the table holds only what is in use')
  const receipt = await harness.post(receiptTurn('task-idle-1', 'ctx-idle-1'))
  assert.equal(receipt.status, 200, 'the released task is served on its next turn')
  assert.deepEqual(receipt.events.map((event) => event.kind), ['status', 'explanation', 'terminal'], 'with the same answer as before, and no task_terminal')
  assert.equal(harness.sessionsFor('task-idle-1').length, 2, 'by a fresh session')
  await harness.server.close()
  assert.deepEqual(harness.server.plannerSessions?.(), { active: 0, closing: 0 }, 'the table is empty once the server is closed')
}

// 3c. A tenant's cap releases the least recently used session; the released task is served by a fresh one.
{
  const harness = await startHarness({ maxPerTenant: 2 })
  for (const taskId of ['task-cap-1', 'task-cap-2', 'task-cap-3']) {
    assertServedOperation(await harness.post(userTurn(taskId, `ctx-${taskId}`)), `${taskId} first turn`)
  }
  assert.equal(harness.server.plannerSessions?.().active, 2, 'the cap holds')
  assert.equal(harness.sessionsFor('task-cap-1')[0]!.closes, 1, 'the least recently used session is the one released')
  assert.equal(harness.sessionsFor('task-cap-2')[0]!.closes, 0, 'the newer sessions stay')
  assert.equal(harness.sessionsFor('task-cap-3')[0]!.closes, 0, 'the newest session stays')
  const receipt = await harness.post(receiptTurn('task-cap-1', 'ctx-task-cap-1'))
  assert.equal(receipt.status, 200, 'the released task is served on its next turn')
  assert.deepEqual(receipt.events.map((event) => event.kind), ['status', 'explanation', 'terminal'], 'with the same answer as before, and no task_terminal')
  assert.equal(harness.sessionsFor('task-cap-1').length, 2, 'by a fresh session')
  await harness.server.close()
  assert.deepEqual(harness.server.plannerSessions?.(), { active: 0, closing: 0 }, 'the table is empty once the server is closed')
}

// 3d. A session with a turn in flight is never released by the bound, whatever the cap says.
{
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => { releaseGate = resolve })
  const harness = await startHarness({ maxPerTenant: 1 }, async (taskId) => { if (taskId === 'task-flight-1') await gate })
  const inFlight = harness.post(userTurn('task-flight-1', 'ctx-flight-1'))
  // Let the first turn reach the planner before the second one asks for a session.
  while (harness.sessionsFor('task-flight-1').length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  assertServedOperation(await harness.post(userTurn('task-flight-2', 'ctx-flight-2')), 'the second task')
  assert.equal(harness.sessionsFor('task-flight-1')[0]!.closes, 0, 'the session with a turn in flight is not released')
  releaseGate()
  assertServedOperation(await inFlight, 'the turn that was in flight')
  assert.equal(harness.sessionsFor('task-flight-1')[0]!.closes, 0, 'and it is still not released once it has answered')
  await harness.server.close()
  assert.deepEqual(harness.server.plannerSessions?.(), { active: 0, closing: 0 }, 'the table is empty once the server is closed')
  for (const record of harness.sessions) assert.equal(record.closes, 1, `session ${record.taskId} was closed exactly once`)
}

// 3e. A bound that could never hold is refused before the listener exists.
{
  const root = mkdtempSync(join(tmpdir(), 'gotry-aaas-retention-invalid-'))
  const runtime = new BookingCopilotTaskRuntime(ensureLedger(root), { now: () => '2026-12-24T00:00:00.000Z' })
  const plannerFactory: BookingPlannerSessionFactory = () => ({ async next() { return [] } })
  for (const [retention, code] of [
    [{ idleMs: -1 }, 'booking_copilot_session_idle_ms_invalid'],
    [{ idleMs: 1.5 }, 'booking_copilot_session_idle_ms_invalid'],
    [{ maxPerTenant: 0 }, 'booking_copilot_session_max_per_tenant_invalid'],
    [{ maxPerTenant: Number.NaN }, 'booking_copilot_session_max_per_tenant_invalid'],
  ] as const) {
    await assert.rejects(
      startBookingCopilotServer({ apiKey: API_KEY, runtime, plannerFactory, sessionRetention: retention }),
      new RegExp(code),
      `${JSON.stringify(retention)} is refused by name`,
    )
  }
  rmSync(root, { recursive: true, force: true })
}

console.log('AAAS PORT RETENTION: a closed port is collectable and gives its exit listener back, an unclosed port keeps it, and the session table is bounded')
