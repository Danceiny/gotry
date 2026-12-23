/**
 * Deterministic sub-scenario of the fault drill of the per-tenant state layer (AaaS A1.4, docs/rfc/aaas-rfc.md §4.2, §4.6 and §7; #674).
 *
 * The drill of `tenant-state-drill-tests.ts` signals owners it finds by reading a lease record. One replica serves
 * both tenants there, so a kill can take the owner of the other tenant with it, and a killed owner releases nothing:
 * its record keeps naming it until the lease has expired on the store's clock and another replica acquires it. A
 * record that names a replica which no longer exists is therefore an ordinary state of the product, and a drill that
 * reads it must not assume the owner is alive.
 *
 * This suite pins that, deterministically: one replica is started alone, so it owns both tenants and nothing else can
 * own them; it is killed; both records still name it, and nobody can take them over before the lease has expired.
 * Three replicas are started then, both tenants are taken over, and the acknowledged writes of the dead epoch are
 * held against the durable lineage.
 *
 * What it proves (all offline, on isolated roots, no network, no model):
 *   S1  a killed owner's lease is not released: the record still names it, at the epoch it held, and no other replica
 *       may take the tenant before that lease has expired — so the owner of a record is not necessarily alive;
 *   S2  the other tenant is taken over with no action on it: a new epoch, granted after the dead lease had expired,
 *       to a live replica, which then acknowledges writes;
 *   S3  nothing the dead replica acknowledged before its last snapshot is lost, and its tail stays within a few
 *       snapshot intervals: the verdicts I1-I6 of `tenant-drill-verdicts.ts` hold for both tenants.
 *
 * A simulated trigger is not the real trigger: this is engineering evidence for A1 and counts for none of A3 or A4.
 *
 * Run: cd ts && npx tsx scripts/tenant-state-drill-shared-owner-tests.ts
 */

import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { DirDurableStore } from '../src/tenant-state/durable-store.ts'
import { LeaseHeldError } from '../src/tenant-state/errors.ts'
import { deriveLedgerTenantId, leaseKeyFor } from '../src/tenant-state/ids.ts'
import { SqliteLeaseStore, type LeaseRecord } from '../src/tenant-state/lease-store.ts'
import { TenantRouter, type TenantHandle } from '../src/tenant-state/tenant-router.ts'
import { acksIn as acksInLogs, gracefulEpochsOf, readDrillLogs, verifyTenant, type DrillEntry } from './tenant-drill-verdicts.ts'

const TS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORKER = join(TS_DIR, 'scripts', 'tenant-state-drill-worker.ts')
const ORG = 'acme'
const ORG_KEY = Buffer.alloc(32, 3)
const TENANT_A = deriveLedgerTenantId(ORG_KEY, 'https://idp.example/acme', 'user-1')
const TENANT_B = deriveLedgerTenantId(ORG_KEY, 'https://idp.example/acme', 'user-2')
const KEY_A = leaseKeyFor(ORG, TENANT_A)
const KEY_B = leaseKeyFor(ORG, TENANT_B)
const TENANTS = [{ label: 'a', tenant: TENANT_A, key: KEY_A }, { label: 'b', tenant: TENANT_B, key: KEY_B }] as const
const DEADLINE_MS = 120_000

const root = mkdtempSync(join(tmpdir(), 'gotry-tenant-drill-shared-'))
const leaseDb = join(root, 'leases.db')
const durableDir = join(root, 'durable')
const logDir = join(root, 'logs')
mkdirSync(logDir, { recursive: true })
mkdirSync(join(root, 'tmp'), { recursive: true })
const leases = new SqliteLeaseStore({ path: leaseDb })
const durable = new DirDurableStore(durableDir)

let passed = 0
function ok(condition: unknown, message: string): void {
  assert.ok(condition, message)
  passed += 1
}

function eq(actual: unknown, expected: unknown, message: string): void {
  assert.deepEqual(actual, expected, message)
  passed += 1
}

// ---- processes -------------------------------------------------------------------------

interface Replica {
  readonly id: string
  readonly child: ChildProcess
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stderr: string
}

const replicas = new Map<string, Replica>()
let nextReplica = 1

function spawnReplica(): Replica {
  const id = `w${nextReplica++}`
  const child = spawn(process.execPath, ['--import', 'tsx', WORKER, join(root, 'nodes', id), leaseDb, durableDir, logDir, id, ORG, TENANT_A, TENANT_B], {
    cwd: TS_DIR,
    // The same environment as the drill of `tenant-state-drill-tests.ts`: a replica killed mid-snapshot cannot clean
    // up its scratch directory, and the object store is slow to take an image.
    env: { ...process.env, TMPDIR: join(root, 'tmp'), TENANT_DRILL_SLOW_PUT_MS: '40', TENANT_DRILL_SLOW_RENEW_MS: '2000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const replica: Replica = {
    id,
    child,
    stderr: '',
    exited: new Promise((resolve) => { child.once('close', (code, signal) => { resolve({ code, signal }) }) }),
  }
  child.stderr?.on('data', (chunk: Buffer) => { replica.stderr += chunk.toString() })
  replicas.set(id, replica)
  return replica
}

const deadline = setTimeout(() => {
  for (const replica of replicas.values()) replica.child.kill('SIGKILL')
  console.error(`DRILL DEADLINE: ${DEADLINE_MS} ms exceeded, replicas killed`)
  process.exit(1)
}, DEADLINE_MS)

async function waitFor<T>(label: string, probe: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 25_000): Promise<T> {
  const until = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (accept(value)) return value
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`)
    await sleep(25)
  }
}

// ---- logs ------------------------------------------------------------------------------------

const readLogs = (): DrillEntry[] => readDrillLogs(logDir)
const acksIn = (label: string, epoch: number): number => acksInLogs(readLogs(), label, epoch)
const snapsIn = (label: string, epoch: number): number => readLogs().filter(e => e.t === 'snap' && e.tenant === label && e.epoch === epoch).length

try {
  // ---- scenario ------------------------------------------------------------------------------------
  console.log('-- scenario: one replica owns both tenants, is killed, and three replicas take both tenants over')
  const first = spawnReplica()
  const owned: Array<{ label: string; key: string; record: LeaseRecord }> = []
  for (const { label, key } of TENANTS) {
    // The replica is alone, so it is the only owner there can be; the snapshots give the dead epoch a lineage.
    const record = await waitFor(`tenant ${label} to be served by ${first.id}`, async () => {
      const current = await leases.read(key)
      return { current, acks: current === null ? 0 : acksIn(label, current.epoch), snaps: current === null ? 0 : snapsIn(label, current.epoch) }
    }, value => value.current !== null && value.current.owner === first.id && value.acks >= 15 && value.snaps >= 2)
    if (record.current === null) throw new Error(`tenant ${label} has no owner`)
    owned.push({ label, key, record: record.current })
  }
  eq(owned.map(entry => entry.record.owner), [first.id, first.id], 'one replica owns both tenants: it is the only process there is')
  eq(owned.map(entry => entry.record.epoch), [1, 1], 'both tenants are at their first epoch')

  const killedAt = Date.now()
  first.child.kill('SIGKILL')
  await first.exited
  replicas.delete(first.id)

  // Nothing else is running, so nothing can acquire: these reads hold whatever the clock does.
  const dead: Array<{ label: string; key: string; record: LeaseRecord }> = []
  for (const { label, key, record } of owned) {
    const after = await leases.read(key)
    if (after === null) throw new Error(`tenant ${label} lost its record`)
    eq(after.owner, first.id, `S1 the record of tenant ${label} still names the killed replica`)
    eq(after.epoch, record.epoch, `S1 the record of tenant ${label} is still at the epoch the killed replica held`)
    ok(after.leaseUntilMs >= record.leaseUntilMs, `S1 the lease of tenant ${label} was not cut short by the death of its owner`)
    eq(replicas.get(after.owner), undefined, `S1 the owner of tenant ${label} is a replica that is no longer ours: a record does not say that its owner is alive`)
    eq(leases.history(key).filter(entry => entry.op === 'release').length, 0, `S1 a killed owner releases nothing: tenant ${label} has no release in the store's audit trail`)
    dead.push({ label, key, record: after })
  }

  for (let index = 0; index < 3; index += 1) spawnReplica()
  const takenOver: Array<{ label: string; epoch: number }> = []
  for (const { label, key, record } of dead) {
    const taken = await waitFor(`tenant ${label} to be taken over`, async () => {
      const current = await leases.read(key)
      return { current, acks: current === null ? 0 : acksIn(label, current.epoch) }
    }, value => value.current !== null && value.current.epoch > record.epoch && replicas.has(value.current.owner) && value.acks >= 8)
    if (taken.current === null) throw new Error(`tenant ${label} has no owner`)
    const takenEpoch = taken.current.epoch
    const grants = leases.history(key).filter(entry => entry.op === 'acquire')
    const grant = grants.find(entry => entry.epoch === takenEpoch)
    ok(grant !== undefined && grant.owner !== first.id && replicas.has(grant.owner), `S2 tenant ${label} was taken over by a live replica (${String(grant?.owner)}), and not by the dead one`)
    ok(grants.slice(1).every(entry => entry.atMs >= record.leaseUntilMs), `S2 every grant of tenant ${label} after the dead owner came after the lease of the dead owner had expired (lease stood until ${record.leaseUntilMs})`)
    takenOver.push({ label, epoch: takenEpoch })
  }
  console.log(`  ok - ${first.id} owned both tenants and was killed: both records kept naming it, and both tenants were taken over once the lease had expired (${Date.now() - killedAt} ms after the kill)`)

  await sleep(1_500)
  await waitFor('every replica to have started', () => readLogs().filter(e => e.t === 'start').length, count => count === nextReplica - 1, 30_000)
  for (const replica of [...replicas.values()]) replica.child.kill('SIGTERM')
  for (const replica of [...replicas.values()]) {
    const settled = await Promise.race([replica.exited, sleep(20_000).then(() => 'timeout' as const)])
    if (settled === 'timeout') replica.child.kill('SIGKILL')
    const ended = await replica.exited
    assert.ok(settled !== 'timeout' && ended.code === 0, `replica ${replica.id} ended with ${String(ended.code)} ${String(ended.signal)}: ${replica.stderr.slice(0, 400)}`)
  }
  clearTimeout(deadline)

  // ---- verification --------------------------------------------------------------------------------------
  console.log('-- verification: a fresh replica takes each tenant over and the ledger is compared with the logs')
  const verifier = new TenantRouter({
    stateRoot: join(root, 'verifier'), replicaId: 'verifier', leases, durable, ttlMs: 1_500, marginMs: 400, autoRenew: true,
  })
  const logs = readLogs()
  eq(logs.filter(e => e.t === 'start').length, nextReplica - 1, 'every replica logged its start')
  const gracefulEpochs = gracefulEpochsOf(logs)

  let checkedLinks = 0
  for (const { label, tenant, key } of TENANTS) {
    let handle: TenantHandle | null = null
    for (let waited = 0; handle === null; waited += 150) {
      try {
        handle = await verifier.openTenant(ORG, tenant)
      } catch (error) {
        if (!(error instanceof LeaseHeldError) || waited > 15_000) throw error
        await sleep(150)
      }
    }

    // I1-I6, by the verdicts the drill of `tenant-state-drill-tests.ts` shares.
    const verdict = await verifyTenant({
      label,
      key,
      handle,
      durable,
      grants: leases.history(key).filter(entry => entry.op === 'acquire'),
      logs,
      gracefulEpochs: gracefulEpochs.get(key),
      minGrants: 2,
      maxLostTail: 400,
      assertions: { ok, eq },
    })
    checkedLinks += verdict.checkedLinks
    const deadEpoch = verdict.perEpoch.find(entry => entry.epoch === 1)
    ok(deadEpoch !== undefined && deadEpoch.written > 0 && deadEpoch.written <= deadEpoch.acks, `S3 tenant ${label}: the lineage holds ${String(deadEpoch?.written)} of the ${String(deadEpoch?.acks)} writes the dead owner acknowledged, and no write it never acknowledged`)
    console.log(`  ok - tenant ${label}: ${verdict.grants} epochs, ${verdict.acks} acknowledged writes, lineage of ${verdict.chain} snapshots with ${verdict.events} events, ${verdict.lost} acknowledged writes in the crashed tail`)
  }
  await verifier.close()

  ok(checkedLinks > 0, `S3 the per-link check ran on ${checkedLinks} snapshots of the lineages, it is not skipped for want of a log`)
  console.log(`tenant-state-drill-shared-owner-tests: ${passed} assertions passed (1 SIGKILL of the owner of both tenants, ${takenOver.length} takeovers)`)
} finally {
  clearTimeout(deadline)
  for (const replica of replicas.values()) replica.child.kill('SIGKILL')
  leases.close()
  rmSync(root, { recursive: true, force: true })
}
