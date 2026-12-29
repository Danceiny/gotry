/**
 * The production composition root of the AaaS planner: a boot gate on by default, the quota caps the capacity baseline
 * measured, and a turn the gate turned away before it started anything (AaaS, #674; docs/rfc/aaas-rfc.md §4.8;
 * docs/ops/aaas-capacity-baseline.md §3).
 *
 * The gate and the warm-up mode existed before this lane, but nothing built a gate: it had to be passed in, and the
 * shipped concurrency caps were numbers this class of node cannot serve. These checks pin what a replica now does
 * without being asked:
 *
 *   W  wiring: one gate per replica from the environment, shared by every tenant's planner; a caller's own gate wins;
 *      a value that is not a positive integer, a mode that is neither on nor off, and a gate that could never admit a
 *      warming port's two trees all fail when the provider is constructed, before any planner exists; the startup line
 *      names the effective numbers; `off` leaves the planner options word for word as they were; the shared
 *      single-ledger form is untouched
 *   O  observability: what the gate reports reaches an `ObservabilityHub` the caller gave and renders in a
 *      `MetricsSink`; without a hub the gate still works; `snapshot()` is the operator's read of it
 *   Q  quotas: the shipped policy is the measured one, and the caps bind where they say they do
 *   M  metering: a turn the gate refused before it started anything is charged nothing, an ordinary turn that
 *      reported nothing is still charged the worst case, and a refusal that came after an earlier unproven attempt of
 *      the same turn is still charged — the judgment is the planner's own facts for that turn, never the error code
 *   R  the real planner through the real provider: the `[booking-copilot] planner metric:` line is still written
 *
 * Everything is offline except R, which boots one real planner tree against an address nothing listens on and makes no
 * model call. State, planner scratch directories and the temporary directory are this run's own.
 *
 * Run: cd ts && npx tsx scripts/tenant-boot-admission-wiring-tests.ts
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createDshTenantPlannerProvider,
  DEFAULT_TENANT_PLANNER_RESOURCE_LIMITS,
  startBookingCopilotFromEnvironment,
} from '../src/booking-surface/startup.ts'
import type { DshEmbeddedBookingPlannerHandle, DshEmbeddedBookingPlannerOptions, DshPlannerTurnMetric } from '../src/booking-surface/dsh-planner.ts'
import type { BookingPlannerDecision, BookingPlannerSessionFactory } from '../src/booking-surface/runtime.ts'
import type { TenantPlannerContext, TenantPlannerProvider } from '../src/booking-surface/tenancy.ts'
import { PlannerBootAdmissionRefused, PlannerBootGate } from '../src/tenant-seam/boot-admission.ts'
import { startLlmCredentialBroker } from '../src/tenant-seam/llm-broker.ts'
import { DEFAULT_QUOTA_POLICY, deriveSeamTenant, QuotaExceededError, StaticOrganizationKeyring, TenantQuotas } from '../src/tenant-seam/index.ts'
import { ObservabilityHub } from '../src/tenant-state/observability.ts'
import { MetricsSink } from '../src/tenant-state/metrics-sink.ts'
import { HANG_GUARD_MS, until } from './busy-machine-helper.ts'
import { makeFleet, makeService, MODEL, PRICE_TABLE, ROOMY, searchRunDecision, tenantOf, unhurriedPlannerLimits, userTurn, type Service } from './tenant-seam-test-kit.ts'

// Every managed port registers a process-exit hook.
process.setMaxListeners(100)

const scratch = mkdtempSync(join(tmpdir(), 'gotry-boot-admission-wiring-'))
const scratchTmp = join(scratch, 'tmp')
mkdirSync(scratchTmp, { recursive: true })
const previousTmpdir = process.env.TMPDIR
process.env.TMPDIR = scratchTmp
const previousWarmup = process.env.GOTRY_BOOKING_COPILOT_WARMUP

let passed = 0
const only = process.env.GOTRY_TEST_ONLY
async function check(label: string, assertion: () => void | Promise<void>): Promise<void> {
  if (only && !label.startsWith(only)) return
  await assertion()
  passed += 1
  console.log(`  ok - ${label}`)
}

// ---- fixtures ----------------------------------------------------------------------------------

/** A planner factory that is not the real one: it records the options it was handed and hands back the session the check scripts. */
function doublePlanner(sessionOf: (options: DshEmbeddedBookingPlannerOptions) => BookingPlannerSessionFactory): {
  create: (options: DshEmbeddedBookingPlannerOptions) => Promise<DshEmbeddedBookingPlannerHandle>
  seen: DshEmbeddedBookingPlannerOptions[]
} {
  const seen: DshEmbeddedBookingPlannerOptions[] = []
  return {
    seen,
    create: async (options) => {
      seen.push(options)
      return { plannerFactory: sessionOf(options), close: async () => undefined }
    },
  }
}

/** A session that answers at once, the way an injected suite planner does. */
const answering: BookingPlannerSessionFactory = () => ({ next: async () => [] as BookingPlannerDecision[], close: async () => undefined })

function contextOf(name: string, extra: Partial<TenantPlannerContext> = {}): TenantPlannerContext {
  const tenantRoot = join(scratch, 'tenants', name)
  mkdirSync(tenantRoot, { recursive: true })
  return { tenantRoot, cachePartition: `pc-${'a'.repeat(32)}`, reportUsage: () => undefined, ...extra }
}

/** What the composition root writes to stderr while it is being constructed. */
function captureStderr<T>(run: () => T): { value: T; lines: string[] } {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array): boolean => { lines.push(String(chunk)); return true }) as typeof process.stderr.write
  try {
    return { value: run(), lines }
  } finally {
    process.stderr.write = original
  }
}

function turnMetric(overrides: Partial<DshPlannerTurnMetric> = {}): DshPlannerTurnMetric {
  return {
    outcome: 'operation',
    decisionSource: 'model',
    elapsedMs: 1,
    harnessRunCount: 1,
    modelStepCount: 1,
    schemaRejectedCallCount: 0,
    firstPassValid: false,
    schemaRepairedValid: false,
    proseNudgeRecovered: false,
    repairedValid: false,
    ...overrides,
  }
}

/** The operator's read of a provider's gate: `null` when it has none. */
const snapshotOf = (provider: TenantPlannerProvider) => provider.snapshot!()

/** The same read for a provider that is known to gate. */
function gateOf(provider: TenantPlannerProvider) {
  const snapshot = snapshotOf(provider)
  assert.ok(snapshot !== null, 'this provider has a gate')
  return snapshot
}

const STARTUP_LINE = '[gotry-booking-copilot] planner boot admission: '
const METRIC_LINE = '[booking-copilot] planner metric:'
const cleanups: Array<() => void | Promise<void>> = []

// ---- W: wiring --------------------------------------------------------------------------------

console.log('W  wiring')

await check('W1 one gate per replica: every tenant planner of the provider is given the same gate, at the documented defaults', async () => {
  const double = doublePlanner(() => answering)
  const provider = createDshTenantPlannerProvider({}, double.create, { env: {} })
  await provider.forTenant(contextOf('w1-a'))
  await provider.forTenant(contextOf('w1-b'))
  assert.equal(double.seen.length, 2)
  const gate = double.seen[0]!.bootAdmission
  assert.ok(gate instanceof PlannerBootGate, 'the planner options carry a gate')
  assert.equal(double.seen[1]!.bootAdmission, gate, 'one call is one replica: the second tenant got the first tenant\'s gate')
  assert.equal(gate.maxConcurrentBoots, 4)
  assert.equal(gate.maxWaitMs, 8_000)
  assert.equal(typeof double.seen[0]!.onMetric, 'function', 'and the hook the tenancy meters through')
  assert.deepEqual(gateOf(provider), {
    maxConcurrentBoots: 4, maxWaitMs: 8_000, booting: 0, queued: 0, admitted: 0, refused: 0, lastWaitMs: 0, longestWaitMs: 0, meanBootMs: null,
  })
  await provider.close()
})

await check('W2 the environment configures it: unset or empty is the default, an explicit value is used', async () => {
  const cases: Array<[Record<string, string | undefined>, number, number]> = [
    [{}, 4, 8_000],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION: 'on' }, 4, 8_000],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '2', GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '1500' }, 2, 1_500],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '' }, 4, 8_000],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '  ' }, 4, 8_000],
  ]
  for (const [env, boots, wait] of cases) {
    const double = doublePlanner(() => answering)
    const provider = createDshTenantPlannerProvider({}, double.create, { env })
    await provider.forTenant(contextOf(`w2-${boots}-${wait}`))
    assert.equal(double.seen[0]!.bootAdmission!.maxConcurrentBoots, boots, JSON.stringify(env))
    assert.equal(double.seen[0]!.bootAdmission!.maxWaitMs, wait, JSON.stringify(env))
    await provider.close()
  }
})

await check('W3 a value that is not a positive integer, or a mode that is neither on nor off, fails when the provider is constructed', async () => {
  const double = doublePlanner(() => answering)
  const cases: Array<[Record<string, string | undefined>, RegExp]> = [
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION: 'yes' }, /booking_copilot_boot_admission_mode_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION: '0' }, /booking_copilot_boot_admission_mode_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION: 'ON' }, /booking_copilot_boot_admission_mode_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '0' }, /booking_copilot_boot_admission_max_concurrent_boots_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '-1' }, /booking_copilot_boot_admission_max_concurrent_boots_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '1.5' }, /booking_copilot_boot_admission_max_concurrent_boots_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: 'four' }, /booking_copilot_boot_admission_max_concurrent_boots_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: 'Infinity' }, /booking_copilot_boot_admission_max_concurrent_boots_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '0' }, /booking_copilot_boot_admission_max_wait_ms_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '-3' }, /booking_copilot_boot_admission_max_wait_ms_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '2.5' }, /booking_copilot_boot_admission_max_wait_ms_invalid/],
    [{ GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: 'soon' }, /booking_copilot_boot_admission_max_wait_ms_invalid/],
  ]
  for (const [env, expected] of cases) {
    assert.throws(() => createDshTenantPlannerProvider({}, double.create, { env }), expected, JSON.stringify(env))
    // A caller that brought its own gate is not exempt: the knobs are still read, so a typo is still a named error.
    assert.throws(
      () => createDshTenantPlannerProvider({ bootAdmission: new PlannerBootGate({ maxConcurrentBoots: 4, maxWaitMs: 100 }) }, double.create, { env }),
      expected,
      `with a caller's own gate: ${JSON.stringify(env)}`,
    )
  }
  assert.equal(double.seen.length, 0, 'nothing was created, so nothing was started')
})

await check('W4 a gate that could never admit a warming port\'s two trees fails at construction, under the name the planner itself uses', async () => {
  const double = doublePlanner(() => answering)
  const tooSmall = /booking_planner_boot_admission_too_small/
  const one = { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '1' }
  // The warm-up mode is resolved exactly as the planner resolves it: the option first, then the process environment.
  delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
  try {
    assert.throws(() => createDshTenantPlannerProvider({}, double.create, { env: one }), tooSmall, 'warming once per replica, the production default')
    assert.throws(() => createDshTenantPlannerProvider({ warmup: 'always' }, double.create, { env: one }), tooSmall)
    assert.throws(
      () => createDshTenantPlannerProvider({ bootAdmission: new PlannerBootGate({ maxConcurrentBoots: 1, maxWaitMs: 100 }) }, double.create, { env: {} }),
      tooSmall,
      'a caller\'s own gate is the same configuration and is refused the same way',
    )
    assert.doesNotThrow(() => createDshTenantPlannerProvider({ warmup: 'off' }, double.create, { env: one }), 'a port that starts one tree needs one slot')
    assert.doesNotThrow(() => createDshTenantPlannerProvider({}, double.create, { env: { ...one, GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '2' } }))
    process.env.GOTRY_BOOKING_COPILOT_WARMUP = '0'
    assert.doesNotThrow(() => createDshTenantPlannerProvider({}, double.create, { env: one }), 'the environment can turn the warm-up off')
  } finally {
    if (previousWarmup === undefined) delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
    else process.env.GOTRY_BOOKING_COPILOT_WARMUP = previousWarmup
  }
  assert.equal(double.seen.length, 0)
})

await check('W5 the startup line names the effective gate, the turn deadline and whether the wait budget reaches it', async () => {
  const double = doublePlanner(() => answering)
  const defaulted = captureStderr(() => createDshTenantPlannerProvider({}, double.create, { env: {} }))
  assert.equal(defaulted.lines.length, 1, `one line, got ${JSON.stringify(defaulted.lines)}`)
  assert.ok(defaulted.lines[0]!.startsWith(STARTUP_LINE))
  assert.deepEqual(JSON.parse(defaulted.lines[0]!.slice(STARTUP_LINE.length)), {
    maxConcurrentBoots: 4, maxWaitMs: 8_000, turnTimeoutMs: 12_000, maxWaitCoversTurnDeadline: false, source: 'env',
  })
  // A wait budget at or past the turn deadline is not an error: a short queue is still served. It is only said out loud.
  const long = captureStderr(() => createDshTenantPlannerProvider({ turnTimeoutMs: 5_000 }, double.create, {
    env: { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '8', GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '30000' },
  }))
  assert.deepEqual(JSON.parse(long.lines[0]!.slice(STARTUP_LINE.length)), {
    maxConcurrentBoots: 8, maxWaitMs: 30_000, turnTimeoutMs: 5_000, maxWaitCoversTurnDeadline: true, source: 'env',
  })
  const own = captureStderr(() => createDshTenantPlannerProvider({ bootAdmission: new PlannerBootGate({ maxConcurrentBoots: 3, maxWaitMs: 900 }) }, double.create, { env: {} }))
  assert.deepEqual(JSON.parse(own.lines[0]!.slice(STARTUP_LINE.length)), {
    maxConcurrentBoots: 3, maxWaitMs: 900, turnTimeoutMs: 12_000, maxWaitCoversTurnDeadline: false, source: 'caller',
  })
  const off = captureStderr(() => createDshTenantPlannerProvider({}, double.create, { env: { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION: 'off' } }))
  assert.deepEqual(off.lines, [], 'a replica without a gate has nothing to report')
})

await check('W6 a caller\'s own gate is the one every tenant gets, and the environment builds nothing', async () => {
  const double = doublePlanner(() => answering)
  const mine = new PlannerBootGate({ maxConcurrentBoots: 6, maxWaitMs: 2_500 })
  const provider = createDshTenantPlannerProvider({ bootAdmission: mine }, double.create, { env: { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '9' } })
  await provider.forTenant(contextOf('w6-a'))
  await provider.forTenant(contextOf('w6-b'))
  assert.equal(double.seen[0]!.bootAdmission, mine)
  assert.equal(double.seen[1]!.bootAdmission, mine)
  assert.equal(gateOf(provider).maxConcurrentBoots, 6, 'the environment\'s 9 was never used')
  await provider.close()
})

await check('W7 off leaves the planner options word for word as they were: no gate, no hook, no startup line', async () => {
  const base = { turnTimeoutMs: 5_000, cachePartition: `pc-${'0'.repeat(32)}`, env: { PATH: process.env.PATH } }
  const context = contextOf('w7')
  const off = doublePlanner(() => answering)
  const captured = captureStderr(() => createDshTenantPlannerProvider(base, off.create, { env: { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION: 'off' } }))
  await captured.value.forTenant(context)
  assert.deepEqual(off.seen[0], {
    ...base,
    resourceLimits: DEFAULT_TENANT_PLANNER_RESOURCE_LIMITS,
    cachePartition: context.cachePartition,
    stateRoot: context.tenantRoot,
  })
  assert.equal(snapshotOf(captured.value), null)
  assert.deepEqual(captured.lines, [])

  const on = doublePlanner(() => answering)
  await createDshTenantPlannerProvider(base, on.create, { env: {} }).forTenant(context)
  assert.deepEqual(Object.keys(on.seen[0]!).sort(), [...Object.keys(off.seen[0]!), 'bootAdmission', 'onMetric'].sort(), 'the default adds exactly these two keys')
})

await check('W8 the shared single-ledger form is untouched: it still builds a planner with no gate and no hook', async () => {
  const seen: DshEmbeddedBookingPlannerOptions[] = []
  const captured = captureStderr(() => startBookingCopilotFromEnvironment(
    { GOTRY_BOOKING_COPILOT_API_KEY: 'unused-key', GOTRY_BOOKING_COPILOT_STATE_ROOT: join(scratch, 'shared') },
    {
      ensureLedger: () => ({ close() {} }) as never,
      runtimeFactory: () => ({} as never),
      createPlanner: async (options) => { seen.push(options); return { plannerFactory: answering, close: async () => undefined } },
      startServer: async () => ({ server: {} as never, port: 1, close: async () => undefined }),
    },
  ))
  const handle = await captured.value
  assert.equal(seen.length, 1)
  assert.equal('bootAdmission' in seen[0]!, false)
  assert.equal('onMetric' in seen[0]!, false)
  assert.deepEqual(captured.lines, [], 'and says nothing about a gate it does not have')
  await handle.close()
})

await check('W9 the hook the tenancy meters through never breaks a turn: a caller\'s onMetric that throws still leaves the fact delivered, and writes no line of its own', async () => {
  const seen: DshPlannerTurnMetric[] = []
  const reported: DshPlannerTurnMetric[] = []
  const double = doublePlanner((options) => () => ({
    next: async () => {
      options.onMetric!(turnMetric({ outcome: 'boot_refused', harnessRunCount: 0, modelStepCount: 0 }))
      return [] as BookingPlannerDecision[]
    },
    close: async () => undefined,
  }))
  const provider = createDshTenantPlannerProvider({ onMetric: (metric) => { seen.push(metric); throw new Error('a broken observer') } }, double.create, { env: {} })
  const session = (await provider.forTenant(contextOf('w9', { reportTurnMetric: (metric) => reported.push(metric) })))({ taskId: 'w9' } as never)
  const lines: string[] = []
  const originalInfo = console.info
  console.info = (...args: unknown[]): void => { lines.push(args.map((value) => String(value)).join(' ')) }
  try {
    assert.deepEqual(await session.next({} as never), [])
  } finally {
    console.info = originalInfo
  }
  assert.equal(seen.length, 1, 'the caller\'s own hook was called')
  assert.equal(reported.length, 1, 'and the fact reached the tenancy first')
  assert.deepEqual(lines.filter((line) => line.startsWith(METRIC_LINE)), [], 'a planner handed an onMetric of its own never wrote the line, and neither did the composition root')
  await provider.close()
})

// ---- O: observability -------------------------------------------------------------------------

console.log('O  observability')

await check('O1 what the provider\'s gate reports reaches the hub the caller gave, and renders in a MetricsSink', async () => {
  const hub = new ObservabilityHub()
  const sink = new MetricsSink({ hub, maxTenants: 1 })
  const double = doublePlanner(() => answering)
  const provider = createDshTenantPlannerProvider({}, double.create, { env: { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '2', GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '40' }, hub })
  await provider.forTenant(contextOf('o1'))
  const gate = double.seen[0]!.bootAdmission!
  const holder = await gate.acquire(2)
  const refused = await gate.acquire().then(() => undefined, (error: unknown) => error)
  assert.ok(refused instanceof PlannerBootAdmissionRefused)
  assert.match(sink.render(), /^gotry_aaas_planner_boot_refusals_total 1$/m)
  holder.release()
  const next = await gate.acquire()
  next.release()
  assert.match(sink.render(), /^gotry_aaas_planner_boot_admissions_total 2$/m)
  assert.deepEqual(hub.snapshot().bootAdmission, { admitted: 2, refused: 1, queueDepth: 0, booting: 0, lastWaitMs: 0, maxWaitMs: 0 })
  assert.equal(gateOf(provider).refused, 1)
  sink.unsubscribe()
  await provider.close()
})

await check('O2 without a hub the gate still works, and snapshot() is the operator\'s read of it', async () => {
  const double = doublePlanner(() => answering)
  const provider = createDshTenantPlannerProvider({}, double.create, { env: { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '2', GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '5000' } })
  await provider.forTenant(contextOf('o2'))
  const gate = double.seen[0]!.bootAdmission!
  const holder = await gate.acquire(2)
  const waiting = gate.acquire()
  const whileQueued = gateOf(provider)
  assert.equal(whileQueued.booting, 2)
  assert.equal(whileQueued.queued, 1)
  assert.notEqual(gateOf(provider), whileQueued, 'a snapshot is a copy, not the gate')
  holder.release()
  const lease = await waiting
  lease.release()
  assert.equal(gateOf(provider).admitted, 2)
  await provider.close()
})

// ---- Q: quotas --------------------------------------------------------------------------------

console.log('Q  quotas')

await check('Q1 the shipped policy is the measured one: 16 turns a node, 8 an organization, a tenant token budget of 4,000,000 an hour, and every other number as it was', () => {
  assert.deepEqual(DEFAULT_QUOTA_POLICY, {
    tenant: {
      concurrentTurns: 2,
      turns: { limit: 30, windowMs: 60_000 },
      llm: { tokens: 4_000_000, costUsd: 2, windowMs: 3_600_000 },
      bridgeJobs: { limit: 12, windowMs: 60_000 },
      ledgerBytes: 64 * 1024 * 1024,
    },
    organization: {
      concurrentTurns: 8,
      turns: { limit: 600, windowMs: 60_000 },
      llm: { tokens: 20_000_000, costUsd: 100, windowMs: 3_600_000 },
      bridgeJobs: { limit: 120, windowMs: 60_000 },
      ledgerBytes: 8 * 1024 * 1024 * 1024,
    },
    globalConcurrentTurns: 16,
    unprovenInvocation: { tokens: 50_000, costUsd: 0.25 },
  })
})

await check('Q2 the caps bind where they say: the ninth turn of an organization is its own refusal, the seventeenth of a node is the global one', () => {
  const keyring = new StaticOrganizationKeyring({ acme: Buffer.alloc(32, 0x31), globex: Buffer.alloc(32, 0x32), initech: Buffer.alloc(32, 0x33) })
  const tenant = (organization: string, subject: string) => deriveSeamTenant({ organization, issuer: `https://idp.${organization}.example`, subject, scope: 'booking:read' }, keyring)
  const quotas = new TenantQuotas({ policy: DEFAULT_QUOTA_POLICY, priceTable: PRICE_TABLE, model: MODEL, clock: () => 0 })
  const refusal = (organization: string, subject: string): QuotaExceededError => {
    try {
      quotas.admitTurn(tenant(organization, subject))
    } catch (error) {
      assert.ok(error instanceof QuotaExceededError, `expected a quota refusal, got ${String(error)}`)
      return error
    }
    throw new assert.AssertionError({ message: `expected ${organization}/${subject} to be refused` })
  }
  const permits = []
  for (const organization of ['acme', 'globex']) {
    for (const subject of ['a', 'b', 'c', 'd']) {
      for (let turn = 0; turn < 2; turn += 1) permits.push(quotas.admitTurn(tenant(organization, subject)))
    }
  }
  assert.equal(quotas.snapshot().globalActiveTurns, 16, 'four tenants of two turns make an organization\'s eight, twice')
  const ninth = refusal('acme', 'e')
  assert.equal(ninth.scope, 'organization')
  assert.equal(ninth.dimension, 'concurrent_turns')
  assert.equal(ninth.limit, 8)
  const seventeenth = refusal('initech', 'a')
  assert.equal(seventeenth.scope, 'global', 'an organization with room of its own is still inside a node with none')
  assert.equal(seventeenth.limit, 16)
  for (const permit of permits) permit.release()
  assert.equal(quotas.snapshot().globalActiveTurns, 0)
})

// ---- M: metering ------------------------------------------------------------------------------

console.log('M  metering')

/**
 * A planner double that asks the replica's gate for its tree the way a real port does, and reports the turn metric a
 * real planner reports for what happened. `attempt` is an earlier unproven attempt of the same turn: a port that ran
 * and produced no usage, whose retry then meets a full gate.
 */
function gatedDouble(options: DshEmbeddedBookingPlannerOptions, hooks: { attempt?: boolean; outside?: DshPlannerTurnMetric } = {}): BookingPlannerSessionFactory {
  if (hooks.outside) options.onMetric?.(hooks.outside)
  return () => ({
    async next({ task }) {
      const harnessRunCount = hooks.attempt ? 1 : 0
      try {
        const lease = await options.bootAdmission!.acquire(1)
        try {
          options.onMetric?.(turnMetric({ outcome: 'operation', harnessRunCount: 1 }))
          return [searchRunDecision(task.taskId, task.contextRef, task.revision, 'the double')]
        } finally {
          lease.release()
        }
      } catch (error) {
        if (!(error instanceof PlannerBootAdmissionRefused)) throw error
        options.onMetric?.(turnMetric({ outcome: 'boot_refused', harnessRunCount, modelStepCount: 0, bootWaitMs: error.waitedMs, retryAfterMs: error.retryAfterMs }))
        return [{ kind: 'error', error: { code: 'PLANNER_BOOT_ADMISSION_REFUSED', message: 'The replica would not start a planner tree for this turn.', retryable: true } }]
      }
    },
    async close() { /* nothing to close */ },
  })
}

/** The first planner of the replica takes both of the gate's two slots and keeps them for the rest of the check. */
function holderDouble(options: DshEmbeddedBookingPlannerOptions): BookingPlannerSessionFactory {
  const held = options.bootAdmission!.acquire(2)
  return () => ({
    async next({ task }) {
      await held
      options.onMetric?.(turnMetric())
      return [searchRunDecision(task.taskId, task.contextRef, task.revision, 'the holder')]
    },
    async close() { /* nothing to close */ },
  })
}

/** A service whose provider is this lane's composition root, behind a two-slot gate. */
async function meteredService(id: string, sessionOf: (options: DshEmbeddedBookingPlannerOptions) => BookingPlannerSessionFactory): Promise<Service> {
  const fleet = makeFleet(join(scratch, id), cleanups)
  const provider = createDshTenantPlannerProvider({}, doublePlanner(sessionOf).create, {
    env: { GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_CONCURRENT_BOOTS: '2', GOTRY_BOOKING_COPILOT_BOOT_ADMISSION_MAX_WAIT_MS: '250' },
  })
  return makeService(fleet, id, cleanups, { provider })
}

/** The first planner built for a replica becomes the holder; every later one is the gated double. */
function holderThen(hooks: { attempt?: boolean }): (options: DshEmbeddedBookingPlannerOptions) => BookingPlannerSessionFactory {
  let first = true
  return (options) => {
    if (first) {
      first = false
      return holderDouble(options)
    }
    return gatedDouble(options, hooks)
  }
}

const accountOf = (service: Service, credential: string) => {
  const tenant = tenantOf(credential)
  return service.quotas.snapshot().tenants.find((entry) => entry.key === `${tenant.organization}/${tenant.ledgerTenant}`)
}

const errorCodeOf = (text: string): string | undefined => text
  .split('\n\n')
  .filter((block) => block.trim() !== '')
  .map((block) => JSON.parse(block.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as { kind?: string; error?: { code?: string } })
  .find((event) => event.kind === 'error')?.error?.code

/** Waits until the holder's planner exists, which is the moment the gate has no slot left. */
const untilHolderExists = (created: () => boolean): Promise<void> => until(created, 'the holder\'s planner to be built', 5_000)

await check('M1 a turn the gate refused before it started anything is charged nothing: no tree, no call, no worst case', async () => {
  let holderOptions: DshEmbeddedBookingPlannerOptions | undefined
  const sessionOf = holderThen({})
  const service = await meteredService('m1', (options) => {
    holderOptions = options
    return sessionOf(options)
  })
  const holder = service.post(userTurn('task-m1-holder', 'ctx-m1-holder', 'find hotels as alice'), 'cred-acme-alice')
  await untilHolderExists(() => holderOptions !== undefined)
  const refused = await service.post(userTurn('task-m1', 'ctx-m1', 'find hotels as bob'), 'cred-acme-bob')
  assert.equal(refused.status, 200)
  assert.equal(errorCodeOf(refused.text), 'PLANNER_BOOT_ADMISSION_REFUSED')
  assert.equal(accountOf(service, 'cred-acme-bob')!.llmTokens, 0, 'the refused turn cost the replica nothing, so it is charged nothing')
  assert.equal(accountOf(service, 'cred-acme-bob')!.llmCostUsd, 0)
  assert.equal(accountOf(service, 'cred-acme-bob')!.turnsInWindow, 1, 'the turn itself still happened and still counts as a turn')
  await holder
  assert.equal(accountOf(service, 'cred-acme-alice')!.llmTokens, ROOMY.unprovenInvocation.tokens, 'the turn that was served is charged as any unproven invocation is')
  await service.close()
})

await check('M2 an ordinary turn that reported nothing is still charged the worst case', async () => {
  const service = await meteredService('m2', (options) => gatedDouble(options))
  const answered = await service.post(userTurn('task-m2', 'ctx-m2', 'find hotels as alice'), 'cred-acme-alice')
  assert.equal(answered.status, 200)
  assert.equal(accountOf(service, 'cred-acme-alice')!.llmTokens, ROOMY.unprovenInvocation.tokens)
  await service.close()
})

await check('M3 a refusal that came after an earlier unproven attempt of the same turn is still charged: the facts, not the code, decide', async () => {
  let holderOptions: DshEmbeddedBookingPlannerOptions | undefined
  const sessionOf = holderThen({ attempt: true })
  const service = await meteredService('m3', (options) => {
    holderOptions = options
    return sessionOf(options)
  })
  const holder = service.post(userTurn('task-m3-holder', 'ctx-m3-holder', 'find hotels as alice'), 'cred-acme-alice')
  await untilHolderExists(() => holderOptions !== undefined)
  const refused = await service.post(userTurn('task-m3', 'ctx-m3', 'find hotels as bob'), 'cred-acme-bob')
  assert.equal(refused.status, 200)
  assert.equal(errorCodeOf(refused.text), 'PLANNER_BOOT_ADMISSION_REFUSED')
  assert.equal(accountOf(service, 'cred-acme-bob')!.llmTokens, ROOMY.unprovenInvocation.tokens, 'the gate turned away the retry, not the turn: the turn already started something')
  await holder
  await service.close()
})

await check('M4 a metric reported outside any invocation of a tenant changes nothing for anyone', async () => {
  const service = await meteredService('m4', (options) => gatedDouble(options, { outside: turnMetric({ outcome: 'boot_refused', harnessRunCount: 0, modelStepCount: 0 }) }))
  const answered = await service.post(userTurn('task-m4', 'ctx-m4', 'find hotels as alice'), 'cred-acme-alice')
  assert.equal(answered.status, 200)
  assert.equal(accountOf(service, 'cred-acme-alice')!.llmTokens, ROOMY.unprovenInvocation.tokens, 'a refusal nobody was invoiced for does not make an ordinary turn free')
  assert.equal(accountOf(service, 'cred-acme-bob'), undefined, 'and it lands on no other tenant')
  await service.close()
})

// ---- R: the real planner through the real provider ---------------------------------------------

console.log('R  the real planner')

await check('R1 the real planner of the tenant form still writes its `[booking-copilot] planner metric:` line, and the tenancy hears the same metric', async () => {
  const broker = await startLlmCredentialBroker({ upstreamBaseUrl: 'http://127.0.0.1:9/v1', upstreamApiKey: 'unused-key' })
  cleanups.push(() => broker.close())
  const fleet = makeFleet(join(scratch, 'r1'), cleanups)
  const metrics: DshPlannerTurnMetric[] = []
  const lines: string[] = []
  const provider = createDshTenantPlannerProvider({
    llmTickets: broker,
    env: { PATH: process.env.PATH, DEEPSEEK_PROVIDER: 'gateway-chat', DEEPSEEK_MODEL: 'probe-model' },
    resourceLimits: unhurriedPlannerLimits(),
    cleanupDeadlineMs: HANG_GUARD_MS,
  })
  const service = await makeService(fleet, 'r1', cleanups, {
    provider: {
      forTenant: async (context) => provider.forTenant({
        ...context,
        reportTurnMetric: (metric) => { metrics.push(metric); context.reportTurnMetric?.(metric) },
      }),
      close: () => provider.close(),
      snapshot: () => gateOf(provider),
    },
  })
  const originalInfo = console.info
  console.info = (...args: unknown[]): void => { lines.push(args.map((value) => String(value)).join(' ')) }
  try {
    const answered = await service.post(userTurn('task-r1', 'ctx-r1', 'find hotels as alice'), 'cred-acme-alice')
    assert.equal(answered.status, 200)
  } finally {
    console.info = originalInfo
  }
  const metricLines = lines.filter((line) => line.startsWith(METRIC_LINE))
  assert.ok(metrics.length >= 1, 'the planner reported what its turn did')
  assert.equal(metricLines.length, metrics.length, 'every metric the tenancy was told about was also written as a line')
  assert.equal(JSON.parse(metricLines[0]!.slice(METRIC_LINE.length).trim()).outcome, metrics[0]!.outcome)
  assert.notEqual(metrics[0]!.outcome, 'boot_refused', 'four slots and one turn: nothing was turned away')
  assert.ok(gateOf(provider).admitted >= 1, 'the replica\'s gate admitted the turn\'s trees')
  assert.equal(accountOf(service, 'cred-acme-alice')!.llmTokens, ROOMY.unprovenInvocation.tokens, 'nothing listens upstream, so the turn reported no usage and is charged the worst case')
  await service.close()
})

// ---- cleanup ----------------------------------------------------------------------------------

for (const cleanup of [...cleanups].reverse()) {
  try { await cleanup() } catch { /* best effort */ }
}
if (previousTmpdir === undefined) delete process.env.TMPDIR
else process.env.TMPDIR = previousTmpdir
rmSync(scratch, { recursive: true, force: true })
console.log(`tenant-boot-admission-wiring: ${passed} checks passed`)
process.exit(0)
