/**
 * Prometheus text exporter of the AaaS state layer (A3 of issue #674, docs/rfc/aaas-rfc.md §4.5).
 *
 * `ObservabilityHub` keeps counters in the process and hands every record to its subscribers; this sink is the
 * exporter the skeleton's header left out. It subscribes to the hub, aggregates each record by tenant key and
 * event dimension (and the boot gate's records by their own replica-level facts), and renders the result in the Prometheus text exposition format 0.0.4: `# HELP` and `# TYPE`
 * for every metric family, then the sample lines, with label values escaped (`\\`, `\"`, `\n`) and every family
 * stably sorted so the same counts always render to the same bytes.
 *
 * The keys in the records are the HMAC lease keys the layer already uses (`<organization>/t-<128-bit hex>`),
 * and they are the only free-form values that can reach a label. A key that is not a valid lease key — a raw
 * owner, path, e-mail or URL passed by a caller that bypassed the layer's key format — is folded into the same
 * `__overflow__` bucket as the tenants beyond `maxTenants`, so no personal or environment identifier is ever
 * rendered. Cardinality is bounded by construction: at most `maxTenants` tenant buckets plus one overflow bucket.
 *
 * No environment variables, no network calls, no file writes and no third-party dependencies: a deployment that
 * wants a scrape endpoint serves `render()` (or `write(stream)`) from its own HTTP route. A broken sink never
 * changes the outcome: the hub counts before it dispatches and drops whatever a subscriber throws, and this
 * sink swallows its own internal errors as well.
 */

import { QUOTA_DIMENSIONS, type QuotaDimension, type QuotaScope } from '../tenant-seam/quotas.ts'
import type { FenceReason } from './errors.ts'
import type { ObservabilityHub, ObservabilityRecord, ObservabilitySubscriber } from './observability.ts'
import type { RouterEvent } from './tenant-router.ts'

type RouterEventType = RouterEvent['type']

const ROUTER_EVENT_TYPES: readonly RouterEventType[] = ['acquired', 'restored', 'renewed', 'renew_failed', 'snapshot', 'snapshot_failed', 'lost', 'drain_timeout', 'released', 'wall_shed', 'wall_shed_none']
const FENCE_REASONS: readonly FenceReason[] = ['lease_released', 'lease_lost', 'lease_expired_locally']
const QUOTA_SCOPES: readonly QuotaScope[] = ['tenant', 'organization', 'global']

/** The label value every tenant beyond `maxTenants` — and every key that is not a valid lease key — is folded into. */
export const METRICS_OVERFLOW_TENANT = '__overflow__'

/** The shape of a lease key (`ids.ts`: organization id, slash, HMAC ledger tenant id). Only keys of this shape can become labels. */
const LEASE_KEY = /^[a-z0-9][a-z0-9-]{0,62}\/t-[0-9a-f]{32}$/

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  const counts = {} as Record<K, number>
  for (const key of keys) counts[key] = 0
  return counts
}

interface TenantBucket {
  readonly events: Record<RouterEventType, number>
  readonly fences: Record<FenceReason, number>
}

function newTenantBucket(): TenantBucket {
  return { events: zeroCounts(ROUTER_EVENT_TYPES), fences: zeroCounts(FENCE_REASONS) }
}

function zeroRefusals(): Record<QuotaScope, Record<QuotaDimension, number>> {
  const table = {} as Record<QuotaScope, Record<QuotaDimension, number>>
  for (const scope of QUOTA_SCOPES) table[scope] = zeroCounts(QUOTA_DIMENSIONS)
  return table
}

function isRouterEventType(value: string): value is RouterEventType {
  return (ROUTER_EVENT_TYPES as readonly string[]).includes(value)
}

function isFenceReason(value: string): value is FenceReason {
  return (FENCE_REASONS as readonly string[]).includes(value)
}

function isQuotaScope(value: string): value is QuotaScope {
  return (QUOTA_SCOPES as readonly string[]).includes(value)
}

function isQuotaDimension(value: string): value is QuotaDimension {
  return (QUOTA_DIMENSIONS as readonly string[]).includes(value)
}

/** Escapes one Prometheus label value per the text exposition format: backslash, double quote and line feed. */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

/** Escapes Prometheus HELP text: backslash and line feed (a double quote is not special there). */
export function escapeHelpText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

export interface MetricsTextStream {
  write(chunk: string): unknown
}

export interface MetricsSinkOptions {
  readonly hub: ObservabilityHub
  /** The most distinct tenant keys given their own series; further tenants share the `__overflow__` bucket. */
  readonly maxTenants: number
}

interface Series {
  readonly labels: ReadonlyArray<readonly [string, string]>
  readonly value: number
}

function compareSeries(a: Series, b: Series): number {
  const shared = Math.min(a.labels.length, b.labels.length)
  for (let index = 0; index < shared; index += 1) {
    const left = a.labels[index]![1]
    const right = b.labels[index]![1]
    if (left < right) return -1
    if (left > right) return 1
  }
  return a.labels.length - b.labels.length
}

type SampleLabels = ReadonlyArray<readonly [string, string]>

/** One Prometheus sample line: `name{label="value",...} value`, with every label value escaped. */
export function formatMetricSample(name: string, labels: SampleLabels, value: number): string {
  if (labels.length === 0) return `${name} ${String(value)}`
  const rendered = labels.map(([label, labelValue]) => `${label}="${escapeLabelValue(labelValue)}"`).join(',')
  return `${name}{${rendered}} ${String(value)}`
}

function appendFamily(lines: string[], name: string, type: 'counter' | 'gauge', help: string, series: readonly Series[]): void {
  lines.push(`# HELP ${name} ${escapeHelpText(help)}`)
  lines.push(`# TYPE ${name} ${type}`)
  for (const entry of [...series].sort(compareSeries)) lines.push(formatMetricSample(name, entry.labels, entry.value))
}

/**
 * Turns the records of one `ObservabilityHub` into Prometheus text. Subscribe it when the hub is created: the hub
 * replays nothing, so counts begin at the subscription point. Call `unsubscribe()` when the replica stops serving;
 * the last counts stay renderable.
 */
export class MetricsSink {
  private readonly maxTenants: number
  private readonly tenants = new Map<string, TenantBucket>()
  private readonly overflow: TenantBucket = newTenantBucket()
  private readonly refusals: Record<QuotaScope, Record<QuotaDimension, number>> = zeroRefusals()
  private openSlots = 0
  private publishCount = 0
  private publishFailed = 0
  private publishLastLagMs = 0
  private publishMaxLagMs = 0
  private bootAdmitted = 0
  private bootRefused = 0
  private bootQueueDepth = 0
  private bootTrees = 0
  private bootWaitLastMs = 0
  private bootWaitMaxMs = 0
  private readonly off: () => void

  constructor(options: MetricsSinkOptions) {
    if (typeof options !== 'object' || options === null) throw new TypeError('metrics sink options must be an object')
    const { hub, maxTenants } = options
    if (typeof maxTenants !== 'number' || !Number.isSafeInteger(maxTenants) || maxTenants < 1) {
      throw new RangeError(`maxTenants must be a positive integer, got ${String(maxTenants)}`)
    }
    if (typeof hub !== 'object' || hub === null || typeof hub.subscribe !== 'function') {
      throw new TypeError('hub must be an ObservabilityHub')
    }
    this.maxTenants = maxTenants
    this.off = hub.subscribe(this.handleRecord)
  }

  private readonly handleRecord: ObservabilitySubscriber = (record: ObservabilityRecord): void => {
    try {
      this.ingest(record)
    } catch {
      // A broken sink must never change the outcome: the hub already counted this record and drops a subscriber's throw.
    }
  }

  /** One record's contribution. Protected so a suite can inject a throwing sub-path without touching the hub. */
  protected ingest(record: ObservabilityRecord): void {
    switch (record.kind) {
      case 'router_event': {
        const type = record.event.type
        if (isRouterEventType(type)) this.bucketFor(record.event.key).events[type] += 1
        return
      }
      case 'fence': {
        const reason = record.fence.reason
        if (isFenceReason(reason)) this.bucketFor(record.fence.key).fences[reason] += 1
        return
      }
      case 'quota_refusal': {
        const { scope, dimension } = record.refusal
        if (isQuotaScope(scope) && isQuotaDimension(dimension)) this.refusals[scope][dimension] += 1
        return
      }
      case 'open_slots':
        this.openSlots = record.count
        return
      case 'boot_admission': {
        // The gate's record carries no label at all: only counts and gauges of this replica. A record whose
        // numbers are not numbers changes nothing.
        const { outcome, waitedMs, queueDepth, booting } = record.event
        if (!Number.isFinite(queueDepth) || !Number.isFinite(booting)) return
        this.bootQueueDepth = queueDepth
        this.bootTrees = booting
        if (outcome === 'admitted' && Number.isFinite(waitedMs)) {
          this.bootAdmitted += 1
          this.bootWaitLastMs = waitedMs
          if (waitedMs > this.bootWaitMaxMs) this.bootWaitMaxMs = waitedMs
        } else if (outcome === 'refused') {
          this.bootRefused += 1
        }
        return
      }
      case 'snapshot_publish': {
        const { seq, lagMs } = record.sample
        this.publishCount += 1
        if (seq === null) this.publishFailed += 1
        this.publishLastLagMs = lagMs
        if (lagMs > this.publishMaxLagMs) this.publishMaxLagMs = lagMs
        return
      }
    }
  }

  private bucketFor(key: string): TenantBucket {
    if (!LEASE_KEY.test(key)) return this.overflow
    const existing = this.tenants.get(key)
    if (existing !== undefined) return existing
    if (this.tenants.size >= this.maxTenants) return this.overflow
    const created = newTenantBucket()
    this.tenants.set(key, created)
    return created
  }

  /** Renders every metric family in a fixed order, each family sorted by its label values; the same counts always give the same bytes. */
  render(): string {
    const lines: string[] = []

    const routerSeries: Series[] = []
    const fenceSeries: Series[] = []
    const buckets: Array<readonly [string, TenantBucket]> = [...this.tenants.entries()]
    buckets.push([METRICS_OVERFLOW_TENANT, this.overflow])
    for (const [tenant, bucket] of buckets) {
      for (const type of ROUTER_EVENT_TYPES) {
        const value = bucket.events[type]
        if (value > 0) routerSeries.push({ labels: [['tenant', tenant], ['type', type]], value })
      }
      for (const reason of FENCE_REASONS) {
        const value = bucket.fences[reason]
        if (value > 0) fenceSeries.push({ labels: [['tenant', tenant], ['reason', reason]], value })
      }
    }

    const refusalSeries: Series[] = []
    for (const scope of QUOTA_SCOPES) {
      for (const dimension of QUOTA_DIMENSIONS) {
        const value = this.refusals[scope][dimension]
        if (value > 0) refusalSeries.push({ labels: [['scope', scope], ['dimension', dimension]], value })
      }
    }

    appendFamily(lines, 'gotry_aaas_router_events_total', 'counter', 'Router events counted by tenant key and event type.', routerSeries)
    appendFamily(lines, 'gotry_aaas_fences_total', 'counter', 'Write-gate fence refusals counted by tenant key and reason.', fenceSeries)
    appendFamily(lines, 'gotry_aaas_quota_refusals_total', 'counter', 'Quota refusals counted by scope and dimension.', refusalSeries)
    appendFamily(lines, 'gotry_aaas_open_slots', 'gauge', 'Open tenant slots on this replica, as last recorded.', [{ labels: [], value: this.openSlots }])
    appendFamily(lines, 'gotry_aaas_snapshot_publish_total', 'counter', 'Settled durable-copy publish measurements.', [{ labels: [], value: this.publishCount }])
    appendFamily(lines, 'gotry_aaas_snapshot_publish_failed_total', 'counter', 'Durable-copy publish measurements whose publish failed.', [{ labels: [], value: this.publishFailed }])
    appendFamily(lines, 'gotry_aaas_snapshot_publish_last_lag_ms', 'gauge', 'Lag of the most recent durable-copy publish in milliseconds; 0 before the first.', [{ labels: [], value: this.publishLastLagMs }])
    appendFamily(lines, 'gotry_aaas_snapshot_publish_max_lag_ms', 'gauge', 'Largest durable-copy publish lag seen in milliseconds.', [{ labels: [], value: this.publishMaxLagMs }])
    appendFamily(lines, 'gotry_aaas_planner_boot_admissions_total', 'counter', 'Planner boot admissions this replica granted, one per caller.', [{ labels: [], value: this.bootAdmitted }])
    appendFamily(lines, 'gotry_aaas_planner_boot_refusals_total', 'counter', 'Planner boot admissions this replica turned away, one per caller.', [{ labels: [], value: this.bootRefused }])
    appendFamily(lines, 'gotry_aaas_planner_boot_queue_depth', 'gauge', 'Callers waiting for a planner boot slot on this replica, as last recorded.', [{ labels: [], value: this.bootQueueDepth }])
    appendFamily(lines, 'gotry_aaas_planner_boot_trees', 'gauge', 'Planner trees holding a boot slot on this replica, as last recorded.', [{ labels: [], value: this.bootTrees }])
    appendFamily(lines, 'gotry_aaas_planner_boot_wait_last_ms', 'gauge', 'Queue wait of the most recent granted planner boot admission in milliseconds; 0 before the first.', [{ labels: [], value: this.bootWaitLastMs }])
    appendFamily(lines, 'gotry_aaas_planner_boot_wait_max_ms', 'gauge', 'Longest queue wait of any granted planner boot admission in milliseconds.', [{ labels: [], value: this.bootWaitMaxMs }])
    return `${lines.join('\n')}\n`
  }

  /** Writes `render()` into a stream-like sink (for example an HTTP response). */
  write(stream: MetricsTextStream): void {
    stream.write(this.render())
  }

  /** Stops observing the hub. The counts gathered so far stay renderable; calling it again is harmless. */
  unsubscribe(): void {
    this.off()
  }
}
