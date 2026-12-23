/**
 * One warm-up tree per replica, not one per port (AaaS, #674; docs/ops/aaas-capacity-baseline.md §2.3).
 *
 * The cold-boot warm-up tree exists because a freshly deployed host pays for the profile, the patch and the plugins
 * from a cold page cache inside the first user turn's soft-stall budget. It starts alongside the task tree of the port
 * that owns it, so what it buys is the page cache the *later* ports read from — which is why one per replica process
 * keeps the benefit while a second tree on every port doubles the cold-start CPU and the resident memory of a burst.
 * These checks prove the three modes, the replica's single attempt, what each mode asks the boot gate for, that the
 * two modes that existed before are exactly what they were, and that a port's own lifecycle is untouched.
 *
 *   W  the mode: what the environment variable selects, and what an explicit option overrides
 *   C  the claim: at most one warm-up per replica process, spent when a tree is started, given back when none was
 *   S  slots: how many trees each mode asks the gate for
 *   L  lifecycle: the scratch directory and the ticket of a port, whether or not it warms
 *
 * Everything is offline: real planner trees pointed at an address nothing listens on (no model call is made), an
 * isolated temporary directory for state and for the planner's own scratch directories, and nothing shared.
 *
 * Run: cd ts && npx tsx scripts/planner-boot-warmup-tests.ts
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  createDshEmbeddedBookingPlanner,
  createRealRunPort,
  replicaWarmupAttempted,
  resetReplicaWarmupAttempt,
  resolveBookingCopilotWarmupMode,
  type BookingCopilotWarmupMode,
  type DshEmbeddedBookingPlannerOptions,
  type DshPlannerRunPort,
} from '../src/booking-surface/dsh-planner.ts'
import { PlannerBootAdmissionRefused, PlannerBootGate, type BootLease } from '../src/tenant-seam/boot-admission.ts'

// Every managed port registers a process-exit hook.
process.setMaxListeners(100)
/** A runtime that never finishes its initialize handshake, so a tree stays up for as long as its port does. */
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

async function waitFor(condition: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for: ${label}`)
    await sleep(10)
  }
}

/** A gate that remembers how many trees each caller asked for, which is what the port decided before it queued. */
class RecordingGate extends PlannerBootGate {
  readonly requested: number[] = []

  override acquire(trees = 1, signal?: AbortSignal): Promise<BootLease> {
    this.requested.push(trees)
    return super.acquire(trees, signal)
  }
}

// ---- the real ports --------------------------------------------------------------------------

// The planner's own scratch directories live under the process's temporary directory; the suite gives it one of its
// own, so that "one scratch directory" is a count of this run's directories and not of the machine's.
const scratch = mkdtempSync(join(tmpdir(), 'gotry-boot-warmup-'))
const scratchTmp = join(scratch, 'tmp')
mkdirSync(scratchTmp, { recursive: true })
const previousTmpdir = process.env.TMPDIR
process.env.TMPDIR = scratchTmp
const previousWarmup = process.env.GOTRY_BOOKING_COPILOT_WARMUP

/** A route that needs no model call: the address nothing listens on, as the capacity probe uses. */
const PORT_ENV = {
  PATH: process.env.PATH,
  DEEPSEEK_API_KEY: 'unused-key',
  DEEPSEEK_BASE_URL: 'http://127.0.0.1:9/v1',
  DEEPSEEK_PROVIDER: 'gateway-chat',
  DEEPSEEK_MODEL: 'probe-model',
}

const ports: DshPlannerRunPort[] = []
const cleanups: Array<() => void | Promise<void>> = []

const freshStateRoot = (): string => mkdtempSync(join(scratch, 'state-'))

/** A port on a runtime that never comes up, so its trees stay exactly as they were started until the port closes. */
async function heldPort(extra: Partial<DshEmbeddedBookingPlannerOptions> = {}): Promise<DshPlannerRunPort> {
  const port = await createRealRunPort({ stateRoot: freshStateRoot(), env: PORT_ENV, dshBin: HANGING_RUNTIME, ...extra })
  ports.push(port)
  return port
}

/** Processes that are this process's own children right now, the `ps` that reads the table left out. */
function childCount(): number {
  const table = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
  const own = new RegExp(`^\\s*\\d+\\s+${process.pid}\\s+(.*)$`)
  let count = 0
  for (const line of table.split('\n')) {
    const command = own.exec(line)?.[1]?.trim().split(/\s+/)[0]
    if (command === undefined || command === 'ps' || command.endsWith('/ps')) continue
    count += 1
  }
  return count
}

/** The planner's own scratch directories, which exist from the moment a port is created until it is closed. */
function scratchDirs(): number {
  return readdirSync(scratchTmp).filter((name) => name.startsWith('gotry-booking-dsh-')).length
}

/** Lets a freshly created port finish spawning its workers, so a count of children is not read half-way. */
async function spawnSettled(): Promise<void> {
  let last = childCount()
  for (;;) {
    await sleep(150)
    const next = childCount()
    if (next === last) return
    last = next
  }
}

// ---- W: the mode -----------------------------------------------------------------------------

console.log('W  the mode')

await check('W1 the environment variable selects the mode: unset is once per replica, 0 is off, always is a tree per port, and every other value keeps a tree per port as before', () => {
  assert.equal(resolveBookingCopilotWarmupMode(undefined, {}), 'once', 'the production default')
  assert.equal(resolveBookingCopilotWarmupMode(undefined, { GOTRY_BOOKING_COPILOT_WARMUP: 'once' }), 'once')
  assert.equal(resolveBookingCopilotWarmupMode(undefined, { GOTRY_BOOKING_COPILOT_WARMUP: '0' }), 'off')
  assert.equal(resolveBookingCopilotWarmupMode(undefined, { GOTRY_BOOKING_COPILOT_WARMUP: 'always' }), 'always')
  // A deployment that set something else before this mode existed keeps what it had: one warm-up tree per port.
  for (const value of ['', '1', 'on', 'yes', 'true', 'OFF', 'once ', 'Always']) {
    assert.equal(resolveBookingCopilotWarmupMode(undefined, { GOTRY_BOOKING_COPILOT_WARMUP: value }), 'always', `GOTRY_BOOKING_COPILOT_WARMUP=${JSON.stringify(value)}`)
  }
})

await check('W2 an explicit option wins over the environment, and an option that is not one of the three modes is refused', () => {
  for (const mode of ['off', 'once', 'always'] as const) {
    assert.equal(resolveBookingCopilotWarmupMode(mode, { GOTRY_BOOKING_COPILOT_WARMUP: '0' }), mode, `${mode} over an environment that says off`)
    assert.equal(resolveBookingCopilotWarmupMode(mode, { GOTRY_BOOKING_COPILOT_WARMUP: 'always' }), mode, `${mode} over an environment that says always`)
    assert.equal(resolveBookingCopilotWarmupMode(mode, {}), mode)
  }
  for (const bad of ['', '0', '1', 'on', 'Off', 'per-port', null, 0, true]) {
    assert.throws(() => resolveBookingCopilotWarmupMode(bad as unknown as BookingCopilotWarmupMode), /booking_planner_warmup_mode_invalid/, `option ${JSON.stringify(bad)}`)
  }
})

// ---- C: the replica's single attempt ----------------------------------------------------------

console.log('C  the claim')

await check('C1 a replica warms once: the first port starts a warm-up tree beside its task tree, and every later port starts its task tree alone', async () => {
  resetReplicaWarmupAttempt()
  process.env.GOTRY_BOOKING_COPILOT_WARMUP = 'once'
  const gate = new RecordingGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
  const before = childCount()
  const first = await heldPort({ warmup: 'once', bootAdmission: gate })
  await spawnSettled()
  const afterFirst = childCount()
  const second = await heldPort({ warmup: 'once', bootAdmission: gate })
  await spawnSettled()
  const afterSecond = childCount()
  const third = await heldPort({ warmup: 'once', bootAdmission: gate })
  await spawnSettled()
  const afterThird = childCount()
  assert.deepEqual(gate.requested, [2, 1, 1], 'the first port asked for two trees, the ports after it for one each')
  assert.equal(afterFirst - before, 2, 'the first port really started two trees')
  assert.equal(afterSecond - afterFirst, 1, 'the second port really started one')
  assert.equal(afterThird - afterSecond, 1, 'and so did the third')
  assert.equal(replicaWarmupAttempted(), true)
  await Promise.all([first.close(), second.close(), third.close()])
})

await check('C2 the attempt is spent the moment a warm-up tree is started, and a warm-up that never came up is not retried by the next port', async () => {
  resetReplicaWarmupAttempt()
  const gate = new RecordingGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
  const first = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.equal(replicaWarmupAttempted(), true, 'starting the warm-up tree spent the replica\'s one attempt')
  // The warm-up tree never answers, and is killed with its port: nothing was warmed, and that is exactly the case a
  // retry would turn into two trees on every port again.
  await first.close()
  assert.equal(replicaWarmupAttempted(), true, 'an attempt whose tree never came up stays spent')
  const second = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.deepEqual(gate.requested, [2, 1], 'the next port does not retry it')
  await second.close()
})

await check('C3 a port that never got as far as starting a warm-up tree gives the attempt back: the replica still warms once', async () => {
  resetReplicaWarmupAttempt()
  const gate = new RecordingGate({ maxConcurrentBoots: 2, maxWaitMs: 80 })
  const holder = await gate.acquire(2)
  gate.requested.length = 0 // the holder's own lease is not a port's request
  const error = await rejection(heldPort({ warmup: 'once', bootAdmission: gate }))
  assert.ok(error instanceof PlannerBootAdmissionRefused, `expected a boot admission refusal, got ${String(error)}`)
  assert.equal(replicaWarmupAttempted(), false, 'a refused caller started nothing, so nothing was attempted')
  holder.release()
  const next = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.deepEqual(gate.requested, [2, 2], 'the next port still takes the replica\'s one warm-up attempt')
  assert.equal(replicaWarmupAttempted(), true)
  await next.close()

  // And a caller the gate could never admit two trees for: it is turned away before anything exists, and leaves the
  // attempt for the next port too.
  resetReplicaWarmupAttempt()
  const tooSmall = new RecordingGate({ maxConcurrentBoots: 1, maxWaitMs: 1_000 })
  const directories = scratchDirs()
  const impossible = await rejection(heldPort({ warmup: 'once', bootAdmission: tooSmall }))
  assert.ok(impossible instanceof RangeError, `expected a configuration error, got ${String(impossible)}`)
  assert.equal(scratchDirs(), directories, 'nothing was created for it')
  assert.equal(replicaWarmupAttempted(), false)
  assert.deepEqual(tooSmall.requested, [2])
})

await check('C4 the attempt is process state: a port that starts a warm-up tree spends it for every planner of the process, and the suite can put it back', async () => {
  resetReplicaWarmupAttempt()
  assert.equal(replicaWarmupAttempted(), false)
  const gate = new RecordingGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
  const warming = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.equal(replicaWarmupAttempted(), true)
  await warming.close()
  const later = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.deepEqual(gate.requested, [2, 1])
  await later.close()
  resetReplicaWarmupAttempt()
  assert.equal(replicaWarmupAttempted(), false, 'the seam a suite uses to run a case from a fresh replica')
  const afterReset = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.deepEqual(gate.requested, [2, 1, 2])
  await afterReset.close()
})

await check('C5 a port that warms under `always` never held the replica\'s attempt, so its failure cannot hand another port\'s claim back', async () => {
  resetReplicaWarmupAttempt()
  const gate = new RecordingGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
  const warming = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.equal(replicaWarmupAttempted(), true)
  // A gate with no room at all, so the `always` port below is turned away before it starts anything.
  const full = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 80 })
  const holder = await full.acquire(2)
  const error = await rejection(heldPort({ warmup: 'always', bootAdmission: full }))
  assert.ok(error instanceof PlannerBootAdmissionRefused, `expected a boot admission refusal, got ${String(error)}`)
  assert.equal(replicaWarmupAttempted(), true, 'the attempt of the port that is still warming is untouched')
  holder.release()
  const later = await heldPort({ warmup: 'once', bootAdmission: gate })
  assert.deepEqual(gate.requested, [2, 1], 'and the next port of the replica still does not warm twice')
  await Promise.all([warming.close(), later.close()])
})

// ---- S: slots, and the two modes that existed before ------------------------------------------

console.log('S  slots')

await check('S1 each mode asks the gate for the trees it is about to start, before it starts any of them: off one, once two then one, always two every time', async () => {
  const expected: Record<BookingCopilotWarmupMode, number[]> = { off: [1, 1, 1], once: [2, 1, 1], always: [2, 2, 2] }
  for (const [mode, wanted] of Object.entries(expected) as Array<[BookingCopilotWarmupMode, number[]]>) {
    resetReplicaWarmupAttempt()
    const gate = new RecordingGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
    const opened = []
    for (let index = 0; index < wanted.length; index += 1) opened.push(await heldPort({ warmup: mode, bootAdmission: gate }))
    assert.deepEqual(gate.requested, wanted, `${mode}: the trees each port asked for`)
    await Promise.all(opened.map((port) => port.close()))
  }
})

await check('S2 off and always are what they were: the environment variable alone selects them, off starts one tree per port and always starts two, whatever the replica\'s attempt says', async () => {
  resetReplicaWarmupAttempt()
  process.env.GOTRY_BOOKING_COPILOT_WARMUP = '0'
  const offGate = new RecordingGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
  const beforeOff = childCount()
  const offPorts = []
  for (let index = 0; index < 2; index += 1) offPorts.push(await heldPort({ bootAdmission: offGate }))
  await spawnSettled()
  assert.deepEqual(offGate.requested, [1, 1])
  assert.equal(childCount() - beforeOff, 2, 'two ports, one tree each')
  assert.equal(replicaWarmupAttempted(), false, 'off never touches the replica\'s attempt')
  await Promise.all(offPorts.map((port) => port.close()))

  // The attempt is spent and stays spent: `always` still warms every port, exactly as before this mode existed.
  resetReplicaWarmupAttempt()
  process.env.GOTRY_BOOKING_COPILOT_WARMUP = 'always'
  const alwaysGate = new RecordingGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
  const beforeAlways = childCount()
  const alwaysPorts = []
  for (let index = 0; index < 2; index += 1) alwaysPorts.push(await heldPort({ bootAdmission: alwaysGate }))
  await spawnSettled()
  assert.deepEqual(alwaysGate.requested, [2, 2])
  assert.equal(childCount() - beforeAlways, 4, 'two ports, two trees each')
  assert.equal(replicaWarmupAttempted(), false, 'always asks for nothing but its own per-port tree')
  await Promise.all(alwaysPorts.map((port) => port.close()))
  delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
})

await check('S3 the warm-up tree of the first port really comes up: its slot goes back on its own, while the task tree still holds its own', async () => {
  resetReplicaWarmupAttempt()
  const gate = new PlannerBootGate({ maxConcurrentBoots: 8, maxWaitMs: 30_000 })
  const port = await createRealRunPort({ stateRoot: freshStateRoot(), env: PORT_ENV, warmup: 'once', bootAdmission: gate })
  ports.push(port)
  assert.equal(gate.snapshot().booting, 2, 'the task tree and its warm-up tree hold one slot each')
  await waitFor(() => gate.snapshot().booting === 1, 20_000, 'the warm-up tree\'s slot to come back')
  assert.equal(replicaWarmupAttempted(), true)
  await port.close()
  assert.equal(gate.snapshot().booting, 0)
})

await check('S4 a planner says at startup that its gate could never admit a warm-up tree, unless the warm-up is off', async () => {
  const tooSmall = new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 1_000 })
  for (const mode of ['once', 'always'] as const) {
    await assert.rejects(createDshEmbeddedBookingPlanner({ stateRoot: freshStateRoot(), env: PORT_ENV, bootAdmission: tooSmall, warmup: mode }), /booking_planner_boot_admission_too_small/, mode)
  }
  // The environment alone says the same thing, and `0` alone says the opposite.
  process.env.GOTRY_BOOKING_COPILOT_WARMUP = 'always'
  await assert.rejects(createDshEmbeddedBookingPlanner({ stateRoot: freshStateRoot(), env: PORT_ENV, bootAdmission: tooSmall }), /booking_planner_boot_admission_too_small/)
  process.env.GOTRY_BOOKING_COPILOT_WARMUP = '0'
  const off = await createDshEmbeddedBookingPlanner({ stateRoot: freshStateRoot(), env: PORT_ENV, bootAdmission: tooSmall, warmup: 'off' })
  await off.close()
  delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
})

// ---- L: the port's own lifecycle ----------------------------------------------------------------

console.log('L  lifecycle')

await check('L1 a port owns one scratch directory and one ticket whether or not it warms, and both go with the port', async () => {
  resetReplicaWarmupAttempt()
  let issued = 0
  let revoked = 0
  const tickets = { issue: () => { issued += 1; return { token: 't', baseUrl: 'http://127.0.0.1:9/v1', expiresAtMs: Date.now() + 60_000, revoke: () => { revoked += 1 } } } }
  const directories = scratchDirs()
  const warming = await heldPort({ warmup: 'once', llmTickets: tickets })
  assert.equal(scratchDirs() - directories, 1, 'the warming port owns one scratch directory')
  const plain = await heldPort({ warmup: 'once', llmTickets: tickets })
  assert.equal(scratchDirs() - directories, 2, 'and so does the port after it')
  assert.deepEqual([issued, revoked], [2, 0], 'one ticket each, none revoked while the ports are open')
  await warming.close()
  assert.deepEqual([issued, revoked], [2, 1], 'the warming port\'s ticket went with it')
  await plain.close()
  assert.deepEqual([issued, revoked], [2, 2])
  assert.equal(scratchDirs(), directories, 'and both scratch directories are gone')
})

await check('L2 closing a port reaps its warm-up tree with its task tree, and nothing of either is left behind', async () => {
  resetReplicaWarmupAttempt()
  const before = childCount()
  const port = await heldPort({ warmup: 'once' })
  await spawnSettled()
  assert.equal(childCount() - before, 2)
  await port.close()
  await waitFor(() => childCount() <= before, 10_000, 'both trees to be gone')
  const after = childCount()
  await sleep(200)
  assert.equal(childCount(), after, 'and nothing was started afterwards')
})

await check('L3 a port that was refused by the gate, or abandoned while it waited, starts nothing at all: no tree, no scratch directory, no ticket', async () => {
  resetReplicaWarmupAttempt()
  // The gate is full of a lease that owns no port, so every caller below queues for the two trees it wants.
  const gate = new PlannerBootGate({ maxConcurrentBoots: 2, maxWaitMs: 80 })
  const holder = await gate.acquire(2)
  let issued = 0
  const tickets = { issue: () => { issued += 1; return { token: 't', baseUrl: 'http://127.0.0.1:9/v1', expiresAtMs: Date.now() + 60_000, revoke: () => undefined } } }
  const children = childCount()
  const directories = scratchDirs()
  const refused = await rejection(createRealRunPort({ stateRoot: freshStateRoot(), env: PORT_ENV, warmup: 'once', bootAdmission: gate, llmTickets: tickets }))
  assert.ok(refused instanceof PlannerBootAdmissionRefused, `expected a boot admission refusal, got ${String(refused)}`)
  assert.equal(refused.reason, 'wait_budget')
  assert.equal(childCount(), children, 'no tree')
  assert.equal(scratchDirs(), directories, 'no scratch directory')
  assert.equal(issued, 0, 'no ticket')
  assert.equal(replicaWarmupAttempted(), false, 'and the replica\'s attempt is still there')
  const controller = new AbortController()
  const waiting = createRealRunPort({ stateRoot: freshStateRoot(), env: PORT_ENV, warmup: 'once', bootAdmission: gate, llmTickets: tickets }, { signal: controller.signal })
  await waitFor(() => gate.snapshot().queued === 1, 5_000, 'the second caller to queue')
  controller.abort()
  const abandoned = await rejection(waiting)
  assert.ok(abandoned instanceof PlannerBootAdmissionRefused)
  assert.equal(abandoned.reason, 'caller_aborted')
  assert.equal(childCount(), children)
  assert.equal(scratchDirs(), directories)
  assert.equal(issued, 0)
  assert.equal(replicaWarmupAttempted(), false)
  holder.release()
})

// ---- cleanup ----------------------------------------------------------------------------------

for (const port of ports) {
  try { await port.close() } catch { /* best effort */ }
}
for (const cleanup of [...cleanups].reverse()) {
  try { await cleanup() } catch { /* best effort */ }
}
if (previousTmpdir === undefined) delete process.env.TMPDIR
else process.env.TMPDIR = previousTmpdir
if (previousWarmup === undefined) delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
else process.env.GOTRY_BOOKING_COPILOT_WARMUP = previousWarmup
rmSync(scratch, { recursive: true, force: true })
console.log(`planner-boot-warmup: ${passed} checks passed`)
process.exit(0)
