/**
 * One replica of the UAT drill: a node of the container topology in `ops/aaas-uat/docker-compose.yml`.
 *
 * It is a tool, not product code: everything it needs comes from the environment the topology sets, and it writes
 * nothing outside its own state root, the shared durable volume and its own log file in the shared log volume.
 *
 * A replica keeps trying to own both tenants of the drill. For each tenant it holds, it writes one numbered event at
 * a time and publishes a snapshot every `AAAS_UAT_SNAPSHOT_EVERY_MS`. It logs, before and after every step, what it
 * was about to do and what was acknowledged, in a file that survives its own death, so the verifier can compare the
 * final ledger with what the replicas believed. The entries are the ones `tenant-state-drill-worker.ts` writes:
 * `start`, `open`, `open-failed`, `ack`, `refused`, `snap-start`, `snap`, `snap-failed`, `event`, `draining`, `closed`.
 *
 * On SIGTERM it hands every tenant off through the router's own graceful close (drain, final image, lease released)
 * and then lets the process end on its own; it never calls `process.exit`.
 *
 * Environment (the topology sets all of it):
 *   AAAS_UAT_REPLICA_ID            the container name; it is what the lease record shows as the owner
 *   AAAS_UAT_ORG                   the organization id (default `acme`)
 *   AAAS_UAT_TENANT_A / _B         the two ledger tenant ids
 *   AAAS_UAT_STATE_ROOT            this node's state root (default `/state`)
 *   AAAS_UAT_LOG_DIR               the shared log volume (default `/srv/logs`)
 *   AAAS_UAT_MYSQL_HOST / _PORT / _USER / _PASSWORD / _DATABASE
 *   AAAS_UAT_DURABLE_KIND / _ROOT  what `makeDurableStore()` builds
 *   AAAS_UAT_TTL_MS / _MARGIN_MS   the lease and the local fence margin
 *   AAAS_UAT_SNAPSHOT_EVERY_MS, AAAS_UAT_RETRY_AFTER_HELD_MS, AAAS_UAT_WRITE_PAUSE_MS, AAAS_UAT_OPEN_TIMEOUT_MS
 */

import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPool } from 'mysql2/promise'

import { LeaseHeldError } from '../src/tenant-state/errors.ts'
import { MySqlLeaseStore } from '../src/tenant-state/mysql-lease-store.ts'
import { TenantRouter, type TenantHandle } from '../src/tenant-state/tenant-router.ts'
import { AAAS_UAT_EVIDENCE_BOUNDARY, storageFaultNote } from './aaas-uat-boundary.ts'
import { durableStoreConfigFromEnv, makeDurableStore } from './aaas-uat-durable-store.ts'

const env = process.env

function required(name: string): string {
  const value = env[name]
  if (!value) throw new Error(`aaas-uat-replica: ${name} is required`)
  return value
}

function integer(name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new Error(`aaas-uat-replica: ${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  return value
}

const replicaId = required('AAAS_UAT_REPLICA_ID')
const organization = env.AAAS_UAT_ORG ?? 'acme'
const stateRoot = env.AAAS_UAT_STATE_ROOT ?? '/state'
const logDir = env.AAAS_UAT_LOG_DIR ?? '/srv/logs'
const ttlMs = integer('AAAS_UAT_TTL_MS', 5_000)
const marginMs = integer('AAAS_UAT_MARGIN_MS', 2_000)
const snapshotEveryMs = integer('AAAS_UAT_SNAPSHOT_EVERY_MS', 500)
const retryAfterHeldMs = integer('AAAS_UAT_RETRY_AFTER_HELD_MS', 400)
const writePauseMs = integer('AAAS_UAT_WRITE_PAUSE_MS', 5)
const openTimeoutMs = integer('AAAS_UAT_OPEN_TIMEOUT_MS', 15_000)

mkdirSync(logDir, { recursive: true })
mkdirSync(stateRoot, { recursive: true })
const log = openSync(join(logDir, `${replicaId}.jsonl`), 'a')

function record(entry: Record<string, unknown>): void {
  writeSync(log, `${JSON.stringify({ ...entry, replica: replicaId, wall: Date.now() })}\n`)
}

/** This tool's own deadline on an acquisition, not a code of the state layer: the store never answered in time. */
class OpenTimeoutError extends Error {
  readonly code = 'AAAS_UAT_OPEN_TIMEOUT'
}

/**
 * A `mysql2` pool of this replica. The credentials are the application role: it reads and writes the lease rows and
 * never creates anything (the schema is applied by the privileged role, F-4 of the AaaS RFC).
 */
const pool = createPool({
  host: required('AAAS_UAT_MYSQL_HOST'),
  port: integer('AAAS_UAT_MYSQL_PORT', 3306),
  user: required('AAAS_UAT_MYSQL_USER'),
  password: required('AAAS_UAT_MYSQL_PASSWORD'),
  database: required('AAAS_UAT_MYSQL_DATABASE'),
  connectionLimit: 6,
  waitForConnections: true,
  queueLimit: 0,
  // A store that is down must say so quickly: the drill holds the outage for seconds, not minutes.
  connectTimeout: 3_000,
  // MySQL 8.4 authenticates with caching_sha2_password, and a server that has just started has an empty cache, so the
  // first connection needs the server's RSA key. The drill network is a bridge between this run's own containers and
  // carries nothing else; a deployment connects over TLS instead and leaves this off.
  allowPublicKeyRetrieval: true,
})

const durableConfig = durableStoreConfigFromEnv(env)

const router = new TenantRouter({
  stateRoot,
  replicaId,
  leases: new MySqlLeaseStore({ pool }),
  durable: makeDurableStore(durableConfig),
  ttlMs,
  marginMs,
  autoRenew: true,
  onEvent: (event) => {
    record({ t: 'event', event: event.type, key: event.key, epoch: event.epoch, flushed: 'flushed' in event ? event.flushed : undefined })
  },
})

interface Seat {
  readonly label: string
  readonly tenant: string
  handle: TenantHandle | null
  epoch: number
  next: number
  nextTryAt: number
  lastSnapshotAt: number
}

const seats: Seat[] = [
  { label: 'a', tenant: required('AAAS_UAT_TENANT_A'), handle: null, epoch: 0, next: 1, nextTryAt: 0, lastSnapshotAt: 0 },
  { label: 'b', tenant: required('AAAS_UAT_TENANT_B'), handle: null, epoch: 0, next: 1, nextTryAt: 0, lastSnapshotAt: 0 },
]

let stopping = false
process.on('SIGTERM', () => { stopping = true })
process.on('SIGINT', () => { stopping = true })

/**
 * Opening a tenant waits on the lease store. A store that is unreachable must not park the whole loop on it: after
 * `openTimeoutMs` the attempt is given up for this round and logged as what it is, an open that did not answer. The
 * router keeps the pending acquisition, so a later round picks its handle up.
 */
async function openWithDeadline(seat: Seat): Promise<TenantHandle> {
  const attempt = router.openTenant(organization, seat.tenant)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new OpenTimeoutError(`opening tenant ${seat.label} took longer than ${openTimeoutMs} ms`)) }, openTimeoutMs)
  })
  try {
    return await Promise.race([attempt, deadline])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

record({ t: 'start', pid: process.pid, durableStore: durableConfig.kind, boundary: AAAS_UAT_EVIDENCE_BOUNDARY, storage: storageFaultNote(durableConfig.kind) })
process.stdout.write(`aaas-uat-replica ${replicaId} (durable store: ${durableConfig.kind}): ${AAAS_UAT_EVIDENCE_BOUNDARY}\n`)

while (!stopping) {
  for (const seat of seats) {
    if (!seat.handle?.isOpen()) {
      seat.handle = null
      if (Date.now() < seat.nextTryAt) continue
      try {
        const handle = await openWithDeadline(seat)
        seat.handle = handle
        seat.epoch = handle.epoch
        seat.next = 1
        seat.lastSnapshotAt = Date.now()
        record({ t: 'open', tenant: seat.label, epoch: handle.epoch, from: handle.restoredFrom })
      } catch (error) {
        seat.nextTryAt = Date.now() + retryAfterHeldMs
        if (!(error instanceof LeaseHeldError)) record({ t: 'open-failed', tenant: seat.label, code: (error as { code?: string }).code ?? String(error) })
        continue
      }
    }
    const handle = seat.handle as TenantHandle
    const n = seat.next
    try {
      let at = 0
      handle.run((ledger) => {
        at = Date.now()
        ledger.insertEvent({ actor: 'drill', kind: 'tenant-state.drill', payload: { n }, idemKey: `${seat.label}:${seat.epoch}:${n}` })
      })
      record({ t: 'ack', tenant: seat.label, epoch: seat.epoch, n, at })
      seat.next += 1
    } catch (error) {
      record({ t: 'refused', tenant: seat.label, epoch: seat.epoch, n, code: (error as { code?: string }).code ?? String(error) })
      await sleep(20)
      continue
    }
    if (Date.now() - seat.lastSnapshotAt >= snapshotEveryMs) {
      // Nothing else writes in this process, so the image holds exactly the writes acknowledged so far.
      const covered = seat.next - 1
      record({ t: 'snap-start', tenant: seat.label, epoch: seat.epoch, covered })
      try {
        const manifest = await handle.snapshot()
        record({ t: 'snap', tenant: seat.label, epoch: seat.epoch, seq: manifest.seq, covered })
      } catch (error) {
        record({ t: 'snap-failed', tenant: seat.label, epoch: seat.epoch, code: (error as { code?: string }).code ?? String(error) })
      }
      seat.lastSnapshotAt = Date.now()
    }
  }
  await sleep(writePauseMs)
}

record({ t: 'draining' })
let failed: string[] = []
try {
  failed = await router.close()
} catch (error) {
  record({ t: 'close-failed', code: (error as { code?: string }).code ?? String(error) })
} finally {
  record({ t: 'closed', failed })
}
await pool.end().catch(() => undefined)
closeSync(log)
process.stdout.write(`aaas-uat-replica ${replicaId}: closed, ${failed.length} tenant(s) not flushed\n`)
