/**
 * Prometheus metrics sink of the AaaS state layer (A3 of #674, docs/rfc/aaas-rfc.md §4.5).
 *
 * Offline and deterministic: manual clocks drive the router and the publish-lag measurements, the lease store
 * is a SQLite file under an isolated mkdtemp root, and the durable store is a directory there. No network, no
 * model, and the founder's runtime state root is never opened.
 *
 *   M  module: a pure library — barrel-exported, no environment variables, no builtin I/O imports.
 *   R  render: text exposition 0.0.4 grammar (metric names, labels, numbers), HELP/TYPE for every family,
 *      fixed family order, sorted series and byte-identical output for the same counts in any insertion order.
 *   C  counts: router events by type, fences by reason, quota refusals by scope and dimension, the open-slot
 *      gauge, publish count, failures and last/max lag, and the boot gate's admissions, refusals, queue depth,
 *      trees and last/max wait equal the hub's `snapshot()`.
 *   T  tenants: series are split by lease key (organization id + HMAC tenant id); no personal identifier
 *      reaches the text, and a key that is not a lease key folds into `__overflow__`.
 *   O  overflow: `maxTenants` is validated before subscribing; tenants beyond it share `__overflow__`; a flood
 *      of tenants leaves at most `maxTenants` tenant labels plus the overflow bucket.
 *   E  failure isolation: a sink whose ingest throws changes neither the hub's counters nor the layer's results,
 *      a malformed record never becomes a label, and the subscriber handler never throws to the hub.
 *   U  lifecycle: unsubscribing stops further records while the counts so far stay renderable; `write(stream)`
 *      emits exactly `render()`.
 *   X  escaping: label values escape backslash, quote and newline; HELP escapes backslash and newline.
 *
 * Run: cd ts && npx tsx scripts/tenant-metrics-sink-tests.ts
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadPriceTable } from '../src/llm-price-table.ts'
import { DirDurableStore } from '../src/tenant-state/durable-store.ts'
import { FencedError } from '../src/tenant-state/errors.ts'
import { deriveLedgerTenantId, leaseKeyFor } from '../src/tenant-state/ids.ts'
import { SqliteLeaseStore } from '../src/tenant-state/lease-store.ts'
import {
  METRICS_OVERFLOW_TENANT,
  MetricsSink,
  escapeHelpText,
  escapeLabelValue,
  formatMetricSample,
  type MetricsSinkOptions,
} from '../src/tenant-state/metrics-sink.ts'
import {
  ObservabilityHub,
  type ObservabilityRecord,
  type ObservabilitySnapshot,
  type ObservabilitySubscriber,
} from '../src/tenant-state/observability.ts'
import * as tenantState from '../src/tenant-state/index.ts'
import { TenantRouter, type RouterEvent, type TenantHandle } from '../src/tenant-state/tenant-router.ts'
import {
  QuotaExceededError,
  StaticOrganizationKeyring,
  TenantQuotas,
  deriveSeamTenant,
  type QuotaPolicy,
  type SeamTenant,
} from '../src/tenant-seam/index.ts'
import { FaultyDurableStore, ManualClock } from './tenant-state-test-kit.ts'

const TS_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const TABLE = loadPriceTable(join(TS_ROOT, 'data', 'llm-price-table.json'))
const MODEL = 'deepseek-v4-flash'

const ORG = 'acme'
const ORG_KEY = Buffer.alloc(32, 5)
const ISSUER = 'https://idp.example/acme'
const KEYRING = new StaticOrganizationKeyring({ acme: Buffer.alloc(32, 7) })
const TENANT_A = deriveLedgerTenantId(ORG_KEY, ISSUER, 'alice@example.com')
const TENANT_B = deriveLedgerTenantId(ORG_KEY, ISSUER, 'bob@example.com')
const TENANT_C = deriveLedgerTenantId(ORG_KEY, ISSUER, 'carol@example.com')
const KEY_A = leaseKeyFor(ORG, TENANT_A)
const KEY_B = leaseKeyFor(ORG, TENANT_B)
const KEY_C = leaseKeyFor(ORG, TENANT_C)
const TTL = 10_000
const MARGIN = 2_000

const ROUTER_EVENT_TYPES = ['acquired', 'restored', 'renewed', 'renew_failed', 'snapshot', 'snapshot_failed', 'lost', 'drain_timeout', 'released', 'wall_shed', 'wall_shed_none'] as const
const FENCE_REASONS = ['lease_released', 'lease_lost', 'lease_expired_locally'] as const
const QUOTA_DIMENSIONS = ['concurrent_turns', 'turn_rate', 'llm_tokens', 'llm_cost', 'bridge_jobs', 'ledger_size'] as const
const QUOTA_SCOPES = ['tenant', 'organization', 'global'] as const
const LEASE_KEY_SHAPE = /^[a-z0-9][a-z0-9-]{0,62}\/t-[0-9a-f]{32}$/

const POLICY: QuotaPolicy = {
  tenant: {
    concurrentTurns: 2,
    turns: { limit: 3, windowMs: 1_000 },
    llm: { tokens: 1_000_000, costUsd: 0.5, windowMs: 10_000 },
    bridgeJobs: { limit: 2, windowMs: 1_000 },
    ledgerBytes: 1_000_000,
  },
  organization: {
    concurrentTurns: 3,
    turns: { limit: 5, windowMs: 1_000 },
    llm: { tokens: 2_000_000, costUsd: 1, windowMs: 10_000 },
    bridgeJobs: { limit: 3, windowMs: 1_000 },
    ledgerBytes: 2_000_000,
  },
  globalConcurrentTurns: 4,
  unprovenInvocation: { tokens: 10_000, costUsd: 0.05 },
}

const FAMILY_TYPES: Readonly<Record<string, 'counter' | 'gauge'>> = {
  gotry_aaas_router_events_total: 'counter',
  gotry_aaas_fences_total: 'counter',
  gotry_aaas_quota_refusals_total: 'counter',
  gotry_aaas_open_slots: 'gauge',
  gotry_aaas_snapshot_publish_total: 'counter',
  gotry_aaas_snapshot_publish_failed_total: 'counter',
  gotry_aaas_snapshot_publish_last_lag_ms: 'gauge',
  gotry_aaas_snapshot_publish_max_lag_ms: 'gauge',
  gotry_aaas_planner_boot_admissions_total: 'counter',
  gotry_aaas_planner_boot_refusals_total: 'counter',
  gotry_aaas_planner_boot_queue_depth: 'gauge',
  gotry_aaas_planner_boot_trees: 'gauge',
  gotry_aaas_planner_boot_wait_last_ms: 'gauge',
  gotry_aaas_planner_boot_wait_max_ms: 'gauge',
}
const FAMILY_ORDER = Object.keys(FAMILY_TYPES)

let passed = 0
async function check(label: string, assertion: () => void | Promise<void>): Promise<void> {
  await assertion()
  passed += 1
  console.log(`  ok - ${label}`)
}

interface Sample {
  readonly name: string
  readonly labels: ReadonlyArray<readonly [string, string]>
  readonly value: number
}

interface Family {
  readonly name: string
  readonly help: string
  type: 'counter' | 'gauge' | null
  readonly samples: Sample[]
}

const HELP_LINE = /^# HELP ([a-zA-Z_:][a-zA-Z0-9_:]*) (.+)$/
const TYPE_LINE = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge)$/
const LABEL_PAIR = /[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\]|\\.)*"/
const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{((?:[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\]|\\.)*")(?:,[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\]|\\.)*")*)\})? (\S+)$/
const NUMBER = /^[+-]?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/

function parseLabels(raw: string): Array<readonly [string, string]> {
  if (raw === '') return []
  const pairs = raw.match(new RegExp(LABEL_PAIR.source, 'g'))
  if (pairs === null || pairs.join(',') !== raw) throw new Error(`malformed label list: ${JSON.stringify(raw)}`)
  return pairs.map((pair) => {
    const eq = pair.indexOf('=')
    const name = pair.slice(0, eq)
    const encoded = pair.slice(eq + 2, -1)
    const value = encoded.replace(/\\(.)/g, (_match, char: string) => (char === 'n' ? '\n' : char))
    return [name, value] as const
  })
}

/** Parses the exposition strictly: every line must be a well-formed HELP, TYPE or sample line of a known family. */
function parseExposition(text: string): Family[] {
  if (!text.endsWith('\n')) throw new Error('exposition must end with a newline')
  const lines = text.slice(0, -1).split('\n')
  const families: Family[] = []
  let current: Family | null = null
  for (const line of lines) {
    const help = HELP_LINE.exec(line)
    if (help !== null) {
      const name = help[1]!
      if (FAMILY_TYPES[name] === undefined) throw new Error(`unexpected metric family: ${name}`)
      if (families.some((family) => family.name === name)) throw new Error(`duplicate family: ${name}`)
      current = { name, help: help[2]!, type: null, samples: [] }
      families.push(current)
      continue
    }
    const typeLine = TYPE_LINE.exec(line)
    if (typeLine !== null) {
      const name = typeLine[1]!
      const type = typeLine[2] as 'counter' | 'gauge'
      if (current === null || current.name !== name) throw new Error(`TYPE without its HELP: ${line}`)
      if (current.type !== null) throw new Error(`duplicate TYPE for ${name}`)
      if (FAMILY_TYPES[name] !== type) throw new Error(`unexpected TYPE for ${name}: ${type}`)
      current.type = type
      continue
    }
    const sampleLine = SAMPLE_LINE.exec(line)
    if (sampleLine !== null) {
      const name = sampleLine[1]!
      if (current === null || current.name !== name) throw new Error(`sample outside its family: ${line}`)
      if (current.type === null) throw new Error(`sample before TYPE: ${line}`)
      const number = sampleLine[3]!
      if (!NUMBER.test(number)) throw new Error(`sample value is not a number: ${line}`)
      current.samples.push({ name, labels: parseLabels(sampleLine[2] ?? ''), value: Number(number) })
      continue
    }
    throw new Error(`unrecognized exposition line: ${JSON.stringify(line)}`)
  }
  for (const family of families) {
    if (family.type === null) throw new Error(`family ${family.name} has no TYPE`)
    if (family.help.length === 0) throw new Error(`family ${family.name} has an empty HELP`)
  }
  return families
}

function samplesOf(families: readonly Family[], name: string): readonly Sample[] {
  const family = families.find((entry) => entry.name === name)
  if (family === undefined) throw new Error(`missing metric family ${name}`)
  return family.samples
}

function labelOf(sample: Sample, name: string): string | undefined {
  return sample.labels.find(([label]) => label === name)?.[1]
}

function sumWhere(samples: readonly Sample[], predicate: (sample: Sample) => boolean): number {
  return samples.filter(predicate).reduce((total, sample) => total + sample.value, 0)
}

function singleValue(families: readonly Family[], name: string): number {
  const samples = samplesOf(families, name)
  assert.equal(samples.length, 1, `${name} has exactly one sample`)
  assert.equal(samples[0]!.labels.length, 0, `${name} carries no labels`)
  return samples[0]!.value
}

function valueAt(families: readonly Family[], name: string, labels: Readonly<Record<string, string>>): number | undefined {
  const matches = samplesOf(families, name).filter((sample) =>
    Object.entries(labels).every(([label, value]) => labelOf(sample, label) === value))
  assert.ok(matches.length <= 1, `${name}${JSON.stringify(labels)} has at most one sample`)
  return matches[0]?.value
}

function assertUniqueSeries(families: readonly Family[], name: string): void {
  const seen = new Set<string>()
  for (const sample of samplesOf(families, name)) {
    const key = sample.labels.map(([label, value]) => `${label}=${JSON.stringify(value)}`).join(',')
    assert.ok(!seen.has(key), `duplicate series ${name}{${key}}`)
    seen.add(key)
  }
}

function assertLabelValuesAreKnown(families: readonly Family[]): void {
  for (const family of families) {
    for (const sample of family.samples) {
      for (const [label, value] of sample.labels) {
        if (label === 'tenant') assert.ok(value === METRICS_OVERFLOW_TENANT || LEASE_KEY_SHAPE.test(value), `unknown tenant label ${value}`)
        else if (label === 'type') assert.ok((ROUTER_EVENT_TYPES as readonly string[]).includes(value), `unknown event type label ${value}`)
        else if (label === 'reason') assert.ok((FENCE_REASONS as readonly string[]).includes(value), `unknown fence reason label ${value}`)
        else if (label === 'scope') assert.ok((QUOTA_SCOPES as readonly string[]).includes(value), `unknown scope label ${value}`)
        else if (label === 'dimension') assert.ok((QUOTA_DIMENSIONS as readonly string[]).includes(value), `unknown dimension label ${value}`)
        else assert.fail(`unexpected label name ${label}`)
      }
    }
  }
}

function assertMatchesHubSnapshot(families: readonly Family[], snapshot: ObservabilitySnapshot): void {
  for (const name of ['gotry_aaas_router_events_total', 'gotry_aaas_fences_total', 'gotry_aaas_quota_refusals_total']) assertUniqueSeries(families, name)
  assertLabelValuesAreKnown(families)

  const router = samplesOf(families, 'gotry_aaas_router_events_total')
  for (const [type, expected] of Object.entries(snapshot.events)) {
    assert.equal(sumWhere(router, (sample) => labelOf(sample, 'type') === type), expected, `router events ${type} match snapshot`)
  }
  const fences = samplesOf(families, 'gotry_aaas_fences_total')
  for (const [reason, expected] of Object.entries(snapshot.fences)) {
    assert.equal(sumWhere(fences, (sample) => labelOf(sample, 'reason') === reason), expected, `fences ${reason} match snapshot`)
  }
  const refusals = samplesOf(families, 'gotry_aaas_quota_refusals_total')
  for (const [dimension, expected] of Object.entries(snapshot.refusals)) {
    assert.equal(sumWhere(refusals, (sample) => labelOf(sample, 'dimension') === dimension), expected, `refusals ${dimension} match snapshot`)
  }
  assert.equal(singleValue(families, 'gotry_aaas_open_slots'), snapshot.openSlots, 'open slots gauge matches snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_snapshot_publish_total'), snapshot.publish.count, 'publish count matches snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_snapshot_publish_failed_total'), snapshot.publish.failed, 'publish failed matches snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_snapshot_publish_last_lag_ms'), snapshot.publish.lastLagMs ?? 0, 'publish last lag matches snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_snapshot_publish_max_lag_ms'), snapshot.publish.maxLagMs, 'publish max lag matches snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_planner_boot_admissions_total'), snapshot.bootAdmission.admitted, 'boot admissions match snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_planner_boot_refusals_total'), snapshot.bootAdmission.refused, 'boot refusals match snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_planner_boot_queue_depth'), snapshot.bootAdmission.queueDepth, 'boot queue depth matches snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_planner_boot_trees'), snapshot.bootAdmission.booting, 'booting trees match snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_planner_boot_wait_last_ms'), snapshot.bootAdmission.lastWaitMs, 'boot last wait matches snapshot')
  assert.equal(singleValue(families, 'gotry_aaas_planner_boot_wait_max_ms'), snapshot.bootAdmission.maxWaitMs, 'boot max wait matches snapshot')
}

function routerEventOf(type: (typeof ROUTER_EVENT_TYPES)[number], key: string = KEY_A): RouterEvent {
  switch (type) {
    case 'acquired':
    case 'renewed':
    case 'lost':
      return { type, key, epoch: 1 }
    case 'restored':
      return { type, key, epoch: 1, from: null, skipped: 0 }
    case 'renew_failed':
    case 'snapshot_failed':
      return { type, key, epoch: 1, code: 'GOTRY_TENANT_DURABLE_STORE_UNAVAILABLE' }
    case 'snapshot':
      return { type, key, epoch: 1, seq: 1 }
    case 'drain_timeout':
      return { type, key, epoch: 1, inFlight: 1 }
    case 'released':
      return { type, key, epoch: 1, flushed: true }
    case 'wall_shed':
      return { type, key, epoch: 1, reason: 'descriptor_wall', operation: 'open', triggerKey: KEY_B, code: 'SQLITE_CANTOPEN', lastActivityAtMs: 1_000, idleMs: 500, unsnapshottedEvents: 2 }
    case 'wall_shed_none':
      return { type, key, epoch: null, operation: 'renew', code: 'EMFILE', openTenants: 3 }
  }
}

function write(handle: TenantHandle, prefix: string, count: number): void {
  handle.run((ledger) => {
    for (let index = 1; index <= count; index += 1) {
      assert.notEqual(ledger.insertEvent({ actor: 'test', kind: 'tenant-state.test', payload: { index }, idemKey: `${prefix}-${index}` }), null)
    }
  })
}

function tenantOf(organization: string, subject: string, scope: string = 'booking:read'): SeamTenant {
  return deriveSeamTenant({ organization, issuer: `https://idp.example/${organization}`, subject, scope }, KEYRING)
}

class ThrowingIngestSink extends MetricsSink {
  protected override ingest(): void {
    throw new Error('injected sink failure')
  }
}

const root = mkdtempSync(join(tmpdir(), 'gotry-tenant-metrics-sink-'))
const cleanups: Array<() => void | Promise<void>> = []

try {
  // ---- M: module contract ---------------------------------------------------------------------
  console.log('-- M module contract')
  await check('M1 the barrel exports the sink and its helpers; the module is a pure library: no env, no I/O imports, no timers, no network', () => {
    assert.equal(tenantState.MetricsSink, MetricsSink)
    assert.equal(tenantState.METRICS_OVERFLOW_TENANT, METRICS_OVERFLOW_TENANT)
    assert.equal(tenantState.escapeLabelValue, escapeLabelValue)
    assert.equal(tenantState.formatMetricSample, formatMetricSample)
    const source = readFileSync(join(TS_ROOT, 'src', 'tenant-state', 'metrics-sink.ts'), 'utf8')
    assert.ok(!/process\.env/.test(source), 'the sink reads no environment variable')
    assert.ok(!/node:(?:fs|net|http|https|dgram|child_process|worker_threads)/.test(source), 'the sink imports no builtin I/O')
    assert.ok(!/\b(?:fetch|require|setTimeout|setInterval)\s*\(/.test(source), 'the sink opens no connection, writes no file and starts no timer')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]!)
    assert.ok(imports.length > 0, 'the module imports its types')
    for (const specifier of imports) assert.ok(specifier.startsWith('.'), `only relative imports allowed, got ${specifier}`)
  })

  // ---- R: render ------------------------------------------------------------------------------
  console.log('-- R render')
  await check('R1 a fresh sink renders every family with HELP and TYPE in fixed order, scalar samples at zero, and every line valid', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 4 })
    const families = parseExposition(sink.render())
    assert.deepEqual(families.map((family) => family.name), FAMILY_ORDER)
    for (const family of families) {
      assert.equal(family.type, FAMILY_TYPES[family.name], `${family.name} TYPE`)
      assert.ok(family.help.length > 0, `${family.name} HELP`)
    }
    assert.equal(samplesOf(families, 'gotry_aaas_router_events_total').length, 0, 'no router series before an event')
    assert.equal(samplesOf(families, 'gotry_aaas_fences_total').length, 0, 'no fence series before an event')
    assert.equal(samplesOf(families, 'gotry_aaas_quota_refusals_total').length, 0, 'no refusal series before a refusal')
    for (const name of ['gotry_aaas_open_slots', 'gotry_aaas_snapshot_publish_total', 'gotry_aaas_snapshot_publish_failed_total', 'gotry_aaas_snapshot_publish_last_lag_ms', 'gotry_aaas_snapshot_publish_max_lag_ms']) {
      assert.equal(singleValue(families, name), 0, `${name} starts at zero`)
    }
    sink.unsubscribe()
  })

  await check('R2 series are sorted by label values, and the same counts render byte-identically regardless of insertion order', () => {
    const hubA = new ObservabilityHub()
    const sinkA = new MetricsSink({ hub: hubA, maxTenants: 8 })
    const hubB = new ObservabilityHub()
    const sinkB = new MetricsSink({ hub: hubB, maxTenants: 8 })
    const perTenant: ReadonlyArray<readonly [string, readonly RouterEvent['type'][]]> = [
      [KEY_C, ['acquired', 'snapshot']],
      [KEY_A, ['acquired', 'snapshot', 'snapshot']],
      [KEY_B, ['acquired']],
    ]
    const feedEvents = (hub: ObservabilityHub, tenants: typeof perTenant, fenceOrder: readonly string[]): void => {
      for (const [key, types] of tenants) for (const type of types) hub.onEvent(routerEventOf(type, key))
      for (const key of fenceOrder) {
        hub.onFence({ key, epoch: 1, reason: 'lease_lost' })
        hub.onFence({ key, epoch: 1, reason: 'lease_released' })
      }
    }
    feedEvents(hubA, perTenant, [KEY_C, KEY_A])
    feedEvents(hubB, [...perTenant].reverse(), [KEY_A, KEY_C])
    const outA = sinkA.render()
    const outB = sinkB.render()
    assert.equal(outA, outB, 'the same counts give the same bytes whatever the arrival order')
    assert.equal(sinkA.render(), outA, 'render is repeatable')

    const families = parseExposition(outA)
    const router = samplesOf(families, 'gotry_aaas_router_events_total')
    const routerOrder = router.map((sample) => [labelOf(sample, 'tenant')!, labelOf(sample, 'type')!] as const)
    const sortedRouter = [...routerOrder].sort((left, right) => (left[0] === right[0] ? (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0) : left[0] < right[0] ? -1 : 1))
    assert.deepEqual(routerOrder, sortedRouter, 'router series sorted by tenant then type')
    const fences = samplesOf(families, 'gotry_aaas_fences_total')
    const fenceOrder = fences.map((sample) => [labelOf(sample, 'tenant')!, labelOf(sample, 'reason')!] as const)
    const sortedFences = [...fenceOrder].sort((left, right) => (left[0] === right[0] ? (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0) : left[0] < right[0] ? -1 : 1))
    assert.deepEqual(fenceOrder, sortedFences, 'fence series sorted by tenant then reason')
  })

  // ---- C: counts ------------------------------------------------------------------------------
  console.log('-- C counts')
  await check('C1 a real router lifecycle plus publish samples, a quota refusal and the slot gauge all equal the hub snapshot', async () => {
    const hubClock = new ManualClock(100)
    const hub = new ObservabilityHub({ clock: hubClock })
    const sink = new MetricsSink({ hub, maxTenants: 8 })
    const storeClock = new ManualClock(1_000_000)
    const leases = new SqliteLeaseStore({ path: join(root, 'counts', 'leases.db'), nowMs: () => storeClock.nowMs() })
    cleanups.push(() => leases.close())
    const durable = new FaultyDurableStore(new DirDurableStore(join(root, 'counts', 'durable')))
    const clock = new ManualClock(5_000)
    const router = new TenantRouter({
      stateRoot: join(root, 'counts', 'node'), replicaId: 'replica-metrics', leases, durable,
      ttlMs: TTL, marginMs: MARGIN, clock, autoRenew: false, onEvent: hub.onEvent, onFence: hub.onFence,
    })
    cleanups.push(() => router.close().then(() => undefined))

    const handle = await router.openTenant(ORG, TENANT_A)
    write(handle, 'c1', 2)
    await handle.snapshot()
    durable.down = true
    await handle.snapshot().catch(() => undefined)
    durable.down = false
    await handle.renew()
    clock.advance(TTL - MARGIN)
    assert.throws(() => handle.run(() => 1), FencedError)
    await handle.renew()

    const first = hub.startSnapshotPublish(KEY_A, handle.epoch)
    hubClock.advance(500)
    first.settle(1)
    const failed = hub.startSnapshotPublish(KEY_A, handle.epoch)
    hubClock.advance(250)
    failed.settle(null)
    const latest = hub.startSnapshotPublish(KEY_A, handle.epoch)
    hubClock.advance(100)
    latest.settle(2)

    const quotas = new TenantQuotas({ policy: POLICY, priceTable: TABLE, model: MODEL, clock: () => 0, onRefusal: hub.onQuotaRefusal })
    const tenant = tenantOf(ORG, 'quota-subject')
    for (let index = 0; index < 3; index += 1) quotas.admitTurn(tenant).release()
    assert.throws(() => quotas.admitTurn(tenant), QuotaExceededError)

    hub.recordOpenSlots(router.openCount())
    let families = parseExposition(sink.render())
    assert.equal(singleValue(families, 'gotry_aaas_open_slots'), 1, 'the gauge follows the record before the handoff')
    assert.equal(singleValue(families, 'gotry_aaas_open_slots'), hub.snapshot().openSlots)

    await handle.handoff()
    hub.recordOpenSlots(router.openCount())
    families = parseExposition(sink.render())
    const snapshot = hub.snapshot()
    assert.deepEqual(snapshot.events, { acquired: 1, restored: 1, renewed: 2, renew_failed: 0, snapshot: 2, snapshot_failed: 1, lost: 0, drain_timeout: 0, released: 1, wall_shed: 0, wall_shed_none: 0 })
    assert.deepEqual(snapshot.fences, { lease_released: 0, lease_lost: 0, lease_expired_locally: 1 })
    assert.equal(snapshot.refusals.turn_rate, 1)
    assert.equal(snapshot.openSlots, 0)
    assert.deepEqual(snapshot.publish, { count: 3, failed: 1, lastLagMs: 100, maxLagMs: 500 })
    assertMatchesHubSnapshot(families, snapshot)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_A, type: 'acquired' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_fences_total', { tenant: KEY_A, reason: 'lease_expired_locally' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_quota_refusals_total', { scope: 'tenant', dimension: 'turn_rate' }), 1)
  })

  await check('C2 every router event type and every fence reason has its own counted series under the tenant key', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 4 })
    for (const type of ROUTER_EVENT_TYPES) hub.onEvent(routerEventOf(type))
    for (const reason of FENCE_REASONS) hub.onFence({ key: KEY_A, epoch: 1, reason })
    const families = parseExposition(sink.render())
    assertMatchesHubSnapshot(families, hub.snapshot())
    for (const type of ROUTER_EVENT_TYPES) {
      assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_A, type }), 1, `router event ${type}`)
    }
    for (const reason of FENCE_REASONS) {
      assert.equal(valueAt(families, 'gotry_aaas_fences_total', { tenant: KEY_A, reason }), 1, `fence ${reason}`)
    }
    assert.equal(samplesOf(families, 'gotry_aaas_router_events_total').length, ROUTER_EVENT_TYPES.length)
    assert.equal(samplesOf(families, 'gotry_aaas_fences_total').length, FENCE_REASONS.length)
  })

  await check('C3 quota refusals keep scope and dimension as separate series and sum to the hub per-dimension buckets', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 2 })
    hub.onQuotaRefusal({ scope: 'tenant', dimension: 'turn_rate', limit: 3, retryAfterMs: 1_000 })
    hub.onQuotaRefusal({ scope: 'tenant', dimension: 'concurrent_turns', limit: 2, retryAfterMs: 1_000 })
    hub.onQuotaRefusal({ scope: 'organization', dimension: 'turn_rate', limit: 5, retryAfterMs: 1_000 })
    hub.onQuotaRefusal({ scope: 'global', dimension: 'concurrent_turns', limit: 4, retryAfterMs: 1_000 })
    const families = parseExposition(sink.render())
    assertMatchesHubSnapshot(families, hub.snapshot())
    assert.equal(samplesOf(families, 'gotry_aaas_quota_refusals_total').length, 4)
    assert.equal(valueAt(families, 'gotry_aaas_quota_refusals_total', { scope: 'tenant', dimension: 'turn_rate' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_quota_refusals_total', { scope: 'tenant', dimension: 'concurrent_turns' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_quota_refusals_total', { scope: 'organization', dimension: 'turn_rate' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_quota_refusals_total', { scope: 'global', dimension: 'concurrent_turns' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_quota_refusals_total', { scope: 'organization', dimension: 'concurrent_turns' }), undefined)
  })

  await check('C4 the boot gate\'s records render as unlabelled replica counters and gauges: the gauges follow every record, the waits only the admissions', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 2 })
    hub.onBootAdmission({ outcome: 'queued', waitedMs: 0, queueDepth: 2, booting: 1, retryAfterMs: null, reason: null })
    let families = parseExposition(sink.render())
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_queue_depth'), 2, 'the queue depth gauge follows a queueing')
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_trees'), 1)
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_admissions_total'), 0)
    hub.onBootAdmission({ outcome: 'admitted', waitedMs: 120, queueDepth: 1, booting: 2, retryAfterMs: null, reason: null })
    hub.onBootAdmission({ outcome: 'admitted', waitedMs: 40, queueDepth: 0, booting: 3, retryAfterMs: null, reason: null })
    hub.onBootAdmission({ outcome: 'released', waitedMs: 0, queueDepth: 0, booting: 2, retryAfterMs: null, reason: null })
    hub.onBootAdmission({ outcome: 'refused', waitedMs: 1_000, queueDepth: 0, booting: 2, retryAfterMs: 500, reason: 'wait_budget' })
    families = parseExposition(sink.render())
    assertMatchesHubSnapshot(families, hub.snapshot())
    assert.deepEqual(hub.snapshot().bootAdmission, { admitted: 2, refused: 1, queueDepth: 0, booting: 2, lastWaitMs: 40, maxWaitMs: 120 })
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_admissions_total'), 2)
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_refusals_total'), 1)
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_queue_depth'), 0)
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_trees'), 2)
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_wait_last_ms'), 40, 'a refusal is not an admission: its wait does not become the last one')
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_wait_max_ms'), 120)
  })

  // ---- T: tenants and privacy -----------------------------------------------------------------
  console.log('-- T tenants and privacy')
  await check('T1 two tenants split into separate series keyed by the lease key; the text names neither subject nor issuer', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 4 })
    hub.onEvent({ type: 'acquired', key: KEY_A, epoch: 1 })
    hub.onEvent({ type: 'acquired', key: KEY_A, epoch: 2 })
    hub.onEvent({ type: 'acquired', key: KEY_B, epoch: 1 })
    hub.onEvent({ type: 'snapshot', key: KEY_B, epoch: 1, seq: 1 })
    const output = sink.render()
    const families = parseExposition(output)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_A, type: 'acquired' }), 2)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_B, type: 'acquired' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_B, type: 'snapshot' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_A, type: 'snapshot' }), undefined)
    assert.ok(output.includes(KEY_A) && output.includes(KEY_B), 'the HMAC lease keys are the split keys')
    assert.ok(KEY_A.startsWith(`${ORG}/t-`) && KEY_A.length === ORG.length + 1 + 2 + 32 && LEASE_KEY_SHAPE.test(KEY_A))
    for (const secret of ['alice', 'bob', 'example.com', 'idp.example', 'booking:read']) assert.ok(!output.includes(secret), `output leaks ${secret}`)
    assertLabelValuesAreKnown(families)
  })

  await check('T2 a raw owner, path, e-mail or URL in a key or code field never reaches the text; such keys fold into __overflow__', () => {
    const PII_OWNER = 'owner-alice-9f3c'
    const PII_EMAIL = 'alice@example.com'
    const PII_PATH = '/Users/alice/private/ledger.db'
    const PII_URL = 'https://idp.example/acme?owner=alice'
    const PII_WEIRD = 'bad"key\\with\nnewline'
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 4 })
    hub.onEvent({ type: 'acquired', key: PII_PATH, epoch: 1 })
    hub.onEvent({ type: 'acquired', key: PII_EMAIL, epoch: 1 })
    hub.onEvent({ type: 'acquired', key: PII_WEIRD, epoch: 1 })
    hub.onFence({ key: PII_URL, epoch: 1, reason: 'lease_lost' })
    hub.onEvent({ type: 'renew_failed', key: KEY_A, epoch: 1, code: PII_OWNER })
    hub.onEvent({ type: 'snapshot_failed', key: KEY_A, epoch: 1, code: PII_EMAIL })
    const output = sink.render()
    for (const secret of [PII_OWNER, PII_EMAIL, PII_PATH, PII_URL, PII_WEIRD, 'alice', '/Users', 'https://', 'owner']) {
      assert.ok(!output.includes(secret), `output leaks ${secret}`)
    }
    const families = parseExposition(output)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: METRICS_OVERFLOW_TENANT, type: 'acquired' }), 3)
    assert.equal(valueAt(families, 'gotry_aaas_fences_total', { tenant: METRICS_OVERFLOW_TENANT, reason: 'lease_lost' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_A, type: 'renew_failed' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_A, type: 'snapshot_failed' }), 1)
    assert.ok(output.includes(KEY_A), 'a valid lease key still labels its own bucket')
    assertLabelValuesAreKnown(families)
  })

  // ---- O: overflow and cardinality ------------------------------------------------------------
  console.log('-- O overflow and cardinality')
  await check('O1 maxTenants boundary: exactly full keeps separate buckets, the next tenant folds into __overflow__ and keeps counting there', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 2 })
    hub.onEvent({ type: 'acquired', key: KEY_A, epoch: 1 })
    hub.onEvent({ type: 'acquired', key: KEY_B, epoch: 1 })
    hub.onEvent({ type: 'acquired', key: KEY_C, epoch: 1 })
    hub.onEvent({ type: 'restored', key: KEY_C, epoch: 1, from: null, skipped: 0 })
    hub.onEvent({ type: 'acquired', key: KEY_A, epoch: 2 })
    const output = sink.render()
    const families = parseExposition(output)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_A, type: 'acquired' }), 2)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_B, type: 'acquired' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: METRICS_OVERFLOW_TENANT, type: 'acquired' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: METRICS_OVERFLOW_TENANT, type: 'restored' }), 1)
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: KEY_C, type: 'acquired' }), undefined)
    assert.ok(!output.includes(KEY_C), 'the overflowed tenant key never becomes a label')
    const tenants = new Set(samplesOf(families, 'gotry_aaas_router_events_total').map((sample) => labelOf(sample, 'tenant')!))
    assert.equal(tenants.size, 3, 'two tenant buckets plus the overflow bucket')
  })

  await check('O2 a flood of tenants stays bounded: at most maxTenants tenant labels plus __overflow__, whose count is the rest', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 3 })
    const keys = Array.from({ length: 12 }, (_value, index) => leaseKeyFor(ORG, deriveLedgerTenantId(ORG_KEY, ISSUER, `flood-${index}`)))
    for (const key of keys) hub.onEvent({ type: 'acquired', key, epoch: 1 })
    const families = parseExposition(sink.render())
    const samples = samplesOf(families, 'gotry_aaas_router_events_total')
    const kept = samples.filter((sample) => labelOf(sample, 'tenant') !== METRICS_OVERFLOW_TENANT)
    assert.equal(kept.length, 3, 'exactly maxTenants tenant buckets')
    assert.equal(valueAt(families, 'gotry_aaas_router_events_total', { tenant: METRICS_OVERFLOW_TENANT, type: 'acquired' }), 9)
    assert.equal(samples.length, 4, 'three tenant buckets plus one overflow bucket')
    assertMatchesHubSnapshot(families, hub.snapshot())
  })

  await check('O3 invalid maxTenants is refused before subscribing; non-object options and a bad hub are refused too', () => {
    let subscribes = 0
    const fakeHub = {
      subscribe: () => {
        subscribes += 1
        return () => undefined
      },
    } as unknown as ObservabilityHub
    for (const bad of [0, -1, -100, 1.5, NaN, Infinity, -Infinity, '2', null, undefined, {}, [], true, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => new MetricsSink({ hub: fakeHub, maxTenants: bad as number }), RangeError, `maxTenants ${String(bad)}`)
    }
    assert.equal(subscribes, 0, 'a refused sink never subscribes to the hub')
    assert.throws(() => new MetricsSink(undefined as unknown as MetricsSinkOptions), TypeError)
    assert.throws(() => new MetricsSink(null as unknown as MetricsSinkOptions), TypeError)
    assert.throws(() => new MetricsSink({ hub: {} as unknown as ObservabilityHub, maxTenants: 1 }), TypeError)
    const good = new MetricsSink({ hub: fakeHub, maxTenants: 1 })
    assert.equal(subscribes, 1)
    good.unsubscribe()
  })

  // ---- E: failure isolation -------------------------------------------------------------------
  console.log('-- E failure isolation')
  await check('E1 a sink whose ingest throws never throws out of the subscriber handler and records nothing for that record', () => {
    let captured: ObservabilitySubscriber | undefined
    let unsubscribed = 0
    const fakeHub = {
      subscribe: (subscriber: ObservabilitySubscriber) => {
        captured = subscriber
        return () => { unsubscribed += 1 }
      },
    } as unknown as ObservabilityHub
    const broken = new ThrowingIngestSink({ hub: fakeHub, maxTenants: 1 })
    assert.ok(captured !== undefined, 'the sink subscribed')
    const handler = captured as ObservabilitySubscriber
    const record: ObservabilityRecord = { kind: 'router_event', event: { type: 'acquired', key: KEY_A, epoch: 1 } }
    assert.doesNotThrow(() => handler(record), 'the handler swallows its own internal error')
    assert.doesNotThrow(() => handler({ kind: 'open_slots', count: 5 }))
    const families = parseExposition(broken.render())
    assert.equal(samplesOf(families, 'gotry_aaas_router_events_total').length, 0)
    assert.equal(singleValue(families, 'gotry_aaas_open_slots'), 0)
    broken.unsubscribe()
    broken.unsubscribe()
    assert.equal(unsubscribed, 2, 'unsubscribe reaches the hub every time it is called')
  })

  await check('E2 a broken sink changes neither hub counters nor layer results, and other subscribers still see every record', async () => {
    const hub = new ObservabilityHub({ clock: new ManualClock(50) })
    const broken = new ThrowingIngestSink({ hub, maxTenants: 2 })
    const seen: ObservabilityRecord[] = []
    hub.subscribe((record) => { seen.push(record) })
    const storeClock = new ManualClock(1_000_000)
    const leases = new SqliteLeaseStore({ path: join(root, 'broken', 'leases.db'), nowMs: () => storeClock.nowMs() })
    cleanups.push(() => leases.close())
    const durable = new FaultyDurableStore(new DirDurableStore(join(root, 'broken', 'durable')))
    const router = new TenantRouter({
      stateRoot: join(root, 'broken', 'node'), replicaId: 'replica-broken', leases, durable,
      ttlMs: TTL, marginMs: MARGIN, clock: new ManualClock(5_000), autoRenew: false, onEvent: hub.onEvent, onFence: hub.onFence,
    })
    cleanups.push(() => router.close().then(() => undefined))
    const handle = await router.openTenant(ORG, TENANT_A)
    write(handle, 'e2', 1)
    await handle.snapshot()
    await handle.renew()
    const quotas = new TenantQuotas({ policy: POLICY, priceTable: TABLE, model: MODEL, clock: () => 0, onRefusal: hub.onQuotaRefusal })
    const tenant = tenantOf(ORG, 'quota-subject')
    for (let index = 0; index < 3; index += 1) quotas.admitTurn(tenant).release()
    assert.throws(() => quotas.admitTurn(tenant), QuotaExceededError)
    await handle.handoff()
    const snapshot = hub.snapshot()
    assert.equal(snapshot.events.acquired, 1)
    assert.equal(snapshot.events.restored, 1)
    assert.equal(snapshot.events.snapshot, 2)
    assert.equal(snapshot.events.renewed, 1)
    assert.equal(snapshot.events.released, 1)
    assert.equal(snapshot.refusals.turn_rate, 1)
    assert.ok(seen.length >= 7, `another subscriber still saw the records (${seen.length})`)
    const families = parseExposition(broken.render())
    assert.equal(samplesOf(families, 'gotry_aaas_router_events_total').length, 0)
    assert.equal(samplesOf(families, 'gotry_aaas_quota_refusals_total').length, 0)
    assert.equal(samplesOf(families, 'gotry_aaas_fences_total').length, 0)
  })

  await check('E3 a malformed event type, fence reason or quota scope never becomes a label value', () => {
    let captured: ObservabilitySubscriber | undefined
    const fakeHub = {
      subscribe: (subscriber: ObservabilitySubscriber) => {
        captured = subscriber
        return () => undefined
      },
    } as unknown as ObservabilityHub
    const sink = new MetricsSink({ hub: fakeHub, maxTenants: 2 })
    const handler = captured as ObservabilitySubscriber
    assert.doesNotThrow(() => {
      handler({ kind: 'router_event', event: { type: 'evil"} 7 # HELP injected', key: KEY_A, epoch: 1 } } as unknown as ObservabilityRecord)
      handler({ kind: 'fence', fence: { key: KEY_A, epoch: 1, reason: 'evil_reason' } } as unknown as ObservabilityRecord)
      handler({ kind: 'quota_refusal', refusal: { scope: 'evil_scope', dimension: 'turn_rate', limit: 1, retryAfterMs: 1 } } as unknown as ObservabilityRecord)
      handler({ kind: 'boot_admission', event: { outcome: 'admitted', waitedMs: 'evil', queueDepth: 'evil', booting: 1, retryAfterMs: null, reason: null } } as unknown as ObservabilityRecord)
      handler({ kind: 'unknown_kind', payload: 'x' } as unknown as ObservabilityRecord)
    })
    const output = sink.render()
    const families = parseExposition(output)
    assert.equal(samplesOf(families, 'gotry_aaas_router_events_total').length, 0)
    assert.equal(samplesOf(families, 'gotry_aaas_fences_total').length, 0)
    assert.equal(samplesOf(families, 'gotry_aaas_quota_refusals_total').length, 0)
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_admissions_total'), 0, 'a boot record whose numbers are not numbers counts nothing')
    assert.equal(singleValue(families, 'gotry_aaas_planner_boot_queue_depth'), 0)
    assert.ok(!output.includes('evil') && !output.includes('injected'))
  })

  // ---- U: lifecycle ---------------------------------------------------------------------------
  console.log('-- U lifecycle')
  await check('U1 unsubscribe stops further records, the counts gathered so far stay renderable, and repeated unsubscribe is harmless', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 2 })
    hub.onEvent({ type: 'acquired', key: KEY_A, epoch: 1 })
    const before = sink.render()
    sink.unsubscribe()
    hub.onEvent({ type: 'acquired', key: KEY_A, epoch: 2 })
    hub.onFence({ key: KEY_A, epoch: 2, reason: 'lease_lost' })
    assert.equal(sink.render(), before, 'the unsubscribed sink heard nothing more')
    assert.equal(hub.snapshot().events.acquired, 2, 'the hub itself still counts')
    assert.equal(hub.snapshot().fences.lease_lost, 1)
    sink.unsubscribe()
    assert.equal(sink.render(), before)
  })

  await check('U2 write(stream) emits exactly render() in one chunk', () => {
    const hub = new ObservabilityHub()
    const sink = new MetricsSink({ hub, maxTenants: 2 })
    hub.onEvent({ type: 'acquired', key: KEY_A, epoch: 1 })
    hub.recordOpenSlots(3)
    const chunks: string[] = []
    sink.write({ write(chunk: string) { chunks.push(chunk); return true } })
    assert.deepEqual(chunks, [sink.render()])
  })

  // ---- X: escaping ----------------------------------------------------------------------------
  console.log('-- X escaping')
  await check('X1 escapeLabelValue escapes backslash, double quote and newline exactly once', () => {
    assert.equal(escapeLabelValue('plain'), 'plain')
    assert.equal(escapeLabelValue('a\\b'), 'a\\\\b')
    assert.equal(escapeLabelValue('say "hi"'), 'say \\"hi\\"')
    assert.equal(escapeLabelValue('line1\nline2'), 'line1\\nline2')
    assert.equal(escapeLabelValue('a\\b"c\nd'), 'a\\\\b\\"c\\nd')
    assert.equal(escapeLabelValue('\\n'), '\\\\n')
  })

  await check('X2 formatMetricSample renders bare samples and escapes label values per the exposition format', () => {
    assert.equal(formatMetricSample('gotry_test_total', [], 5), 'gotry_test_total 5')
    assert.equal(formatMetricSample('gotry_test_total', [['tenant', 'a\\b"c\nd']], 7), 'gotry_test_total{tenant="a\\\\b\\"c\\nd"} 7')
    assert.equal(formatMetricSample('gotry_test_total', [['tenant', 'acme/t-0123'], ['type', 'acquired']], 1), 'gotry_test_total{tenant="acme/t-0123",type="acquired"} 1')
  })

  await check('X3 escapeHelpText escapes backslash and newline but leaves double quotes alone', () => {
    assert.equal(escapeHelpText('a\\b\nc "q"'), 'a\\\\b\\nc "q"')
  })

  console.log(`tenant-metrics-sink-tests: ${passed} checks passed`)
} finally {
  for (const cleanup of [...cleanups].reverse()) {
    try { await cleanup() } catch { /* best effort */ }
  }
  rmSync(root, { recursive: true, force: true })
}
