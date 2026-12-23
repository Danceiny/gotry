/**
 * Fault-injection drill of the per-tenant state layer (AaaS A1.4, docs/rfc/aaas-rfc.md §4.2, §4.6 and §7; #275 checklist).
 *
 * Real OS processes are the replicas. Four of them contend for two tenants through one SQLite lease file and one
 * durable directory, each on its own state root, writing numbered events and snapshotting every 120 ms. The drill
 * kills owners with SIGKILL, freezes an owner with SIGSTOP past its lease and resumes it, and hands tenants off
 * with SIGTERM. Afterwards a verifier takes each tenant over and checks the ledger against what the replicas logged.
 *
 * What it proves (all offline, on isolated roots, no network, no model):
 *   I1  the lease epochs of a tenant are consecutive: no epoch was granted twice or skipped;
 *   I2  each epoch has at most one writer;
 *   I3  no write is acknowledged after the next owner took the lease (the local gate works on a real clock): the lease
 *       store answers the renewal that follows a stall late, so a resumed owner has only its local gate left;
 *   I4  the restored ledger is intact, holds only this tenant, and is exactly the lineage the durable copies describe:
 *       every pinned snapshot holds exactly the writes acknowledged before it began, and nothing else is there;
 *   I5  a graceful handoff loses nothing, also from a consumer that keeps writing through the ledger it holds while the
 *       replica hands off (and is refused once the final image is being taken), over an object store that is slow to
 *       take an image; a crash loses only the writes after the last snapshot;
 *   I6  the two tenants never see each other's writes.
 *
 * A simulated trigger is not the real trigger: this is engineering evidence for A1 and counts for none of A3 or A4.
 *
 * Run: cd ts && npx tsx scripts/tenant-state-drill-tests.ts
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
import {
  acksIn as acksInLogs,
  checkSampleBookkeeping,
  gracefulEpochsOf,
  readDrillLogs,
  verifyTenant,
  type DrillEntry,
} from './tenant-drill-verdicts.ts'

const TS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORKER = join(TS_DIR, 'scripts', 'tenant-state-drill-worker.ts')
const ORG = 'acme'
const ORG_KEY = Buffer.alloc(32, 3)
const TENANT_A = deriveLedgerTenantId(ORG_KEY, 'https://idp.example/acme', 'user-1')
const TENANT_B = deriveLedgerTenantId(ORG_KEY, 'https://idp.example/acme', 'user-2')
const KEY_A = leaseKeyFor(ORG, TENANT_A)
const KEY_B = leaseKeyFor(ORG, TENANT_B)
const TENANTS = [{ label: 'a', tenant: TENANT_A, key: KEY_A }, { label: 'b', tenant: TENANT_B, key: KEY_B }] as const
const DEADLINE_MS = 170_000

const root = mkdtempSync(join(tmpdir(), 'gotry-tenant-drill-'))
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
    // A replica killed mid-snapshot cannot clean up its scratch directory, so it gets one inside the drill root.
    // The lease store answers the renewal that follows a stall late, so that a replica paused past its lease has
    // only its local gate between it and a write until the store answers.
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

interface Entry {
  t: string
  replica: string
  via?: string
  wall: number
  tenant?: string
  epoch?: number
  n?: number
  at?: number
  seq?: number
  covered?: number
  code?: string
  event?: string
  key?: string
  flushed?: boolean
}

/** The verdicts are the shared ones of `tenant-drill-verdicts.ts`; these two keep the call sites of this suite. */
function readLogs(): Entry[] {
  return readDrillLogs(logDir)
}

const acksIn = (label: string, epoch: number): number => acksInLogs(readLogs(), label, epoch)
const epochOf = async (key: string): Promise<number> => (await leases.read(key))?.epoch ?? 0

async function crash(replica: Replica): Promise<void> {
  replica.child.kill('SIGKILL')
  await replica.exited
  replicas.delete(replica.id)
  spawnReplica()
}

async function takeover(label: string, key: string, previous: number): Promise<number> {
  const epoch = await waitFor(`a new owner of tenant ${label}`, () => epochOf(key), value => value > previous)
  await waitFor(`acknowledged writes by the owner of epoch ${epoch} of tenant ${label}`, () => acksIn(label, epoch), count => count >= 8)
  return epoch
}

/**
 * The replica that is serving tenant `label` now, with the lease record it holds: the record names one of our live
 * replicas, and that replica has acknowledged writes in the epoch of the record.
 *
 * A replica serves both tenants, so a kill can take the owner of the other tenant with it, and the lease of a dead
 * owner is not released: the record keeps naming it until the lease has expired and another replica acquires it. A
 * caller that means to signal the owner of a tenant therefore has to wait for the tenant to be served again, not read
 * the record and hope.
 */
async function liveOwner(label: string, key: string): Promise<{ replica: Replica; record: LeaseRecord; alreadyLive: boolean }> {
  const probe = async (): Promise<{ record: LeaseRecord | null; replica: Replica | undefined; acks: number }> => {
    const record = await leases.read(key)
    return { record, replica: record === null ? undefined : replicas.get(record.owner), acks: record === null ? 0 : acksIn(label, record.epoch) }
  }
  const served = (value: { replica: Replica | undefined; acks: number }): boolean => value.replica !== undefined && value.acks >= 8
  const first = await probe()
  const found = served(first) ? first : await waitFor(`a live owner of tenant ${label} that acknowledges writes`, probe, served)
  if (found.record === null || found.replica === undefined) throw new Error(`tenant ${label} has no live owner`)
  return { replica: found.replica, record: found.record, alreadyLive: found === first }
}

/**
 * Freezes the replica that is serving tenant `label`, and returns it with the record it held when the signal landed.
 *
 * The owner is read before the signal and again right after it: an epoch only ever moves forward, so the same owner
 * and the same epoch on both sides mean that no other replica took the tenant in between, and the replica that was
 * stopped was the owner at that moment. A record that changed under the signal belongs to a replica that is not the
 * owner any more; it is resumed and the next owner is waited for.
 */
async function freezeLiveOwner(label: string, key: string): Promise<{ replica: Replica; record: LeaseRecord; alreadyLive: boolean }> {
  for (;;) {
    const candidate = await liveOwner(label, key)
    candidate.replica.child.kill('SIGSTOP')
    const after = await leases.read(key)
    if (after !== null && after.owner === candidate.record.owner && after.epoch === candidate.record.epoch) return candidate
    candidate.replica.child.kill('SIGCONT')
  }
}

try {
  // ---- scenario ------------------------------------------------------------------------------------
  console.log('-- scenario: four replicas, two tenants, kills, a pause and a graceful handoff')
  for (let index = 0; index < 4; index += 1) spawnReplica()
  for (const { label, key } of TENANTS) {
    await waitFor(`tenant ${label} to be served`, async () => ({ epoch: await epochOf(key), acks: acksIn(label, 1) }), value => value.epoch >= 1 && value.acks >= 15)
  }
  await sleep(1_200)

  const killedEpochs: Array<{ label: string; epoch: number }> = []
  let epochA = await epochOf(KEY_A)
  for (let round = 1; round <= 2; round += 1) {
    const record = await leases.read(KEY_A)
    const owner = replicas.get(record?.owner ?? '')
    assert.ok(owner, `the owner of tenant a (${record?.owner}) is one of ours`)
    killedEpochs.push({ label: 'a', epoch: record?.epoch ?? 0 })
    await crash(owner)
    epochA = await takeover('a', KEY_A, epochA)
  }
  console.log(`  ok - two SIGKILLs of the owner of tenant a: epoch now ${epochA}`)

  // The owner of tenant b is frozen while it is serving: the two kills above may have taken b's owner with a's, and
  // the record of a dead owner stands until its lease expires. `freezeLiveOwner` waits for b to be served by a live
  // replica and makes sure the lease still names it when the signal lands.
  const waitedForOwnerAt = Date.now()
  const { replica: frozen, record: frozenRecord, alreadyLive } = await freezeLiveOwner('b', KEY_B)
  const frozenEpoch = frozenRecord.epoch
  const takenAt = Date.now()
  const epochB = await takeover('b', KEY_B, frozenEpoch)
  await sleep(700)
  const resumedAt = Date.now()
  frozen.child.kill('SIGCONT')
  await sleep(1_800)
  const afterResume = readLogs().filter(e => e.replica === frozen.id && e.wall >= resumedAt && (e.t === 'refused' || (e.t === 'event' && e.event === 'lost')))
  assert.ok(afterResume.length > 0, 'a frozen owner that wakes up past its lease is refused or told it lost the tenant, and the logs show it')
  console.log(`  ok - owner of tenant b frozen past its lease (epoch ${frozenEpoch} -> ${epochB}), resumed after ${resumedAt - takenAt} ms: ${afterResume.length} refusals or losses logged after the resume (${alreadyLive ? 'its owner was live when the drill looked' : `waited ${takenAt - waitedForOwnerAt} ms for a live owner of tenant b`})`)

  const { replica: gracefulOwner, record: gracefulRecord } = await liveOwner('a', KEY_A)
  const gracefulEpoch = gracefulRecord.epoch
  gracefulOwner.child.kill('SIGTERM')
  await gracefulOwner.exited
  replicas.delete(gracefulOwner.id)
  spawnReplica()
  epochA = await takeover('a', KEY_A, gracefulEpoch)
  console.log(`  ok - graceful SIGTERM handoff of tenant a: epoch ${gracefulEpoch} -> ${epochA}`)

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
  checkSampleBookkeeping({ ok, eq })
  const verifier = new TenantRouter({
    stateRoot: join(root, 'verifier'), replicaId: 'verifier', leases, durable, ttlMs: 1_500, marginMs: 400, autoRenew: true,
  })
  const logs = readLogs()
  eq(logs.filter(e => e.t === 'start').length, nextReplica - 1, 'every replica logged its start')

  const gracefulEpochs = gracefulEpochsOf(logs)

  let totalAcks = 0
  let totalLost = 0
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

    // I1-I6, by the verdicts this drill shares with the container drill of `aaas-uat-drill.ts`.
    const verdict = await verifyTenant({
      label,
      key,
      handle,
      durable,
      grants: leases.history(key).filter(entry => entry.op === 'acquire'),
      logs,
      gracefulEpochs: gracefulEpochs.get(key),
      minGrants: label === 'a' ? 5 : 3,
      maxLostTail: 400,
      assertions: { ok, eq },
    })
    checkedLinks += verdict.checkedLinks
    totalAcks += verdict.acks
    totalLost += verdict.lost
    console.log(`  ok - tenant ${label}: ${verdict.grants} epochs, ${verdict.acks} acknowledged writes, lineage of ${verdict.chain} snapshots with ${verdict.events} events, ${verdict.lost} acknowledged writes in crashed tails`)
  }
  await verifier.close()

  ok(checkedLinks > 0, `I4 the per-link check ran on ${checkedLinks} snapshots of the lineages, it is not skipped for want of a log`)
  const viewAcks = logs.filter(e => e.t === 'ack' && e.via === 'view').length
  const viewRefusals = logs.filter(e => e.t === 'refused' && e.via === 'view')
  ok(viewAcks > 0, `I5 a consumer that kept the ledger wrote ${viewAcks} acknowledged events through it while its replica handed off, and none of them is missing from the final images`)
  ok(viewRefusals.length > 0 && viewRefusals.every(e => (e.code ?? '').startsWith('GOTRY_TENANT_')), `I5 every refusal of that consumer is a typed tenant error (${viewRefusals.length} refusals), and not an untyped failure`)
  ok(viewRefusals.some(e => e.code === 'GOTRY_TENANT_DRAINING'), 'I5 at least one of them is the draining error: once the final image was being taken, the view said so (a replica starved past its lease may be fenced instead)')

  const killed = killedEpochs.length
  console.log(`tenant-state-drill-tests: ${passed} assertions passed (${killed} SIGKILLs, 1 SIGSTOP past the lease, 1 graceful handoff, ${totalAcks} acknowledged writes, ${totalLost} lost in crashed tails)`)
} finally {
  clearTimeout(deadline)
  for (const replica of replicas.values()) replica.child.kill('SIGKILL')
  leases.close()
  rmSync(root, { recursive: true, force: true })
}
