/**
 * Real multi-process proof for task-scoped Booking Copilot event sequencing.
 *
 * Run from the repository root with Node 24:
 *   npx tsx ts/scripts/booking-copilot-event-sequence-concurrency-proof-tests.ts
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { HANG_GUARD_MS, untilFile, within } from './busy-machine-helper.ts'
import { ensureLedger } from '../src/state-ledger.ts'
import { BookingCopilotTaskRuntime } from '../src/booking-surface/runtime.ts'
import type { BookingWorkspaceSnapshot, UserTurn } from '../src/booking-surface/contracts.ts'

const taskId = 'task-event-sequence-atomicity'
const workspace: BookingWorkspaceSnapshot = {
  schemaVersion: 'booking.surface', contextRef: 'ctx-event-sequence-atomicity', surface: 'tenant', revision: 0,
  locale: 'en-US', currency: 'AED', searchDraft: {}, results: { status: 'idle' }, visibleHotels: [], loadedOffers: [], shortlistedOfferRefs: [],
  capabilities: { surface: 'tenant', allowedActions: ['search.run'] },
}
const turn: UserTurn = {
  schemaVersion: 'booking.surface', kind: 'user.turn', taskId,
  turnId: 'seq-anchor-turn',
  workspace, request: { text: 'opaque user turn' },
}

type Mode = 'emit' | 'user-turn'
const childIndex = process.argv.indexOf('--child')
const child = childIndex >= 0
const childRoot = child ? process.argv[childIndex + 1]! : undefined
const childMode = child ? process.argv[childIndex + 2] as Mode : undefined
const childVariant = child ? process.argv[childIndex + 3]! : undefined
const childLeader = child ? process.argv[childIndex + 4] : undefined

function sleepWhile(predicate: () => boolean): void {
  const deadline = Date.now() + HANG_GUARD_MS
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('proof_barrier_timeout')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
}

/**
 * With a `leader`, the worker comes once that one is inside its transaction.
 * Not through the `tsx` command: a kill would end that one only, and leave the worker it has started.
 */
async function runChild(root: string, mode: Mode, variant: string, stop: AbortSignal, leader?: string): Promise<{ event?: { sequence: number }; error?: string }> {
  const script = fileURLToPath(import.meta.url)
  const processChild = spawn(process.execPath, [...process.execArgv, script, '--child', root, mode, variant, ...(leader ? [leader] : [])], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], signal: stop, killSignal: 'SIGKILL',
  })
  let output = ''
  processChild.on('error', (error) => { output += `worker_error:${error.message}` })
  processChild.stdout.on('data', (chunk) => { output += chunk.toString() })
  processChild.stderr.on('data', (chunk) => { output += chunk.toString() })
  const code = await within(new Promise<number | null>((resolve) => { processChild.on('close', resolve) }), `the worker ${variant} of ${mode} to end`, 15_000)
  if (code !== 0) throw new Error(`child_exit_${code}:${mode}:${variant}:${output}`)
  try { return JSON.parse(output.trim().split('\n').at(-1)!) }
  catch (error) { throw new Error(`child_output_invalid:${mode}:${variant}:${output}:${error}`) }
}

if (child) {
  const root = childRoot!
  const mode = childMode!
  const variant = childVariant!
  const ledger = ensureLedger(root)
  const runtime = new BookingCopilotTaskRuntime(ledger)
  writeFileSync(join(root, `started-${mode}-${variant}`), 'started')
  sleepWhile(() => existsSync(join(root, childLeader ? `ready-${mode}-${childLeader}` : 'start')))

  // The old implementation read the task outside its write transaction. This
  // barrier makes both workers hold the same stale fold before either append;
  // an immediate transaction permits only one worker to reach this point.
  const originalResume = runtime.resumeTask.bind(runtime)
  let firstRead = true
  runtime.resumeTask = (id: string) => {
    const state = originalResume(id)
    if (firstRead && state) {
      firstRead = false
      writeFileSync(join(root, `ready-${mode}-${variant}`), 'ready')
      sleepWhile(() => existsSync(join(root, 'release')))
    }
    return state
  }

  if (childLeader) writeFileSync(join(root, `trying-${mode}-${variant}`), 'trying')
  try {
    if (mode === 'user-turn') runtime.startTask({ ...turn, turnId: `seq-${variant}-turn` })
    const event = runtime.emitEvent(taskId, { kind: 'status', status: 'working' })
    console.log(JSON.stringify({ event: { sequence: event.sequence } }))
  } catch (error) {
    console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    process.exitCode = 1
  } finally {
    ledger.close()
  }
} else {
  /** Two workers write to the same task: `first` is inside its transaction when `second` tries to enter one. */
  async function run(mode: Mode, first: string, second: string): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), `gotry-event-sequence-${mode}-`))
    mkdirSync(root, { recursive: true })
    const ledger = ensureLedger(root)
    new BookingCopilotTaskRuntime(ledger).startTask(turn)
    ledger.close()

    const stop = new AbortController()
    const ended = Promise.all([runChild(root, mode, first, stop.signal), runChild(root, mode, second, stop.signal, first)])
    const marker = (name: string): Promise<string> => Promise.race([
      untilFile(join(root, name), `the worker marker ${name}`, 10_000),
      ended.then(() => { throw new Error(`children_ended_without:${name}`) }),
    ])
    try {
      await Promise.all([marker(`started-${mode}-${first}`), marker(`started-${mode}-${second}`)])
      writeFileSync(join(root, 'start'), 'start')
      await marker(`ready-${mode}-${first}`)
      await marker(`trying-${mode}-${second}`)
      await sleep(150)
      assert.equal(
        existsSync(join(root, `ready-${mode}-${second}`)),
        false,
        `${mode} workers both derived state before the first transaction committed`,
      )
      writeFileSync(join(root, 'release'), 'release')
      const results = await ended
      assert.deepEqual(results.map((result) => result.error), [undefined, undefined])

      const check = ensureLedger(root)
      const rows = check.db.prepare(
        "SELECT payload FROM events WHERE tenant_id = ? AND run_id = ? AND kind = 'booking.copilot.event.emitted' ORDER BY seq",
      ).all(check.tenant, taskId) as Array<{ payload: string }>
      const sequences = rows.map((row) => (JSON.parse(row.payload) as { sequence: number }).sequence)
      assert.deepEqual(sequences, [1, 2], `${mode} durable event sequences must be unique and strictly monotonic`)
      assert.deepEqual(results.map((result) => result.event?.sequence).sort((a, b) => a! - b!), [1, 2])
      if (mode === 'user-turn') {
        const userTurns = check.db.prepare(
          "SELECT COUNT(*) AS n FROM events WHERE tenant_id = ? AND run_id = ? AND kind = 'booking.copilot.user.turn.observed'",
        ).get(check.tenant, taskId) as { n: number }
        assert.equal(userTurns.n, 3, 'initial plus two concurrent user turns must all be durable')
      }
      check.close()
    } finally {
      stop.abort() // after a failure a worker may still be waiting for its marker
      rmSync(root, { recursive: true, force: true })
    }
  }

  await run('emit', 'left', 'right')
  await run('user-turn', 'right', 'left')
  console.log('BOOKING COPILOT EVENT SEQUENCE CONCURRENCY PROOF: emit/user-turn multi-process sequence unique and strictly monotonic')
}
