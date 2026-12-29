import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { HANG_GUARD_MS, untilFile, within } from './busy-machine-helper.ts'
import { ensureLedger } from '../src/state-ledger.ts'
import { BookingCopilotTaskRuntime as StrictBookingCopilotTaskRuntime } from '../src/booking-surface/runtime.ts'
import type { BookingIntentProjection } from '../src/booking-surface/booking-intent.ts'
import { validateBookingSurface } from '../src/booking-surface/validation.ts'
import type { ActionReceipt, BookingReadAction, BookingWorkspaceSnapshot, UserTurn } from '../src/booking-surface/contracts.ts'

const childIndex = process.argv.indexOf('--child')
const child = childIndex >= 0
const root = child ? process.argv[childIndex + 1] : undefined
const actionId = child ? process.argv[childIndex + 2] : undefined
const variant = child ? process.argv[childIndex + 3] : undefined
const leader = child ? process.argv[childIndex + 4] : undefined

const workspace: BookingWorkspaceSnapshot = {
  schemaVersion: 'booking.surface', contextRef: 'ctx-concurrency-opaque', surface: 'tenant', revision: 0,
  locale: 'en-US', currency: 'AED', searchDraft: {}, results: { status: 'idle' }, visibleHotels: [],
  loadedOffers: [], shortlistedOfferRefs: [], capabilities: { surface: 'tenant', allowedActions: ['search.run'] },
}
const action: BookingReadAction = {
  schemaVersion: 'booking.surface', kind: 'search.run', actionId: 'action-concurrency-opaque', contextRef: workspace.contextRef,
  expectedRevision: 0, reason: 'opaque reason', factRefs: ['fact-opaque'], input: {},
}
const searchResultsIntent = { schemaVersion: 'booking.intent.v1', target: 'search.results' } as const satisfies BookingIntentProjection
function receipt(which: string): ActionReceipt {
  const value: ActionReceipt = {
    schemaVersion: 'booking.surface', kind: 'action.receipt', actionId: action.actionId, contextRef: workspace.contextRef,
    status: 'applied' as const, revision: 1, observation: { kind: 'search.state' as const, searchSessionRef: `session-${which === 'same-a' || which === 'same-b' ? 'same' : which}`, resultCount: 1 },
    resultContract: { outcome: 'complete' as const, hardCriteriaMet: true, factRefs: [`fact-${which === 'same-a' || which === 'same-b' ? 'same' : which}`], gapCodes: [] as ActionReceipt['resultContract']['gapCodes'], blockers: [], relaxationsApplied: [] }, undoToken: `undo-${which === 'same-a' || which === 'same-b' ? 'same' : which}`,
  }
  if (which === 'same-b') return { undoToken: value.undoToken, resultContract: value.resultContract, observation: value.observation, revision: value.revision, status: value.status, contextRef: value.contextRef, actionId: value.actionId, kind: value.kind, schemaVersion: value.schemaVersion }
  return value
}
function continuation(r: ActionReceipt, taskId = 'task-concurrency-opaque') {
  return { schemaVersion: 'booking.surface' as const, kind: 'action.receipt.continuation' as const, taskId, workspace: { ...workspace, revision: 1 }, receipt: r }
}

if (process.argv.includes('--replay')) {
  const replayRoot = process.argv[process.argv.indexOf('--replay') + 1]!
  const replayVariant = process.argv[process.argv.indexOf('--replay') + 2]!
  const replayLedger = ensureLedger(replayRoot)
  try { new StrictBookingCopilotTaskRuntime(replayLedger).continueWithReceipt(continuation(receipt(replayVariant))); console.log(JSON.stringify({ result: 'success' })) }
  catch (error) { console.log(JSON.stringify({ result: 'error', error: error instanceof Error ? error.message : String(error) })) }
  replayLedger.close(); process.exit(0)
}

if (child) {
  const ledger = ensureLedger(root!)
  const r = new StrictBookingCopilotTaskRuntime(ledger)
  const hold = (marker: string): void => { const deadline = Date.now() + HANG_GUARD_MS; while (!existsSync(join(root!, marker))) { if (Date.now() > deadline) throw new Error(`no_marker:${marker}`); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10) } }
  writeFileSync(join(root!, `started-${variant}`), 'started')
  // The second worker comes once the first one is inside its transaction.
  hold(leader ? `ready-${leader}` : 'start')
  const originalResume = r.resumeTask.bind(r)
  let firstPendingRead = true
  r.resumeTask = (taskId: string) => {
    const state = originalResume(taskId)
    if (firstPendingRead && state?.pendingAction) {
      firstPendingRead = false
      writeFileSync(join(root!, `ready-${variant}`), 'ready')
      hold('release')
    }
    return state
  }
  if (leader) writeFileSync(join(root!, `trying-${variant}`), 'trying')
  try { r.continueWithReceipt(continuation(receipt(variant!))); console.log(JSON.stringify({ result: 'success', variant })) }
  catch (error) { console.log(JSON.stringify({ result: 'error', variant, error: error instanceof Error ? error.message : String(error) })) }
  ledger.close()
  process.exit(0)
}

type WorkerResult = { result: string; variant?: string; error?: string }
/**
 * Two workers answer the same action: `first` is inside its transaction when `second` tries to enter one.
 * Not through the `tsx` command: a kill would end that one only, and leave the worker it has started.
 */
async function runPair(stateRoot: string, first: string, second: string): Promise<WorkerResult[]> {
  const script = fileURLToPath(import.meta.url)
  const args = [...process.execArgv, script, '--child', stateRoot, action.actionId]
  const children = [[first], [second, first]].map((who) => spawn(process.execPath, [...args, ...who], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }))
  const outputs = children.map(() => '')
  children.forEach((p, i) => { p.stdout.on('data', (b) => { outputs[i] += b.toString() }); p.stderr.on('data', (b) => { outputs[i] += b.toString() }); p.on('error', (e) => { outputs[i] += `spawn_error:${e.message}` }) })
  const ended = Promise.all(children.map((p) => new Promise<void>((resolve, reject) => { p.on('close', (code) => { code === 0 ? resolve() : reject(new Error(`child_exit_${code}:${outputs.join('|')}`)) }) })))
  const marker = (name: string) => Promise.race([untilFile(join(stateRoot, name), `the worker marker ${name}`, 10_000), ended.then(() => { throw new Error(`children_ended_without:${name}:${outputs.join('|')}`) })])
  try {
    await Promise.all([marker(`started-${first}`), marker(`started-${second}`)])
    writeFileSync(join(stateRoot, 'start'), 'go')
    await marker(`ready-${first}`); await marker(`trying-${second}`)
    await sleep(150)
    assert.equal(existsSync(join(stateRoot, `ready-${second}`)), false, 'only one serialized pending read may pass the barrier')
    writeFileSync(join(stateRoot, 'release'), 'go')
    await within(ended, 'both workers to end', 10_000)
  } finally { children.forEach((p) => { if (p.exitCode === null) p.kill('SIGKILL') }) }
  assert.equal(existsSync(join(stateRoot, `ready-${second}`)), false, 'the second worker never finds the action still pending')
  return outputs.map((out) => JSON.parse(out.trim().split('\n').at(-1)!))
}

const stateRoot = root ?? mkdtempSync(join(tmpdir(), 'gotry-receipt-concurrency-'))
if (!child) {
  mkdirSync(stateRoot, { recursive: true })
  const ledger = ensureLedger(stateRoot)
  const r = new StrictBookingCopilotTaskRuntime(ledger)
  const turn: UserTurn = { schemaVersion: 'booking.surface', kind: 'user.turn', taskId: 'task-concurrency-opaque', turnId: 'receipt-anchor-turn', workspace, request: { text: 'unique-pii-marker raw-prompt-marker' } }
  const sensitiveAction = { ...action, reason: 'unique-pii-marker raw-prompt-marker', input: {} }
  r.startTask(turn); r.issueOperation(turn.taskId!, sensitiveAction, searchResultsIntent)
  assert.throws(() => r.continueWithReceipt(continuation({ ...receipt('a'), undoToken: 'malicious@example.invalid' })), /invalid_receipt_continuation/)
  assert.throws(() => r.continueWithReceipt(continuation({ ...receipt('a'), observation: { kind: 'gap' as const, code: 'raw-prompt-marker user prose' as never, factRefs: ['numeric-123'] } })), /invalid_receipt_continuation/)
  assert.equal(validateBookingSurface({ ...receipt('a'), status: 'no_match', observation: { kind: 'gap' as const, code: 'no_hotels_matched' as const, factRefs: ['123'] } }).ok, true)
  const differing = await runPair(stateRoot, 'a', 'b')
  assert.equal(differing.filter((x) => x.result === 'success').length, 1)
  assert.equal(differing.filter((x) => x.error === 'receipt_conflict').length, 1)
  const after = ledger
  assert.equal((after.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'booking.copilot.receipt.observed'").get() as { n: number }).n, 1)
  const persisted = after.db.prepare("SELECT payload FROM events WHERE kind LIKE 'booking.copilot.%'").all() as Array<{ payload: string }>
  assert.ok(!persisted.some((row) => /unique-pii-marker|raw-prompt-marker/i.test(row.payload)))
  const winner = differing.find((x) => x.result === 'success')
  assert.ok(winner?.variant)
  assert.deepEqual(new StrictBookingCopilotTaskRuntime(after).resumeTask(turn.taskId!)?.lastReceipt, receipt(winner.variant))
  after.close()
  rmSync(stateRoot, { recursive: true, force: true })
  const equalRoot = mkdtempSync(join(tmpdir(), 'gotry-receipt-equal-'))
  const equalLedger = ensureLedger(equalRoot)
  const equalRuntime = new StrictBookingCopilotTaskRuntime(equalLedger)
  equalRuntime.startTask(turn); equalRuntime.issueOperation('task-concurrency-opaque', action, searchResultsIntent)
  const equal = await runPair(equalRoot, 'same-a', 'same-b')
  assert.equal(equal.filter((x) => x.result === 'success').length, 2)
  const equalCheck = equalLedger
  assert.equal((equalCheck.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'booking.copilot.receipt.observed'").get() as { n: number }).n, 1)
  const equalPayloads = equalCheck.db.prepare("SELECT payload FROM events WHERE kind LIKE 'booking.copilot.%'").all() as Array<{ payload: string }>
  assert.ok(!equalPayloads.some((row) => /sensitive|Authorization|Bearer|raw prompt|secret/i.test(row.payload)))
  const tampered = equalCheck.db.prepare("SELECT seq, payload FROM events WHERE kind = 'booking.copilot.receipt.observed' LIMIT 1").get() as { seq: number; payload: string }
  equalCheck.db.prepare('UPDATE events SET payload = ? WHERE seq = ?').run(tampered.payload.replace(/"receiptDigest":"[a-f0-9]+"/, '"receiptDigest":"0000000000000000000000000000000000000000000000000000000000000000"'), tampered.seq)
  assert.throws(() => new StrictBookingCopilotTaskRuntime(equalCheck).resumeTask('task-concurrency-opaque'), /ledger_corrupt/)
  equalCheck.close()
  rmSync(equalRoot, { recursive: true, force: true })
  for (let round = 0; round < 20; round++) {
    const loopRoot = mkdtempSync(join(tmpdir(), 'gotry-receipt-round-'))
    const loopLedger = ensureLedger(loopRoot)
    const loopRuntime = new StrictBookingCopilotTaskRuntime(loopLedger)
    loopRuntime.startTask(turn); loopRuntime.issueOperation('task-concurrency-opaque', action, searchResultsIntent)
    const result = await (round % 2 === 0 ? runPair(loopRoot, 'a', 'b') : runPair(loopRoot, 'b', 'a'))
    assert.equal(result.filter((x) => x.result === 'success').length, 1)
    assert.equal(result.filter((x) => x.error === 'receipt_conflict').length, 1)
    loopLedger.close(); rmSync(loopRoot, { recursive: true, force: true })
  }
  const replayRoot = mkdtempSync(join(tmpdir(), 'gotry-receipt-replay-'))
  const replayLedger = ensureLedger(replayRoot)
  const replayRuntime = new StrictBookingCopilotTaskRuntime(replayLedger)
  replayRuntime.startTask(turn); replayRuntime.issueOperation('task-concurrency-opaque', action, searchResultsIntent); replayRuntime.continueWithReceipt(continuation(receipt('same')))
  const nextAction = { ...action, actionId: 'action-next-opaque', expectedRevision: 1 }
  replayRuntime.issueOperation('task-concurrency-opaque', nextAction, searchResultsIntent)
  const beforeReplay = replayLedger.countEvents()
  const tsxBin = process.env.PATH?.split(':').map((dir) => join(dir, 'tsx')).find(existsSync)
  assert.ok(tsxBin)
  for (const replayVariant of ['same', 'conflict']) {
    const replayChild = spawn(tsxBin!, [fileURLToPath(import.meta.url), '--replay', replayRoot, replayVariant], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] })
    let replayOutput = ''; replayChild.stdout.on('data', (b) => { replayOutput += b.toString() }); replayChild.stderr.on('data', (b) => { replayOutput += b.toString() })
    const closed = new Promise<number | null>((resolve) => { replayChild.on('close', resolve) })
    try { assert.equal(await within(closed, `the replay of ${replayVariant} to end`, 10_000), 0, `replay_exit:${replayOutput}`) } finally { if (replayChild.exitCode === null) replayChild.kill('SIGKILL') }
    const replayResult = JSON.parse(replayOutput.trim().split('\n').at(-1)!) as { result: string; error?: string }
    assert.equal(replayResult.result, replayVariant === 'same' ? 'success' : 'error')
    if (replayVariant === 'conflict') assert.equal(replayResult.error, 'receipt_conflict')
  }
  const replayCheck = replayLedger
  assert.equal(replayCheck.countEvents(), beforeReplay)
  assert.equal(new StrictBookingCopilotTaskRuntime(replayCheck).resumeTask('task-concurrency-opaque')?.pendingAction?.actionId, nextAction.actionId)
  replayCheck.close(); rmSync(replayRoot, { recursive: true, force: true })
  const reuseRoot = mkdtempSync(join(tmpdir(), 'gotry-receipt-reuse-'))
  const reuseLedger = ensureLedger(reuseRoot); const reuseRuntime = new StrictBookingCopilotTaskRuntime(reuseLedger)
  reuseRuntime.startTask(turn); reuseRuntime.issueOperation('task-concurrency-opaque', action, searchResultsIntent); reuseRuntime.continueWithReceipt(continuation(receipt('same')))
  const actionB = { ...action, actionId: 'action-b-opaque', expectedRevision: 1 }
  reuseRuntime.issueOperation('task-concurrency-opaque', actionB, searchResultsIntent); reuseRuntime.continueWithReceipt(continuation({ ...receipt('same'), actionId: actionB.actionId }))
  const reuseEvents = reuseLedger.countEvents(); const reuseState = reuseRuntime.resumeTask('task-concurrency-opaque')
  assert.throws(() => reuseRuntime.issueOperation('task-concurrency-opaque', action, searchResultsIntent), /stale_revision|ledger_write_failed:action|action_already_receipted/)
  assert.equal(reuseLedger.countEvents(), reuseEvents); assert.deepEqual(reuseRuntime.resumeTask('task-concurrency-opaque'), reuseState)
  reuseLedger.close(); rmSync(reuseRoot, { recursive: true, force: true })
  console.log('BOOKING COPILOT RECEIPT LEDGER CONCURRENCY PROOF: winner/conflict/atomic persistence OK')
}
