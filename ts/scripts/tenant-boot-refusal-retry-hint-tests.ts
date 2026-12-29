/**
 * The retry hint of a boot admission refusal reaches the HTTP caller (AaaS, #674; docs/rfc/aaas-rfc.md §4.8;
 * docs/ops/aaas-capacity-baseline.md §2.6).
 *
 * The gate has always turned a turn away with a typed refusal carrying `retryAfterMs`, but that number only ever
 * reached the planner's own metric and its stderr line: the error event an HTTP caller receives said nothing about
 * when to come back. The hint now travels with the planner's decision and becomes the single optional
 * `retryAfterSeconds` of that one error event — an additive field of the `booking.surface` line (ADR-23), so the
 * version is unchanged and every other error code's payload is the same bytes it was. These checks pin what a caller
 * may rely on:
 *
 *   C  contract: the schema artifact, the compatibility line, and what the validator accepts and refuses
 *   R  runtime: the decision's own `retryAfterMs` becomes the event's `retryAfterSeconds`, and nothing else changes
 *   H  the header path: a refusal raised before the stream starts is still a `Retry-After` header, untouched
 *   E  the real path: the real provider, planner, port and broker over real HTTP, against a runtime that never
 *      handshakes, so the first tenant's trees hold every boot slot while the second tenant is turned away
 *
 * Everything is offline: no model call, no cloud, no credential file, and nothing written to shared state. E starts
 * real processes against an address nothing listens on and a dsh CLI that never answers; state, planner scratch
 * directories and the temporary directory are this run's own, and nothing of those trees is left behind.
 *
 * Run: cd ts && npx tsx scripts/tenant-boot-refusal-retry-hint-tests.ts
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BOOKING_SURFACE_SCHEMA_SHA256, BOOKING_SURFACE_SCHEMA_VERSION, type BookingSurfaceEvent } from '../src/booking-surface/contracts.ts'
import { safeBookingErrorMessage } from '../src/booking-surface/error-codes.ts'
import type { BookingPlannerDecision } from '../src/booking-surface/runtime.ts'
import { createDshTenantPlannerProvider } from '../src/booking-surface/startup.ts'
import { validateBookingSurfaceEvent } from '../src/booking-surface/validation.ts'
import type { BootAdmissionEvent } from '../src/tenant-seam/boot-admission.ts'
import { startLlmCredentialBroker } from '../src/tenant-seam/llm-broker.ts'
import { ObservabilityHub } from '../src/tenant-state/observability.ts'
import { assertPrompt, HANG_GUARD_MS, UNHURRIED_PLANNER, until, within } from './busy-machine-helper.ts'
import {
  keyNamesOf, makeFleet, makePlanner, makeService, ROOMY, rowsOf, sseEvents, unhurriedPlannerLimits, userTurn, type Reply,
} from './tenant-seam-test-kit.ts'

// Every managed port registers a process-exit hook.
process.setMaxListeners(100)

const HANGING_RUNTIME = fileURLToPath(new URL('./fixtures/boot-hang-dsh.mjs', import.meta.url))
const SCHEMA_ARTIFACT = new URL('../../schemas/booking.surface.schema.json', import.meta.url)

// The planner's own scratch directories live under the process's temporary directory; this run gets one of its own.
const scratch = mkdtempSync(join(tmpdir(), 'gotry-boot-refusal-hint-'))
const scratchTmp = join(scratch, 'tmp')
mkdirSync(scratchTmp, { recursive: true })
const previousTmpdir = process.env.TMPDIR
process.env.TMPDIR = scratchTmp

let passed = 0
const only = process.env.GOTRY_TEST_ONLY
async function check(label: string, assertion: () => void | Promise<void>): Promise<void> {
  if (only && !label.startsWith(only)) return
  await assertion()
  passed += 1
  console.log(`  ok - ${label}`)
}

const cleanups: Array<() => void | Promise<void>> = []

type ErrorEvent = Extract<BookingSurfaceEvent, { kind: 'error' }> & Record<string, unknown>

/** The one error event of a streamed reply. */
function errorEventOf(reply: Reply): ErrorEvent {
  const error = sseEvents(reply.text).map((entry) => entry.data).find((event) => event.kind === 'error')
  assert.ok(error && error.kind === 'error', `expected an error event, got ${reply.text.slice(0, 400)}`)
  return error as ErrorEvent
}

/** Every process below this one, the process itself and the `ps` that read the table left out. */
function descendants(): Array<{ pid: number; command: string }> {
  const table = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
  const rows: Array<{ pid: number; ppid: number; command: string }> = []
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]!.trim() })
  }
  const below = new Set<number>([process.pid])
  for (let grew = true; grew;) {
    grew = false
    for (const row of rows) {
      if (row.pid !== process.pid && !below.has(row.pid) && below.has(row.ppid)) { below.add(row.pid); grew = true }
    }
  }
  const isPs = (command: string): boolean => {
    const program = command.split(/\s+/)[0] ?? ''
    return program === 'ps' || program.endsWith('/ps')
  }
  return rows
    .filter((row) => below.has(row.pid) && row.pid !== process.pid && !isPs(row.command))
    .map(({ pid, command }) => ({ pid, command }))
}

/** The trees of the runtime that never handshakes. A managed port starts a worker of its own, which starts the CLI: a grandchild. */
const hangingTrees = (): number => descendants().filter((row) => row.command.includes('boot-hang-dsh.mjs')).length

/** Every process a real planner port started: its managed worker, and the trees below it. */
const portTrees = (): Array<{ pid: number; command: string }> =>
  descendants().filter((row) => row.command.includes('boot-hang-dsh.mjs') || row.command.includes('dsh-worker'))

const refusal = (retryAfterMs?: unknown): BookingPlannerDecision => ({
  kind: 'error',
  error: { code: 'PLANNER_BOOT_ADMISSION_REFUSED', message: 'a planner sentence that never reaches the caller', retryable: true },
  ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
}) as BookingPlannerDecision

// ---- C: contract --------------------------------------------------------------------------------

console.log('C  contract')

await check('C1 the compatibility line is unchanged and the diagnostic hash is the artifact\'s own', () => {
  const bytes = readFileSync(SCHEMA_ARTIFACT)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), BOOKING_SURFACE_SCHEMA_SHA256)
  assert.equal(BOOKING_SURFACE_SCHEMA_VERSION, 'booking.surface', 'an optional field added to an existing line keeps the version')
  const schema = JSON.parse(bytes.toString('utf8')) as {
    $defs: { ErrorEvent: { allOf: Array<{ properties: { error: { additionalProperties: boolean; required: string[]; properties: Record<string, unknown> } } }> } }
  }
  const error = schema.$defs.ErrorEvent.allOf[1]!.properties.error
  assert.equal(error.additionalProperties, false, 'the error payload is still a closed set')
  assert.deepEqual([...error.required].sort(), ['code', 'message', 'retryable'], 'the hint is optional: the required set is what it was')
  assert.deepEqual(Object.keys(error.properties).sort(), ['code', 'message', 'retryAfterSeconds', 'retryable'])
  assert.deepEqual(error.properties.retryAfterSeconds, { type: 'integer', minimum: 1 })
})

await check('C2 the validator takes the optional hint on the refusal code and refuses everything else it does not know', () => {
  const base = {
    schemaVersion: 'booking.surface', eventId: 'e-1', taskId: 'task-1', contextRef: 'ctx-1', sequence: 1, emittedAt: '2026-12-23T12:00:00.000Z',
    kind: 'error', error: { code: 'PLANNER_BOOT_ADMISSION_REFUSED', message: 'x', retryable: false },
  }
  const accept = (value: unknown): void => assert.equal(validateBookingSurfaceEvent(value).ok, true, JSON.stringify(value))
  const refuse = (value: unknown): void => assert.equal(validateBookingSurfaceEvent(value).ok, false, JSON.stringify(value))
  accept(base)
  accept({ ...base, error: { ...base.error, retryAfterSeconds: 1 } })
  accept({ ...base, error: { ...base.error, retryAfterSeconds: 8 } })
  // A hint that is not a whole number of seconds at least one long is not a hint.
  for (const retryAfterSeconds of [0, -1, 1.5, '1', null, true, Number.NaN]) refuse({ ...base, error: { ...base.error, retryAfterSeconds } })
  // Unknown fields are refused exactly as before, at both levels of the event.
  refuse({ ...base, error: { ...base.error, surprise: true } })
  refuse({ ...base, surprise: true })
  refuse({ ...base, error: { ...base.error, retryAfterMs: 250 } })
  // And the hint belongs to the one code that can say when to come back.
  refuse({ ...base, error: { code: 'PLANNER_FAILED', message: 'x', retryable: false, retryAfterSeconds: 1 } })
  refuse({ ...base, error: { code: 'PLANNER_PROVIDER_RATE_LIMITED', message: 'x', retryable: true, retryAfterSeconds: 30 } })
})

// ---- R: runtime ---------------------------------------------------------------------------------

console.log('R  runtime')

const planner = makePlanner()
const fleet = makeFleet(join(scratch, 'runtime'), cleanups)
const service = await makeService(fleet, 'runtime', cleanups, { planner })
let turnOrdinal = 0

/** One turn of a fresh task answered by `decision`, over real HTTP. */
async function answeredBy(decision: BookingPlannerDecision, taskId = `task-r${++turnOrdinal}`): Promise<Reply> {
  planner.script = () => [decision]
  return service.post(userTurn(taskId, `ctx-${taskId}`, 'find hotels as alice'), 'cred-acme-alice')
}

await check('R1 the refusal event carries the decision\'s own hint, in whole seconds rounded up and never zero', async () => {
  const cases: Array<[number, number]> = [[1, 1], [250, 1], [999, 1], [1_000, 1], [1_001, 2], [2_500, 3], [8_000, 8], [60_000, 60]]
  for (const [retryAfterMs, seconds] of cases) {
    const reply = await answeredBy(refusal(retryAfterMs))
    assert.equal(reply.status, 200)
    const event = errorEventOf(reply)
    assert.equal(event.error.code, 'PLANNER_BOOT_ADMISSION_REFUSED')
    assert.equal(event.error.message, safeBookingErrorMessage('PLANNER_BOOT_ADMISSION_REFUSED'), 'the caller reads the closed vocabulary, not the planner\'s sentence')
    assert.equal(event.error.retryAfterSeconds, seconds, `${retryAfterMs} ms is ${seconds} s`)
    assert.deepEqual(Object.keys(event.error), ['code', 'message', 'retryable', 'retryAfterSeconds'])
    assert.equal(keyNamesOf(event).has('retryAfterMs'), false, 'the internal fact never reaches the wire')
    assert.equal(reply.headers['retry-after'], undefined, 'the stream has already started: the hint travels in the event, not in a header')
  }
})

await check('R2 every other error code\'s event is the same bytes it was, with or without a hint on the decision', async () => {
  const codes = ['PLANNER_PROVIDER_TIMEOUT', 'PLANNER_BOOT_TIMEOUT', 'PLANNER_FAILED', 'PLANNER_NO_DECISION', 'PLANNER_PROVIDER_RATE_LIMITED', 'TASK_NOT_FOUND'] as const
  for (const code of codes) {
    for (const decision of [
      { kind: 'error', error: { code, message: 'a planner sentence that never reaches the caller', retryable: true } },
      { kind: 'error', error: { code, message: 'x', retryable: true }, retryAfterMs: 2_500 },
    ] as BookingPlannerDecision[]) {
      const event = errorEventOf(await answeredBy(decision))
      assert.equal(JSON.stringify(event.error), JSON.stringify({ code, message: safeBookingErrorMessage(code), retryable: false }), code)
      assert.deepEqual(Object.keys(event.error), ['code', 'message', 'retryable'])
      assert.equal(keyNamesOf(event).has('retryAfterSeconds'), false)
    }
  }
  // One payload pinned literally, so that a change to the closed vocabulary is a change this lane made.
  const timeout = errorEventOf(await answeredBy({ kind: 'error', error: { code: 'PLANNER_BOOT_TIMEOUT', message: 'x', retryable: true } }))
  assert.equal(JSON.stringify(timeout.error), '{"code":"PLANNER_BOOT_TIMEOUT","message":"The planner runtime did not finish starting within its local boot budget.","retryable":false}')
})

await check('R3 a hint that is not a positive whole number of milliseconds is dropped: the event stays what it was', async () => {
  for (const hint of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1000', null]) {
    const event = errorEventOf(await answeredBy(refusal(hint)))
    assert.equal(event.error.code, 'PLANNER_BOOT_ADMISSION_REFUSED', String(hint))
    assert.deepEqual(Object.keys(event.error), ['code', 'message', 'retryable'], `hint ${String(hint)}`)
  }
})

await check('R4 a hint the planner wrote into the error itself is not the typed refusal and never reaches the wire', async () => {
  const authored = { kind: 'error', error: { code: 'PLANNER_BOOT_ADMISSION_REFUSED', message: 'x', retryable: true, retryAfterSeconds: 99 } } as BookingPlannerDecision
  assert.deepEqual(Object.keys(errorEventOf(await answeredBy(authored)).error), ['code', 'message', 'retryable'])
  const derived = { ...authored, retryAfterMs: 4_000 } as BookingPlannerDecision
  assert.equal(errorEventOf(await answeredBy(derived)).error.retryAfterSeconds, 4, 'the typed refusal decides, not the field the planner wrote')
})

await check('R5 a decision whose error carries a field the contract does not know is still refused, and the caller is told so in the closed vocabulary', async () => {
  const rogue = { kind: 'error', error: { code: 'PLANNER_FAILED', message: 'x', retryable: false, surprise: true } } as unknown as BookingPlannerDecision
  const reply = await answeredBy(rogue)
  assert.equal(reply.status, 200)
  const event = errorEventOf(reply)
  assert.equal(event.error.code, 'INVALID_EVENT')
  assert.deepEqual(Object.keys(event.error), ['code', 'message', 'retryable'])
  assert.equal(keyNamesOf(event).has('surprise'), false)
})

await check('R6 the durable batch replays byte for byte, hint included, and adds no row', async () => {
  planner.script = () => [refusal(1_500)]
  const turn = userTurn('task-r-replay', 'ctx-task-r-replay', 'find hotels as alice')
  const first = await service.post(turn, 'cred-acme-alice')
  const rows = rowsOf(service, 'cred-acme-alice')!.length
  const second = await service.post(turn, 'cred-acme-alice')
  assert.equal(errorEventOf(first).error.retryAfterSeconds, 2)
  assert.equal(second.text, first.text, 'the replay is the batch that was recorded')
  assert.equal(rowsOf(service, 'cred-acme-alice')!.length, rows, 'and it wrote nothing new')
})

// ---- H: the header path -------------------------------------------------------------------------

console.log('H  the header path')

await check('H1 a refusal raised before the stream starts is still a 429 with its Retry-After header and its own body', async () => {
  const headerFleet = makeFleet(join(scratch, 'header'), cleanups)
  const headerPlanner = makePlanner()
  const held = headerPlanner.hold(/hold/)
  const policy = { ...ROOMY, tenant: { ...ROOMY.tenant, concurrentTurns: 1 } }
  const headerService = await makeService(headerFleet, 'header', cleanups, { policy, planner: headerPlanner })
  const first = headerService.post(userTurn('task-h1', 'ctx-h1', 'find hotels as alice hold'), 'cred-acme-alice')
  await held.entered
  // The same tenant asks again while its own first turn is still open: that is the tenant's concurrency cap, not the gate's.
  const second = await headerService.post(userTurn('task-h1-b', 'ctx-h1-b', 'find hotels as alice again'), 'cred-acme-alice')
  assert.equal(second.status, 429)
  assert.deepEqual(JSON.parse(second.text), { error: { code: 'quota_exceeded', scope: 'tenant', dimension: 'concurrent_turns', retryAfterSeconds: 1 } })
  assert.equal(second.headers['retry-after'], '1')
  headerPlanner.releaseAll()
  const answered = await first
  assert.equal(answered.status, 200)
  assert.equal(sseEvents(answered.text).some((entry) => entry.data.kind === 'error'), false, 'the turn that held the permit is served as any other')
  await headerService.close()
})

// ---- E: the real path ---------------------------------------------------------------------------

console.log('E  the real path')

const MAX_WAIT_MS = 250

await check('E1 real provider, planner, port and broker: the second tenant is turned away over HTTP and its error event carries the gate\'s own hint', async () => {
  const broker = await startLlmCredentialBroker({ upstreamBaseUrl: 'http://127.0.0.1:9/v1', upstreamApiKey: 'unused-key' })
  cleanups.push(() => broker.close())
  const hub = new ObservabilityHub()
  const refusals: BootAdmissionEvent[] = []
  hub.subscribe((record) => { if (record.kind === 'boot_admission' && record.event.outcome === 'refused') refusals.push(record.event) })
  // Nothing here constructs a gate, a planner or a port: the composition root builds one gate for the replica from the
  // environment, and the real dsh runtime is a CLI that never answers, so the first tenant's trees hold every slot.
  const provider = createDshTenantPlannerProvider(
    {
      llmTickets: broker,
      dshBin: HANGING_RUNTIME,
      warmup: 'once',
      env: { PATH: process.env.PATH, DEEPSEEK_PROVIDER: 'gateway-chat', DEEPSEEK_MODEL: 'probe-model' },
      // They hold them until this check closes the planners, not until some budget of theirs is over.
      ...UNHURRIED_PLANNER,
      resourceLimits: unhurriedPlannerLimits(),
    },
    undefined,
    {
      env: {
        GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '2',
        GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: String(MAX_WAIT_MS),
      },
      hub,
    },
  )
  const realFleet = makeFleet(join(scratch, 'real'), cleanups)
  const realService = await makeService(realFleet, 'real', cleanups, { provider })
  const holder = realService.post(userTurn('task-e1-holder', 'ctx-e1-holder', 'find hotels as alice'), 'cred-acme-alice').then((reply) => reply, () => undefined)
  await until(() => provider.snapshot!()?.booting === 2, 'the first tenant\'s two trees to hold every boot slot', 15_000)
  await until(() => hangingTrees() === 2, 'two real trees to be starting', 15_000)
  assert.equal(hangingTrees(), 2, 'two real trees are starting and neither will ever finish its handshake')

  const refused = await realService.post(userTurn('task-e1', 'ctx-e1', 'find hotels as bob'), 'cred-acme-bob')
  assert.equal(refused.status, 200)
  const event = errorEventOf(refused)
  assert.equal(event.error.code, 'PLANNER_BOOT_ADMISSION_REFUSED')
  assert.equal(refusals.length, 1, 'the gate turned away exactly this turn')
  const gateHintMs = refusals[0]!.retryAfterMs
  assert.equal(gateHintMs, MAX_WAIT_MS, 'no slot has been released yet, so the hint is the whole wait this caller would have been given')
  assert.equal(event.error.retryAfterSeconds, Math.max(1, Math.ceil(gateHintMs! / 1_000)), 'the event carries the gate\'s own number, converted once')
  assert.equal(event.error.retryAfterSeconds, 1)
  assert.equal(event.error.message, safeBookingErrorMessage('PLANNER_BOOT_ADMISSION_REFUSED'))
  // The runtime's policy for every error event is unchanged: it closes the task, so it never claims a same-task retry.
  assert.equal(event.error.retryable, false)
  assert.deepEqual(Object.keys(event.error), ['code', 'message', 'retryable', 'retryAfterSeconds'])
  assert.equal(keyNamesOf(event).has('retryAfterMs'), false)
  assert.equal(refused.headers['retry-after'], undefined, 'the answer is a stream, so the hint is in the event')
  assert.equal(provider.snapshot!()!.refused, 1)
  assert.equal(realService.quotas.snapshot().globalActiveTurns, 1, 'the refused turn\'s permit is gone with its response; the holder still holds its own')

  // A closing service waits for its turns first, and the holder's would go on until its own limit. So the planners go first.
  await within(provider.close(), 'closing the planners')
  await within(holder, 'the end of the turn that held the slots')
  await within(realService.close(), 'closing the service')
  const closed = Date.now()
  while (portTrees().length > 0) {
    if (Date.now() - closed >= HANG_GUARD_MS) throw new Error(`timed out waiting for this check's trees to be gone: still running ${JSON.stringify(portTrees())}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await assertPrompt(Date.now() - closed, 15_000, 'the trees of this check to be gone')
  assert.equal(hangingTrees(), 0, 'no tree of the runtime that never answered is left running')
  assert.deepEqual(portTrees(), [], 'and no managed worker of a real port either')
})

// ---- cleanup ------------------------------------------------------------------------------------

for (const cleanup of [...cleanups].reverse()) {
  try { await cleanup() } catch { /* best effort */ }
}
if (previousTmpdir === undefined) delete process.env.TMPDIR
else process.env.TMPDIR = previousTmpdir
rmSync(scratch, { recursive: true, force: true })
assert.equal(hangingTrees(), 0, 'the suite leaves no planner tree behind')
assert.deepEqual(portTrees(), [], 'and no managed worker')
console.log(`tenant-boot-refusal-retry-hint: ${passed} checks passed`)
process.exit(0)
