/** Real SDK initialize / provider-stall proof with a controllable CLI startup gate. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDshEmbeddedBookingPlanner, createRealRunPort, PLANNER_BOOT_BUDGET_MS, type DshEmbeddedBookingPlannerOptions, type DshPlannerRunPort, type DshPlannerTurnMetric } from '../src/booking-surface/dsh-planner.ts'
import type { BookingCopilotTaskState } from '../src/booking-surface/runtime.ts'
import type { BookingCopilotTurn, BookingWorkspaceSnapshot } from '../src/booking-surface/contracts.ts'
import { assertNotEarly, assertPrompt, HANG_GUARD_MS, silentTurnLimits, until, within, withGrowingLimit } from './busy-machine-helper.ts'

const root = mkdtempSync(join(tmpdir(), 'gotry-506-readiness-'))
const priorWarmup = process.env.GOTRY_BOOKING_COPILOT_WARMUP
process.env.GOTRY_BOOKING_COPILOT_WARMUP = '0' // this proof owns exactly one port per case
const actualBin = pathToFileURL(join(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))), 'lib/bin.js')).href
const requests: string[] = []
let lastRequestAt = 0
const sockets = new Set<import('node:net').Socket>()
const server = createServer((req, res) => {
  let text = ''
  req.on('data', (part: Buffer) => { text += part.toString('utf8') })
  req.on('end', () => {
    requests.push(text)
    lastRequestAt = Date.now()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders() // the real SDK has a provider connection that never completes
  })
})
server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const env = { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'fixture-model-key', DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}/v1` }
const workspace: BookingWorkspaceSnapshot = {
  schemaVersion: 'booking.surface', contextRef: 'ctx-506', surface: 'tenant', revision: 0,
  locale: 'en', currency: 'AED', searchDraft: {}, results: { status: 'idle' },
  visibleHotels: [], loadedOffers: [], shortlistedOfferRefs: [],
  capabilities: { surface: 'tenant', allowedActions: ['search.run'] },
}
const task: BookingCopilotTaskState = {
  schemaVersion: 'booking.surface', taskId: 'task-506', contextRef: workspace.contextRef,
  surface: 'tenant', revision: 0, allowedActions: ['search.run'], userTurnCount: 1,
  lastTurnId: 'turn-506', operationCount: 0, phase: 'planning', lastSequence: 0,
  availability: { initialized: true, recoveryStarted: false, availabilityPhase: 'need_offers', activeHotelOrdinal: 0, hotelRefs: [], hotels: {}, attempts: [], queryReservations: [] },
  workspaceSnapshot: workspace,
}
const turn: BookingCopilotTurn = { schemaVersion: 'booking.surface', kind: 'user.turn', taskId: task.taskId, turnId: task.lastTurnId!, workspace, request: { text: 'STALL_PROVIDER_PROOF_506' } }

function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch { return false } }
type OwnedPids = { pid: number; workerPid: number; startupPhase: string }
function gate(name: string) {
  const marker = join(root, `${name}-started.json`)
  const release = join(root, `${name}-release`)
  const dshBin = join(root, `${name}-dsh.mjs`)
  writeFileSync(dshBin, `import { existsSync, writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify({pid:process.pid,workerPid:process.ppid,startupPhase:'before_initialize'}))\nconst deadline=Date.now()+${HANG_GUARD_MS}\nwhile(!existsSync(${JSON.stringify(release)})){if(Date.now()>deadline)process.exit(73);await new Promise(r=>setTimeout(r,10))}\nconst {runCli}=await import(${JSON.stringify(actualBin)});await runCli()\n`)
  // Nothing, as long as the runtime has not come to its gate. The marker exists for a moment before it has its content.
  const pids = (): OwnedPids | undefined => {
    const text = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
    return text === '' ? undefined : JSON.parse(text) as OwnedPids
  }
  return { release, dshBin, pids }
}
/** A real port on this proof's provider. How long its trees take to go is asserted in `closed`, so the port itself gives them time. */
const realPort = (options: Partial<DshEmbeddedBookingPlannerOptions>): Promise<DshPlannerRunPort> =>
  createRealRunPort({ stateRoot: root, env, maxTokens: 512, cleanupDeadlineMs: HANG_GUARD_MS, ...options })
/** The boot budget as every deployment has it, unless this run needs a longer one. */
const bootBudget = (ms: number): { bootBudgetMs?: number } => ms === PLANNER_BOOT_BUDGET_MS ? {} : { bootBudgetMs: ms }
/** What the planner wants left of the deadline before it starts a fresh runtime. */
const VIABLE_RUN_MS = 12_000
/** No turn of this file may outlast the guard around it. */
const LONGEST_TURN_MS = HANG_GUARD_MS - 10_000
/** How long a silent run gets first; it is the shortest that a planner takes by itself. */
const FIRST_SILENCE_MS = 1_000
/** Closes what a case has started, within the teardown budget, and returns the time that took. */
async function closed(owner: { close(): Promise<void> }, what: string): Promise<number> {
  const started = Date.now()
  await within(owner.close(), what)
  const closeMs = Date.now() - started
  await assertPrompt(closeMs, 3_000, what)
  return closeMs
}
/** How many requests the provider has got, once the connections of everything that was closed are gone. */
async function finalRequestCount(): Promise<number> {
  await until(() => sockets.size === 0, 'the connections of the closed runtimes to end')
  return requests.length
}
let port: DshPlannerRunPort | undefined
let planner: Awaited<ReturnType<typeof createDshEmbeddedBookingPlanner>> | undefined
let phase = 'initial'
let evidence: Record<string, unknown> = {}
try {
  // What the start of a real runtime costs here and now; the limits below are taken from it where the default is too short.
  let realBootMs = 0
  await withGrowingLimit(FIRST_SILENCE_MS, 'an initialized real provider that is reached and then stalls', async (limitMs) => {
    const ready = gate(`ready-${limitMs}`)
    const requestsBefore = requests.length
    const readyPort = port = await realPort({ dshBin: ready.dshBin, bootBudgetMs: HANG_GUARD_MS })
    phase = 'awaiting_real_initialize'
    let warmup: 'running' | 'ready' | 'failed' = 'running'
    const warming = readyPort.warmup!().then(() => { warmup = 'ready' }, (error: unknown) => { warmup = 'failed'; throw error })
    void warming.catch(() => undefined) // the await below owns setup failure reporting
    await until(() => ready.pids() !== undefined || warmup !== 'running', 'the real dsh to enter its startup gate', 5_000)
    assert.notEqual(warmup, 'ready', 'warmup must not report ready before the real runtime starts and initializes')
    evidence = { ...ready.pids(), providerRequests: requests.length }
    assert.equal(requests.length, requestsBefore, 'initialize never consumes a provider call')
    // A known cold-start delay is outside the provider-stall measurement.
    await sleep(1_800)
    assert.notEqual(warmup, 'ready', 'startup gate still prevents false readiness after 1800ms')
    writeFileSync(ready.release, 'release')
    await within(warming, 'runtime initialize', 10_000)
    assert.equal(requests.length, requestsBefore, 'completed warmup still makes zero model calls')
    const readyPids = ready.pids()!
    assert.ok(alive(readyPids.pid) && alive(readyPids.workerPid), 'both owned processes are alive after initialize')
    // Our own boot bill must stay readable next to the provider budget it shares
    // a wire window with, so the port reports what the handshake actually cost.
    const readyBoot = readyPort.bootObservation?.()
    assert.ok(readyBoot, 'the real port must observe its own initialize handshake')
    const bootMsAtFirstTurn = readyBoot.initializeMs
    assert.equal(readyBoot.mode, 'started', 'the first request in a fresh worker performs the handshake')
    assert.ok(bootMsAtFirstTurn > 0, `real initialize cost must be measured: ${JSON.stringify(readyBoot)}`)
    evidence = { ...readyPids, providerRequests: requests.length, boot: readyBoot }
    realBootMs = bootMsAtFirstTurn - 1_800
    const readyMetrics: DshPlannerTurnMetric[] = []
    // An initialized runtime gets to its provider in a small part of the time its start took. If it did not, both grow.
    const silenceMs = Math.max(limitMs, Math.min(realBootMs * limitMs / FIRST_SILENCE_MS, HANG_GUARD_MS / 2))
    const { turnTimeoutMs, stallSoftBudgetMs } = silentTurnLimits(silenceMs)
    planner = await createDshEmbeddedBookingPlanner({
      runPortFactory: () => readyPort,
      turnTimeoutMs,
      stallSoftBudgetMs,
      onMetric: (metric) => readyMetrics.push(metric),
    })
    phase = 'provider_stall'
    const started = Date.now()
    const result = await within(planner.plannerFactory(task).next({ turn, task }), 'the decision of the stalled turn')
    const elapsedMs = Date.now() - started
    assertNotEarly(elapsedMs, silenceMs, 'the stalled turn')
    phase = 'ready_cleanup'
    const cleanupMs = await closed(planner, 'ready tree cleanup')
    planner = undefined; port = undefined
    if (await finalRequestCount() === requestsBefore) return undefined
    assert.equal(requests.length, requestsBefore + 1, 'the stalled turn makes one provider request')
    const modelRequest = JSON.parse(requests[requestsBefore]!) as { tools: Array<{ function?: { name?: string }; name?: string }> }
    // 0.2.0-rc.2 起工具条目是平铺 {name}(旧形态是 {function:{name}} 包裹);
    // 断言的是 booking 插件在场,两种线型都接受。
    assert.ok(modelRequest.tools.some((tool) => tool.function?.name === 'booking_run_search' || tool.name === 'booking_run_search'), 'real initialized runtime includes the GoTry booking plugin')
    assert.equal(result[0]?.kind === 'error' && result[0].error.code, 'PLANNER_PROVIDER_TIMEOUT')
    await assertPrompt(elapsedMs, 2 * turnTimeoutMs, `provider deadline of ${turnTimeoutMs} ms remains bounded`)
    const stalledTurnMetric = readyMetrics[0]
    assert.ok(stalledTurnMetric, 'the provider-stall turn must report its own metric')
    assert.equal(stalledTurnMetric.bootMode, 'reused', 'a turn on an initialized port reuses the runtime instead of starting one')
    assert.equal(stalledTurnMetric.bootMs, 0, 'a reused runtime contributes no boot time to the turn')
    assert.ok(!alive(readyPids.pid) && !alive(readyPids.workerPid), 'ready runtime and worker both reaped')
    console.log('DSH READINESS READY:', JSON.stringify({ startupDelayMs: 1800, warmupProviderCalls: 0, providerRequests: 1, firstTurnBootMs: bootMsAtFirstTurn, reusedTurnBootMs: stalledTurnMetric.bootMs, turnTimeoutMs, providerObservedMs: lastRequestAt - started, elapsedMs, cleanupMs, treeReaped: true }))
    return true
  })
  const requestsOfReadyCase = requests.length

  // With the boot budget out of the way it is the turn's own time that runs out.
  await withGrowingLimit(Math.max(FIRST_SILENCE_MS, realBootMs), 'a real runtime that has started and is not ready at the deadline', async (limitMs) => {
    const cold = gate(`cold-${limitMs}`)
    phase = 'cold_start_timeout'
    const coldPort = port = await realPort({ dshBin: cold.dshBin, bootBudgetMs: HANG_GUARD_MS })
    const { turnTimeoutMs, stallSoftBudgetMs } = silentTurnLimits(limitMs)
    planner = await createDshEmbeddedBookingPlanner({ runPortFactory: () => coldPort, turnTimeoutMs, stallSoftBudgetMs })
    const coldAt = Date.now()
    const coldResult = await within(planner.plannerFactory(task).next({ turn, task }), 'the decision of the cold turn')
    const coldElapsedMs = Date.now() - coldAt
    assertNotEarly(coldElapsedMs, limitMs, 'the cold turn')
    await closed(planner, 'cold tree cleanup')
    planner = undefined; port = undefined
    const coldPids = cold.pids()
    if (!coldPids) return undefined
    evidence = { ...coldPids, providerRequests: requests.length }
    // The handshake never completed, so no provider call happened: the failure is
    // ours to own and is typed as a local boot timeout, not a provider stall.
    assert.equal(coldResult[0]?.kind === 'error' && coldResult[0].error.code, 'PLANNER_BOOT_TIMEOUT')
    await assertPrompt(coldElapsedMs, 2 * turnTimeoutMs, `the deadline of ${turnTimeoutMs} ms remains bounded in a cold start`)
    assert.equal(await finalRequestCount(), requestsOfReadyCase, 'cold blocked startup reaches no provider')
    assert.ok(!alive(coldPids.pid) && !alive(coldPids.workerPid), 'cold runtime and worker both reaped')
    console.log('DSH READINESS COLD:', JSON.stringify({ providerRequests: 0, turnTimeoutMs, elapsedMs: coldElapsedMs, code: 'PLANNER_BOOT_TIMEOUT', treeReaped: true }))
    return true
  })

  // The local boot budget must govern its own phase. The runtime never
  // initializes, and the stall budget is more than three times as long, so a
  // turn that settles before the stall budget was settled by the explicit
  // initialize deadline; the SDK's 10s fallback would fail the bound below.
  // The deadline funds the fresh-port boot retry (#669) with margin, but this
  // factory hands back its one shared port, which the boot timeout has just
  // retired: the planner must refuse to run on it and settle typed.
  // The first run has the default budget (stall budget 16s, deadline 24s).
  phase = 'boot_budget_bound'
  await withGrowingLimit(PLANNER_BOOT_BUDGET_MS, 'a real runtime that has started when its boot budget is over', async (budgetMs) => {
    const budgetGate = gate(`boot-budget-${budgetMs}`)
    const budgetPort = port = await realPort({ dshBin: budgetGate.dshBin, ...bootBudget(budgetMs) })
    const stallSoftBudgetMs = Math.round(3.2 * budgetMs)
    const turnTimeoutMs = Math.min(Math.round(4.8 * budgetMs), LONGEST_TURN_MS)
    let budgetPortRequests = 0
    planner = await createDshEmbeddedBookingPlanner({ runPortFactory: () => { budgetPortRequests += 1; return budgetPort }, turnTimeoutMs, stallSoftBudgetMs })
    const budgetAt = Date.now()
    const budgetResult = await within(planner.plannerFactory(task).next({ turn, task }), 'the turn whose runtime never initializes')
    const budgetElapsedMs = Date.now() - budgetAt
    await closed(planner, 'boot-budget tree cleanup')
    planner = undefined; port = undefined
    assert.equal(budgetResult[0]?.kind === 'error' && budgetResult[0].error.code, 'PLANNER_BOOT_TIMEOUT')
    assert.equal(await finalRequestCount(), requestsOfReadyCase, 'a blocked handshake makes no provider request')
    assert.ok(budgetElapsedMs >= budgetMs, `the boot budget must be consumed before it fires (${budgetElapsedMs}ms)`)
    await assertPrompt(budgetElapsedMs, budgetMs + 4_000, 'the local boot budget, not the SDK fallback or the stall budget, must settle this turn')
    // A worker that started late leaves the stall budget to end the turn, or too little of the deadline for a retry.
    if (budgetElapsedMs >= Math.min(stallSoftBudgetMs, turnTimeoutMs - VIABLE_RUN_MS)) return undefined
    const budgetPids = budgetGate.pids()
    if (!budgetPids) return undefined
    assert.equal(budgetPortRequests, 2, 'the funded boot retry asked for a fresh port and was handed back the retired one')
    assert.ok(!alive(budgetPids.pid) && !alive(budgetPids.workerPid), 'boot-budget runtime and worker both reaped')
    console.log('DSH READINESS BOOT BUDGET:', JSON.stringify({ budgetMs, elapsedMs: budgetElapsedMs, code: 'PLANNER_BOOT_TIMEOUT', providerRequests: 0, retryRefused: true, treeReaped: true }))
    return true
  })

  phase = 'initialize_failure'
  const failedMarker = join(root, 'failed-start.json')
  const failedBin = join(root, 'failed-dsh.mjs')
  writeFileSync(failedBin, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(failedMarker)}, JSON.stringify({pid:process.pid,workerPid:process.ppid,exitCode:23,signal:null}))\nprocess.stderr.write('PRIVATE_FIXTURE_DIAGNOSTIC');process.exit(23)\n`)
  port = await realPort({ dshBin: failedBin, bootBudgetMs: HANG_GUARD_MS }) // it is the runtime that ends this start, not its budget
  await within(assert.rejects(port.warmup!(), { message: 'HARNESS_START_FAILED' }), 'failed initialize', 5_000)
  const failed = JSON.parse(readFileSync(failedMarker, 'utf8')) as { pid: number; workerPid: number; exitCode: number; signal: null }
  assert.equal(failed.exitCode, 23)
  assert.equal(failed.signal, null)
  await closed(port, 'failed-start cleanup')
  port = undefined
  assert.equal(await finalRequestCount(), requestsOfReadyCase, 'failed initialize makes no provider calls')
  assert.ok(!alive(failed.pid) && !alive(failed.workerPid), 'failed runtime and worker both reaped')
  console.log('DSH READINESS FAILURE CLASSIFICATION:', JSON.stringify({ exitCode: failed.exitCode, signal: failed.signal, error: 'HARNESS_START_FAILED', rawStderrExposed: false, providerRequests: 0, treeReaped: true }))

  // A cold first boot that exceeds the local budget is retried on a fresh
  // runtime while the deadline still funds a viable run (#669). The first
  // runtime stays blocked before initialize; the second is released up front,
  // so it completes initialize and reaches the provider, which never answers.
  // The deadline funds the retry with margin on a slow host, and the stall
  // budget ends the stalled second run before a third boot fits. The first run
  // has the default budget (stall budget 9s, deadline 24s) unless a real start
  // takes longer than that here.
  phase = 'boot_retry_fresh_port'
  await withGrowingLimit(Math.max(PLANNER_BOOT_BUDGET_MS, realBootMs), 'a fresh runtime that reaches the provider after the first one ran out of its budget', async (budgetMs) => {
    const retryCold = gate(`retry-cold-${budgetMs}`)
    const retryWarm = gate(`retry-warm-${budgetMs}`)
    writeFileSync(retryWarm.release, 'release')
    const stallSoftBudgetMs = Math.round(1.8 * budgetMs)
    const turnTimeoutMs = Math.min(Math.round(2.8 * budgetMs) + 10_000, LONGEST_TURN_MS)
    const retryPorts: DshPlannerRunPort[] = []
    const requestsBeforeRetry = requests.length
    let retryAt = 0
    let retriedAfterMs: number | undefined
    let coldTreeAtRetry = ''
    planner = await createDshEmbeddedBookingPlanner({
      runPortFactory: async () => {
        if (retryPorts.length === 1) {
          retriedAfterMs = Date.now() - retryAt
          const coldPids = retryCold.pids()
          coldTreeAtRetry = !coldPids ? 'never started' : alive(coldPids.pid) || alive(coldPids.workerPid) ? 'alive' : 'reaped'
          evidence = { ...coldPids, providerRequests: requests.length }
        }
        const created = await realPort(retryPorts.length === 0
          ? { dshBin: retryCold.dshBin, ...bootBudget(budgetMs) }
          : { dshBin: retryWarm.dshBin, bootBudgetMs: HANG_GUARD_MS })
        retryPorts.push(created)
        return created
      },
      turnTimeoutMs,
      stallSoftBudgetMs,
    })
    retryAt = Date.now()
    const retryResult = await within(planner.plannerFactory(task).next({ turn, task }), 'the retried turn')
    const retryElapsedMs = Date.now() - retryAt
    await closed(planner, 'boot-retry tree cleanup')
    planner = undefined
    const firstBootMs = retriedAfterMs ?? retryElapsedMs // without a retry the first boot has ended the turn
    assert.ok(firstBootMs >= budgetMs, `the retry waits for the local boot budget (${firstBootMs}ms)`)
    await assertPrompt(firstBootMs, budgetMs + 4_000, 'the local boot budget, not the SDK fallback or the stall budget, triggers the retry')
    // Too slow for this budget: the stall budget can have ended the first boot, or the second one had no time to finish.
    if (firstBootMs >= Math.min(stallSoftBudgetMs, turnTimeoutMs - VIABLE_RUN_MS) || coldTreeAtRetry === 'never started') return undefined
    assert.notEqual(retriedAfterMs, undefined, 'the boot timeout never retried on a fresh runtime')
    assert.equal(coldTreeAtRetry, 'reaped', 'the timed-out runtime is reaped before the fresh one starts')
    if (!retryPorts[1]!.bootObservation?.() || await finalRequestCount() === requestsBeforeRetry) return undefined
    assert.equal(retryResult[0]?.kind === 'error' && retryResult[0].error.code, 'PLANNER_PROVIDER_TIMEOUT', 'a retried boot that reached a stalled provider is a provider timeout, not a boot timeout')
    assert.equal(retryPorts.length, 2, 'exactly one fresh-port retry')
    assert.equal(requests.length, requestsBeforeRetry + 1, 'only the fresh runtime made a provider request')
    const warmRetryPids = retryWarm.pids()!
    assert.ok(!alive(warmRetryPids.pid) && !alive(warmRetryPids.workerPid), 'the fresh runtime and worker are reaped on close')
    console.log('DSH READINESS BOOT RETRY:', JSON.stringify({ budgetMs, retriedAfterMs, elapsedMs: retryElapsedMs, code: 'PLANNER_PROVIDER_TIMEOUT', ports: retryPorts.length, providerRequests: 1, treeReaped: true }))
    return true
  })

  // Opt-in distribution run: boot fresh runtimes back to back so the local
  // initialize budget can be set from measured percentiles instead of a guess.
  // Each sample is a new worker plus a new dsh home, so the page cache is the
  // only warm input; the numbers are observations, not a service guarantee.
  const bootSampleCount = Number(process.env.GOTRY_BOOT_SAMPLES ?? 0)
  if (Number.isSafeInteger(bootSampleCount) && bootSampleCount > 0) {
    phase = 'boot_sampling'
    const samples: number[] = []
    for (let index = 1; index <= bootSampleCount; index += 1) {
      const samplePort = await createRealRunPort({ stateRoot: root, env, maxTokens: 512 })
      try {
        await within(samplePort.warmup!(), `boot sample ${index} initialize`, 30_000)
        const observation = samplePort.bootObservation?.()
        assert.ok(observation, `boot sample ${index} must observe its initialize handshake`)
        assert.equal(observation.mode, 'started', `boot sample ${index} boots a fresh worker`)
        samples.push(observation.initializeMs)
      } finally {
        await within(samplePort.close(), `boot sample ${index} cleanup`, 10_000)
      }
    }
    const sorted = [...samples].sort((left, right) => left - right)
    const percentile = (fraction: number): number => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!
    console.log('DSH BOOT SAMPLES:', JSON.stringify({ count: sorted.length, minMs: sorted[0], p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: sorted.at(-1) }))
  }
} catch (error) {
  console.error('DSH READINESS FAILURE:', JSON.stringify({ phase, ...evidence, providerRequests: requests.length, error: error instanceof Error ? error.message : 'unknown' }))
  throw error
} finally {
  const cleanup = await Promise.allSettled([planner && within(planner.close(), 'the cleanup of the planner'), port && within(port.close(), 'the cleanup of the port')])
  for (const socket of sockets) socket.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(root, { recursive: true, force: true })
  if (priorWarmup === undefined) delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
  else process.env.GOTRY_BOOKING_COPILOT_WARMUP = priorWarmup
  const failedCleanup = cleanup.find((result) => result.status === 'rejected')
  if (failedCleanup?.status === 'rejected') throw failedCleanup.reason
}
console.log('BOOKING COPILOT DSH READINESS PROOF: real initialize, provider stall, cold timeout, boot retry and process cleanup OK')
