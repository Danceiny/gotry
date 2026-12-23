/**
 * The in-network helper of the UAT drill, run as a one-off container of the replica image by the orchestrator
 * (`aaas-uat-drill.ts`). It is a tool, not product code.
 *
 *   schema   applies the lease schema with the privileged role (AaaS RFC fact F-4: a DBA or migration script owns the
 *            tables and the invariant triggers; the application role only reads and writes)
 *   probe    prints the lease table as JSON, so the orchestrator knows which replica owns which tenant
 *   verify   takes every tenant over, holds the restored ledger against the logs and the durable lineage with the
 *            verdicts of `tenant-drill-verdicts.ts` (I1-I6, the same ones run-all §92 uses), evaluates the named
 *            assertion of every injected fault, and prints one JSON verdict
 *
 * Environment: the replica's (`AAAS_UAT_ORG`, `AAAS_UAT_TENANT_A`/`_B`, `AAAS_UAT_LOG_DIR`, `AAAS_UAT_MYSQL_*`,
 * `AAAS_UAT_DURABLE_*`), plus `AAAS_UAT_PHASES` (the markers the orchestrator recorded) for `verify`.
 */

import assert from 'node:assert/strict'
import { createPool, type Pool } from 'mysql2/promise'
import { setTimeout as sleep } from 'node:timers/promises'

import { LeaseHeldError } from '../src/tenant-state/errors.ts'
import { leaseKeyFor } from '../src/tenant-state/ids.ts'
import { MySqlLeaseStore } from '../src/tenant-state/mysql-lease-store.ts'
import { TenantRouter, type TenantHandle } from '../src/tenant-state/tenant-router.ts'
import { AAAS_UAT_EVIDENCE_BOUNDARY, storageFaultNote } from './aaas-uat-boundary.ts'
import { durableStoreConfigFromEnv, makeDurableStore } from './aaas-uat-durable-store.ts'
import {
  checkSampleBookkeeping,
  gracefulEpochsOf,
  readDrillLogs,
  verifyTenant,
  type DrillEntry,
  type LeaseGrantRecord,
  type TenantVerdict,
} from './tenant-drill-verdicts.ts'

const env = process.env
const mode = process.argv[2] ?? ''

function required(name: string): string {
  const value = env[name]
  if (!value) throw new Error(`aaas-uat-verifier: ${name} is required`)
  return value
}

function integer(name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new Error(`aaas-uat-verifier: ${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  return value
}

const organization = env.AAAS_UAT_ORG ?? 'acme'
const tenants = [
  { label: 'a', tenant: required('AAAS_UAT_TENANT_A') },
  { label: 'b', tenant: required('AAAS_UAT_TENANT_B') },
].map(entry => ({ ...entry, key: leaseKeyFor(organization, entry.tenant) }))

function poolFor(user: string, password: string): Pool {
  return createPool({
    host: required('AAAS_UAT_MYSQL_HOST'),
    port: integer('AAAS_UAT_MYSQL_PORT', 3306),
    user,
    password,
    database: required('AAAS_UAT_MYSQL_DATABASE'),
    connectionLimit: 6,
    waitForConnections: true,
    queueLimit: 0,
    connectTimeout: 3_000,
    // See the replica: the drill's own bridge, and a deployment connects over TLS instead.
    allowPublicKeyRetrieval: true,
  })
}

const appPool = (): Pool => poolFor(required('AAAS_UAT_MYSQL_USER'), required('AAAS_UAT_MYSQL_PASSWORD'))

// ---- schema ------------------------------------------------------------------------------------

/** A MySQL identifier of this drill: letters, digits and underscores only, so it can be quoted without a driver helper. */
function identifier(name: string, value: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(value)) throw new Error(`aaas-uat-verifier: ${name} must be an identifier of [A-Za-z0-9_], got ${JSON.stringify(value)}`)
  return value
}

/**
 * What the privileged role does once the server is up: it creates the application role, which reads and writes the
 * lease rows and creates nothing, and it applies the schema and the invariant triggers (AaaS RFC fact F-4). No replica
 * and no other step of the drill calls this.
 */
async function schema(): Promise<void> {
  const database = identifier('AAAS_UAT_MYSQL_DATABASE', required('AAAS_UAT_MYSQL_DATABASE'))
  const appUser = identifier('AAAS_UAT_MYSQL_USER', required('AAAS_UAT_MYSQL_USER'))
  const appPassword = required('AAAS_UAT_MYSQL_PASSWORD')
  const pool = poolFor(env.AAAS_UAT_MYSQL_DBA_USER ?? 'root', required('AAAS_UAT_MYSQL_DBA_PASSWORD'))
  try {
    const conn = await pool.getConnection()
    try {
      await conn.query(`CREATE USER IF NOT EXISTS '${appUser}'@'%' IDENTIFIED BY ?`, [appPassword])
      await conn.query(`ALTER USER '${appUser}'@'%' IDENTIFIED BY ?`, [appPassword])
      await conn.query(`GRANT SELECT, INSERT, UPDATE ON \`${database}\`.* TO '${appUser}'@'%'`)
    } finally {
      conn.release()
    }
    await new MySqlLeaseStore({ pool }).ensureSchema()
    process.stdout.write(`${JSON.stringify({ mode: 'schema', applied: true, applicationRole: appUser })}\n`)
  } finally {
    await pool.end().catch(() => undefined)
  }
}

// ---- probe -------------------------------------------------------------------------------------

async function probe(): Promise<void> {
  const pool = appPool()
  try {
    const store = new MySqlLeaseStore({ pool })
    const leases: Record<string, unknown> = {}
    for (const { label, key } of tenants) {
      const record = await store.read(key)
      leases[label] = record ? { key: record.key, owner: record.owner, epoch: record.epoch, leaseUntilMs: record.leaseUntilMs } : null
    }
    process.stdout.write(`${JSON.stringify({ mode: 'probe', leases })}\n`)
  } finally {
    await pool.end().catch(() => undefined)
  }
}

// ---- verify ------------------------------------------------------------------------------------

interface NamedAssertion {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

interface PhaseMarkers {
  readonly nodes?: readonly string[]
  readonly killOwner?: { readonly node: string; readonly label: string; readonly epochBefore: number; readonly at: number }
  readonly partition?: { readonly node: string; readonly label: string; readonly epochBefore: number; readonly at: number; readonly reconnectAt: number }
  readonly leaseStoreDown?: { readonly at: number; readonly backAt: number }
  readonly durableStoreDown?: { readonly at: number; readonly backAt: number }
  readonly recovery?: { readonly restartAt: number }
}

const TYPED = (code: string | undefined): boolean => (code ?? '').startsWith('GOTRY_TENANT_')

async function verify(): Promise<number> {
  const markers = JSON.parse(env.AAAS_UAT_PHASES ?? '{}') as PhaseMarkers
  const logDir = env.AAAS_UAT_LOG_DIR ?? '/srv/logs'
  const ttlMs = integer('AAAS_UAT_TTL_MS', 5_000)
  const marginMs = integer('AAAS_UAT_MARGIN_MS', 2_000)
  const maxLostTail = integer('AAAS_UAT_MAX_LOST_TAIL', 800)
  const logs: DrillEntry[] = readDrillLogs(logDir)
  const gracefulEpochs = gracefulEpochsOf(logs)

  const pool = appPool()
  const store = new MySqlLeaseStore({ pool })
  const durableConfig = durableStoreConfigFromEnv(env)
  const durable = makeDurableStore(durableConfig)
  const router = new TenantRouter({
    stateRoot: env.AAAS_UAT_STATE_ROOT ?? '/state',
    replicaId: `verifier-${Date.now()}`,
    leases: store,
    durable,
    ttlMs,
    marginMs,
    autoRenew: true,
  })

  let passed = 0
  const invariantFailures: string[] = []
  const assertions = {
    ok(condition: unknown, message: string): void {
      assert.ok(condition, message)
      passed += 1
    },
    eq(actual: unknown, expected: unknown, message: string): void {
      assert.deepEqual(actual, expected, message)
      passed += 1
    },
  }

  const grantsByLabel = new Map<string, LeaseGrantRecord[]>()
  const verdicts = new Map<string, TenantVerdict>()
  const named: NamedAssertion[] = []
  const claim = (name: string, ok: boolean, detail: string): void => { named.push({ name, ok, detail }) }

  checkSampleBookkeeping(assertions)

  for (const { label, tenant, key } of tenants) {
    let handle: TenantHandle | null = null
    for (let waited = 0; handle === null; waited += 200) {
      try {
        handle = await router.openTenant(organization, tenant)
      } catch (error) {
        if (!(error instanceof LeaseHeldError) || waited > 20_000) throw error
        await sleep(200)
      }
    }
    const history = await store.history(key)
    const grants = history.filter(entry => entry.op === 'acquire').map(entry => ({ epoch: entry.epoch, owner: entry.owner, atMs: entry.atMs }))
    grantsByLabel.set(label, grants)
    try {
      verdicts.set(label, await verifyTenant({
        label,
        key,
        handle,
        durable,
        grants,
        logs,
        gracefulEpochs: gracefulEpochs.get(key),
        minGrants: integer('AAAS_UAT_MIN_GRANTS', 2),
        maxLostTail,
        assertions,
      }))
    } catch (error) {
      invariantFailures.push(`${label}: ${(error as Error).message.split('\n')[0]}`)
    }
  }

  // ---- the five faults, each with its named assertions ------------------------------------------

  const acksOf = (label: string): DrillEntry[] => logs.filter(e => e.t === 'ack' && e.tenant === label)
  const writersOf = (label: string): Map<number, Set<string>> => {
    const writers = new Map<number, Set<string>>()
    for (const ack of acksOf(label)) writers.set(ack.epoch as number, (writers.get(ack.epoch as number) ?? new Set<string>()).add(ack.replica))
    return writers
  }

  const kill = markers.killOwner
  if (kill) {
    const grants = grantsByLabel.get(kill.label) ?? []
    const takeover = grants.find(entry => entry.epoch > kill.epochBefore && entry.owner !== kill.node)
    claim('kill-owner/another-replica-took-the-tenant-over', takeover !== undefined,
      `tenant ${kill.label}: epoch ${kill.epochBefore} of the killed ${kill.node} was followed by epoch ${takeover?.epoch ?? 'none'} of ${takeover?.owner ?? 'nobody'}`)
    const writers = writersOf(kill.label)
    const dual = [...writers.entries()].filter(([, who]) => who.size > 1)
    claim('kill-owner/every-epoch-has-one-writer', dual.length === 0,
      dual.length === 0 ? `${writers.size} epochs of tenant ${kill.label}, one writer each` : `epochs written by two replicas: ${dual.map(([epoch]) => epoch).join(', ')}`)
    const crashed = verdicts.get(kill.label)?.perEpoch.find(entry => entry.epoch === kill.epochBefore)
    const tail = crashed ? crashed.acks - crashed.written : -1
    claim('kill-owner/the-crashed-epoch-lost-only-its-tail', crashed !== undefined && tail >= 0 && tail <= maxLostTail,
      crashed ? `epoch ${kill.epochBefore} acknowledged ${crashed.acks} writes, the lineage holds ${crashed.written} of them (tail ${tail}, bound ${maxLostTail})` : `no verdict for the crashed epoch ${kill.epochBefore}`)
  } else {
    claim('kill-owner/another-replica-took-the-tenant-over', false, 'the orchestrator recorded no kill-owner marker')
  }

  const partition = markers.partition
  if (partition) {
    const grants = grantsByLabel.get(partition.label) ?? []
    const next = grants.find(entry => entry.epoch > partition.epochBefore)
    claim('partition/another-replica-took-the-tenant-over', next !== undefined && next.owner !== partition.node,
      next ? `tenant ${partition.label}: epoch ${partition.epochBefore} of the cut-off ${partition.node} was followed by epoch ${next.epoch} of ${next.owner}` : 'no grant followed the cut-off epoch')
    const late = next ? logs.filter(e => e.t === 'ack' && e.tenant === partition.label && e.replica === partition.node && e.epoch === partition.epochBefore && (e.at ?? e.wall) >= next.atMs) : []
    claim('partition/no-write-was-acknowledged-under-the-lost-epoch-after-the-next-owner-took-the-lease', next !== undefined && late.length === 0,
      `${late.length} writes acknowledged by the cut-off ${partition.node} under epoch ${partition.epochBefore} at or after the grant of epoch ${next?.epoch ?? 'none'}`)
    const refusals = logs.filter(e => e.t === 'refused' && e.tenant === partition.label && e.replica === partition.node && e.wall >= partition.at && e.wall <= partition.reconnectAt)
    claim('partition/the-cut-off-replica-was-refused-by-its-local-gate-with-typed-codes', refusals.length > 0 && refusals.every(e => TYPED(e.code)),
      `${refusals.length} refusals while cut off, codes: ${[...new Set(refusals.map(e => e.code))].join(', ') || 'none'}`)
    const stale = logs.filter(e => e.t === 'ack' && e.tenant === partition.label && e.replica === partition.node && (e.epoch ?? 0) <= partition.epochBefore && e.wall >= partition.reconnectAt)
    claim('partition/no-write-under-the-stale-epoch-after-reconnecting', stale.length === 0,
      `${stale.length} writes acknowledged by ${partition.node} under epoch <= ${partition.epochBefore} after it was connected again`)
  } else {
    claim('partition/another-replica-took-the-tenant-over', false, 'the orchestrator recorded no partition marker')  }

  const leaseDown = markers.leaseStoreDown
  if (leaseDown) {
    const refused = logs.filter(e => e.t === 'refused' && e.wall >= leaseDown.at && e.wall <= leaseDown.backAt)
    claim('lease-store-down/writes-were-refused-with-typed-codes', refused.length > 0 && refused.every(e => TYPED(e.code)),
      `${refused.length} refusals while the store was down, codes: ${[...new Set(refused.map(e => e.code))].join(', ') || 'none'}`)
    const unreachable = logs.filter(e => e.t === 'open-failed' && e.wall >= leaseDown.at && e.wall <= leaseDown.backAt && e.code === 'GOTRY_TENANT_LEASE_STORE_UNAVAILABLE')
    claim('lease-store-down/the-store-was-unreachable-to-the-replicas', unreachable.length > 0,
      `${unreachable.length} acquisitions failed as GOTRY_TENANT_LEASE_STORE_UNAVAILABLE while the store was down`)
    let dual = 0
    let late = 0
    for (const { label } of tenants) {
      const grantedAt = new Map((grantsByLabel.get(label) ?? []).map(entry => [entry.epoch, entry.atMs]))
      for (const ack of acksOf(label)) {
        const next = grantedAt.get((ack.epoch as number) + 1)
        if (next !== undefined && (ack.at ?? ack.wall) >= next) late += 1
      }
      for (const who of writersOf(label).values()) if (who.size > 1) dual += 1
    }
    claim('lease-store-down/no-two-owners', dual === 0 && late === 0,
      `${dual} epochs written by two replicas, ${late} writes acknowledged at or after the next grant`)
    const resumed = logs.filter(e => e.t === 'ack' && e.wall > leaseDown.backAt)
    claim('lease-store-down/the-replicas-served-again-after-the-store-returned', resumed.length > 0,
      `${resumed.length} writes acknowledged after the store came back`)
  } else {
    claim('lease-store-down/writes-were-refused-with-typed-codes', false, 'the orchestrator recorded no lease-store-down marker')
  }

  const durableDown = markers.durableStoreDown
  if (durableDown) {
    const failed = logs.filter(e => e.t === 'snap-failed' && e.wall >= durableDown.at && e.wall <= durableDown.backAt)
    const unavailable = failed.filter(e => e.code === 'GOTRY_TENANT_DURABLE_STORE_UNAVAILABLE')
    claim('durable-store-down/publishing-failed-with-a-typed-code', unavailable.length > 0 && failed.every(e => TYPED(e.code)),
      `${failed.length} snapshot attempts failed while the store was unreachable, ${unavailable.length} of them as GOTRY_TENANT_DURABLE_STORE_UNAVAILABLE`)
    const served = new Set(logs.filter(e => e.t === 'ack' && e.wall >= durableDown.at && e.wall <= durableDown.backAt).map(e => e.tenant))
    claim('durable-store-down/the-replicas-kept-serving-inside-their-leases', served.size === tenants.length,
      `tenants with acknowledged writes while the store was unreachable: ${[...served].sort().join(', ') || 'none'}`)
    const again = logs.filter(e => e.t === 'snap' && e.wall > durableDown.backAt)
    claim('durable-store-down/publishing-resumed-after-the-store-returned', again.length > 0,
      `${again.length} snapshots published after the store came back`)
    const inWindow = new Set(logs.filter(e => e.t === 'ack' && e.wall >= durableDown.at && e.wall <= durableDown.backAt).map(e => `${e.tenant}:${String(e.epoch)}`))
    let checked = 0
    let missing = 0
    for (const { label, key } of tenants) {
      const verdict = verdicts.get(label)
      if (!verdict) continue
      const graceful = gracefulEpochs.get(key) ?? new Set<number>()
      for (const entry of verdict.perEpoch) {
        if (!inWindow.has(`${label}:${entry.epoch}`)) continue
        checked += 1
        const tail = entry.acks - entry.written
        if (graceful.has(entry.epoch) ? tail !== 0 : tail > maxLostTail) missing += Math.max(tail, 0)
      }
    }
    claim('durable-store-down/no-acknowledged-write-was-lost', checked > 0 && missing === 0,
      `${checked} epochs served while the store was unreachable, ${missing} of their acknowledged writes missing from the lineage`)
  } else {
    claim('durable-store-down/publishing-failed-with-a-typed-code', false, 'the orchestrator recorded no durable-store-down marker')
  }

  const recovery = markers.recovery
  if (recovery) {
    const after = logs.filter(e => e.t === 'ack' && e.wall > recovery.restartAt)
    claim('recovery/the-replicas-served-again-after-the-restart', after.length > 0,
      `${after.length} writes acknowledged after every replica was restarted`)
    const equal = tenants.every(({ label }) => verdicts.get(label)?.lineageMatchesLedger === true && (verdicts.get(label)?.events ?? 0) > 0)
    claim('recovery/the-verified-ledger-is-exactly-the-lineage-the-durable-copies-describe', equal && invariantFailures.length === 0,
      tenants.map(({ label }) => `${label}: ${verdicts.get(label)?.events ?? 0} events in ${verdicts.get(label)?.chain ?? 0} snapshots`).join('; ') || 'no verdict')
  } else {
    claim('recovery/the-replicas-served-again-after-the-restart', false, 'the orchestrator recorded no recovery marker')
  }

  // ---- the end of the run: every replica handed its tenants off ----------------------------------------

  const replicas = [...new Set(logs.map(entry => entry.replica))]
  const closed = replicas.filter(replica => logs.some(entry => entry.replica === replica && entry.t === 'closed'))
  const closeFailed = logs.filter(entry => entry.t === 'close-failed')
  claim('graceful-stop/every-replica-handed-its-tenants-off', closed.length === replicas.length && closeFailed.length === 0,
    closed.length === replicas.length && closeFailed.length === 0
      ? `${closed.length} of ${replicas.length} replicas logged a graceful close, none of them a failed one`
      : `replicas without a graceful close: ${replicas.filter(replica => !closed.includes(replica)).join(', ') || 'none'}; close failures: ${closeFailed.length}`)

  const ok = named.every(entry => entry.ok) && invariantFailures.length === 0
  const verdict = {
    mode: 'verify',
    ok,
    evidenceBoundary: AAAS_UAT_EVIDENCE_BOUNDARY,
    storageFaultNote: storageFaultNote(durableConfig.kind),
    durableStore: durableConfig.kind,
    invariants: {
      suite: 'tenant-drill-verdicts.ts — I1-I6, the verdicts run-all §92 uses',
      assertionsPassed: passed,
      failures: invariantFailures,
      tenants: tenants.map(({ label }) => {
        const verdict = verdicts.get(label)
        return {
          label,
          epochs: verdict?.grants ?? 0,
          acknowledgedWrites: verdict?.acks ?? 0,
          lostInCrashedTails: verdict?.lost ?? 0,
          snapshotsHeldAgainstTheirSample: verdict?.checkedLinks ?? 0,
          snapshotsInLineage: verdict?.chain ?? 0,
          eventsInLineage: verdict?.events ?? 0,
        }
      }),
    },
    faults: {
      killOwner: named.filter(entry => entry.name.startsWith('kill-owner/')),
      partition: named.filter(entry => entry.name.startsWith('partition/')),
      leaseStoreDown: named.filter(entry => entry.name.startsWith('lease-store-down/')),
      durableStoreDown: named.filter(entry => entry.name.startsWith('durable-store-down/')),
      recovery: named.filter(entry => entry.name.startsWith('recovery/')),
      gracefulStop: named.filter(entry => entry.name.startsWith('graceful-stop/')),
    },
  }
  process.stdout.write(`${JSON.stringify(verdict)}\n`)

  await router.close().catch(() => undefined)
  await pool.end().catch(() => undefined)
  return ok ? 0 : 1
}

const exitCode = await (async (): Promise<number> => {
  if (mode === 'schema') { await schema(); return 0 }
  if (mode === 'probe') { await probe(); return 0 }
  if (mode === 'verify') return verify()
  process.stderr.write(`aaas-uat-verifier: unknown mode ${JSON.stringify(mode)} (schema | probe | verify)\n`)
  return 2
})().catch((error: unknown) => {
  process.stderr.write(`aaas-uat-verifier: ${(error as Error).stack ?? String(error)}\n`)
  return 1
})

if (exitCode !== 0) process.exitCode = exitCode
