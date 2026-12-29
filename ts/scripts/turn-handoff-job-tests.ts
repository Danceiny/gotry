import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalJobRegistry } from '@deepseek-ai/dsh-jobs-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { JobId } from '@deepseek-ai/dsh-jobs'
import { writeTurnHandoffTicket, writeTicketJson, listTurnHandoffTickets } from '../src/turn-deadline.ts'
import { startTurnHandoffJob } from '../src/turn-handoff-job.ts'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { mock } from 'node:test'
import { listArtifacts, readArtifact } from '../capabilities/artifacts.ts'
import { apply } from '../src/index.ts'
import { assertNotEarly, assertPrompt, HANG_GUARD_MS, until, untilFile, withGrowingLimit, within } from './busy-machine-helper.ts'

const root = mkdtempSync(join(tmpdir(), 'gotry-native-handoff-'))
const ctx = new Context()
const owner = { id: SessionId('owner'), ctx } as unknown as Agent
ctx.provide('agents', { get: (id: string) => id === 'owner' ? owner : undefined })
const jobs = new LocalJobRegistry(ctx, { maxConcurrentJobsPerOwner: 10 })
const subprocess = new LocalSubprocessRuntime(ctx)
const detach = jobs.attachController('test')
const planner = join(root, 'planner.mjs')
const descendants: number[] = []
writeFileSync(planner, `console.error('DIAGNOSTIC, NOT THE DELIVERABLE');console.log('# Finished plan\\nOriginal request: '+process.argv[2])`)
process.env.GOTRY_HANDOFF_PLANNER_BIN = planner
try {
  const ticket = await writeTurnHandoffTicket(root, '东北旅行', { workspaceCwd: root, ownerSessionId: owner.id })
  const running = await startTurnHandoffJob(ctx, ticket, owner, root)
  assert.equal(running.status, 'running')
  assert.ok(running.jobId)
  assert.equal(jobs.list(owner.id)[0].label.includes(ticket.id), true, 'native UI jobs carry the durable ticket identity')
  assert.deepEqual(jobs.list(SessionId('foreign')), [], 'another session cannot see the task')
  const jobId = JobId(running.jobId!)
  assert.equal((await within(jobs.wait(jobId, HANG_GUARD_MS, owner.id), 'the end of the first job', 10_000)).status, 'completed')
  const views = await listTurnHandoffTickets(root)
  assert.equal(views[0].status, 'settled')
  assert.ok(views[0].deliverablePath)
  assert.match(jobs.read(jobId, owner.id).result ?? '', /present/, 'completion tells the owning session to present the output')
  const content = readFileSync(views[0].deliverablePath!, 'utf8')
  assert.ok(content.includes('# Finished plan'))
  assert.ok(!content.includes('DIAGNOSTIC'), 'stderr cannot be accepted as the plan')
  const artifacts = await listArtifacts({ stateRoot: root, cwd: root })
  assert.ok(artifacts.artifacts.some(item => item.id === ticket.id), 'handoff deliverable must be discoverable')
  assert.equal((await readArtifact({ stateRoot: root, cwd: root, path: ticket.id })).ok, true)
  const legacyRoot = join(root, 'legacy-root')
  mkdirSync(join(legacyRoot, 'gotry-state', 'async'), { recursive: true })
  writeFileSync(join(legacyRoot, 'gotry-state', 'async', 'legacy.deliverable.md'), 'Legacy plan')
  const mixed = await listArtifacts({ stateRoot: legacyRoot, cwd: root })
  assert.ok(mixed.artifacts.some(item => item.id === 'legacy'), 'existing async outputs stay reachable')
  assert.ok(mixed.artifacts.some(item => item.id === ticket.id), 'workspace handoffs coexist with configured async state')
  assert.equal((await readArtifact({ stateRoot: legacyRoot, cwd: root, path: ticket.id })).ok, true)

  const settled = JSON.parse(readFileSync(join(root, 'gotry-state', 'turn-handoffs', `${ticket.id}.json`), 'utf8'))
  const before = jobs.list(owner.id).length
  assert.equal((await startTurnHandoffJob(ctx, settled, owner, root)).status, 'settled')
  assert.equal(jobs.list(owner.id).length, before, 'terminal replay must not start more work')

  // From here on a planner only ends because it is ended: by itself it would outlive every wait in this file.
  writeFileSync(planner, `setTimeout(()=>console.log('must not complete'),${2 * HANG_GUARD_MS})`)
  const pending = await writeTurnHandoffTicket(root, 'cancel', { workspaceCwd: root })
  const cancellable = await startTurnHandoffJob(ctx, pending, owner, root)
  jobs.kill(JobId(cancellable.jobId!), owner.id)
  assert.equal((await within(jobs.wait(JobId(cancellable.jobId!), HANG_GUARD_MS, owner.id), 'the end of a cancelled job', 10_000)).status, 'killed')
  const cancelled = (await listTurnHandoffTickets(root)).find(item => item.id === pending.id)!
  assert.equal(cancelled.status, 'failed', 'cancellation must settle the durable ticket')
  assert.match(cancelled.error!, /cancelled/)

  // The native API separates direct exit from managed-range quiescence.
  // A cancelled collector can exit while the host still owns a live child.
  for (const mode of ['cancel', 'direct-error', 'cleanup-error'] as const) {
    const actualSpawn = subprocess.spawn
    let settleDirect!: () => void
    let releaseRange!: () => void
    let rangeWaited = false
    let terminationRequested = false
    const directExited = new Promise<{ exitCode: number; signal: null }>((resolve, reject) => {
      settleDirect = () => mode !== 'direct-error' ? resolve({ exitCode: 0, signal: null }) : reject(new Error('synthetic collector direct failure'))
    })
    const rangeExited = new Promise<void>(resolve => { releaseRange = resolve })
    subprocess.spawn = () => ({
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      done: directExited, collected: {}, terminate() { terminationRequested = true }, terminateForHostExit() {},
      async waitForExit() {
        rangeWaited = true
        if (mode === 'cleanup-error') throw new Error('synthetic range observation failure')
        await rangeExited
        return true
      },
    })
    let heldJobId: ReturnType<typeof JobId> | undefined
    let heldTicketId: string | undefined
    try {
      const heldTicket = await writeTurnHandoffTicket(root, `${mode}: direct exit before range quiescence`, { workspaceCwd: root })
      heldTicketId = heldTicket.id
      const held = await startTurnHandoffJob(ctx, heldTicket, owner, root)
      heldJobId = JobId(held.jobId!)
      if (mode === 'cancel') jobs.kill(heldJobId, owner.id)
      settleDirect()
      if (mode === 'cleanup-error') {
        assert.equal((await within(jobs.wait(heldJobId, HANG_GUARD_MS, owner.id), 'the end of a job whose cleanup cannot be observed', 10_000)).status, 'failed')
        assert.equal(terminationRequested, true, 'cleanup observation failure must still request termination')
        assert.match((await listTurnHandoffTickets(root)).find(item => item.id === heldTicket.id)!.error!, /managed-range cleanup could not be confirmed.*synthetic range observation failure/, 'cleanup failure is explicit, never a stopped-process claim')
        continue
      }
      const activeStatus = mode === 'cancel' ? 'stopping' : 'running'
      await until(() => rangeWaited || jobs.list(owner.id).find(job => job.id === heldJobId)?.status !== activeStatus, `${mode}: the job to join the process range, or to settle without it`, 2_000)
      assert.equal(rangeWaited, true, `${mode}: direct exit must join the host-owned process range`)
      assert.equal(jobs.list(owner.id).find(job => job.id === heldJobId)?.status, activeStatus, `${mode}: native outcome cannot settle while the managed range is live`)
      assert.equal((await listTurnHandoffTickets(root)).find(item => item.id === heldTicket.id)!.status, 'running', `${mode}: durable settlement waits for managed-range quiescence too`)
      assert.equal(terminationRequested, true, `${mode}: cleanup must be initiated`)
    } finally {
      settleDirect()
      releaseRange()
      if (heldJobId) await jobs.wait(heldJobId, HANG_GUARD_MS, owner.id)
      subprocess.spawn = actualSpawn
    }
    if (mode === 'direct-error') {
      assert.equal(jobs.list(owner.id).find(job => job.id === heldJobId)?.status, 'failed')
      assert.match((await listTurnHandoffTickets(root)).find(item => item.id === heldTicketId)!.error!, /synthetic collector direct failure/, 'keep the direct diagnostic after cleanup')
    }
  }

  // The collector ends its planner at the limit, cleans up after it and settles the ticket itself ("timed out"). The job
  // ends a collector that does not come back, 12 s after that limit: any sooner, it would end one that is still at it.
  // The clock belongs to this check and moves only when it says so, so the speed of the machine does not matter.
  {
    const actualSpawn = subprocess.spawn
    let terminations = 0
    let endCollector!: () => void
    const collectorGone = new Promise<{ exitCode: number; signal: null }>(resolve => { endCollector = () => resolve({ exitCode: 1, signal: null }) })
    subprocess.spawn = () => ({
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      done: collectorGone, collected: {}, terminate() { terminations += 1; endCollector() }, terminateForHostExit() {},
      async waitForExit() { return true },
    })
    const silentTicket = await writeTurnHandoffTicket(root, 'a collector that does not come back', { workspaceCwd: root })
    let silentJobId: ReturnType<typeof JobId> | undefined
    process.env.GOTRY_HANDOFF_PLANNER_TIMEOUT_MS = '1000'
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      silentJobId = JobId((await startTurnHandoffJob(ctx, silentTicket, owner, root)).jobId!)
      mock.timers.tick(1_000 + 11_999)
      assert.equal(terminations, 0, 'the collector has 12 s after the limit of its planner to settle the ticket itself')
      mock.timers.tick(1)
      assert.equal(terminations, 1, 'a collector that does not come back in those 12 s is ended by the job')
    } finally {
      mock.timers.reset()
      subprocess.spawn = actualSpawn
      delete process.env.GOTRY_HANDOFF_PLANNER_TIMEOUT_MS
      endCollector()
      if (silentJobId) await jobs.wait(silentJobId, HANG_GUARD_MS, owner.id)
    }
    assert.equal(jobs.list(owner.id).find(job => job.id === silentJobId)?.status, 'failed', 'the job ends with its collector')
  }

  /**
   * The collector ends its planner after `limitMs`. The bound of the job (above) counts the start of the collector too: on
   * a slow machine it came first, and the ticket said "cancelled". The cases below are not about that bound, so the job is
   * given a limit that does not come.
   */
  const withPlannerLimit = async <T>(limitMs: number, run: () => Promise<T>): Promise<T> => {
    const actualSpawn = subprocess.spawn
    process.env.GOTRY_HANDOFF_PLANNER_TIMEOUT_MS = String(HANG_GUARD_MS)
    subprocess.spawn = spec => {
      assert.equal(spec.env?.GOTRY_HANDOFF_PLANNER_TIMEOUT_MS, String(HANG_GUARD_MS), 'the job tells its collector the limit of the host')
      return actualSpawn.call(subprocess, { ...spec, env: { ...spec.env, GOTRY_HANDOFF_PLANNER_TIMEOUT_MS: String(limitMs) } })
    }
    try { return await run() } finally {
      subprocess.spawn = actualSpawn
      delete process.env.GOTRY_HANDOFF_PLANNER_TIMEOUT_MS
    }
  }

  writeFileSync(planner, `setTimeout(()=>console.log('late'),${2 * HANG_GUARD_MS})`)
  await withPlannerLimit(50, async () => {
    const timeoutTicket = await writeTurnHandoffTicket(root, 'timeout', { workspaceCwd: root })
    const timeoutJob = await startTurnHandoffJob(ctx, timeoutTicket, owner, root)
    assert.equal((await within(jobs.wait(JobId(timeoutJob.jobId!), HANG_GUARD_MS, owner.id), 'the end of a job whose planner ran out of time', 10_000)).status, 'failed')
    assert.match((await listTurnHandoffTickets(root)).find(item => item.id === timeoutTicket.id)!.error!, /timed out/)
  })

  // Match gotry-inner's detached DSH child, inherited pipes and real TERM
  // forwarding bound. Its child ignores TERM, requiring wrapper-owned KILL.
  if (process.platform !== 'win32') {
    const pidFile = join(root, 'descendant.pid')
    const readyFile = join(root, 'descendant.ready')
    const stopFile = join(root, 'planner.stopped-at')
    const lifecycle = pathToFileURL(join(import.meta.dirname, '..', '..', 'bin', 'gotry-process-liveness.js')).href
    const childCode = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(readyFile)},'ready');setInterval(()=>{},1000)`
    writeFileSync(planner, `
      import {writeFileSync} from 'node:fs';
      import {spawnOwnedChild,terminateOwnedChild} from ${JSON.stringify(lifecycle)};
      let stopping=false;
      process.on('SIGTERM',()=>{if(stopping)return;stopping=true;writeFileSync(${JSON.stringify(stopFile)},String(Date.now()));void terminateOwnedChild({child,groupPid}).then(()=>process.exit(143))});
      const {child,groupPid}=spawnOwnedChild(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:['ignore','inherit','inherit']});
      writeFileSync(${JSON.stringify(pidFile)},String(child.pid));
      setInterval(()=>{},1000);
    `)
    /** Ends one such job; `undefined` if its limit ran out before the stubborn child was up and known, which proves nothing. */
    const endNestedJob = async (mode: 'timeout' | 'cancel', limitMs = 0): Promise<true | undefined> => {
      for (const file of [readyFile, pidFile, stopFile]) rmSync(file, { force: true })
      const nestedTicket = await writeTurnHandoffTicket(root, `nested ${mode}`, { workspaceCwd: root })
      const startedAt = Date.now()
      const nestedJob = await startTurnHandoffJob(ctx, nestedTicket, owner, root)
      if (mode === 'cancel') {
        await untilFile(readyFile, 'the detached stubborn child', 5_000)
        await untilFile(pidFile, 'the pid of the detached child')
        jobs.kill(JobId(nestedJob.jobId!), owner.id)
      }
      const terminal = await within(jobs.wait(JobId(nestedJob.jobId!), HANG_GUARD_MS, owner.id), `${mode}: the end of the job`, mode === 'cancel' ? 15_000 : Infinity)
      const endedAt = Date.now()
      const childWasUp = existsSync(readyFile)
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0
      if (pid > 0) {
        descendants.push(pid)
        try {
          assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' })
        } catch {
          // Only a failure asks `ps`: it can take seconds, and would give the child that much more time to go.
          const processRows = execFileSync('ps', ['-eo', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8', timeout: HANG_GUARD_MS })
            .split('\n').filter(line => Number(line.trim().split(/\s+/)[2]) === pid)
          assert.fail(`${mode} cannot report terminal while the detached planner child is alive; group members=${JSON.stringify(processRows)}`)
        }
      }
      assert.equal(terminal.status, mode === 'cancel' ? 'killed' : 'failed')
      const view = (await listTurnHandoffTickets(root)).find(item => item.id === nestedTicket.id)!
      assert.equal(view.status, 'failed')
      assert.match(view.error!, mode === 'cancel' ? /cancelled/ : /timed out/)
      if (!childWasUp || pid === 0) return undefined
      if (mode === 'timeout') {
        // The planner is told to stop when its limit is over. The rest is the collector's, and has to fit into the 12 s
        // that the job gives it (above).
        const stoppedAt = Number(readFileSync(stopFile, 'utf8'))
        assertNotEarly(stoppedAt - startedAt, limitMs, 'the planner')
        await assertPrompt(endedAt - stoppedAt, 12_000, 'the collector cleans up after its planner and settles the ticket')
      }
      return true
    }
    await withGrowingLimit(1_000, 'a planner limit that ends a stubborn child', limitMs => withPlannerLimit(limitMs, () => endNestedJob('timeout', limitMs)))
    assert.equal(await endNestedJob('cancel'), true, 'the cancelled job had its stubborn child up and known')
  }

  // A fresh host can reuse a native counter id. Its new job must never make
  // an older persisted running ticket look active or offer the wrong controls.
  writeFileSync(planner, `setTimeout(()=>console.log('late'),${2 * HANG_GUARD_MS})`)
  const freshTicket = await writeTurnHandoffTicket(root, 'new host trip', { workspaceCwd: root })
  const fresh = await startTurnHandoffJob(ctx, freshTicket, owner, root)
  const stale = await writeTurnHandoffTicket(root, 'old interrupted trip', { workspaceCwd: root })
  await writeTicketJson(root, { ...stale, status: 'running', jobId: fresh.jobId })
  let listTool: { execute(args: unknown, exec: unknown): Promise<unknown> } | undefined
  const queryCtx = {
    tools: { register(tool: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) { if (tool.name === 'gotry_turn_handoff_list') listTool = tool } },
    systemPrompt: { variable() {} }, on() { return () => {} },
    get: (name: string) => name === 'jobs' ? jobs : undefined,
  } as unknown as Context
  apply(queryCtx, { stateRoot: root, timeoutMs: 1000, hbcliBin: '', sessionAccess: 'off' })
  const oldQuery = await listTool!.execute({ ticketId: stale.id }, { agent: owner }) as { summary: string }
  assert.match(oldQuery.summary, /已中断/, 'reused native id does not identify another saved ticket')
  const newQuery = await listTool!.execute({ ticketId: fresh.id }, { agent: owner }) as { summary: string }
  assert.match(newQuery.summary, /后台任务/, 'exact current ticket still has live controls')
  jobs.kill(JobId(fresh.jobId!), owner.id)
  await within(jobs.wait(JobId(fresh.jobId!), HANG_GUARD_MS, owner.id), 'the end of the fresh job', 15_000)

  const unhosted = new Context()
  const waiting = await writeTurnHandoffTicket(root, 'no execution services')
  assert.equal((await startTurnHandoffJob(unhosted, waiting, owner, root)).status, 'open')
  assert.equal((await listTurnHandoffTickets(root)).find(item => item.id === waiting.id)!.jobId, undefined)
  await unhosted.fiber.dispose()

  // A missing controller creates no execution resource and no running claim.
  detach()
  const queued = await writeTurnHandoffTicket(root, 'queued')
  const rejected = await startTurnHandoffJob(ctx, queued, owner, root)
  assert.equal(rejected.status, 'failed')
  assert.ok(rejected.error)
  console.log('native handoff job tests: OK (real registry/process, ownership, managed-range quiescence, settlement, artifacts, idempotence, cancellation, controller rejection)')
} finally {
  delete process.env.GOTRY_HANDOFF_PLANNER_BIN
  delete process.env.GOTRY_HANDOFF_PLANNER_TIMEOUT_MS
  for (const pid of descendants) { try { process.kill(-pid, 'SIGKILL') } catch {} }
  await within(ctx.fiber.dispose(), 'the end of the job registry and the process runtime')
  rmSync(root, { recursive: true, force: true })
}
