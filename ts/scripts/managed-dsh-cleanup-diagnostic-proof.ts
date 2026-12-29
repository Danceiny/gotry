import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { ManagedDshRunPort } from '../src/booking-surface/managed-dsh-run-port.ts'
import {
  ManagedDshCleanupError,
  managedDshGroupIsQuiescent,
  parseManagedDshGroupSnapshot,
  readManagedDshWorkerStart,
  snapshotManagedDshGroup,
  type ManagedDshProcessGroupSnapshot,
} from '../src/booking-surface/managed-dsh-cleanup-diagnostic.ts'
import { HANG_GUARD_MS, until, untilGone, within } from './busy-machine-helper.ts'

const workerPath = fileURLToPath(new URL('./fixtures/managed-dsh-worker-fixture.mjs', import.meta.url))

async function proveFailedObservation(kind: 'timeout' | 'rejected'): Promise<void> {
  let endTree = (): void => undefined
  const port = new ManagedDshRunPort({
    workerPath, graceMs: 50, cleanupRole: kind === 'timeout' ? 'task' : 'warmer',
    // A close ends the tree and then looks at what is left of it. This look is to find a tree that is still alive, and
    // `ps` can take longer to start than the tree to die, so the signals go out once the product has looked.
    groupObserver: async (...asked) => { try { return await snapshotManagedDshGroup(...asked) } finally { endTree() } },
  })
  // This seam injects an observation failure, not a real process-cleanup bug.
  // Launch and termination still use the installed runtime and real child tree.
  const handle = (port as unknown as { handle: SubprocessHandle }).handle
  const waitForExit = handle.waitForExit.bind(handle)
  const terminate = endTree = handle.terminate.bind(handle)
  let endings = 0
  try {
    const result = await within(port.run('fixture', { sessionId: 'cleanup-diagnostic-proof' }), 'the run of the fixture')
    const descendant = (result.events[0] as { grandchildPid: number }).grandchildPid
    handle.waitForExit = async () => {
      if (kind === 'rejected') throw new Error('PRIVATE_PROVIDER_TOKEN_DO_NOT_EXPOSE')
      return false
    }
    handle.terminate = () => { endings += 1 }
    const closing = port.close()
    assert.strictEqual(port.close(), closing, 'failure remains sticky for every close caller')
    const error = await within(closing.then(() => undefined, (reason: unknown) => reason), 'the close of a tree that is still alive')
    assert.equal(endings, 1, 'the close asked for the end of the tree, once')
    assert.ok(error instanceof ManagedDshCleanupError, 'failure carries a typed safe diagnostic')
    const diagnostic = error.diagnostic
    assert.equal(diagnostic.role, kind === 'timeout' ? 'task' : 'warmer')
    assert.equal(diagnostic.schemaVersion, 'managed-dsh-cleanup.v2')
    if (process.platform === 'darwin') assert.ok(Number.isSafeInteger(diagnostic.workerPid) && diagnostic.workerPid! > 0, 'direct fallback receipt identifies the worker')
    assert.equal(diagnostic.deadlineMs, 1_000, 'existing minimum teardown deadline is preserved')
    assert.equal(diagnostic.graceMs, 50)
    assert.ok(diagnostic.elapsedMs >= 0)
    assert.ok(['pending', 'exited', 'failed'].includes(diagnostic.workerOutcome.state))
    assert.equal(diagnostic.processGroup.expectedPgid, process.platform === 'darwin' ? diagnostic.workerPid : null)
    assert.equal(JSON.stringify(error).includes('PRIVATE_'), false, 'provider observation errors are not forwarded')
    const log = spawnSync(process.execPath, ['--input-type=module', '-e',
      'let error = new Error(process.argv[1]); for (let i = 0; i < 3; i++) error = new AggregateError([error], "nested cleanup"); throw error',
      error.message], { encoding: 'utf8', timeout: HANG_GUARD_MS })
    assert.equal(log.status, 1, 'nested uncaught error child fails as intended')
    assert.ok(log.stderr.includes(`diagnostic=${JSON.stringify(diagnostic)}`), 'default nested error log retains every safe diagnostic value')
    assert.equal(log.stderr.includes('PRIVATE_'), false, 'nested log does not expose provider errors')
    for (const member of diagnostic.processGroup.members) {
      assert.equal(member.pgid, diagnostic.workerPid, 'only the owned process group is returned')
      assert.deepEqual(Object.keys(member).sort(), ['pgid', 'pid', 'ppid', 'startedAt', 'state', 'zombie'])
      assert.equal(member.zombie, member.state.startsWith('Z'), 'zombie flag matches the observed state letter')
    }
    if (kind === 'timeout' && diagnostic.processGroup.status === 'observed') {
      // The real fixture tree still held live members when the close looked,
      // so the safe snapshot must classify it as not quiescent.
      assert.equal(diagnostic.processGroup.classification, 'has-live-members')
      assert.ok(diagnostic.processGroup.liveMemberCount! >= 1)
      assert.equal(managedDshGroupIsQuiescent(diagnostic.processGroup), false)
    }
    assert.equal(await within(waitForExit(AbortSignal.timeout(HANG_GUARD_MS)), 'the end of the worker tree', 2_000), true, 'actual runtime still reaps the worker tree')
    if (process.platform !== 'win32') assert.throws(() => process.kill(descendant, 0), 'grandchild is reaped')
    console.log(`MANAGED DSH CLEANUP DIAGNOSTIC: ${kind} observation preserves ${diagnostic.role} identity and actual tree teardown`)
  } finally {
    handle.waitForExit = waitForExit
    terminate()
    assert.equal(await waitForExit(AbortSignal.timeout(HANG_GUARD_MS)), true, 'proof cleans its own processes even after an assertion failure')
  }
}

/** The same failure with nothing injected: a tree that ignores the request to end, and a deadline that is over long before it may be killed. */
async function proveExpiredDeadline(): Promise<void> {
  const port = new ManagedDshRunPort({ workerPath, graceMs: 1_000, cleanupDeadlineMs: 1, cleanupRole: 'task' })
  const handle = (port as unknown as { handle: SubprocessHandle }).handle
  try {
    const result = await within(port.run('fixture', { sessionId: 'cleanup-deadline-proof' }), 'the run of the fixture')
    const descendant = (result.events[0] as { grandchildPid: number }).grandchildPid
    const error = await within(port.close().then(() => undefined, (reason: unknown) => reason), 'the close of a tree that outlives its deadline')
    assert.ok(error instanceof ManagedDshCleanupError, 'a tree that outlives the deadline of its close is a typed failure')
    assert.equal(error.message.split(';')[0], 'managed DSH process tree cleanup timeout')
    assert.deepEqual([error.diagnostic.deadlineMs, error.diagnostic.graceMs], [1, 1_000], 'the deadline is the one that was asked for')
    if (error.diagnostic.processGroup.status === 'observed') assert.equal(error.diagnostic.processGroup.classification, 'has-live-members')
    assert.equal(await handle.waitForExit(AbortSignal.timeout(HANG_GUARD_MS)), true, 'the tree is killed once its grace period is over')
    if (process.platform !== 'win32') await untilGone(descendant, 'the grandchild of the late tree')
    console.log('MANAGED DSH CLEANUP DIAGNOSTIC: a real tree that outlives its close deadline is a typed timeout, and is killed all the same')
  } finally {
    handle.terminate()
    assert.equal(await handle.waitForExit(AbortSignal.timeout(HANG_GUARD_MS)), true, 'proof cleans its own processes even after an assertion failure')
  }
}

/** Classify crafted ps tables without signalling anything. */
async function proveSyntheticClassification(): Promise<void> {
  const anchor = 'Sun Sep 20 19:59:16 2026'
  const zombieOnly = parseManagedDshGroupSnapshot(' 4242 1 4242 Z    Sun Sep 20 19:59:16 2026', 4242, anchor)
  assert.equal(zombieOnly.status, 'observed')
  assert.equal(zombieOnly.classification, 'zombie-only')
  assert.deepEqual([zombieOnly.liveMemberCount, zombieOnly.zombieMemberCount], [0, 1])
  assert.equal(zombieOnly.workerIdentity, 'match')
  assert.equal(managedDshGroupIsQuiescent(zombieOnly), true, 'a group holding only un-reaped zombies is quiescent')
  const reused = parseManagedDshGroupSnapshot(' 4242 1 4242 Z    Mon Dec 1 08:00:00 2025', 4242, anchor)
  assert.equal(reused.workerIdentity, 'mismatch', 'a start time that differs from the live anchor proves PID reuse')
  const live = parseManagedDshGroupSnapshot(' 4242 1 4242 Ss   Sun Sep 20 19:59:16 2026\n 4243 4242 4242 R    Sun Sep 20 19:59:17 2026', 4242, anchor)
  assert.equal(live.classification, 'has-live-members')
  assert.deepEqual([live.liveMemberCount, live.zombieMemberCount], [2, 0])
  assert.equal(live.workerIdentity, 'match')
  assert.equal(managedDshGroupIsQuiescent(live), false)
  const mixed = parseManagedDshGroupSnapshot(' 4242 1 4242 Z    Sun Sep 20 19:59:16 2026\n 4243 4242 4242 U    Sun Sep 20 19:59:17 2026', 4242, null)
  assert.equal(mixed.classification, 'has-live-members', 'an uninterruptible member is live, never zombie')
  assert.equal(mixed.workerIdentity, 'unknown', 'without a live anchor identity stays unknown')
  const empty = parseManagedDshGroupSnapshot('', 4242, anchor)
  assert.equal(empty.classification, 'empty')
  assert.equal(managedDshGroupIsQuiescent(empty), true)
  assert.equal(parseManagedDshGroupSnapshot('4243 1 999 Z Sun Sep 20 19:59:16 2026', 4242).classification, 'empty', 'foreign groups are excluded')
  console.log('MANAGED DSH CLEANUP DIAGNOSTIC: synthetic tables classify zombie-only, live, uninterruptible, empty and reused identities')
}

/**
 * A live process that never reaps its child keeps a real zombie inside its own
 * process group for as long as it lives: `sh -c 'sleep 0.3 & exec sleep 600'`
 * leaves the exited background job owned by the exec'd sleep.
 */
async function proveRealGroupClassification(): Promise<void> {
  if (process.platform !== 'darwin') {
    console.log('MANAGED DSH CLEANUP DIAGNOSTIC: real group classification is Darwin-only, skipped')
    return
  }
  const holder = spawn('/bin/sh', ['-c', 'sleep 0.3 & exec sleep 600'], { detached: true, stdio: 'ignore' })
  try {
    // Each of these two looks gives `ps` 250 ms and says so when that was too short, so they are repeated.
    let anchor: string | null = null
    await until(async () => (anchor = await readManagedDshWorkerStart(holder.pid!)) !== null, 'the live holder to report its start-time anchor')
    let group: ManagedDshProcessGroupSnapshot | undefined
    await until(async () => {
      group = await snapshotManagedDshGroup(holder.pid!, anchor)
      return group.status === 'observed' && group.zombieMemberCount! >= 1
    }, 'the real group to hold a zombie', 2_000)
    assert.equal(group!.status, 'observed')
    assert.equal(group!.classification, 'has-live-members', 'a live member holding a zombie is not zombie-only')
    assert.ok(group!.liveMemberCount! >= 1 && group!.zombieMemberCount! >= 1, 'the real group holds one live holder and one real zombie')
    for (const member of group!.members) {
      assert.ok(member.startedAt, 'every real member carries a start time')
      assert.equal(member.zombie, member.state.startsWith('Z'))
    }
    assert.equal(group!.workerIdentity, 'match', 'the live anchor matches the observed holder identity')
    assert.equal(managedDshGroupIsQuiescent(group!), false)
    console.log(`MANAGED DSH CLEANUP DIAGNOSTIC: real group ${holder.pid} classified with live holder and real zombie member`)
  } finally {
    try { process.kill(-holder.pid!, 'SIGKILL') } catch { /* already gone */ }
    const reaped = Date.now() + 2_000
    while (Date.now() < reaped) {
      try { process.kill(-holder.pid!, 0); await new Promise((resolve) => setTimeout(resolve, 50)) } catch { break }
    }
  }
}

/** The close verdict: an observation deadline plus a quiescent group is a successful cleanup, not a timeout. */
async function proveCloseVerdict(classification: 'zombie-only' | 'empty' | 'has-live-members'): Promise<void> {
  let observedPgid: number | null = null
  const port = new ManagedDshRunPort({
    workerPath, graceMs: 50, cleanupRole: 'task',
    groupObserver: async (pid) => {
      observedPgid = pid
      const table = classification === 'empty' ? '' : ` ${pid} 1 ${pid} ${classification === 'zombie-only' ? 'Z' : 'Ss'}   Sun Sep 20 19:59:16 2026`
      return parseManagedDshGroupSnapshot(table, pid, null)
    },
  })
  const handle = (port as unknown as { handle: SubprocessHandle }).handle
  const waitForExit = handle.waitForExit.bind(handle)
  try {
    await within(port.run('fixture', { sessionId: 'cleanup-verdict-proof' }), 'the run of the fixture')
    handle.waitForExit = async () => false
    const closing = within(port.close(), `the close of a group that is ${classification}`)
    if (classification === 'has-live-members') {
      const error = await closing.then(() => undefined, (reason: unknown) => reason)
      assert.ok(error instanceof ManagedDshCleanupError, 'a live member still converts the deadline into a failure')
      assert.equal(error.message.split(';')[0], 'managed DSH process tree cleanup timeout')
      assert.equal(error.diagnostic.processGroup.classification, 'has-live-members')
      assert.equal(error.diagnostic.processGroup.liveMemberCount, 1)
    } else {
      await closing
    }
    assert.ok(Number.isInteger(observedPgid) && observedPgid! > 0, 'the verdict observer receives the owned worker identity')
    assert.equal(await within(waitForExit(AbortSignal.timeout(HANG_GUARD_MS)), 'the end of the worker tree', 2_000), true, 'the real runtime still reaps the tree in every verdict case')
  } finally {
    handle.waitForExit = waitForExit
    handle.terminate()
    assert.equal(await waitForExit(AbortSignal.timeout(HANG_GUARD_MS)), true, 'proof cleans its own processes even after an assertion failure')
  }
}

await proveFailedObservation('timeout')
await proveFailedObservation('rejected')
await proveExpiredDeadline()
await proveSyntheticClassification()
await proveRealGroupClassification()
await proveCloseVerdict('zombie-only')
await proveCloseVerdict('empty')
await proveCloseVerdict('has-live-members')
assert.equal((await snapshotManagedDshGroup(null)).status, 'unknown_worker')
console.log('MANAGED DSH CLEANUP DIAGNOSTIC PROOF: observation failures, an expired deadline, zombie classification, identity anchors and verdict-by-quiescence OK')
