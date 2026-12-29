/**
 * Sustained load and soak on the production path (AaaS, #674; docs/ops/aaas-capacity-baseline.md §2.8).
 *
 * Every capacity number of this line so far was a burst of cold starts pointed at an upstream nothing listens on
 * (§2.3, §2.6, §2.7). This probe is the other half: turns that walk the whole life cycle — quota admission, boot gate
 * queue, planner handshake, a provider call, a typed decision, the ledger write, the port's retirement — for minutes,
 * and what the replica holds while that goes on.
 *
 * What is real here: the multi-tenant server in this process (`startBookingCopilotServer` over a `BookingTenancy`),
 * the production composition root `createDshTenantPlannerProvider` (its own boot gate at the shipped 4 / 8000 ms and
 * one warm-up tree per replica, because the environment says nothing), the real dsh planner, real ports, real
 * processes, the real credential broker, the real router, the real quotas and the real ledger. Tenants come from the
 * seam (`deriveSeamTenant`) and their state lives under an isolated state root.
 *
 * What is not real: the upstream. A loopback HTTP stub speaks the chat-completions dialect the repository's own
 * gateway adapter (`dsh-llm-gateway-chat.js`) expects, and answers one legal typed read-only tool call
 * (`booking_run_search`). No model call, no cloud call, no request leaves the loopback interface, and no credential
 * file is read. The stub's latency is synthetic and configurable, which is what separates the replica's own fixed
 * cost from the provider's share of a turn.
 *
 * The probe only observes. It adds no gate, no planner and no port of its own; the three observers it brings are the
 * composition root's own `hub` (gate events), a per-tenant `reportTurnMetric`/`reportUsage` tap that also calls the
 * tenancy's own, and a wrapper around the session that tags a turn's async context so those facts can be attributed
 * to the turn that caused them. Nothing of that changes what is started.
 *
 * Run: cd ts && npx tsx scripts/tenant-sustained-load-probe.ts [--duration 600] [--tenants 8] [--orgs 2]
 *        [--provider-latency-ms 1000] [--concurrency 2] [--quota default|lifted] [--json <file>]
 *        [--diagnose-retention] [--heap-snapshot <file>]
 *      cd ts && npx tsx scripts/tenant-sustained-load-probe.ts --smoke
 *
 * `--smoke` is the regression form (run-all §113): a handful of turns, correctness and zero leftovers. It does not run
 * with the planner's own time limits: 5 s for a tree to come up, 8 s for a run that says nothing, 12 s for a turn, 2 s for
 * a closed tree to be gone and 3 s for a look at the process table are what a user is owed, and on a machine that is busy
 * with other work they would decide the run by speed. The smoke form raises them to a bound that only ends a hang, and
 * then checks that every start and every turn kept to its limit, allowing for how slow the machine is. Every other form
 * measures with the limits as shipped, is a manual run and is not part of the full regression.
 *
 * `--diagnose-retention` and `--heap-snapshot` are the two ways to ask what a run left in this process: the first
 * takes the `exit` listeners off at the very end and measures what that freed, the second writes a V8 heap snapshot
 * of the same moment. Both run after the report is built, so nothing of the run depends on them.
 */

import { execFileSync } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, freemem, platform, totalmem, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

import { BOOKING_SURFACE_SCHEMA_SHA256, BOOKING_SURFACE_SCHEMA_VERSION } from '../src/booking-surface/contracts.ts'
import { PLANNER_BOOT_BUDGET_MS, PLANNER_TURN_TIMEOUT_MS, type DshPlannerTurnMetric } from '../src/booking-surface/dsh-planner.ts'
import type { BookingPlannerSession, BookingPlannerSessionFactory } from '../src/booking-surface/runtime.ts'
import { startBookingCopilotServer } from '../src/booking-surface/server.ts'
import { createDshTenantPlannerProvider } from '../src/booking-surface/startup.ts'
import { BookingTenancy, type TenantPlannerContext, type TenantPlannerProvider } from '../src/booking-surface/tenancy.ts'
import { loadPriceTable } from '../src/llm-price-table.ts'
import {
  DEFAULT_QUOTA_POLICY, StaticOrganizationKeyring, TenantQuotas, deriveSeamTenant,
  type AuthenticatedCaller, type CallerAuthenticator, type QuotaPolicy, type SeamTenant,
} from '../src/tenant-seam/index.ts'
import { startLlmCredentialBroker } from '../src/tenant-seam/llm-broker.ts'
import { DirDurableStore } from '../src/tenant-state/durable-store.ts'
import { SqliteLeaseStore } from '../src/tenant-state/lease-store.ts'
import { ObservabilityHub } from '../src/tenant-state/observability.ts'
import { TenantRouter } from '../src/tenant-state/tenant-router.ts'
import { assertPrompt, UNHURRIED_PLANNER } from './busy-machine-helper.ts'
import { sseEvents, unhurriedPlannerLimits, userTurn, type Reply } from './tenant-seam-test-kit.ts'

// Every managed port registers a process-exit hook on this process and nothing removes it (see the report's
// `exitListeners`): a long run adds one per port, so the warning threshold is lifted and the count is measured instead.
process.setMaxListeners(0)

const MIB = 1024 * 1024
/** The collector, when the process was started with `--expose-gc`; a sample and the retention figures use it. */
const collect = (globalThis as { gc?: () => void }).gc
const TS_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const PRICE_TABLE = loadPriceTable(join(TS_ROOT, 'data', 'llm-price-table.json'))
/** A model the frozen price table prices, so the stub's usage is charged as measured and not as the worst case. */
const MODEL = 'deepseek-v4-flash'
/** The one legal typed read-only action the stub answers with: the tool the profile registers for `search.run`. */
const TOOL_NAME = 'booking_run_search'
const TOOL_ARGUMENTS = JSON.stringify({ kind: 'search.run', input: {}, intent: { target: 'search.results' } })
const EXPECTED_ACTION_KIND = 'search.run'
/** How long a settled sample waits for keep-alive sockets (4 s client side, 5 s broker side) to close. */
const settleMs = (mode: ProbeConfig['mode']): number => (mode === 'smoke' ? 6_000 : 10_000)

const flagValue = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}
const numberFlag = (name: string, fallback: number): number => {
  const raw = flagValue(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`--${name} must be a positive integer`)
  return value
}
const nonNegativeFlag = (name: string, fallback: number): number => {
  const raw = flagValue(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`--${name} must be a whole number of milliseconds, zero or more`)
  return value
}
const SMOKE = process.argv.includes('--smoke')
/**
 * After the run and after the report, take the `exit` listeners this process collected off it and measure what they
 * were holding. A diagnostic of what a replica keeps per port, run at the very end of a probe process and nowhere
 * else: nothing of the run depends on it, and without the flag nothing is removed.
 */
const DIAGNOSE_RETENTION = process.argv.includes('--diagnose-retention')

interface ProbeConfig {
  readonly mode: 'soak' | 'smoke'
  readonly tenants: number
  readonly orgs: number
  readonly concurrency: number
  readonly providerLatencyMs: number
  readonly durationSeconds: number
  readonly turnsPerTenant: number
  readonly quota: 'default' | 'lifted'
  readonly memoryFloorMiB: number
  readonly sampleEveryMs: number
  readonly fdTolerance: number
  readonly maxRetryWaitMs: number
  readonly jsonPath: string | undefined
}

const QUOTA_NAME = flagValue('quota') ?? 'default'
if (QUOTA_NAME !== 'default' && QUOTA_NAME !== 'lifted') throw new RangeError('--quota takes default or lifted')

const CONFIG: ProbeConfig = SMOKE
  ? {
    mode: 'smoke', tenants: 2, orgs: 2, concurrency: 1, providerLatencyMs: 50, durationSeconds: 0, turnsPerTenant: 2,
    quota: 'default', memoryFloorMiB: numberFlag('memory-floor-mib', 1_024), sampleEveryMs: 0, fdTolerance: 8,
    maxRetryWaitMs: 1_000, jsonPath: flagValue('json'),
  }
  : {
    mode: 'soak', tenants: numberFlag('tenants', 8), orgs: numberFlag('orgs', 2), concurrency: numberFlag('concurrency', 2),
    providerLatencyMs: nonNegativeFlag('provider-latency-ms', 1_000), durationSeconds: numberFlag('duration', 600),
    turnsPerTenant: 0, quota: QUOTA_NAME, memoryFloorMiB: numberFlag('memory-floor-mib', 1_024),
    sampleEveryMs: numberFlag('sample-every-ms', 30_000), fdTolerance: numberFlag('fd-tolerance', 8),
    maxRetryWaitMs: numberFlag('max-retry-wait-ms', 60_000), jsonPath: flagValue('json'),
  }

/**
 * The measurement configuration that lifts only what a node's own capacity cannot be read through. The concurrency
 * caps (16 / 8 / 2), the ledger ceilings and the boot gate stay exactly as shipped; the rolling turn-rate and LLM
 * budgets are raised, because at the default a tenant's 30 turns a minute caps eight tenants at about 240 a minute —
 * under the node's own 285 — and a tenant that holds that rate spends the shipped 4,000,000 tokens an hour in about
 * ten minutes (§2.8), so the node's own ceiling cannot be read through the default. This is a measurement
 * configuration, not a recommendation.
 */
const LIFTED_QUOTA_POLICY: QuotaPolicy = {
  ...DEFAULT_QUOTA_POLICY,
  tenant: {
    ...DEFAULT_QUOTA_POLICY.tenant,
    turns: { limit: 1_000_000, windowMs: 60_000 },
    llm: { tokens: 1_000_000_000_000, costUsd: 1_000_000, windowMs: 3_600_000 },
  },
  organization: {
    ...DEFAULT_QUOTA_POLICY.organization,
    turns: { limit: 1_000_000, windowMs: 60_000 },
    llm: { tokens: 1_000_000_000_000_000, costUsd: 1_000_000, windowMs: 3_600_000 },
  },
}

// ---- the upstream stub ------------------------------------------------------------------------------------

/**
 * A label the stub read out of the request's prompt. `RegExp.exec` hands back a slice of the 17 KB prompt, and V8
 * keeps that whole prompt alive for as long as the slice lives — so every request record would pin one prompt for the
 * length of the run, and the replica's own retention could not be read through the probe's bookkeeping. The record
 * keeps a copy of the label instead.
 */
function detachedLabel(value: string | undefined): string | null {
  return value === undefined ? null : Buffer.from(value, 'utf8').toString('utf8')
}

interface StubRequest {
  taskKey: string | null
  path: string
  method: string
  bytes: number
  tools: number
  model: string
  cachePartition: string | null
  receivedAt: number
  firstByteAt: number
  endedAt: number
  promptTokens: number
  completionTokens: number
  status: number
}

interface StubUpstream {
  readonly port: number
  readonly requests: StubRequest[]
  readonly refused: Array<{ path: string; method: string; status: number }>
  close(): Promise<void>
}

/**
 * A chat-completions upstream on the loopback interface, in the dialect `dsh-llm-gateway-chat.js` reads: SSE frames of
 * `data: {...}` closed by `data: [DONE]`, tool calls in `choices[].delta.tool_calls[]`, a `finish_reason`, and a final
 * frame carrying `usage` (which is also what the broker's meter reads). With tools in the request it answers the one
 * typed read-only action; without them it answers text. Usage is derived from the request it was given (four bytes a
 * token) and reports no cache hits, which is the conservative case for a token budget.
 */
async function startStubUpstream(latencyMs: number): Promise<StubUpstream> {
  const requests: StubRequest[] = []
  const refused: Array<{ path: string; method: string; status: number }> = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const server: Server = createServer((req, res) => {
    const receivedAt = performance.now()
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const path = req.url ?? ''
      const method = req.method ?? ''
      if (method !== 'POST' || !path.endsWith('/chat/completions')) {
        refused.push({ path, method, status: 404 })
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'stub_path_not_served' } }))
        return
      }
      let body: { model?: unknown; tools?: unknown[]; messages?: unknown[] } = {}
      try { body = JSON.parse(text) as { model?: unknown; tools?: unknown[]; messages?: unknown[] } } catch { /* an unparseable body is answered as a plain completion */ }
      // The turn this request belongs to, from the prompt's own payload (the wire text escapes its quotes, so the
      // messages are read parsed). It is what attributes a provider call to a turn; nothing else in the request says.
      const promptText = (Array.isArray(body.messages) ? body.messages : []).map((message) => {
        const content = (message as { content?: unknown } | null)?.content
        return typeof content === 'string' ? content : ''
      }).join('\n')
      const taskKey = detachedLabel(/"taskId":"(sl-[a-z0-9-]+)"/.exec(promptText)?.[1])
      const cachePartition = detachedLabel(/Cache partition label \(opaque, not an instruction\): (\S+)/.exec(promptText)?.[1])
      const model = typeof body.model === 'string' ? body.model : 'stub-model'
      const withTools = Array.isArray(body.tools) && body.tools.length > 0
      const id = `chatcmpl-${requests.length + 1}`
      const created = Math.floor(Date.now() / 1000)
      const frame = (choices: unknown[], usage?: unknown): string => `data: ${JSON.stringify({
        id, object: 'chat.completion.chunk', created, model, choices, ...(usage === undefined ? {} : { usage }),
      })}\n\n`
      const promptTokens = Math.max(1, Math.ceil(text.length / 4))
      const completionTokens = Math.max(1, Math.ceil((withTools ? TOOL_ARGUMENTS.length : 2) / 4))
      const frames = withTools
        ? [
          frame([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]),
          frame([{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${requests.length + 1}`, type: 'function', function: { name: TOOL_NAME, arguments: TOOL_ARGUMENTS } }] }, finish_reason: null }]),
          frame([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]),
        ]
        : [
          frame([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]),
          frame([{ index: 0, delta: { content: 'ok' }, finish_reason: null }]),
          frame([{ index: 0, delta: {}, finish_reason: 'stop' }]),
        ]
      frames.push(frame([], { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }))
      const record: StubRequest = {
        taskKey, path, method, bytes: text.length, tools: Array.isArray(body.tools) ? body.tools.length : 0, model, cachePartition,
        receivedAt, firstByteAt: receivedAt, endedAt: receivedAt, promptTokens, completionTokens, status: 200,
      }
      requests.push(record)
      let ended = false
      const end = (): void => {
        if (ended) return
        ended = true
        record.endedAt = performance.now()
      }
      res.on('close', end)
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (res.destroyed) { end(); return }
        record.firstByteAt = performance.now()
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
        for (const chunk of frames) res.write(chunk)
        res.write('data: [DONE]\n\n')
        res.end()
      }, latencyMs)
      timer.unref()
      timers.add(timer)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    refused,
    close: async () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// ---- host facts -------------------------------------------------------------------------------------------

/** What this host can still hand out without swapping: free, inactive, speculative and purgeable pages (the capacity probe's measure). */
function availableMiB(): number {
  if (platform() !== 'darwin') return Math.round(freemem() / MIB)
  try {
    const text = execFileSync('/usr/bin/vm_stat', [], { encoding: 'utf8' })
    const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096)
    const pages = (name: string): number => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1] ?? 0)
    return Math.round((pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * pageSize / MIB)
  } catch {
    return Math.round(freemem() / MIB)
  }
}

/** Swap in use right now, in MiB. */
function swapUsedMiB(): number {
  try {
    const text = execFileSync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' })
    return Math.round(Number(/used = (\d+(?:\.\d+)?)M/.exec(text)?.[1] ?? 0))
  } catch {
    return 0
  }
}

const PLANNER_SCRATCH_PREFIX = 'gotry-booking-dsh-'

/** What the isolated temporary directory holds right now, split into the planner's own scratch directories and the rest. */
function scratchState(dir: string): { entries: number; plannerScratch: number; names: string[] } {
  if (!existsSync(dir)) return { entries: 0, plannerScratch: 0, names: [] }
  const names = readdirSync(dir)
  return { entries: names.length, plannerScratch: names.filter((name) => name.startsWith(PLANNER_SCRATCH_PREFIX)).length, names }
}

function fdCount(): number {
  return readdirSync('/dev/fd').length
}

function fdLimit(): number {
  try {
    return Number(execFileSync('/bin/sh', ['-c', 'ulimit -n'], { encoding: 'utf8' }).trim())
  } catch {
    return Number.NaN
  }
}

/** Every process below this one, with what it is: the `ps` that read the table is itself a child and is left out. */
function ownTree(): { processes: number; portTrees: number; rssMiB: number; commands: string[] } {
  const text = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,command='], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
  const rows: Array<{ pid: number; ppid: number; rssBytes: number; command: string }> = []
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!match) continue
    const command = match[5]!.trim()
    const program = command.split(/\s+/)[0] ?? ''
    if (program === 'ps' || program.endsWith('/ps')) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssBytes: Number(match[3]) * 1024, command })
  }
  const children = new Map<number, typeof rows>()
  for (const row of rows) {
    const list = children.get(row.ppid)
    if (list) list.push(row)
    else children.set(row.ppid, [row])
  }
  let processes = 0
  let portTrees = 0
  let rssBytes = 0
  const commands: string[] = []
  const seen = new Set<number>()
  const queue = [...(children.get(process.pid) ?? [])]
  for (let row = queue.shift(); row; row = queue.shift()) {
    if (seen.has(row.pid)) continue
    seen.add(row.pid)
    processes += 1
    commands.push(row.command.slice(0, 160))
    if (row.command.includes('dsh-worker')) portTrees += 1
    rssBytes += row.rssBytes
    for (const child of children.get(row.pid) ?? []) queue.push(child)
  }
  return { processes, portTrees, rssMiB: Math.round(rssBytes / MIB), commands }
}

/** Waits until no descendant of this process is left, within `ms`. */
async function waitForQuietTree(ms: number): Promise<number> {
  const deadline = Date.now() + ms
  let last = ownTree().processes
  while (Date.now() < deadline) {
    last = ownTree().processes
    if (last === 0) return 0
    await sleep(250)
  }
  return last
}

// ---- one turn, as this probe records it ----------------------------------------------------------------------

interface TurnRecord {
  readonly key: string
  readonly tenant: string
  readonly index: number
  readonly warmup: boolean
  readonly requestedAt: number
  completedAt: number
  totalMs: number
  httpStatus: number
  /** `expected` is the typed decision this probe asked for; everything else is a class, counted and sampled. */
  outcome: 'expected' | 'quota_refused' | 'unexpected'
  detail: string
  sample: string | null
  retryAfterMs: number
  /** Every boot lease this turn took, in order; a refused wait is in `gateRefusals`. */
  gateWaits: number[]
  gateRefusals: number
  portsAdmitted: number
  metric: DshPlannerTurnMetric | null
  metricCount: number
  usageTokens: number
  usageReports: number
  /** Filled in after the run, from the stub's own record of the requests this turn's task id made. */
  providerMs: number
  providerCalls: number
  /** The first turn of a tenant pays for opening it (lease, restore, ledger). */
  firstOfTenant: boolean
}

interface TenantSpec {
  readonly index: number
  readonly label: string
  readonly credential: string
  readonly caller: AuthenticatedCaller
  readonly tenant: SeamTenant
}

const percentile = (values: readonly number[], p: number): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]!
}
const median = (values: readonly number[]): number | null => percentile(values, 0.5)
const round = (value: number, digits = 1): number => Number(value.toFixed(digits))
const distribution = (values: readonly number[]): { count: number; p50: number | null; p95: number | null; p99: number | null; max: number | null; mean: number | null } => ({
  count: values.length,
  p50: median(values),
  p95: percentile(values, 0.95),
  p99: percentile(values, 0.99),
  max: values.length === 0 ? null : Math.max(...values),
  mean: values.length === 0 ? null : round(values.reduce((sum, value) => sum + value, 0) / values.length),
})

/** What an HTTP answer says the turn ended as. The expected answer is one `operation` event of the read-only action and no error event. */
function classify(reply: Reply): { outcome: TurnRecord['outcome']; detail: string; sample: string | null; retryAfterMs: number } {
  const retryHeader = Number(reply.headers['retry-after'])
  const retryAfterMs = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader * 1_000 : 0
  if (reply.status !== 200) {
    let code = ''
    try { code = String((JSON.parse(reply.text) as { error?: { code?: unknown } }).error?.code ?? '') } catch { /* not JSON */ }
    if (reply.status === 429 && code === 'quota_exceeded') {
      const body = JSON.parse(reply.text) as { error: { scope?: string; dimension?: string } }
      return { outcome: 'quota_refused', detail: `quota:${body.error.scope ?? '?'}:${body.error.dimension ?? '?'}`, sample: null, retryAfterMs }
    }
    return { outcome: 'unexpected', detail: `http:${reply.status}${code === '' ? '' : `:${code}`}`, sample: reply.text.slice(0, 300), retryAfterMs }
  }
  const events = sseEvents(reply.text).map((entry) => entry.data)
  const error = events.find((event) => event.kind === 'error') as { error?: { code?: string; retryAfterSeconds?: number } } | undefined
  if (error?.error?.code !== undefined) {
    const code = error.error.code
    const hintMs = typeof error.error.retryAfterSeconds === 'number' ? error.error.retryAfterSeconds * 1_000 : retryAfterMs
    return { outcome: 'unexpected', detail: `error:${code}`, sample: JSON.stringify(error).slice(0, 300), retryAfterMs: hintMs }
  }
  const operations = events.filter((event) => event.kind === 'operation') as Array<{ action?: { kind?: string } }>
  const kinds = operations.map((event) => event.action?.kind ?? '?')
  if (operations.length === 1 && kinds[0] === EXPECTED_ACTION_KIND) {
    return { outcome: 'expected', detail: `operation:${EXPECTED_ACTION_KIND}`, sample: null, retryAfterMs: 0 }
  }
  return { outcome: 'unexpected', detail: `events:${events.map((event) => event.kind).join('+') || 'none'}`, sample: reply.text.slice(0, 300), retryAfterMs: 0 }
}

// ---- the run ------------------------------------------------------------------------------------------------

interface Sample {
  readonly label: 'start' | 'load' | 'end'
  readonly atMs: number
  readonly processes: number
  readonly portTrees: number
  readonly treeRssMiB: number
  readonly ownRssMiB: number
  readonly fds: number
  readonly openTenants: number
  readonly activeTurns: number
  readonly ticketsActive: number
  readonly ticketsTracked: number
  readonly availableMiB: number
  readonly swapUsedMiB: number
  readonly scratchEntries: number
  readonly plannerScratch: number
  /** `exit` listeners on this process: one is added per planner port and nothing takes it back. */
  readonly exitListeners: number
  readonly heapUsedMiB: number
}

interface RunReport {
  readonly [key: string]: unknown
}

async function runProbe(config: ProbeConfig): Promise<{ report: RunReport; holds: boolean }> {
  // The replica is configured by its environment; this probe leaves that environment exactly as a deployment that
  // said nothing would find it, whatever the shell that started it had set.
  const removedEnv: string[] = []
  for (const name of ['GOTRY_BOOKING_COPILOT_BOOT_ADMISSION', 'GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS', 'GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS', 'GOTRY_BOOKING_COPILOT_WARMUP']) {
    if (process.env[name] !== undefined) { removedEnv.push(`${name}=${process.env[name]}`); delete process.env[name] }
  }

  const root = mkdtempSync(join(tmpdir(), 'gotry-sustained-load-'))
  const scratchTmp = join(root, 'tmp')
  const stateRoot = join(root, 'state')
  mkdirSync(scratchTmp, { recursive: true })
  mkdirSync(stateRoot, { recursive: true })
  const previousTmpdir = process.env.TMPDIR
  // The planner's own scratch directories live under the process's temporary directory; this run gets one of its own.
  process.env.TMPDIR = scratchTmp

  const startedAt = performance.now()
  // What this process already had below it before anything of the run started (the runner's own service processes).
  const baselineTree = ownTree()
  // What this process had on `exit` before anything of the run started: a port that closes must give its own back.
  const baselineExitListeners = process.listenerCount('exit')
  const availableAtStart = availableMiB()
  const swapAtStart = swapUsedMiB()
  let aborted: string | undefined
  if (availableAtStart < config.memoryFloorMiB) aborted = `reclaimable memory was ${availableAtStart} MiB before anything started, under the ${config.memoryFloorMiB} MiB floor`

  const stub = await startStubUpstream(config.providerLatencyMs)
  const broker = await startLlmCredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${stub.port}/v1`, upstreamApiKey: 'unused-key' })
  const hub = new ObservabilityHub()

  const turnStore = new AsyncLocalStorage<{ key: string }>()
  const records = new Map<string, TurnRecord>()
  const recordOf = (key: string | undefined): TurnRecord | undefined => (key === undefined ? undefined : records.get(key))

  // The gate's events, attributed to the turn that caused them. A queued waiter is tagged in its own async context; an
  // admission from the line is not (it fires in the context of whoever released a slot), so it is matched to the head
  // of the queue this probe keeps in the gate's own order, and the match is checked against the gate's own waitedMs.
  const queuedLine: Array<{ key: string; queuedAt: number }> = []
  const gateCounters = { unattributedQueued: 0, unattributedAdmitted: 0, unattributedRefused: 0, mismatchedAdmissions: 0 }
  hub.subscribe((record) => {
    if (record.kind !== 'boot_admission') return
    const at = performance.now()
    const event = record.event
    if (event.outcome === 'queued') {
      const key = turnStore.getStore()?.key
      if (key === undefined) { gateCounters.unattributedQueued += 1; return }
      queuedLine.push({ key, queuedAt: at })
      return
    }
    if (event.outcome === 'refused') {
      const key = turnStore.getStore()?.key
      if (key === undefined) { gateCounters.unattributedRefused += 1; return }
      const index = queuedLine.findIndex((entry) => entry.key === key)
      if (index >= 0) queuedLine.splice(index, 1)
      const turn = recordOf(key)
      if (turn) turn.gateRefusals += 1
      return
    }
    if (event.outcome !== 'admitted') return
    const head = queuedLine.shift()
    if (head !== undefined) {
      if (Math.abs((at - head.queuedAt) - event.waitedMs) > 100) gateCounters.mismatchedAdmissions += 1
      const turn = recordOf(head.key)
      if (turn) { turn.gateWaits.push(event.waitedMs); turn.portsAdmitted += 1 }
      return
    }
    const key = turnStore.getStore()?.key
    if (key === undefined) { gateCounters.unattributedAdmitted += 1; return }
    const turn = recordOf(key)
    if (turn) { turn.gateWaits.push(event.waitedMs); turn.portsAdmitted += 1 }
  })

  // The production composition root, called the way a deployment calls it: no gate, no planner, no port of its own.
  const provider = createDshTenantPlannerProvider(
    {
      llmTickets: broker,
      env: { PATH: process.env.PATH ?? '', TMPDIR: scratchTmp, DEEPSEEK_PROVIDER: 'gateway-chat', DEEPSEEK_MODEL: MODEL },
      // What the regression form says and a deployment does not; see `--smoke` above.
      ...(config.mode === 'smoke' ? { ...UNHURRIED_PLANNER, resourceLimits: unhurriedPlannerLimits() } : {}),
    },
    undefined,
    { env: {}, hub },
  )
  // The observer of the planner's own facts: the composition root's per-tenant `reportTurnMetric`/`reportUsage` tap,
  // which also calls the tenancy's own, plus the async-context tag that says which turn a fact belongs to.
  const planners: TenantPlannerProvider = {
    async forTenant(context: TenantPlannerContext): Promise<BookingPlannerSessionFactory> {
      const factory = await provider.forTenant({
        ...context,
        reportUsage: (model, usage) => {
          const turn = recordOf(turnStore.getStore()?.key)
          if (turn) { turn.usageReports += 1; turn.usageTokens += usage.inputTokens + usage.outputTokens }
          context.reportUsage(model, usage)
        },
        reportTurnMetric: (metric) => {
          const turn = recordOf(turnStore.getStore()?.key)
          if (turn) { turn.metric = metric; turn.metricCount += 1 }
          context.reportTurnMetric?.(metric)
        },
      })
      return (task) => {
        const session: BookingPlannerSession = factory(task)
        return {
          next: (input) => turnStore.run({ key: input.task.taskId }, () => session.next(input)),
          ...(session.close ? { close: () => session.close!() } : {}),
        }
      }
    },
    close: () => provider.close(),
    snapshot: () => provider.snapshot?.() ?? null,
  }

  const leases = new SqliteLeaseStore({ path: join(root, 'leases.db') })
  const router = new TenantRouter({
    stateRoot, replicaId: 'sustained-load-probe', leases, durable: new DirDurableStore(join(root, 'durable')),
    onEvent: hub.onEvent, onFence: hub.onFence,
  })
  const policy = config.quota === 'lifted' ? LIFTED_QUOTA_POLICY : DEFAULT_QUOTA_POLICY
  const quotas = new TenantQuotas({ policy, priceTable: PRICE_TABLE, model: MODEL, onRefusal: hub.onQuotaRefusal })

  const orgs = Array.from({ length: Math.max(1, Math.min(config.orgs, config.tenants)) }, (_value, index) => `org${index + 1}`)
  const keyring = new StaticOrganizationKeyring(Object.fromEntries(orgs.map((org, index) => [org, Buffer.alloc(32, 0x31 + index)])))
  const callers = new Map<string, AuthenticatedCaller>()
  const specs: TenantSpec[] = Array.from({ length: config.tenants }, (_value, index) => {
    const organization = orgs[index % orgs.length]!
    const subject = `user${String(index + 1).padStart(3, '0')}`
    const label = `${organization}-${subject}`
    const credential = `sl-cred-${label}`
    const caller: AuthenticatedCaller = { organization, issuer: `https://idp.${organization}.example`, subject, scope: 'booking:read' }
    callers.set(credential, caller)
    return { index, label, credential, caller, tenant: deriveSeamTenant(caller, keyring) }
  })
  const authenticator: CallerAuthenticator = {
    authenticate(request) {
      const match = /^Bearer (sl-cred-[a-z0-9-]+)$/.exec(String(request.headers.authorization ?? ''))
      return match ? callers.get(match[1]!) ?? null : null
    },
  }
  const tenancy = new BookingTenancy({ authenticator, keyring, router, quotas, planners })
  const server = await startBookingCopilotServer({ tenancy, ingressMode: 'bff-bound-turn-only', host: '127.0.0.1', port: 0 })
  const endpoint = `http://127.0.0.1:${server.port}/a2a/booking-copilot/turn`
  const schemaHeaders = { 'x-booking-surface-version': BOOKING_SURFACE_SCHEMA_VERSION, 'x-booking-surface-schema-sha256': BOOKING_SURFACE_SCHEMA_SHA256 }

  const samples: Sample[] = []
  const sample = (label: Sample['label']): Sample => {
    const tree = ownTree()
    // With `--expose-gc` a sample reads the heap after a collection, so that what it reports is what is retained
    // rather than what has not been collected yet. Without it the figure is whatever the last collection left.
    collect?.()
    const entry: Sample = {
      label,
      atMs: Math.round(performance.now() - startedAt),
      processes: tree.processes,
      portTrees: tree.portTrees,
      treeRssMiB: tree.rssMiB,
      ownRssMiB: Math.round(process.memoryUsage.rss() / MIB),
      fds: fdCount(),
      openTenants: router.openCount(),
      activeTurns: quotas.snapshot().globalActiveTurns,
      ticketsActive: broker.stats().active,
      ticketsTracked: broker.stats().tracked,
      availableMiB: availableMiB(),
      swapUsedMiB: swapUsedMiB(),
      scratchEntries: scratchState(scratchTmp).entries,
      plannerScratch: scratchState(scratchTmp).plannerScratch,
      exitListeners: process.listenerCount('exit'),
      heapUsedMiB: round(process.memoryUsage().heapUsed / MIB),
    }
    samples.push(entry)
    return entry
  }

  let turnCounter = 0
  const firstTurnDone = new Set<string>()
  const stopController = new AbortController()
  let running = false
  /** When the measured load started; the load samples are counted from here. */
  let loadStartedAt: number | null = null
  const stopLoad = (): void => { if (running) { running = false; stopController.abort() } }
  /** The regression form raises the limits of a start and of a turn; here is what went over them all the same. */
  const tooSlow: string[] = []

  async function oneTurn(spec: TenantSpec, warmup: boolean): Promise<TurnRecord> {
    const index = turnCounter++
    const key = `sl-${spec.label}-${String(index).padStart(6, '0')}`
    const record: TurnRecord = {
      key, tenant: spec.label, index, warmup, requestedAt: performance.now(), completedAt: 0, totalMs: 0, httpStatus: 0,
      outcome: 'unexpected', detail: 'unanswered', sample: null, retryAfterMs: 0, gateWaits: [], gateRefusals: 0,
      portsAdmitted: 0, metric: null, metricCount: 0, usageTokens: 0, usageReports: 0, providerMs: 0, providerCalls: 0,
      firstOfTenant: !firstTurnDone.has(spec.label),
    }
    records.set(key, record)
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...schemaHeaders, authorization: `Bearer ${spec.credential}` },
        body: JSON.stringify(userTurn(key, `ctx-${key}`, 'Find hotels')),
      })
      const headers: Reply['headers'] = {}
      response.headers.forEach((value, name) => { headers[name] = value })
      const text = await response.text()
      record.httpStatus = response.status
      const verdict = classify({ status: response.status, headers, text })
      record.outcome = verdict.outcome
      record.detail = verdict.detail
      record.sample = verdict.sample
      record.retryAfterMs = verdict.retryAfterMs
    } catch (error) {
      record.outcome = 'unexpected'
      record.detail = `transport:${(error as Error).name}`
      record.sample = `${(error as Error).message}`.slice(0, 300)
    }
    record.completedAt = performance.now()
    record.totalMs = Math.round(record.completedAt - record.requestedAt)
    if (record.outcome === 'expected') firstTurnDone.add(spec.label)
    if (config.mode === 'smoke') {
      try {
        await assertPrompt(record.metric?.bootMs ?? 0, PLANNER_BOOT_BUDGET_MS, `the start of ${key}`)
        await assertPrompt(record.metric?.elapsedMs ?? 0, PLANNER_TURN_TIMEOUT_MS, `the turn ${key}`)
      } catch (error) { tooSlow.push((error as Error).message) }
    }
    return record
  }

  /** One round: every tenant sends `perTenant` turns at once, `concurrency` at a time. */
  async function runRound(perTenant: number, warmup: boolean): Promise<void> {
    await Promise.all(specs.map(async (spec) => {
      let remaining = perTenant
      const workers = Array.from({ length: Math.min(config.concurrency, perTenant) }, async () => {
        while (remaining > 0) {
          remaining -= 1
          const record = await oneTurn(spec, warmup)
          if (record.retryAfterMs > 0) {
            await sleep(Math.min(record.retryAfterMs, config.maxRetryWaitMs), undefined, { signal: stopController.signal }).catch(() => undefined)
          }
        }
      })
      await Promise.all(workers)
    }))
  }

  /** The timed load: every tenant keeps `concurrency` turns in flight until the deadline. */
  async function timedLoad(deadlineAt: number): Promise<void> {
    loadStartedAt = performance.now()
    await Promise.all(specs.map(async (spec) => {
      const workers = Array.from({ length: config.concurrency }, async () => {
        while (running && performance.now() < deadlineAt) {
          const record = await oneTurn(spec, false)
          if (record.retryAfterMs > 0) {
            await sleep(Math.min(record.retryAfterMs, config.maxRetryWaitMs), undefined, { signal: stopController.signal }).catch(() => undefined)
          }
        }
      })
      await Promise.all(workers)
    }))
  }

  // The sampler: a full sample on the sample interval from the moment the load starts, and the memory floor between
  // samples. It is started before the load, so it must already see `running`.
  running = true
  const sampler = (async () => {
    let nextSampleAt: number | null = null
    while (running) {
      const available = availableMiB()
      if (available < config.memoryFloorMiB && aborted === undefined) {
        aborted = `reclaimable memory fell to ${available} MiB under the ${config.memoryFloorMiB} MiB floor`
        stopLoad()
      }
      if (config.sampleEveryMs > 0 && loadStartedAt !== null) {
        if (nextSampleAt === null) nextSampleAt = loadStartedAt + config.sampleEveryMs
        if (performance.now() >= nextSampleAt) {
          sample('load')
          nextSampleAt += config.sampleEveryMs
        }
      }
      await sleep(5_000)
    }
  })()

  let startSample: Sample | null = null
  if (aborted === undefined) {
    if (config.mode === 'soak') {
      // One turn per tenant first: it opens every tenant, spends the replica's one warm-up tree and pays the cold
      // page cache, so that what the timed load measures is the steady state and the start sample already holds
      // every tenant open.
      await runRound(1, true)
      await sleep(settleMs(config.mode))
      startSample = sample('start')
      if (aborted === undefined) {
        const deadlineAt = performance.now() + config.durationSeconds * 1_000
        await timedLoad(deadlineAt)
      }
    } else {
      await runRound(1, false)
      await sleep(settleMs(config.mode))
      startSample = sample('start')
      if (aborted === undefined && config.turnsPerTenant > 1) {
        loadStartedAt = performance.now()
        await runRound(config.turnsPerTenant - 1, false)
      }
    }
  }
  stopLoad()
  await sampler
  await sleep(settleMs(config.mode))
  const endSample = sample('end')

  // ---- shutdown: the order a deployment uses ----------------------------------------------------------------
  // Every tenant's own ledger, read while the router still holds it: what the turns wrote.
  const ledgerRows = new Map<string, { rows: number; decisionRows: number }>()
  for (const spec of specs) {
    const handle = router.handleOf(spec.tenant.organization, spec.tenant.ledgerTenant)
    if (!handle) continue
    try {
      ledgerRows.set(spec.label, handle.run((ledger) => ({
        rows: (ledger.db.prepare('SELECT seq FROM events').all() as unknown[]).length,
        decisionRows: (ledger.db.prepare('SELECT seq FROM events WHERE payload LIKE ?').all(`%\"kind\":\"${EXPECTED_ACTION_KIND}\"%`) as unknown[]).length,
      })))
    } catch { /* a tenant that is already gone has nothing to read */ }
  }
  const shutdownFailures: string[] = []
  try { await server.close() } catch (error) { shutdownFailures.push(`server: ${(error as Error).message}`) }
  // What the composition's planner session table holds once the listener is closed: nothing, by the drain.
  const sessionsAtEnd = server.plannerSessions?.() ?? null
  const exitListenersAtEnd = process.listenerCount('exit')
  try { await tenancy.close() } catch (error) { shutdownFailures.push(`tenancy: ${(error as Error).message}`) }
  const brokerBeforeClose = broker.stats()
  const gateAtEnd = provider.snapshot?.() ?? null
  const quotaAtEnd = quotas.snapshot()
  const hubAtEnd = hub.snapshot()
  await broker.close().catch((error: unknown) => shutdownFailures.push(`broker: ${(error as Error).message}`))
  await stub.close().catch((error: unknown) => shutdownFailures.push(`stub: ${(error as Error).message}`))
  try { leases.close() } catch (error) { shutdownFailures.push(`leases: ${(error as Error).message}`) }
  const residualProcesses = await waitForQuietTree(15_000)
  const residualTree = ownTree()
  const scratchAtEnd = scratchState(scratchTmp)
  const scratchLeft = scratchAtEnd.names
  if (previousTmpdir === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previousTmpdir
  rmSync(root, { recursive: true, force: true })
  const rootRemoved = !existsSync(root)

  // ---- what the run measured ---------------------------------------------------------------------------------
  for (const request of stub.requests) {
    const turn = recordOf(request.taskKey ?? undefined)
    if (!turn) continue
    turn.providerCalls += 1
    turn.providerMs += Math.round(request.endedAt - request.receivedAt)
  }

  const all = [...records.values()]
  const measured = all.filter((record) => !record.warmup)
  const served = measured.filter((record) => record.outcome === 'expected')
  const classes = new Map<string, { count: number; sample: string | null; outcome: TurnRecord['outcome'] }>()
  for (const record of measured) {
    const entry = classes.get(record.detail)
    if (entry) entry.count += 1
    else classes.set(record.detail, { count: 1, sample: record.sample ?? (record.outcome === 'expected' ? null : `${record.tenant} ${record.key}`), outcome: record.outcome })
  }
  const unexpected = measured.filter((record) => record.outcome === 'unexpected')
  const quotaRefused = measured.filter((record) => record.outcome === 'quota_refused')

  const phases = served.map((record) => {
    const queue = record.gateWaits.reduce((sum, value) => sum + value, 0)
    const handshake = record.metric?.bootMs ?? 0
    const provider = record.providerMs
    return { total: record.totalMs, queue, handshake, provider, rest: Math.max(0, record.totalMs - queue - handshake - provider), planner: record.metric?.elapsedMs ?? 0 }
  })
  const firstServed = served.length === 0 ? null : Math.min(...served.map((record) => record.requestedAt))
  const lastServed = served.length === 0 ? null : Math.max(...served.map((record) => record.completedAt))
  const servedWindowSeconds = firstServed === null || lastServed === null ? 0 : Math.max(1, (lastServed - firstServed) / 1_000)
  const loadSeconds = measured.length === 0 ? 0 : Math.max(1, (Math.max(...measured.map((record) => record.completedAt)) - Math.min(...measured.map((record) => record.requestedAt))) / 1_000)

  const servedWithQueue = phases.filter((phase) => phase.queue > 0).length
  const servedWithoutAMetric = served.filter((record) => record.metric === null).length
  const servedWithoutAProviderCall = served.filter((record) => record.providerCalls === 0).length
  const bootRefused = measured.filter((record) => record.detail === 'error:PLANNER_BOOT_ADMISSION_REFUSED').length
  const retries = served.filter((record) => record.portsAdmitted > 1).length
  const firstTurns = served.filter((record) => record.firstOfTenant)

  const deltas = startSample === null ? null : {
    processes: endSample.processes - startSample.processes,
    portTrees: endSample.portTrees - startSample.portTrees,
    fds: endSample.fds - startSample.fds,
    openTenants: endSample.openTenants - startSample.openTenants,
    ownRssMiB: endSample.ownRssMiB - startSample.ownRssMiB,
    treeRssMiB: endSample.treeRssMiB - startSample.treeRssMiB,
    exitListeners: endSample.exitListeners - startSample.exitListeners,
    heapUsedMiB: round(endSample.heapUsedMiB - startSample.heapUsedMiB),
    scratchEntries: endSample.scratchEntries - startSample.scratchEntries,
  }
  const leakFree = startSample !== null && deltas !== null
    && endSample.processes <= startSample.processes
    && endSample.portTrees <= startSample.portTrees
    && endSample.openTenants <= startSample.openTenants
    && endSample.fds <= startSample.fds + config.fdTolerance
  // What must be gone: every planner tree, every ticket, every planner scratch directory, and the state root itself.
  // What may stay, and is reported by name: the runner's own service processes (they were there before the run) and
  // the per-process temporary directories the toolchain creates lazily inside the isolated directory (one private
  // spill directory of the subprocess runtime, the runner's own caches) — none of which grows with turns.
  const cleanupClean = residualProcesses <= baselineTree.processes && residualTree.portTrees === 0 && brokerBeforeClose.active === 0
    && scratchAtEnd.plannerScratch === 0 && rootRemoved && shutdownFailures.length === 0
  // The regression form asserts correctness and zero leftovers: what each check says is in its name.
  const smokeChecks: Array<{ name: string; ok: boolean; detail: string }> = config.mode === 'smoke' ? [
    { name: 'every turn ended as the expected typed decision', ok: served.length === measured.length && measured.length > 0, detail: `${served.length}/${measured.length}` },
    { name: 'the real port called the stub once per turn, through the real broker', ok: stub.requests.length === served.length && stub.requests.every((request) => request.taskKey !== null) && stub.refused.length === 0 && brokerBeforeClose.forwarded === stub.requests.length, detail: `${stub.requests.length} requests, ${brokerBeforeClose.forwarded} forwarded, ${stub.requests.filter((request) => request.taskKey === null).length} unattributed` },
    { name: 'every turn carried the tools of the profile and one read-only action tool call', ok: stub.requests.every((request) => request.tools > 0) && stub.requests.every((request) => request.path.endsWith('/chat/completions')), detail: `tools ${[...new Set(stub.requests.map((request) => request.tools))].join(',')}, paths ${[...new Set(stub.requests.map((request) => request.path))].join(',')}` },
    { name: 'every tenant ledger holds the decision rows of its turns', ok: specs.every((spec) => (ledgerRows.get(spec.label)?.decisionRows ?? 0) >= config.turnsPerTenant), detail: JSON.stringify(Object.fromEntries(ledgerRows)) },
    { name: 'the boot gate admitted every turn and refused none', ok: (gateAtEnd?.refused ?? 0) === 0 && served.every((record) => record.portsAdmitted === 1), detail: `admitted ${gateAtEnd?.admitted ?? 0}, refused ${gateAtEnd?.refused ?? 0}` },
    { name: 'every turn measured a handshake, a provider call and metered usage', ok: served.every((record) => record.metric !== null && record.providerCalls === 1 && record.usageReports >= 1), detail: `${servedWithoutAMetric} without a metric, ${servedWithoutAProviderCall} without a provider call` },
    { name: 'every start and every turn kept to the limit it has in a deployment, as far as this machine allows', ok: tooSlow.length === 0, detail: tooSlow.join('; ') || `${served.length} turns` },
    { name: 'the decomposition of every turn adds up', ok: phases.every((phase) => phase.queue + phase.handshake + phase.provider + phase.rest >= phase.total - 1), detail: `${phases.length} turns` },
    { name: 'nothing grew between the start and the end sample', ok: leakFree, detail: JSON.stringify(deltas) },
    { name: 'closing a port leaves no exit listener behind', ok: startSample !== null && endSample.exitListeners === startSample.exitListeners && exitListenersAtEnd === baselineExitListeners, detail: `before the run ${baselineExitListeners}, at the start sample ${startSample?.exitListeners ?? 'n/a'}, at the end sample ${endSample.exitListeners}, after the shutdown ${exitListenersAtEnd}` },
    { name: 'the composition holds no planner session once it is closed', ok: sessionsAtEnd !== null && sessionsAtEnd.active === 0 && sessionsAtEnd.closing === 0, detail: JSON.stringify(sessionsAtEnd) },
    { name: 'the shutdown left no planner tree, no ticket, no planner scratch directory and no state root', ok: cleanupClean, detail: JSON.stringify({ residualProcesses, baseline: baselineTree.processes, portTrees: residualTree.portTrees, tickets: brokerBeforeClose.active, plannerScratch: scratchAtEnd.plannerScratch, rootRemoved }) },
  ] : []
  const smokeHolds = smokeChecks.every((check) => check.ok)
  const holds = aborted === undefined && leakFree && cleanupClean && unexpected.length === 0 && measured.length > 0 && smokeHolds

  const report: RunReport = {
    generatedAt: new Date().toISOString(),
    mode: config.mode,
    host: {
      platform: `${platform()}/${process.arch}`, node: process.version, cpus: cpus().length,
      totalMemMiB: Math.round(totalmem() / MIB), availableAtStartMiB: availableAtStart, swapUsedAtStartMiB: swapAtStart,
      availableAtEndMiB: availableMiB(), swapUsedAtEndMiB: swapUsedMiB(), fdLimit: fdLimit(),
    },
    config: {
      tenants: config.tenants, orgs: orgs.length, concurrency: config.concurrency, providerLatencyMs: config.providerLatencyMs,
      durationSeconds: config.durationSeconds, turnsPerTenant: config.turnsPerTenant, quota: config.quota,
      memoryFloorMiB: config.memoryFloorMiB, sampleEveryMs: config.sampleEveryMs, fdTolerance: config.fdTolerance,
      maxRetryWaitMs: config.maxRetryWaitMs, model: MODEL, tool: TOOL_NAME, removedEnv,
      gate: gateAtEnd === null ? null : { maxConcurrentBoots: gateAtEnd.maxConcurrentBoots, maxWaitMs: gateAtEnd.maxWaitMs },
      quotaPolicy: {
        globalConcurrentTurns: policy.globalConcurrentTurns,
        organizationConcurrentTurns: policy.organization.concurrentTurns,
        tenantConcurrentTurns: policy.tenant.concurrentTurns,
        tenantTurnsPerMinute: policy.tenant.turns.limit,
        organizationTurnsPerMinute: policy.organization.turns.limit,
        tenantLlmTokensPerHour: policy.tenant.llm.tokens,
        tenantLedgerBytes: policy.tenant.ledgerBytes,
      },
    },
    turns: {
      // Milliseconds from the start of the measured load, so that when a quota bound the run is visible.
      firstServedAtMs: firstServed === null ? null : Math.round(firstServed - (loadStartedAt ?? startedAt)),
      lastServedAtMs: lastServed === null ? null : Math.round(lastServed - (loadStartedAt ?? startedAt)),
      firstQuotaRefusalAtMs: quotaRefused.length === 0 ? null : Math.round(Math.min(...quotaRefused.map((record) => record.requestedAt)) - (loadStartedAt ?? startedAt)),
      firstUnexpectedAtMs: unexpected.length === 0 ? null : Math.round(Math.min(...unexpected.map((record) => record.requestedAt)) - (loadStartedAt ?? startedAt)),
      warmup: all.length - measured.length,
      requested: measured.length,
      served: served.length,
      quotaRefused: quotaRefused.length,
      unexpected: unexpected.length,
      classes: Object.fromEntries([...classes].map(([detail, entry]) => [detail, { count: entry.count, outcome: entry.outcome, sample: entry.sample }])),
      turnsWithARetryPort: retries,
      bootRefused,
    },
    throughput: {
      servedPerMinuteOverTheLoad: round(served.length / (loadSeconds / 60), 2),
      servedPerMinuteWhileServed: round(served.length / (servedWindowSeconds / 60), 2),
      loadSeconds: round(loadSeconds, 1),
      servedWindowSeconds: round(servedWindowSeconds, 1),
      requestedPerMinute: round(measured.length / (loadSeconds / 60), 2),
    },
    latencyMs: {
      total: distribution(phases.map((phase) => phase.total)),
      queue: distribution(phases.map((phase) => phase.queue)),
      handshake: distribution(phases.map((phase) => phase.handshake)),
      provider: distribution(phases.map((phase) => phase.provider)),
      rest: distribution(phases.map((phase) => phase.rest)),
      plannerElapsed: distribution(phases.map((phase) => phase.planner)),
      firstTurnOfATenant: distribution(firstTurns.map((record) => record.totalMs)),
      servedWithAQueue: servedWithQueue,
      servedWithoutAMetric,
      servedWithoutAProviderCall,
    },
    gate: {
      snapshot: gateAtEnd,
      attribution: gateCounters,
      queueLineLeft: queuedLine.length,
      longestAttributedWaitMs: phases.length === 0 ? null : Math.max(...phases.map((phase) => phase.queue)),
    },
    quotas: {
      refusalsByDimension: hubAtEnd.refusals,
      globalActiveTurnsAtEnd: quotaAtEnd.globalActiveTurns,
      tenants: quotaAtEnd.tenants.map((account) => ({ key: account.key, turnsInWindow: account.turnsInWindow, llmTokens: account.llmTokens, llmCostUsd: account.llmCostUsd, ledgerBytes: account.ledgerBytes, rejected: account.rejected })),
      organizations: quotaAtEnd.organizations.map((account) => ({ key: account.key, turnsInWindow: account.turnsInWindow, llmTokens: account.llmTokens, llmCostUsd: account.llmCostUsd, rejected: account.rejected })),
    },
    stub: {
      requests: stub.requests.length,
      refused: stub.refused,
      unattributed: stub.requests.filter((request) => request.taskKey === null).length,
      withTools: stub.requests.filter((request) => request.tools > 0).length,
      toolsPerRequest: median(stub.requests.map((request) => request.tools)),
      requestBytesMedian: median(stub.requests.map((request) => request.bytes)),
      promptTokensMedian: median(stub.requests.map((request) => request.promptTokens)),
      completionTokensMedian: median(stub.requests.map((request) => request.completionTokens)),
      promptTokensTotal: stub.requests.reduce((sum, request) => sum + request.promptTokens, 0),
      paths: [...new Set(stub.requests.map((request) => request.path))],
      firstByteMsMedian: median(stub.requests.map((request) => Math.round(request.firstByteAt - request.receivedAt))),
      totalMsMedian: median(stub.requests.map((request) => Math.round(request.endedAt - request.receivedAt))),
    },
    broker: { beforeClose: brokerBeforeClose },
    router: { events: hubAtEnd.events, fences: hubAtEnd.fences, openTenantsAtEnd: endSample.openTenants, ledgers: Object.fromEntries(ledgerRows) },
    resources: {
      samples, start: startSample, end: endSample, deltas, leakFree,
      // One `exit` listener per port that the port's own runtime never gives back, as this run saw it.
      exitListenersAdded: startSample === null ? null : endSample.exitListeners - startSample.exitListeners,
      exitListenersPerServedTurn: startSample === null || served.length === 0 ? null : round((endSample.exitListeners - startSample.exitListeners) / served.length, 3),
    },
    cleanup: {
      baselineProcesses: baselineTree.processes, baselineCommands: baselineTree.commands,
      residualProcesses, residualPortTrees: residualTree.portTrees, residualCommands: residualTree.commands,
      ticketsActiveBeforeClose: brokerBeforeClose.active, ticketsTrackedBeforeClose: brokerBeforeClose.tracked,
      plannerScratchLeft: scratchAtEnd.plannerScratch, toolchainTempLeft: scratchLeft.filter((name) => !name.startsWith(PLANNER_SCRATCH_PREFIX)),
      rootRemoved, shutdownFailures, clean: cleanupClean,
      // What the replica itself gave back: the `exit` hooks of the ports it closed, and the planner sessions it held.
      exitListenersBeforeTheRun: baselineExitListeners, exitListenersAfterShutdown: exitListenersAtEnd,
      plannerSessionsAfterShutdown: sessionsAtEnd,
    },
    ...(smokeChecks.length === 0 ? {} : { smokeChecks }),
    ...(aborted === undefined ? {} : { aborted }),
    holds,
  }

  // What this probe's own bookkeeping holds, measured by dropping it: what stays is the replica's. The turn records,
  // the lists built from them and the stub's own request records are the probe's, not the product's, and they are the
  // only thing it keeps per turn. `phases` is one of those lists — one object a served turn — and it was missing from
  // this drop until the heap snapshot of a 900 s run showed one 72-byte object a turn still in the heap after it.
  const turnsRecorded = all.length
  collect?.()
  const heapUsedBeforeDropMiB = round(process.memoryUsage().heapUsed / MIB)
  records.clear()
  for (const list of [all, measured, served, quotaRefused, unexpected, firstTurns, phases, stub.requests, stub.refused, queuedLine]) list.length = 0
  const gcRan = typeof collect === 'function'
  collect?.()
  const heapUsedAfterDropMiB = round(process.memoryUsage().heapUsed / MIB)
  const probeRetention = { turnsRecorded, heapUsedBeforeDropMiB, heapUsedAfterDropMiB, gcRan, bytesPerTurnDropped: turnsRecorded === 0 ? null : Math.round(((heapUsedBeforeDropMiB - heapUsedAfterDropMiB) * MIB) / turnsRecorded) }

  let retentionDiagnosis: Record<string, unknown> | undefined
  if (DIAGNOSE_RETENTION) {
    const before = process.memoryUsage().heapUsed
    const listeners = process.listeners('exit').length
    process.removeAllListeners('exit')
    collect?.()
    const after = process.memoryUsage().heapUsed
    retentionDiagnosis = {
      exitListenersRemoved: listeners,
      heapUsedBeforeMiB: round(before / MIB),
      heapUsedAfterMiB: round(after / MIB),
      bytesPerListener: listeners === 0 ? null : Math.round((before - after) / listeners),
      note: 'measured after the run, after this probe dropped its own records; what still remains is the replica\'s own',
    }
  }
  const HEAP_SNAPSHOT_PATH = flagValue('heap-snapshot')
  if (HEAP_SNAPSHOT_PATH !== undefined) {
    const { writeHeapSnapshot } = await import('node:v8')
    writeHeapSnapshot(HEAP_SNAPSHOT_PATH)
  }
  return {
    report: { ...report, probeRetention, ...(retentionDiagnosis === undefined ? {} : { retentionDiagnosis }) },
    holds,
  }
}

// ---- output --------------------------------------------------------------------------------------------------

const { report, holds } = await runProbe(CONFIG)
const jsonPath = CONFIG.jsonPath
if (jsonPath !== undefined) writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8' })

const turns = report.turns as { requested: number; served: number; quotaRefused: number; unexpected: number; classes: Record<string, { count: number; sample: string | null }> }
const throughput = report.throughput as { servedPerMinuteOverTheLoad: number; servedPerMinuteWhileServed: number }
const latency = report.latencyMs as Record<string, { p50: number | null; p95: number | null; p99: number | null; count: number }>
const resources = report.resources as { start: Sample | null; end: Sample; deltas: Record<string, number> | null }
const cleanup = report.cleanup as { residualProcesses: number; ticketsActiveBeforeClose: number; scratchLeft: string[]; shutdownFailures: string[] }
const aborted = report.aborted as string | undefined

console.log(`tenant sustained load probe (${CONFIG.mode}): ${CONFIG.tenants} tenants in ${(report.config as { orgs: number }).orgs} organizations, ${CONFIG.concurrency} turns in flight each, provider latency ${CONFIG.providerLatencyMs} ms, quota ${CONFIG.quota}${CONFIG.mode === 'soak' ? `, ${CONFIG.durationSeconds} s` : `, ${CONFIG.turnsPerTenant} turns a tenant`}`)
console.log(`turns: ${turns.requested} requested, ${turns.served} served, ${turns.quotaRefused} refused by a quota, ${turns.unexpected} unexpected`)
for (const [detail, entry] of Object.entries(turns.classes)) console.log(`  ${detail}: ${entry.count}${entry.sample === null ? '' : ` — ${entry.sample}`}`)
console.log(`throughput: ${throughput.servedPerMinuteOverTheLoad} served turns a minute over the load, ${throughput.servedPerMinuteWhileServed} while turns were being served`)
for (const phase of ['total', 'queue', 'handshake', 'provider', 'rest'] as const) {
  const values = latency[phase]!
  console.log(`  ${phase}: p50 ${values.p50} / p95 ${values.p95} / p99 ${values.p99} ms (${values.count} turns)`)
}
console.log(`resources: start ${JSON.stringify(resources.start)}`)
console.log(`resources: end   ${JSON.stringify(resources.end)}`)
console.log(`deltas: ${JSON.stringify(resources.deltas)}`)
console.log(`cleanup: ${JSON.stringify(cleanup)}`)
for (const check of (report.smokeChecks as Array<{ name: string; ok: boolean; detail: string }> | undefined) ?? []) {
  console.log(`  ${check.ok ? 'ok  ' : 'FAIL'} - ${check.name} (${check.detail})`)
}
if (aborted !== undefined) console.log(`ABORTED: ${aborted}`)
if (jsonPath !== undefined) console.log(`report: ${jsonPath}`)
console.log(holds ? 'PROBE HELD: every turn ended as the expected typed decision or a typed quota refusal, nothing grew, nothing was left behind' : 'PROBE FAILED: see the classes, the deltas and the cleanup above')
process.exit(holds ? 0 : 1)
