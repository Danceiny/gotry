import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { ManagedDshRunPort } from '../src/booking-surface/managed-dsh-run-port.ts'
import { assertPrompt, HANG_GUARD_MS, untilFile, untilGone, within } from './busy-machine-helper.ts'

const workerPath = fileURLToPath(new URL('./fixtures/managed-dsh-worker-fixture.mjs', import.meta.url))
const port = new ManagedDshRunPort({ workerPath, graceMs: 50, cleanupDeadlineMs: HANG_GUARD_MS })
const result = await within(port.run('fixture', { sessionId: 'managed-dsh-proof' }), 'the run of the fixture')
const pid = (result.events[0] as { grandchildPid: number }).grandchildPid
assert.ok(Number.isInteger(pid) && pid > 0, 'fixture reports its grandchild pid')
const started = Date.now()
await within(port.close(), 'the close of the port')
await assertPrompt(Date.now() - started, 1_000, 'tree teardown is bounded')
await untilGone(pid, 'the TERM-resistant grandchild, reaped with its worker tree', 1_000)
assert.ok(existsSync(join(process.cwd(), 'node_modules/@deepseek-ai/dsh-subprocess-local')), 'proof uses installed dsh subprocess-local runtime')
console.log('MANAGED DSH RUN PORT TREE PROOF: bounded close reaps TERM-resistant grandchild')

const pendingWorkerPath = fileURLToPath(new URL('./fixtures/managed-dsh-pending-worker-fixture.mjs', import.meta.url))

async function assertPendingRejected(settledPromise: Promise<PromiseSettledResult<unknown>[]>, expected: number, label: string): Promise<void> {
  const settled = await within(settledPromise, `${label}: the pending requests`, 1_500)
  assert.equal(settled.length, expected, `${label}: every pending request settled`)
  assert.ok(settled.every((entry) => entry.status === 'rejected'), `${label}: every pending request rejected`)
}

async function proveWorkerExitRejectsPending(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gotry-managed-dsh-exit-'))
  const pidFile = join(root, 'pid.json')
  const requestFile = join(root, 'requests')
  const statusFile = join(root, 'status.json')
  const port = new ManagedDshRunPort({
    workerPath: pendingWorkerPath,
    graceMs: 50,
    env: {
      ...process.env,
      MANAGED_DSH_FIXTURE_PID_FILE: pidFile,
      MANAGED_DSH_FIXTURE_REQUEST_FILE: requestFile,
      MANAGED_DSH_FIXTURE_STATUS_FILE: statusFile,
      MANAGED_DSH_FIXTURE_EXIT_AFTER_REQUESTS: '3',
      MANAGED_DSH_FIXTURE_EXIT_CODE: '23',
    },
  })
  try {
    await untilFile(pidFile, 'the worker of the exit case', 1_000)
    const pending = [
      port.run('first pending run', { sessionId: 'managed-dsh-exit-1' }),
      port.run('second pending run', { sessionId: 'managed-dsh-exit-2' }),
      port.warmup(),
    ]
    const settledPromise = Promise.allSettled(pending)
    await untilFile(requestFile, 'three requests to reach the worker', 1_000, '3')
    await assertPendingRejected(settledPromise, pending.length, 'worker exit')
    const status = JSON.parse(await untilFile(statusFile, 'the exit status of the worker', 1_000)) as { exitCode: number | null; signal: string | null; stderr: string }
    assert.equal(status.exitCode, 23, 'fixture exit code is recorded')
    assert.equal(status.signal, null, 'fixture exited without a signal')
    assert.ok(status.stderr.length <= 128, 'fixture stderr evidence is bounded')
    assert.equal(status.stderr.includes('PRIVATE_'), false, 'fixture stderr evidence contains no sensitive marker')
  } finally {
    await within(port.close(), 'the cleanup of the port').catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
}

async function proveCloseRejectsPendingAndReapsTree(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gotry-managed-dsh-close-'))
  const pidFile = join(root, 'pid.json')
  const requestFile = join(root, 'requests')
  const port = new ManagedDshRunPort({
    workerPath: pendingWorkerPath,
    graceMs: 50,
    cleanupDeadlineMs: HANG_GUARD_MS,
    env: { ...process.env, MANAGED_DSH_FIXTURE_PID_FILE: pidFile, MANAGED_DSH_FIXTURE_REQUEST_FILE: requestFile },
  })
  try {
    const pids = JSON.parse(await untilFile(pidFile, 'the worker of the close case', 1_000)) as { workerPid: number; grandchildPid: number }
    assert.ok(Number.isInteger(pids.workerPid) && Number.isInteger(pids.grandchildPid), 'pending fixture reports its worker tree')
    const pending = [
      port.run('first close run', { sessionId: 'managed-dsh-close-1' }),
      port.run('second close run', { sessionId: 'managed-dsh-close-2' }),
      port.warmup(),
    ]
    const settledPromise = Promise.allSettled(pending)
    await untilFile(requestFile, 'three requests to reach the worker', 1_000, '3')
    const closeStarted = Date.now()
    const closePromise = port.close()
    assert.strictEqual(port.close(), closePromise, 'repeated close returns the same cleanup promise')
    await assertPendingRejected(settledPromise, pending.length, 'caller close')
    await within(closePromise, 'caller close')
    await assertPrompt(Date.now() - closeStarted, 1_000, 'caller close and pending rejection are bounded')
    await untilGone(pids.workerPid, 'the worker of the close case', 1_000)
    await untilGone(pids.grandchildPid, 'the grandchild of the close case', 1_000)
  } finally {
    await within(port.close(), 'the cleanup of the port').catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
}

await proveWorkerExitRejectsPending()
await proveCloseRejectsPendingAndReapsTree()
console.log('MANAGED DSH RUN PORT PENDING PROOF: worker exit and caller close reject two runs plus warmup; tree cleanup remains bounded')
