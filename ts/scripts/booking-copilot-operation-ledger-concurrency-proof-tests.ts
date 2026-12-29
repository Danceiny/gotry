import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { HANG_GUARD_MS, untilFile, within } from './busy-machine-helper.ts'
import { ensureLedger } from '../src/state-ledger.ts'
import { BookingCopilotTaskRuntime as StrictBookingCopilotTaskRuntime } from '../src/booking-surface/runtime.ts'
import type { BookingIntentProjection } from '../src/booking-surface/booking-intent.ts'
import type { BookingReadAction, BookingWorkspaceSnapshot, UserTurn } from '../src/booking-surface/contracts.ts'

const taskId = 'task-operation-atomicity'
const workspace: BookingWorkspaceSnapshot = {
  schemaVersion: 'booking.surface', contextRef: 'ctx-operation-atomicity', surface: 'tenant', revision: 0,
  locale: 'en-US', currency: 'AED', searchDraft: {}, results: { status: 'idle' }, visibleHotels: [], loadedOffers: [], shortlistedOfferRefs: [],
  capabilities: { surface: 'tenant', allowedActions: ['search.patch', 'search.run'] },
}
const base: BookingReadAction = { schemaVersion: 'booking.surface', kind: 'search.patch', actionId: 'action-operation-atomicity', contextRef: workspace.contextRef, expectedRevision: 0, reason: 'raw-reason-marker', factRefs: ['fact:opaque'], input: { patch: { destination: { query: 'typed-input-marker' } } } }
const searchResultsIntent = { schemaVersion: 'booking.intent.v1', target: 'search.results' } as const satisfies BookingIntentProjection
const child = process.argv.indexOf('--child') >= 0
const replayMode = process.argv.indexOf('--replay') >= 0
const root = child ? process.argv[process.argv.indexOf('--child') + 1]! : ''
const variant = child ? process.argv[process.argv.indexOf('--child') + 2]! : ''
const leader = child ? process.argv[process.argv.indexOf('--child') + 3] : undefined

if (replayMode) {
  const replayRoot = process.argv[process.argv.indexOf('--replay') + 1]!; const replayVariant = process.argv[process.argv.indexOf('--replay') + 2] ?? 'base'; const replayLedger = ensureLedger(replayRoot)
  const replayAction = replayVariant === 'conflict' ? action('conflict') : replayVariant === 'different' ? action('different') : base
  try { console.log(JSON.stringify({ result: 'success', event: new StrictBookingCopilotTaskRuntime(replayLedger).issueOperation(taskId, replayAction, searchResultsIntent) })) }
  catch (error) { console.log(JSON.stringify({ result: 'error', error: error instanceof Error ? error.message : String(error) })) }
  replayLedger.close(); process.exit(0)
}

function action(which: string): BookingReadAction {
  return {
    ...base,
    kind: which === 'kind' ? 'search.run' : base.kind,
    reason: which === 'conflict' ? 'different reason' : base.reason,
    contextRef: which === 'context' ? 'ctx-other' : base.contextRef,
    expectedRevision: which === 'revision' ? 1 : base.expectedRevision,
    factRefs: which === 'fact-order' ? ['fact:other', 'fact:opaque'] : base.factRefs,
    input: which === 'kind' ? {} : which === 'input' ? { patch: { destination: { query: 'other' } } } : base.input,
    actionId: which === 'different' ? 'action-different' : base.actionId,
  } as BookingReadAction
}

if (child) {
  const ledger = ensureLedger(root); const runtime = new StrictBookingCopilotTaskRuntime(ledger)
  const original = runtime.resumeTask.bind(runtime); let first = true
  const hold = (marker: string) => { const end = Date.now() + HANG_GUARD_MS; while (!existsSync(join(root, marker))) { if (Date.now() > end) throw new Error(`no_marker:${marker}`); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5) } }
  writeFileSync(join(root, `started-${variant}`), 'started')
  // The second worker comes once the first one is inside its transaction. A head start in milliseconds would leave it to the machine who is first.
  hold(leader ? `ready-${leader}` : 'start')
  runtime.resumeTask = (id: string) => { const state = original(id); if (first && !state?.pendingAction) { first = false; writeFileSync(join(root, `ready-${variant}`), 'ready'); hold('release') } return state }
  if (leader) writeFileSync(join(root, `trying-${variant}`), 'trying')
  try { const event = runtime.issueOperation(taskId, action(variant), searchResultsIntent); console.log(JSON.stringify({ result: 'success', event })) }
  catch (error) { console.log(JSON.stringify({ result: 'error', error: error instanceof Error ? error.message : String(error) })) }
  ledger.close(); process.exit(0)
}

/**
 * Two workers issue an operation for the same task: `first` is inside its transaction when `second` tries to enter one.
 * Not through the `tsx` command: a kill would end that one only, and leave the worker it has started.
 */
async function pair(root: string, first: string, second: string): Promise<Array<{ result: string; error?: string; event?: unknown }>> {
  const script = fileURLToPath(import.meta.url); const ps = [[first], [second, first]].map((who) => spawn(process.execPath, [...process.execArgv, script, '--child', root, ...who], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }))
  const out = ps.map(() => ''); ps.forEach((p, i) => { p.stdout.on('data', (b) => { out[i] += b }); p.stderr.on('data', (b) => { out[i] += b }) })
  const ended = Promise.all(ps.map((p) => new Promise<void>((resolve, reject) => { p.on('close', (code) => { code === 0 ? resolve() : reject(new Error(`worker_exit:${code}:${out.join('|')}`)) }) })))
  const marker = (name: string) => Promise.race([untilFile(join(root, name), `the worker marker ${name}`), ended.then(() => { throw new Error(`workers_did_not_reach_callsite:${name}:${out.join('|')}`) })])
  try {
    await Promise.all([marker(`started-${first}`), marker(`started-${second}`)]); writeFileSync(join(root, 'start'), 'start')
    await marker(`ready-${first}`); await marker(`trying-${second}`)
    await sleep(150); assert.equal(existsSync(join(root, `ready-${second}`)), false, 'both workers entered transaction before release')
    writeFileSync(join(root, 'release'), 'release')
    await within(ended, 'both workers to end', 10_000)
  } finally { ps.forEach((p) => { if (p.exitCode === null) p.kill('SIGKILL') }) }
  assert.equal(existsSync(join(root, `ready-${second}`)), false, 'the second worker never sees the task without the operation of the first')
  return out.map((s) => JSON.parse(s.trim().split('\n').at(-1)!))
}

async function run(kind: 'same' | 'conflict' | 'different', first: string, second: string): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `gotry-operation-${kind}-`)); mkdirSync(root, { recursive: true }); const ledger = ensureLedger(root); const runtime = new StrictBookingCopilotTaskRuntime(ledger)
  const turn: UserTurn = { schemaVersion: 'booking.surface', kind: 'user.turn', taskId, turnId: 'operation-anchor-turn', workspace, request: { text: 'opaque' } }; runtime.startTask(turn)
  const result = await pair(root, first, second)
  const success = result.filter((r) => r.result === 'success'); assert.equal(success.length, kind === 'same' ? 2 : 1)
  if (kind === 'conflict') assert.equal(result.filter((r) => r.error === 'action_conflict').length, 1, JSON.stringify(result))
  if (kind === 'different') assert.equal(result.filter((r) => r.error === 'receipt_required').length, 1)
  if (kind === 'same') assert.deepEqual(success[0].event, success[1].event)
  assert.equal((ledger.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'booking.copilot.action.issued'").get() as { n: number }).n, 1)
  const durable = ledger.db.prepare("SELECT payload FROM events WHERE kind = 'booking.copilot.action.issued'").get() as { payload: string }
  assert.ok(!/raw-reason-marker|@example|secret/i.test(durable.payload), 'action reason prose is never durable')
  assert.match(durable.payload, /"reasonDigest"/, 'the redacted reason digest is durable')
  if (kind === 'same') {
    const event = success[0].event; ledger.close(); const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
    async function replayVariant(v: string) { const replayChild = spawn(process.execPath, [tsx, fileURLToPath(import.meta.url), '--replay', root, v], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }); let replayOutput = ''; replayChild.stdout.on('data', (b) => { replayOutput += b }); replayChild.stderr.on('data', (b) => { replayOutput += b }); const closed = new Promise<number | null>((resolve) => { replayChild.on('close', resolve) }); try { assert.equal(await within(closed, `the replay of ${v} to end`, 10_000), 0, `replay_exit:${replayOutput}`) } finally { if (replayChild.exitCode === null) replayChild.kill('SIGKILL') } return JSON.parse(replayOutput.trim().split('\n').at(-1)!) }
    const replayResult = await replayVariant('base'); assert.deepEqual(replayResult.event, event); const conflictResult = await replayVariant('conflict'); assert.equal(conflictResult.error, 'action_conflict'); const differentResult = await replayVariant('different'); assert.equal(differentResult.error, 'receipt_required'); const restarted = ensureLedger(root); assert.equal((restarted.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'booking.copilot.action.issued'").get() as { n: number }).n, 1); const replay = replayResult.event
    const pending = new StrictBookingCopilotTaskRuntime(restarted).resumeTask(taskId)?.pendingAction; assert.deepEqual(pending && { eventId: pending.eventId, sequence: pending.sequence, emittedAt: pending.emittedAt }, { eventId: (replay as any).eventId, sequence: (replay as any).sequence, emittedAt: (replay as any).emittedAt }); restarted.close()
  } else {
    ledger.close()
  }
  rmSync(root, { recursive: true, force: true })
}

if (!child) {
  for (let round = 0; round < 20; round++) { await run('same', 'left', 'right'); await run('conflict', 'left', ['conflict', 'kind', 'context', 'revision', 'fact-order', 'input'][round % 6]!); await (round % 2 === 0 ? run('different', 'different', 'right') : run('different', 'right', 'different')) }
  const unsafeRoot = mkdtempSync(join(tmpdir(), 'gotry-operation-unsafe-')); const unsafeLedger = ensureLedger(unsafeRoot); const unsafeRuntime = new StrictBookingCopilotTaskRuntime(unsafeLedger)
  unsafeRuntime.startTask({ schemaVersion: 'booking.surface', kind: 'user.turn', taskId, turnId: 'unsafe-anchor-turn', workspace, request: { text: 'opaque' } })
  assert.throws(() => unsafeRuntime.issueOperation(taskId, { ...base, reason: 'raw prose marker@example.invalid' }, searchResultsIntent), /invalid_action|unsafe/, 'email prose is rejected before an operation is issued')
  assert.throws(() => unsafeRuntime.issueOperation(taskId, { ...base, factRefs: ['attacker@example.invalid'] }, searchResultsIntent), /invalid_action|unsafe_fact_ref/)
  assert.throws(() => unsafeRuntime.issueOperation(taskId, { ...base, actionId: 'attacker@example.invalid' }, searchResultsIntent), /invalid_action|unsafe_action_id/)
  assert.throws(() => unsafeRuntime.issueOperation(taskId, { ...base, actionId: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature' }, searchResultsIntent), /invalid_action|unsafe_action_id/)
  assert.equal(unsafeLedger.countEvents(), 2); unsafeLedger.close(); rmSync(unsafeRoot, { recursive: true, force: true })
  for (const field of ['actionId', 'factRefs', 'expectedRevision'] as const) {
    const tamperRoot = mkdtempSync(join(tmpdir(), `gotry-operation-tamper-${field}-`)); const tamperLedger = ensureLedger(tamperRoot); const tamperRuntime = new StrictBookingCopilotTaskRuntime(tamperLedger)
    tamperRuntime.startTask({ schemaVersion: 'booking.surface', kind: 'user.turn', taskId, turnId: 'tamper-anchor-turn', workspace, request: { text: 'opaque' } }); tamperRuntime.issueOperation(taskId, base, searchResultsIntent)
    const row = tamperLedger.db.prepare("SELECT seq, payload FROM events WHERE kind = 'booking.copilot.action.issued'").get() as { seq: number; payload: string }; const payload = JSON.parse(row.payload); payload.action[field] = field === 'factRefs' ? ['tampered'] : field === 'expectedRevision' ? 99 : 'tampered-action'
    tamperLedger.db.prepare('UPDATE events SET payload = ? WHERE seq = ?').run(JSON.stringify(payload), row.seq)
    assert.throws(() => new StrictBookingCopilotTaskRuntime(tamperLedger).resumeTask(taskId), /ledger_corrupt/); tamperLedger.close(); rmSync(tamperRoot, { recursive: true, force: true })
  }
  console.log('BOOKING COPILOT OPERATION LEDGER CONCURRENCY PROOF: 20 rounds atomic')
}
