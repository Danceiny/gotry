/**
 * Explicit rollback guard and retention window (A3.2 of #674, docs/rfc/aaas-rfc.md §4.3, ADR-27 §8.27; threat S-12).
 *
 * Offline and deterministic: a directory stands in for the object store, SQLite lease files for the lease
 * store, injected clocks for time. No network, no model, and the founder's runtime state root is never opened.
 *
 *   W  retention window: declaration validates; no declared window refuses every explicit rollback.
 *   R  rollback: inside the window an earlier verified snapshot is restored through the same verified path,
 *      the ledger equals the target, base.json pins the target and the epoch is bumped.
 *   T  time: a target older than the window is refused; the exact boundary (age == retentionMs) is allowed.
 *   F  forget: a target at or below forgottenAtEpoch is refused even inside the window and even when the
 *      objects still exist in the durable store (a paused owner's late upload) — the S-12 guard.
 *   X  bad targets: the newest snapshot, an epoch not below ownEpoch, a missing sequence, a corrupt image,
 *      malformed references and a fenced holder are all refused, and a refusal changes nothing locally.
 *
 * Run: cd ts && npx tsx scripts/tenant-restore-guard-tests.ts
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { StateLedger } from '../src/state-ledger.ts'
import { DirDurableStore } from '../src/tenant-state/durable-store.ts'
import { forgetTenant, publishSnapshot, restoreTenantLedger, type EpochCopyContext, type RestoreResult } from '../src/tenant-state/epoch-copies.ts'
import {
  FencedError,
  RestoreCrossesForgetError,
  RestoreOutsideRetentionError,
  RestoreTargetInvalidError,
  RestoreTargetNotEarlierError,
  RestoreVerificationError,
  RestoreWindowUndeclaredError,
  type TenantStateError,
} from '../src/tenant-state/errors.ts'
import { deriveLedgerTenantId, leaseKeyFor, tenantRootFor } from '../src/tenant-state/ids.ts'
import { SqliteLeaseStore } from '../src/tenant-state/lease-store.ts'
import { declareRetentionWindow, resolveRollbackPoint, restoreTenantLedgerTo } from '../src/tenant-state/restore-policy.ts'
import { TenantLease } from '../src/tenant-state/tenant-lease.ts'
import { FaultyDurableStore, ManualClock } from './tenant-state-test-kit.ts'

const ORG = 'acme'
const ORG_KEY = Buffer.alloc(32, 9)
const ISSUER = 'https://idp.example/acme'
const TENANT = deriveLedgerTenantId(ORG_KEY, ISSUER, 'user-1')
const KEY = leaseKeyFor(ORG, TENANT)
const TTL = 10_000
const MARGIN = 2_000
const T0 = 1_000_000
const HOUR = 3_600_000

let passed = 0
async function check(label: string, assertion: () => void | Promise<void>): Promise<void> {
  await assertion()
  passed += 1
  console.log(`  ok - ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'gotry-restore-guard-'))
const worlds: World[] = []
const openLedgers: StateLedger[] = []

interface World {
  readonly dir: string
  readonly leases: SqliteLeaseStore
  readonly storeClock: ManualClock
  readonly durableDir: string
  readonly store: DirDurableStore
  readonly durable: FaultyDurableStore
  replicaClock(): ManualClock
  advance(ms: number, frozen?: readonly ManualClock[]): void
  pathOf(key: string): string
}

function makeWorld(name: string): World {
  const dir = join(root, name)
  const storeClock = new ManualClock(1_000_000)
  const leases = new SqliteLeaseStore({ path: join(dir, 'leases.db'), nowMs: () => storeClock.nowMs() })
  const durableDir = join(dir, 'durable')
  const store = new DirDurableStore(durableDir)
  const clocks: ManualClock[] = []
  const world: World = {
    dir,
    leases,
    storeClock,
    durableDir,
    store,
    durable: new FaultyDurableStore(store),
    replicaClock(): ManualClock {
      const clock = new ManualClock(5_000)
      clocks.push(clock)
      return clock
    },
    advance(ms: number, frozen: readonly ManualClock[] = []): void {
      storeClock.advance(ms)
      for (const clock of clocks) if (!frozen.includes(clock)) clock.advance(ms)
    },
    pathOf(key: string): string {
      return join(durableDir, ...key.split('/'))
    },
  }
  worlds.push(world)
  return world
}

interface Acquired {
  readonly clock: ManualClock
  readonly lease: TenantLease
  readonly context: EpochCopyContext
  readonly tenantRoot: string
}

async function acquire(world: World, id: string, options: { clock?: ManualClock; node?: string } = {}): Promise<Acquired> {
  const clock = options.clock ?? world.replicaClock()
  const lease = await TenantLease.acquire({ store: world.leases, key: KEY, replicaId: id, ttlMs: TTL, marginMs: MARGIN, clock })
  const tenantRoot = tenantRootFor(join(world.dir, 'nodes', options.node ?? id), ORG, TENANT)
  const context: EpochCopyContext = { durable: world.durable, lease, organization: ORG, ledgerTenant: TENANT, tenantRoot }
  return { clock, lease, context, tenantRoot }
}

/** A replica taking over the tenant the ordinary way: acquire the next epoch, then automatic restore. */
async function boot(world: World, id: string, options: { clock?: ManualClock; node?: string } = {}): Promise<Acquired & { ledger: StateLedger; restoredFrom: RestoreResult['restoredFrom'] }> {
  const acquired = await acquire(world, id, options)
  const restored = await restoreTenantLedger(acquired.context)
  openLedgers.push(restored.ledger)
  return { ...acquired, ledger: restored.ledger, restoredFrom: restored.restoredFrom }
}

function appendEvents(ledger: StateLedger, prefix: string, count: number): string[] {
  const keys: string[] = []
  for (let index = 1; index <= count; index += 1) {
    const idemKey = `${prefix}-${index}`
    assert.notEqual(ledger.insertEvent({ actor: 'test', kind: 'tenant-state.test', payload: { index }, idemKey }), null)
    keys.push(idemKey)
  }
  return keys
}

function idemKeys(ledger: StateLedger): string[] {
  return (ledger.db.prepare("SELECT idem_key FROM events WHERE kind = 'tenant-state.test' ORDER BY seq").all() as Array<{ idem_key: string }>).map(row => row.idem_key)
}

function eventRows(ledger: StateLedger): unknown[] {
  return ledger.db.prepare('SELECT seq, tenant_id, ts, actor, kind, subject_id, payload, idem_key, run_id FROM events ORDER BY seq').all()
}

const prefixOf = (epoch: number): string => `${KEY}/e${String(epoch).padStart(8, '0')}`
const snapKey = (epoch: number, seq: number, extension: 'db' | 'json'): string => `${prefixOf(epoch)}/snap-${String(seq).padStart(6, '0')}.${extension}`
const baseKey = (epoch: number): string => `${prefixOf(epoch)}/base.json`

function flipByte(path: string, offset: number): void {
  const bytes = readFileSync(path)
  bytes[offset] ^= 0xff
  writeFileSync(path, bytes)
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof Error && (error as TenantStateError).code === code
}

const WINDOW = declareRetentionWindow({ retentionMs: HOUR })

/**
 * Builds the shared fixture of most checks: epoch 1 publishes snap 1 (at T0), snap 2 (at T0 + 1000) and
 * snap 3 (at T0 + 2000); epoch 2 takes over and restores snap 3 (the newest). The returned world is ready
 * for a fresh epoch 3 holder that has acquired the lease but has not restored yet.
 */
async function threeSnapshots(name: string): Promise<{ world: World; r1: Acquired & { ledger: StateLedger }; target: { epoch: number; seq: number; rows: unknown[]; sha256: string }; newest: { epoch: number; seq: number } }> {
  const world = makeWorld(name)
  const r1 = await boot(world, 'r1')
  appendEvents(r1.ledger, 'a', 3)
  const s1 = await publishSnapshot(r1.context, { nowMs: () => T0 })
  const rows1 = eventRows(r1.ledger)
  appendEvents(r1.ledger, 'b', 3)
  await publishSnapshot(r1.context, { nowMs: () => T0 + 1_000 })
  appendEvents(r1.ledger, 'c', 3)
  await publishSnapshot(r1.context, { nowMs: () => T0 + 2_000 })
  await r1.lease.release()
  r1.ledger.close()

  const r2 = await boot(world, 'r2')
  assert.equal(r2.restoredFrom?.seq, 3, 'the fixture starts from the newest snapshot')
  await r2.lease.release()
  r2.ledger.close()

  return {
    world,
    r1,
    target: { epoch: 1, seq: 1, rows: rows1, sha256: s1.sha256 },
    newest: { epoch: 1, seq: 3 },
  }
}

try {
  // ---- W: the retention window configuration surface -----------------------------------------------
  console.log('-- W retention window')
  await check('W1 declareRetentionWindow accepts a positive integer of milliseconds and freezes it; zero, negative, fractional, NaN, Infinity and non-objects are refused', () => {
    const window = declareRetentionWindow({ retentionMs: 60_000 })
    assert.deepEqual(window, { retentionMs: 60_000 })
    assert.equal(Object.isFrozen(window), true)
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '60000', null, undefined]) {
      assert.throws(() => declareRetentionWindow({ retentionMs: bad as number }), RangeError, `retentionMs=${String(bad)} must be refused`)
    }
    assert.throws(() => declareRetentionWindow(null as unknown as { retentionMs: number }), RangeError)
  })

  await check('W2 without a declared window every explicit rollback is refused with the typed code, and nothing local or durable changes; the automatic restore still works', async () => {
    const { world, target } = await threeSnapshots('w2')
    const before = await world.store.list(`${KEY}/`)
    const holder = await acquire(world, 'r3')
    assert.equal(holder.lease.epoch, 3)
    for (const window of [null, undefined as unknown as null]) {
      await assert.rejects(
        () => restoreTenantLedgerTo({ context: holder.context, target: { epoch: target.epoch, seq: target.seq }, window, nowMs: T0 + 3_000 }),
        isCode('GOTRY_TENANT_RESTORE_WINDOW_UNDECLARED'),
      )
    }
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 0, target: { epoch: 1, seq: 1 }, window: null, nowMs: T0 + 3_000 }),
      (error: unknown) => error instanceof RestoreWindowUndeclaredError && error.code === 'GOTRY_TENANT_RESTORE_WINDOW_UNDECLARED',
    )
    assert.deepEqual(await world.store.list(`${KEY}/`), before, 'a refused rollback pins no base')
    assert.equal(await world.store.get(baseKey(3)), null)
    await holder.lease.release()

    const automatic = await boot(world, 'r3-auto')
    assert.equal(automatic.lease.epoch, 4)
    assert.deepEqual(automatic.restoredFrom && { epoch: automatic.restoredFrom.epoch, seq: automatic.restoredFrom.seq }, { epoch: 1, seq: 3 })
    assert.deepEqual(idemKeys(automatic.ledger), ['a-1', 'a-2', 'a-3', 'b-1', 'b-2', 'b-3', 'c-1', 'c-2', 'c-3'], 'the default restore path is unchanged')
  })

  // ---- R: rollback inside the window -----------------------------------------------------------------
  console.log('-- R rollback')
  await check('R1 inside the declared window an earlier verified snapshot is restored: the ledger equals the target, base.json pins the target and the epoch is bumped', async () => {
    const { world, target } = await threeSnapshots('r1')
    const holder = await acquire(world, 'r3')
    assert.equal(holder.lease.epoch, 3, 'the rollback is itself an epoch bump: epoch 2 released, epoch 3 acquired')
    const result = await restoreTenantLedgerTo({ context: holder.context, target: { epoch: target.epoch, seq: target.seq }, window: WINDOW, nowMs: T0 + 10_000 })
    openLedgers.push(result.ledger)
    assert.deepEqual(result.restoredFrom, { epoch: 1, seq: 1, sha256: target.sha256 })
    assert.deepEqual(result.facts, { events: 3, maxEventSeq: 3 })
    assert.deepEqual(eventRows(result.ledger), target.rows, 'the restored ledger equals the target snapshot, not the newest one')
    assert.deepEqual(idemKeys(result.ledger), ['a-1', 'a-2', 'a-3'])
    const base = JSON.parse(Buffer.from(await world.store.get(baseKey(3)) as Uint8Array).toString('utf8'))
    assert.deepEqual(base, { v: 1, epoch: 3, from: { epoch: 1, seq: 1, sha256: target.sha256 } }, 'base.json of the bump epoch pins the target')
    await holder.lease.release()
    result.ledger.close()
  })

  await check('R2 after a rollback the next owner follows the pinned base to the target, not to the newer snapshots the old lineage still holds', async () => {
    const { world, target } = await threeSnapshots('r2')
    const holder = await acquire(world, 'r3')
    const rolled = await restoreTenantLedgerTo({ context: holder.context, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 + 10_000 })
    openLedgers.push(rolled.ledger)
    appendEvents(rolled.ledger, 'after-rollback', 2)
    const published = await publishSnapshot(holder.context, { nowMs: () => T0 + 20_000 })
    assert.equal(published.epoch, 3)
    assert.equal(published.seq, 1)
    await holder.lease.release()
    rolled.ledger.close()

    const next = await boot(world, 'r4')
    assert.equal(next.lease.epoch, 4)
    assert.deepEqual(next.restoredFrom && { epoch: next.restoredFrom.epoch, seq: next.restoredFrom.seq }, { epoch: 3, seq: 1 })
    assert.deepEqual(idemKeys(next.ledger), ['a-1', 'a-2', 'a-3', 'after-rollback-1', 'after-rollback-2'])
    assert.equal(next.restoredFrom?.sha256 !== target.sha256, true)
  })

  await check('R3 the guard can also resolve a target in an older epoch than the newest one, and the same target twice gives the same resolution', async () => {
    const { world } = await threeSnapshots('r3')
    const input = { durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 0, target: { epoch: 1, seq: 2 }, window: WINDOW, nowMs: T0 + 5_000 }
    const first = await resolveRollbackPoint(input)
    const second = await resolveRollbackPoint(input)
    assert.equal(first.point?.manifest.epoch, 1)
    assert.equal(first.point?.manifest.seq, 2)
    assert.equal(first.point?.manifest.sha256, second.point?.manifest.sha256)
    assert.deepEqual(first.skipped, [])
  })

  // ---- T: retention boundary -------------------------------------------------------------------------
  console.log('-- T retention boundary')
  await check('T1 a target whose age (nowMs - createdAtMs) exceeds retentionMs is refused with the typed code and pins no base', async () => {
    const { world } = await threeSnapshots('t1')
    const holder = await acquire(world, 'r3')
    await assert.rejects(
      () => restoreTenantLedgerTo({ context: holder.context, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 + HOUR + 1 }),
      (error: unknown) => error instanceof RestoreOutsideRetentionError && error.code === 'GOTRY_TENANT_RESTORE_OUTSIDE_RETENTION' && error.ageMs === HOUR + 1 && error.retentionMs === HOUR,
    )
    assert.equal(await world.store.get(baseKey(3)), null, 'no base was pinned by the refused rollback')
    await holder.lease.release()
  })

  await check('T2 the window boundary is inclusive: age exactly retentionMs is allowed, one millisecond older is refused', async () => {
    const { world } = await threeSnapshots('t2')
    const base = { durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 0, target: { epoch: 1, seq: 1 }, window: WINDOW }
    const atBoundary = await resolveRollbackPoint({ ...base, nowMs: T0 + HOUR })
    assert.equal(atBoundary.point?.manifest.seq, 1, 'age == retentionMs is inside the window')
    await assert.rejects(() => resolveRollbackPoint({ ...base, nowMs: T0 + HOUR + 1 }), isCode('GOTRY_TENANT_RESTORE_OUTSIDE_RETENTION'))
    const younger = await resolveRollbackPoint({ ...base, target: { epoch: 1, seq: 2 }, nowMs: T0 + 1_000 + HOUR })
    assert.equal(younger.point?.manifest.seq, 2, 'a younger target is still inside at the same clock')
    const futureDated = await resolveRollbackPoint({ ...base, nowMs: T0 - 1 })
    assert.equal(futureDated.point?.manifest.seq, 1, 'a target newer than the injected clock has negative age and is inside')
  })

  // ---- F: forget floor (S-12) ------------------------------------------------------------------------
  console.log('-- F forget floor')
  await check('F1 a target epoch at or below forgottenAtEpoch is refused even inside the window and even while its objects still sit in the durable store', async () => {
    const world = makeWorld('f1')
    const frozen = world.replicaClock()
    const r1 = await boot(world, 'r1', { clock: frozen })
    appendEvents(r1.ledger, 'a', 3)
    const old = await publishSnapshot(r1.context, { nowMs: () => T0 })
    const oldImage = Buffer.from(await world.store.get(snapKey(1, 1, 'db')) as Uint8Array)
    const oldManifest = Buffer.from(await world.store.get(snapKey(1, 1, 'json')) as Uint8Array)
    r1.ledger.close()

    world.advance(TTL + 1, [frozen])
    const r2 = await boot(world, 'r2')
    r2.ledger.close()
    await forgetTenant(r2.context)
    assert.equal((await world.store.list(`${KEY}/`)).length, 0)

    // The paused owner of epoch 1 wakes after the forget and re-uploads its snapshot into its dead prefix.
    assert.equal(await world.store.putIfAbsent(snapKey(1, 1, 'db'), oldImage), true)
    assert.equal(await world.store.putIfAbsent(snapKey(1, 1, 'json'), oldManifest), true)
    assert.equal((await world.store.list(`${KEY}/`)).length, 2)

    const r3 = await boot(world, 'r3')
    assert.equal(r3.lease.epoch, 3)
    assert.equal(r3.lease.forgottenAtEpoch, 2)
    assert.equal(r3.restoredFrom, null, 'automatic restore ignores the dead epoch')
    r3.ledger.close()
    await r3.lease.release()

    const holder = await acquire(world, 'r4')
    assert.equal(holder.lease.epoch, 4)
    assert.equal(holder.lease.forgottenAtEpoch, 2)
    await assert.rejects(
      () => restoreTenantLedgerTo({ context: holder.context, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 + 10 }),
      (error: unknown) => error instanceof RestoreCrossesForgetError && error.code === 'GOTRY_TENANT_RESTORE_CROSSES_FORGET' && error.epoch === 1 && error.forgottenAtEpoch === 2,
    )
    assert.equal(await world.store.get(baseKey(4)), null, 'no base pinned across the forget')
    assert.equal((await world.store.list(`${KEY}/e00000001/`)).length, 2, 'the guard deletes nothing; the sweep owns removal')
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 4, forgottenAtEpoch: 2, target: { epoch: 2, seq: 1 }, window: WINDOW, nowMs: T0 + 10 }),
      isCode('GOTRY_TENANT_RESTORE_CROSSES_FORGET'),
      'the floor itself is refused too: epoch == forgottenAtEpoch is not a rollback target',
    )
    assert.equal(old.sha256.length, 64)
    await holder.lease.release()
  })

  await check('F2 forget wins over the guard even when the window would allow it: the forget check runs before the retention check', async () => {
    const { world } = await threeSnapshots('f2')
    // Pretend the tenant was forgotten through epoch 1; epoch 1 snapshots still physically exist in the store.
    assert.equal((await world.store.list(`${KEY}/e00000001/`)).length > 0, true)
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 1, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 }),
      isCode('GOTRY_TENANT_RESTORE_CROSSES_FORGET'),
    )
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 1, target: { epoch: 1, seq: 1 }, window: null, nowMs: T0 }),
      isCode('GOTRY_TENANT_RESTORE_CROSSES_FORGET'),
      'the forget refusal comes before the undeclared-window refusal',
    )
  })

  // ---- X: invalid targets and refusal atomicity ------------------------------------------------------
  console.log('-- X invalid targets')
  await check('X1 the newest verified snapshot is not a rollback target', async () => {
    const { world, newest } = await threeSnapshots('x1')
    const holder = await acquire(world, 'r3')
    await assert.rejects(
      () => restoreTenantLedgerTo({ context: holder.context, target: { epoch: newest.epoch, seq: newest.seq }, window: WINDOW, nowMs: T0 + 3_000 }),
      (error: unknown) => error instanceof RestoreTargetNotEarlierError && error.code === 'GOTRY_TENANT_RESTORE_TARGET_NOT_EARLIER',
    )
    assert.equal(await world.store.get(baseKey(3)), null)
    await holder.lease.release()
  })

  await check('X2 a target epoch at or above ownEpoch, or a non-positive or fractional reference, is refused as an invalid target', async () => {
    const { world } = await threeSnapshots('x2')
    const base = { durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 0, window: WINDOW, nowMs: T0 + 3_000 }
    for (const target of [{ epoch: 3, seq: 1 }, { epoch: 4, seq: 1 }]) {
      await assert.rejects(
        () => resolveRollbackPoint({ ...base, target }),
        (error: unknown) => error instanceof RestoreTargetInvalidError && error.code === 'GOTRY_TENANT_RESTORE_TARGET_INVALID' && /not below this holder's epoch/.test(error.message),
        `target ${JSON.stringify(target)} must be refused as not below ownEpoch`,
      )
    }
    for (const target of [{ epoch: 0, seq: 1 }, { epoch: 1, seq: 0 }, { epoch: 1, seq: -1 }, { epoch: 1.5, seq: 1 }, { epoch: 1, seq: 1.5 }, { epoch: Number.NaN, seq: 1 }]) {
      await assert.rejects(
        () => resolveRollbackPoint({ ...base, target }),
        (error: unknown) => error instanceof RestoreTargetInvalidError && error.code === 'GOTRY_TENANT_RESTORE_TARGET_INVALID' && /positive epoch and sequence/.test(error.message),
        `target ${JSON.stringify(target)} must be refused as malformed`,
      )
    }
  })

  await check('X3 a sequence that does not exist, a missing manifest and a missing image are refused as invalid targets', async () => {
    const { world } = await threeSnapshots('x3')
    const base = { durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 0, window: WINDOW, nowMs: T0 + 3_000 }
    await assert.rejects(() => resolveRollbackPoint({ ...base, target: { epoch: 1, seq: 99 } }), isCode('GOTRY_TENANT_RESTORE_TARGET_INVALID'))
    await assert.rejects(() => resolveRollbackPoint({ ...base, target: { epoch: 2, seq: 1 } }), isCode('GOTRY_TENANT_RESTORE_TARGET_INVALID'), 'epoch 2 holds no snapshot')

    const world2 = makeWorld('x3b')
    const r1 = await boot(world2, 'r1')
    appendEvents(r1.ledger, 'a', 2)
    await publishSnapshot(r1.context, { nowMs: () => T0 })
    await r1.lease.release()
    r1.ledger.close()
    rmSync(world2.pathOf(snapKey(1, 1, 'json')), { force: true })
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world2.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 2, forgottenAtEpoch: 0, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 }),
      isCode('GOTRY_TENANT_RESTORE_TARGET_INVALID'),
      'a missing manifest is an invalid target',
    )

    const world3 = makeWorld('x3c')
    const r3 = await boot(world3, 'r1')
    appendEvents(r3.ledger, 'a', 2)
    await publishSnapshot(r3.context, { nowMs: () => T0 })
    await r3.lease.release()
    r3.ledger.close()
    rmSync(world3.pathOf(snapKey(1, 1, 'db')), { force: true })
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world3.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 2, forgottenAtEpoch: 0, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 }),
      isCode('GOTRY_TENANT_RESTORE_TARGET_INVALID'),
      'a missing image is an invalid target',
    )
  })

  await check('X4 a corrupt target image (flipped byte) or a malformed manifest is refused, and the holder keeps serving nothing from it', async () => {
    const { world } = await threeSnapshots('x4')
    const holder = await acquire(world, 'r3')
    const image = world.pathOf(snapKey(1, 1, 'db'))
    flipByte(image, Math.floor(readFileSync(image).length / 2))
    await assert.rejects(
      () => restoreTenantLedgerTo({ context: holder.context, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 + 3_000 }),
      (error: unknown) => error instanceof RestoreVerificationError && error.code === 'GOTRY_TENANT_RESTORE_INVALID',
    )
    assert.equal(await world.store.get(baseKey(3)), null, 'a corrupt target pins no base')
    await holder.lease.release()

    const world2 = makeWorld('x4b')
    const r1 = await boot(world2, 'r1')
    appendEvents(r1.ledger, 'a', 2)
    await publishSnapshot(r1.context, { nowMs: () => T0 })
    await r1.lease.release()
    r1.ledger.close()
    const manifestPath = world2.pathOf(snapKey(1, 1, 'json'))
    writeFileSync(manifestPath, Buffer.from('{"v":1,"tenant":"x"}'))
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world2.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 2, forgottenAtEpoch: 0, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 }),
      isCode('GOTRY_TENANT_RESTORE_TARGET_INVALID'),
    )
  })

  await check('X5 a fenced holder cannot roll back (refused before any store read), and a context of another tenant is refused', async () => {
    const { world } = await threeSnapshots('x5')
    const clock = world.replicaClock()
    const holder = await acquire(world, 'r3', { clock })
    world.advance(TTL - MARGIN)
    let reads = 0
    const counting = {
      ...world.durable,
      get: (key: string) => { reads += 1; return world.durable.get(key) },
      list: (prefix: string) => { reads += 1; return world.durable.list(prefix) },
    } as unknown as FaultyDurableStore
    const fencedContext: EpochCopyContext = { ...holder.context, durable: counting }
    await assert.rejects(
      () => restoreTenantLedgerTo({ context: fencedContext, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 + 3_000 }),
      (error: unknown) => error instanceof FencedError && error.reason === 'lease_expired_locally',
    )
    assert.equal(reads, 0, 'the fenced holder is refused before the first durable read')
    assert.equal(await world.store.get(baseKey(3)), null)

    world.advance(MARGIN + 1, [clock])
    const { context } = await acquire(world, 'r4')
    const wrongTenant: EpochCopyContext = { ...context, organization: 'other-org' }
    await assert.rejects(
      () => restoreTenantLedgerTo({ context: wrongTenant, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 + 3_000 }),
      RangeError,
    )
  })

  await check('X6 a target that verifies is refused for being outside the window only after verification: a corrupt out-of-window target reports the verification failure', async () => {
    const { world } = await threeSnapshots('x6')
    const image = world.pathOf(snapKey(1, 1, 'db'))
    flipByte(image, 0)
    await assert.rejects(
      () => resolveRollbackPoint({ durable: world.durable, leaseKey: KEY, ledgerTenant: TENANT, ownEpoch: 3, forgottenAtEpoch: 0, target: { epoch: 1, seq: 1 }, window: WINDOW, nowMs: T0 + 10 * HOUR }),
      isCode('GOTRY_TENANT_RESTORE_INVALID'),
    )
  })

  console.log(`tenant-restore-guard-tests: ${passed} checks passed`)
} finally {
  for (const ledger of openLedgers) {
    try { ledger.close() } catch { /* already closed */ }
  }
  for (const world of worlds) world.leases.close()
  rmSync(root, { recursive: true, force: true })
}
