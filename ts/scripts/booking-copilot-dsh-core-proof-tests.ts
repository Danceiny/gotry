/**
 * Real DeepSeek Harness subprocess proof for the embedded booking planner.
 *
 * A local OpenAI-compatible SSE fixture is the model transport; everything
 * between it and BookingPlannerDecision is the published dsh core, its SDK
 * stdio server, the GoTry plugin, tool execution, session events and adapter.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createDshEmbeddedBookingPlanner,
  createRealRunPort,
  resolveRealRunPortConfig,
  DSH_EMBEDDED_BOOKING_TOOL_NAMES,
  PLANNER_BOOT_BUDGET_MS,
  PLANNER_TURN_TIMEOUT_MS,
  type DshPlannerTurnMetric,
  type DshPlannerRunPort,
} from '../src/booking-surface/dsh-planner.ts'
import { bookingDigest, type BookingActionCheckpoint, type BookingCopilotTaskState } from '../src/booking-surface/runtime.ts'
import type { BookingCopilotTurn, BookingReadAction, BookingWorkspaceSnapshot } from '../src/booking-surface/contracts.ts'
import { throwWithCleanupFailures } from './booking-copilot-cleanup-proof-helper.ts'
import { assertNotEarly, assertPrompt, HANG_GUARD_MS, silentTurnLimits, UNHURRIED_PLANNER, within, withGrowingLimit } from './busy-machine-helper.ts'

/**
 * The real runs of this regression are given all the time they need. While they had the limits of a deployment, 5 s for a
 * start and 12 s for a turn, they also noticed a runtime that had become too slow for these limits, by failing. This file
 * asserts it instead, for each of its starts and right after it, while the machine is as busy as it was.
 */
const assertStartFits = (bootMs: number, which: string): Promise<void> =>
  assertPrompt(bootMs, PLANNER_BOOT_BUDGET_MS, `${which} is over within the boot budget of a deployment`)

const action = {
  schemaVersion: 'booking.surface',
  kind: 'search.run',
  actionId: 'action-real-dsh-1',
  contextRef: 'ctx-real-dsh-1',
  expectedRevision: 0,
  reason: 'Run the authoritative workspace search.',
  factRefs: [],
  input: {},
} as const

function completedCheckpoint(completed: BookingReadAction, sourceTurnId: string): BookingActionCheckpoint {
  const base: Omit<BookingActionCheckpoint, 'actionDigest'> = {
    actionId: completed.actionId,
    kind: completed.kind,
    contextRef: completed.contextRef,
    expectedRevision: completed.expectedRevision,
    factRefs: [...completed.factRefs],
    input: structuredClone(completed.input),
    reasonDigest: bookingDigest(completed.reason),
    inputDigest: bookingDigest(completed.input),
    eventId: `operation-${completed.actionId}`,
    sequence: 1,
    emittedAt: '2026-08-30T12:00:00.000Z',
    sourceTurnId,
  }
  return { ...base, actionDigest: bookingDigest(base) }
}

function sse(res: ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  })
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.end('data: [DONE]\n\n')
}

/** 0.2.0-rc.2 起 provider 线型是 Messages 流(message_start、content_block 前缀事件、
 * message_stop),不再是 OpenAI chat.completion.chunk;合成响应按新线型发。 */
function messagesToolCallEvents(id: string, name: string, input: unknown): unknown[] {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

function messagesTextEvents(text: string): unknown[] {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 20 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
}


function objectKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(objectKeys)
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => [key, ...objectKeys(child)])
}

const requests: Array<{ headers: Record<string, string | string[] | undefined>; body: any }> = []
let modelCall = 0
let continuationServed = false
const stalledRequests: string[] = []
const modelServer = createServer((req, res) => {
  const parts: Buffer[] = []
  req.on('data', (part: Buffer) => parts.push(part))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
    requests.push({ headers: req.headers, body })
    modelCall += 1
    if (JSON.stringify(body).includes('STALL_PROVIDER_PROOF')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      stalledRequests.push(JSON.stringify(body))
      return
    }
    // Script by request content, not call order: the prose-only retry budget
    // issues additional runs whose scripted response must stay prose, not the
    // continuation terminal.
    if (!continuationServed && JSON.stringify(body).includes('action.receipt.continuation')) {
      continuationServed = true
      sse(res, messagesToolCallEvents('call-booking-continuation', 'booking_search_hotels', { kind: 'terminal' }))
      return
    }
    if (modelCall === 1) {
      // The first probabilistic miss omits the mandatory semantic goal. The
      // model-facing schema must reject this before the parent process ever
      // sees a superficially valid action.
      sse(res, messagesToolCallEvents('call-booking-1', 'booking_search_hotels', { kind: 'search.patch', input: { patch: { destination: { query: 'Dubai' } } } }))
      return
    }
    if (modelCall === 2) {
      // This repairs the required intent but still violates the full canonical
      // SearchCriteriaPatch.minProperties rule that the provider-compatible
      // advertised dialect cannot express.
      sse(res, messagesToolCallEvents('call-booking-repair', 'booking_search_hotels', { kind: 'search.patch', input: { patch: {} }, intent: { target: 'search.results' } }))
      return
    }
    if (modelCall === 3) {
      sse(res, messagesToolCallEvents('call-booking-repair-canonical', 'booking_run_search', { kind: 'search.run', input: {}, intent: { target: 'search.results' } }))
      return
    }
    sse(res, messagesTextEvents('Typed decision emitted.'))
  })
})

await new Promise<void>((resolve, reject) => {
  modelServer.once('error', reject)
  modelServer.listen(0, '127.0.0.1', () => resolve())
})
const address = modelServer.address()
assert.ok(typeof address === 'object' && address)
const stateRoot = mkdtempSync(join(tmpdir(), 'gotry-booking-dsh-core-'))

const workspace: BookingWorkspaceSnapshot = {
  schemaVersion: 'booking.surface',
  contextRef: action.contextRef,
  surface: 'tenant',
  revision: 0,
  locale: 'zh-CN',
  currency: 'AED',
  searchDraft: {},
  results: { status: 'idle' },
  visibleHotels: [],
  loadedOffers: [],
  shortlistedOfferRefs: [],
  capabilities: { surface: 'tenant', allowedActions: ['search.patch', 'search.run'] },
}
const turn: BookingCopilotTurn = {
  schemaVersion: 'booking.surface',
  kind: 'user.turn',
  taskId: 'task-real-dsh-1',
  turnId: 'real-dsh-turn-1',
  workspace,
  request: { text: '执行当前酒店搜索' },
}
const availability = { initialized: true, recoveryStarted: false, availabilityPhase: 'need_offers' as const, activeHotelOrdinal: 0, hotelRefs: [], hotels: {}, attempts: [], queryReservations: [] }
const task: BookingCopilotTaskState = {
  schemaVersion: 'booking.surface',
  taskId: 'task-real-dsh-1',
  contextRef: action.contextRef,
  surface: 'tenant',
  revision: 0,
  allowedActions: ['search.patch', 'search.run'],
  userTurnCount: 1,
  lastTurnId: 'real-dsh-turn-1',
  operationCount: 0,
  phase: 'planning',
  lastSequence: 0,
  availability,
  workspaceSnapshot: workspace,
}

/**
 * Returns the direct dsh child pids, or null when the host forbids process
 * enumeration (for example hardened sandbox policies that block `ps`).
 * The liveness assertions degrade to a logged skip instead of failing the
 * whole proof on a machine that cannot run `ps`.
 */
function directDshChildPids(): Set<number> | null {
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    return new Set(rows.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      if (!match || Number(match[2]) !== process.pid || /\bps\s+-axo\b/.test(match[3]!)) return []
      return [Number(match[1])]
    }))
  } catch (error) {
    if ((error as { code?: string }).code === 'EPERM') {
      console.log('[core-proof] host forbids `ps`; skipping child-pid liveness assertions (teardown budget still enforced)')
      return null
    }
    throw error
  }
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

function runCleanupNegativeControl(): void {
  const nodeBinary = process.execPath
  const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const helper = fileURLToPath(new URL('./booking-copilot-cleanup-proof-helper.ts', import.meta.url))
  const child = spawnSync(nodeBinary, [tsxCli, helper, '--negative-control'], { encoding: 'utf8', timeout: HANG_GUARD_MS })
  assert.equal(child.error, undefined, `cleanup negative control spawned with ${nodeBinary}`)
  assert.equal(child.signal, null, 'cleanup negative control exits before its bound')
  assert.equal(child.status, 0, `cleanup negative control passed: ${child.stderr}`)
  assert.deepEqual(JSON.parse(child.stdout), {
    legacy: { caught: 'proof planner cleanup failure', cleanupOrder: ['legacy-planner'] },
    repaired: {
      body: 'proof body failure',
      cleanup: ['proof planner cleanup failure', 'proof port cleanup failure'],
      cleanupOrder: ['planner', 'port', 'server', 'state-retained'],
    },
  }, 'bounded child proof contrasts legacy masking with retained body and cleanup errors while running every cleanup')
}

let planner: Awaited<ReturnType<typeof createDshEmbeddedBookingPlanner>> | undefined
let stalledPlanner: Awaited<ReturnType<typeof createDshEmbeddedBookingPlanner>> | undefined
let stalledPort: DshPlannerRunPort | undefined
let bodyFailed = false
let bodyError: unknown
const plannerMetrics: DshPlannerTurnMetric[] = []

// Planner route resolution: a deployment that forgot DEEPSEEK_MODEL must not
// look like one that set it. The known default route is explicit and reported
// as `default`, an operator-selected model is reported as `env`/`option`, and a
// non-default provider has to name its model instead of inheriting a vendor one.
{
  const baseEnv = { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'fixture-model-key' }
  const defaultRoute = resolveRealRunPortConfig({ env: baseEnv })
  assert.equal(defaultRoute.model, 'deepseek-v4-flash', 'missing DEEPSEEK_MODEL resolves to the known default route')
  assert.equal(defaultRoute.modelSource, 'default', 'the known default route reports modelSource=default')
  assert.equal(defaultRoute.reasoningEffort, 'off', 'the known default route disables long reasoning')
  assert.equal(defaultRoute.maxTokens, 4_096, 'the known default route keeps the 4k budget')
  const envRoute = resolveRealRunPortConfig({ env: { ...baseEnv, DEEPSEEK_MODEL: 'gateway-selected-model', DEEPSEEK_MAX_TOKENS: '16384' } })
  assert.equal(envRoute.model, 'gateway-selected-model', 'DEEPSEEK_MODEL selects the route')
  assert.equal(envRoute.modelSource, 'env', 'an operator-selected model reports modelSource=env')
  assert.equal(envRoute.reasoningEffort, undefined, 'a custom route keeps its provider reasoning default')
  assert.equal(envRoute.maxTokens, 16_384, 'DEEPSEEK_MAX_TOKENS is honored')
  const optionRoute = resolveRealRunPortConfig({ env: baseEnv, model: 'option-model' })
  assert.equal(optionRoute.model, 'option-model', 'an explicit option selects the route')
  assert.equal(optionRoute.modelSource, 'option', 'an explicit option reports modelSource=option')
  assert.throws(
    () => resolveRealRunPortConfig({ env: baseEnv, provider: 'other-provider' }),
    /booking_planner_model_required_for_nondefault_provider/,
    'a non-default provider must name its model instead of inheriting one',
  )
  assert.throws(
    () => resolveRealRunPortConfig({ env: { PATH: process.env.PATH } }),
    /booking_planner_model_key_required/,
    'a missing planner key still fails closed',
  )
}

try {
  runCleanupNegativeControl()
  planner = await createDshEmbeddedBookingPlanner({
    stateRoot,
    env: {
      PATH: process.env.PATH,
      DEEPSEEK_API_KEY: 'fixture-model-key',
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      GOTRY_BOOKING_COPILOT_API_KEY: 'must-not-enter-dsh',
      HOTELBYTE_TOKEN: 'must-not-enter-dsh',
    },
    maxTokens: 512,
    ...UNHURRIED_PLANNER, // none of these turns is about a limit
    onMetric: (metric) => plannerMetrics.push(metric),
  })
  const session = planner.plannerFactory(task)
  const decisions = await within(session.next({ turn, task }), 'the first turn')
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0]?.kind, 'operation')
  if (decisions[0]?.kind !== 'operation') throw new Error('real dsh did not materialize a booking operation')
  assert.equal(decisions[0].action.kind, 'search.run')
  assert.deepEqual(decisions[0].action.input, {})
  assert.match(decisions[0].action.actionId, /^planner-[a-f0-9]{24}$/)
  assert.notEqual(decisions[0].action.actionId, action.actionId)
  assert.equal(requests.length, 3, 'two in-run schema repairs conclude without a redundant post-tool model request')
  assert.deepEqual(plannerMetrics[0], {
    outcome: 'operation',
    decisionSource: 'model',
    elapsedMs: plannerMetrics[0]?.elapsedMs,
    harnessRunCount: 1,
    modelStepCount: 3,
    schemaRejectedCallCount: 2,
    firstPassValid: false,
    schemaRepairedValid: true,
    proseNudgeRecovered: false,
    repairedValid: true,
    bootMs: plannerMetrics[0]?.bootMs,
    bootMode: plannerMetrics[0]?.bootMode,
    actionKind: 'search.run',
  }, 'safe planner metric distinguishes same-turn repair from first-pass validity')
  assert.ok(Number.isSafeInteger(plannerMetrics[0]?.elapsedMs) && plannerMetrics[0]!.elapsedMs >= 0)
  // This planner creates its own runtime, so the turn pays the handshake: the
  // measurement must attribute that cost to the turn instead of hiding it in
  // the provider window it shares.
  assert.equal(plannerMetrics[0]?.bootMode, 'started', 'a turn that owns a fresh runtime reports its own boot')
  assert.ok(Number.isSafeInteger(plannerMetrics[0]?.bootMs) && plannerMetrics[0]!.bootMs! > 0, 'the turn records the measured initialize cost')
  await assertStartFits(plannerMetrics[0]!.bootMs!, 'the first start of a real runtime')
  await assertPrompt(plannerMetrics[0]!.elapsedMs, PLANNER_TURN_TIMEOUT_MS, 'a real turn, the start of its runtime included, is answered within the turn timeout of a deployment')
  // 0.2.0-rc.2 Messages 线型:system 不在 messages 里,是请求体顶层 system 字段。
  const firstSystem = requests[0]!.body.system
  assert.ok(typeof firstSystem === 'string' && firstSystem.length > 0, 'first model request carries a system message produced by dsh system-prompt')
  const firstSystemContent = firstSystem
  assert.ok(firstSystemContent.includes("You are GoTry's embedded booking planner"), 'first SYSTEM message carries the GoTry personaPrefix (not the generic-default fallback)')
  assert.ok(firstSystemContent.includes('Shape-only example'), 'first SYSTEM message marks the envelope example as shape-only')
  assert.ok(firstSystemContent.includes('{"kind":"search.patch","input":{"patch":'), 'first SYSTEM message carries the shallow semantic proposal example')
  assert.ok(firstSystemContent.includes('"intent":{"target":"search.results"}'), 'first SYSTEM message demonstrates the mandatory semantic goal')
  for (const runtimeField of ['actionId', 'contextRef', 'expectedRevision', 'sourceFactRef', 'factRefs']) {
    assert.ok(!JSON.stringify(requests[0]!.body.tools).includes(`"${runtimeField}"`), `model-facing tools omit runtime-owned ${runtimeField}`)
  }
  assert.equal(requests[0]!.body.model, requests[1]!.body.model, 'required-intent repair stays in one model session')
  assert.equal(requests[1]!.body.model, requests[2]!.body.model, 'canonical semantic repair stays in the same model session')
  const requiredIntentRepairMessages = JSON.stringify(requests[1]!.body.messages)
  assert.match(requiredIntentRepairMessages, /required property 'intent'|must have required property.*intent/, 'first repair identifies the missing semantic intent')
  assert.ok(requiredIntentRepairMessages.includes('call-booking-1'), 'first repair references the rejected call id')
  const canonicalRepairMessages = JSON.stringify(requests[2]!.body.messages)
  assert.match(canonicalRepairMessages, /invalid arguments: decision_schema_violation/, 'second repair contains the execute-time canonical ToolArgsError')
  assert.match(canonicalRepairMessages, /fewer than 1 properties/, 'second repair carries the precise canonical constraint that failed')
  assert.ok(canonicalRepairMessages.includes('call-booking-repair'), 'second repair references the canonical-schema rejected call id')
  const toolNames = requests[0]!.body.tools.map((tool: any) => tool.function?.name ?? tool.name).sort()
  assert.deepEqual(toolNames, [...DSH_EMBEDDED_BOOKING_TOOL_NAMES].sort(), 'real model request exposes exactly the embedded tool set')
  assert.ok(!toolNames.some((name: string) => /gotry_book|payment|holder|guest/i.test(name)), 'real model request exposes no booking write or PII tool')
  assert.equal(requests[0]!.body.model, 'deepseek-v4-flash', 'the default planner model matches the sdk-minimal catalog')
  assert.deepEqual(requests[0]!.body.thinking, { type: 'disabled' }, 'known default route disables long reasoning for constrained criteria extraction')
  const executableKeys = requests[0]!.body.tools.flatMap((tool: any) => objectKeys(tool.function?.parameters ?? tool.input_schema))
  assert.ok(!executableKeys.some((key: string) => /^(book|payment|holder|guest|portalToken|supplierCost)$/i.test(key)), 'tool inputs expose no write or PII field')
  // 0.2.0-rc.2 认证头随线型变化(authorization Bearer 或 x-api-key);断言凭据到达,不锁单一头部。
  assert.ok(requests[0]!.headers.authorization === 'Bearer fixture-model-key' || requests[0]!.headers['x-api-key'] === 'fixture-model-key', 'provider credential reaches the provider via the standard auth header')
  assert.ok(!JSON.stringify(requests).includes('must-not-enter-dsh'), 'BFF and portal credentials never enter the dsh model transport')
  const proseDecisions = await within(session.next({ turn, task }), 'the turn that is answered in prose', PLANNER_TURN_TIMEOUT_MS)
  await assertStartFits(plannerMetrics[1]!.bootMs!, 'the start of the runtime of the second turn')
  assert.equal(proseDecisions[0]?.kind, 'error', 'assistant prose without a tool call never becomes a decision')
  const continuation: BookingCopilotTurn = {
    schemaVersion: 'booking.surface' as const, kind: 'action.receipt.continuation' as const, taskId: task.taskId, workspace,
    receipt: { schemaVersion: 'booking.surface' as const, kind: 'action.receipt' as const, actionId: decisions[0].action.actionId, contextRef: workspace.contextRef, status: 'applied' as const, revision: 1,
      observation: { kind: 'search.state' as const, resultCount: 1 }, resultContract: { outcome: 'complete' as const, hardCriteriaMet: true, factRefs: [], gapCodes: [], blockers: [], relaxationsApplied: [] } },
  }
  const continuationWorkspace = { ...workspace, revision: 1, results: { status: 'ready' as const, resultCount: 1 } }
  const boundContinuation = { ...continuation, workspace: continuationWorkspace }
  const continuationDecisions = await within(
    session.next({ turn: boundContinuation, task: { ...task, revision: 1, workspaceSnapshot: continuationWorkspace, lastCompletedAction: completedCheckpoint(decisions[0].action, task.lastTurnId!), lastReceipt: continuation.kind === 'action.receipt.continuation' ? continuation.receipt : undefined } }),
    'the turn that continues from a receipt',
    PLANNER_TURN_TIMEOUT_MS,
  )
  await assertStartFits(plannerMetrics[2]!.bootMs!, 'the start of the runtime of the third turn')
  assert.deepEqual(continuationDecisions, [{ kind: 'terminal', terminal: { status: 'completed', summary: 'search_results_ready', factRefs: [] } }], 'real dsh materializes terminal status and summary from the authoritative receipt')

  // Real SDK/subprocess timeout proof: the user-visible decision deadline is
  // independent from child teardown, and handle shutdown reaps the actual dsh
  // process instead of merely incrementing a fake close counter.
  const childrenBefore = directDshChildPids()
  const stalledTask: BookingCopilotTaskState = {
    ...task,
    taskId: 'task-real-dsh-stalled',
    contextRef: 'ctx-real-dsh-stalled',
    lastTurnId: 'real-dsh-stalled-turn',
    workspaceSnapshot: { ...workspace, contextRef: 'ctx-real-dsh-stalled' },
  }
  const stalledTurn: BookingCopilotTurn = {
    schemaVersion: 'booking.surface',
    kind: 'user.turn',
    taskId: stalledTask.taskId,
    turnId: stalledTask.lastTurnId!,
    workspace: stalledTask.workspaceSnapshot!,
    request: { text: 'STALL_PROVIDER_PROOF' },
  }
  // This case measures a provider stall, after the SAME task-owned port has
  // completed real SDK initialize. Cold-start timeout is covered separately
  // by booking-copilot-dsh-readiness-proof.ts without relaxing this deadline.
  // An initialized runtime gets to its provider in a small part of the time that a start takes here.
  const stalled = await withGrowingLimit(Math.max(1_000, plannerMetrics[0]!.bootMs!), 'a real provider that is reached and then stalls', async (limitMs) => {
    const priorWarmup = process.env.GOTRY_BOOKING_COPILOT_WARMUP
    process.env.GOTRY_BOOKING_COPILOT_WARMUP = '0'
    let realPort: DshPlannerRunPort
    try {
      realPort = await createRealRunPort({
        stateRoot,
        env: {
          PATH: process.env.PATH,
          DEEPSEEK_API_KEY: 'fixture-model-key',
          DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        },
        maxTokens: 512,
        bootBudgetMs: HANG_GUARD_MS,
        cleanupDeadlineMs: HANG_GUARD_MS,
      })
    } finally {
      if (priorWarmup === undefined) delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
      else process.env.GOTRY_BOOKING_COPILOT_WARMUP = priorWarmup
    }
    stalledPort = realPort
    await within(realPort.warmup!(), 'the initialize of the stalled runtime')
    await assertStartFits(realPort.bootObservation!()!.initializeMs, 'the start of the runtime that is to stall')
    const limits = silentTurnLimits(limitMs)
    const children = childrenBefore === null ? [] : [...directDshChildPids()!].filter((pid) => !childrenBefore.has(pid))
    // The teardown is held back until the decision is there: a decision that waited for it would never come.
    let letTeardownGo!: () => void
    const teardownMayGo = new Promise<void>((resolve) => { letTeardownGo = resolve })
    const heldPort: DshPlannerRunPort = { ...realPort, close: async () => { await teardownMayGo; await realPort.close() } }
    stalledPlanner = await createDshEmbeddedBookingPlanner({ runPortFactory: () => heldPort, ...limits })
    const request = { text: `STALL_PROVIDER_PROOF ${limitMs}` }
    const startedAt = Date.now()
    const decisions = await within(
      stalledPlanner.plannerFactory(stalledTask).next({ turn: { ...stalledTurn, request }, task: stalledTask }),
      'the decision of the stalled turn, without awaiting teardown',
    ).finally(letTeardownGo)
    const responseMs = Date.now() - startedAt
    assertNotEarly(responseMs, limitMs, 'the stalled turn')
    const cleanupStartedAt = Date.now()
    await within(stalledPlanner.close(), 'the teardown of the stalled runtime')
    stalledPlanner = undefined
    const cleanupMs = Date.now() - cleanupStartedAt
    if (!stalledRequests.some((body) => body.includes(request.text))) return undefined
    return { turnTimeoutMs: limits.turnTimeoutMs, children, decisions, responseMs, cleanupMs }
  })
  assert.equal(stalled.decisions[0]?.kind, 'error')
  assert.equal(stalled.decisions[0]?.kind === 'error' ? stalled.decisions[0].error.code : '', 'PLANNER_PROVIDER_TIMEOUT')
  await assertPrompt(stalled.responseMs, 2 * stalled.turnTimeoutMs, `real stalled provider returns the typed deadline of ${stalled.turnTimeoutMs} ms`)
  await assertPrompt(stalled.cleanupMs, 3_000, 'real stalled dsh cleanup stays inside the per-turn teardown budget')
  if (childrenBefore !== null) {
    assert.ok(stalled.children.length >= 1, 'real timeout proof observes the task-owned dsh child before the deadline')
    assert.ok(stalled.children.every((pid) => !processExists(pid)), 'real stalled dsh child is reaped after planner shutdown')
  }
} catch (error) {
  bodyFailed = true
  bodyError = error
}

await throwWithCleanupFailures(bodyFailed, bodyError, [
  async () => { if (stalledPlanner) await within(stalledPlanner.close(), 'the cleanup of the stalled planner') },
  async () => { if (stalledPort) await within(stalledPort.close(), 'the cleanup of the stalled port') },
  async () => { if (planner) await within(planner.close(), 'the cleanup of the planner', 3_000) },
  async () => {
    modelServer.closeAllConnections()
    await new Promise<void>((resolve, reject) => modelServer.close((error) => error ? reject(error) : resolve()))
  },
], {
  onSuccess: () => { rmSync(stateRoot, { recursive: true, force: true }) },
  onFailure: () => { console.error(`BOOKING COPILOT CLEANUP: retained isolated state at ${stateRoot}`) },
})

console.log('BOOKING COPILOT DSH CORE PROOF: real subprocess/sdk/plugin/tool-call/concluded-turn/session event/idle OK')
