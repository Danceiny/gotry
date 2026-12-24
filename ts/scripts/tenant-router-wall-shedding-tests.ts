/**
 * Active shedding at the descriptor wall (AaaS, #674; owner decision of 2026-12-25, item 78;
 * docs/ops/aaas-capacity-baseline.md §2.1 and §3).
 *
 * Four things are pinned here.
 *
 *   W  the wall signal: what a failure must look like and what headroom the process must really have before the
 *      replica believes it is at the wall — the two shapes a flush is measured to fail with, the false positive
 *      that one error code alone cannot avoid (the same `SQLITE_CANTOPEN` with three descriptors free), and the
 *      order the longest-idle tenant is chosen in
 *   S  the policy, with an injected probe and stores that fail on plan, so no assertion depends on the machine:
 *      what triggers a shed, which tenants are skipped (busy, handing off, taking an image, the subject itself),
 *      one shed and one retry at a time until the operation succeeds, the cooldown, the off switch, the shape of
 *      the events and of the one structured line, what a shed gives up and that the lease is handed back at once
 *   R  the same policy in a child process under a soft descriptor limit the suite lowers, with the real probe: a
 *      shed at the wall really frees an open, then a renewal, then a flush; a wall where every tenant is busy
 *      sheds nothing; the off switch leaves the wall exactly as it was; an exhaustion-shaped failure with
 *      descriptors free sheds nothing
 *   H  the same at the HTTP boundary of the in-process multi-tenant server: with the policy on, a new tenant's
 *      turn at the wall is served by shedding the longest-idle tenant and the shed tenant comes back on its next
 *      turn; with it off, the same turn is answered 500 exactly as run-all §115 pins it
 *
 * Everything is offline: local stores, isolated temporary directories, no model call, no network beyond the
 * loopback listener of the HTTP scenarios. No limit is taken from the machine this runs on: the policy checks
 * inject their probe, and the child processes are started under a soft limit the suite sets (which needs a hard
 * limit of at least 160).
 *
 * Run: cd ts && npx tsx scripts/tenant-router-wall-shedding-tests.ts
 */

import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { Agent, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

import { BOOKING_SURFACE_SCHEMA_SHA256, BOOKING_SURFACE_SCHEMA_VERSION } from '../src/booking-surface/contracts.ts'
import type { BookingPlannerSessionFactory } from '../src/booking-surface/runtime.ts'
import { startBookingCopilotServer } from '../src/booking-surface/server.ts'
import { BookingTenancy, sharedPlannerProvider } from '../src/booking-surface/tenancy.ts'
import { deriveSeamTenant, StaticOrganizationKeyring, TenantQuotas, type AuthenticatedCaller, type CallerAuthenticator } from '../src/tenant-seam/index.ts'
import { DirDurableStore, type DurableStore } from '../src/tenant-state/durable-store.ts'
import { epochPrefixOf } from '../src/tenant-state/epoch-copies.ts'
import { FencedError } from '../src/tenant-state/errors.ts'
import { deriveLedgerTenantId, leaseKeyFor } from '../src/tenant-state/ids.ts'
import { SqliteLeaseStore, type LeaseGrant, type LeaseRecord, type LeaseStore } from '../src/tenant-state/lease-store.ts'
import type { MonotonicClock } from '../src/tenant-state/tenant-lease.ts'
import { TenantRouter, type RouterEvent, type TenantHandle } from '../src/tenant-state/tenant-router.ts'
import {
  DEFAULT_WALL_SHED_COOLDOWN_MS,
  DESCRIPTORS_FOR_OPEN,
  DESCRIPTORS_FOR_RENEW,
  DESCRIPTORS_FOR_SNAPSHOT,
  descriptorExhaustionCode,
  descriptorsFor,
  isAtDescriptorWall,
  isDescriptorExhaustion,
  longestIdle,
  systemDescriptorWallProbe,
  type DescriptorWallProbe,
  type ShedCandidate,
} from '../src/tenant-state/wall-shedding.ts'
import { MODEL, PRICE_TABLE, ROOMY, userTurn } from './tenant-seam-test-kit.ts'

const TS_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = fileURLToPath(import.meta.url)
const args = process.argv.slice(2)
const CHILD = args.includes('--child')
const value = (name: string): string | undefined => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
const SCENARIO = value('--scenario') ?? 'policy'
/** The soft descriptor limit a child is started under. The suite sets it; the machine's own limit is never used. */
const LIMIT = Number(value('--limit') ?? 160)
/** Whether a child's router has the policy on. A child is started with it, so the parent never has to guess. */
const SHEDDING = value('--shedding') !== 'off'
const DIR = value('--dir') ?? mkdtempSync(join(tmpdir(), 'gotry-wall-shedding-'))
/** Every record of a child is one line with this mark, so that anything else it prints stays diagnostics, not data. */
const MARK = '@@ '
/** The real operator channel, so a dropped fleet puts back what it found, whatever the nesting. */
const originalStderr = process.stderr.write.bind(process.stderr)
const ORG = 'probe'
const KEY = Buffer.alloc(32, 0x5a)
const ISSUER = 'https://idp.probe.example'

const out = (record: Record<string, unknown>): void => { process.stdout.write(`${MARK}${JSON.stringify(record)}\n`) }

/** What an error is, in words a reader can check: its class, its code, its message. */
function describe(error: unknown): Record<string, unknown> {
  const typed = error as { constructor?: { name?: string }; name?: unknown; code?: unknown; message?: unknown }
  return {
    ctor: typed?.constructor?.name ?? 'unknown',
    name: typeof typed?.name === 'string' ? typed.name : 'unknown',
    code: typeof typed?.code === 'string' ? typed.code : 'none',
    message: typeof typed?.message === 'string' ? typed.message.slice(0, 160) : String(error).slice(0, 160),
  }
}

/** How many descriptors this process can still open: it opens `/dev/null` until the kernel says no, and gives them back. */
function freeCount(): number {
  const fds: number[] = []
  for (;;) {
    try { fds.push(openSync('/dev/null', 'r')) } catch { break }
  }
  for (const fd of fds) closeSync(fd)
  return fds.length
}

/**
 * The descriptors a scenario holds to set its headroom by hand: `reserve` takes a pool before anything else opens,
 * `squeeze` takes every one that is free, so that `release(n)` then leaves exactly `n`.
 */
const held: number[] = []
function reserve(count: number): number {
  let taken = 0
  for (; taken < count; taken += 1) {
    try { held.push(openSync('/dev/null', 'r')) } catch { break }
  }
  return taken
}
function squeeze(): number {
  const before = held.length
  for (;;) {
    try { held.push(openSync('/dev/null', 'r')) } catch { break }
  }
  return held.length - before
}
function release(count: number): number {
  const given = held.splice(-count, count)
  for (const fd of given) closeSync(fd)
  return given.length
}

const tenantIdOf = (index: number): string => deriveLedgerTenantId(KEY, ISSUER, `wall-shedding-user-${index}`)
const keyOf = (index: number): string => leaseKeyFor(ORG, tenantIdOf(index))

// ---- the shapes the wall is measured to fail with -------------------------------------------------------

/**
 * What SQLite says about a database it cannot open, whatever the reason — the measured shape of a refused open and
 * of a refused renewal at the wall, and, measured, of a lease store whose database path is a directory with three
 * descriptors free.
 */
function cantopen(): Error {
  return Object.assign(new Error('unable to open database file'), { name: 'SqliteError', code: 'SQLITE_CANTOPEN' })
}

/**
 * The other measured shape of a flush at the wall: the cleanup of `publishSnapshot` throwing from `rmSync` — an
 * `Error` whose `code` is the empty string, whose `errno` is a libuv value and whose message carries the kernel's
 * own words. A test that reads only `code` does not see it.
 */
function tooManyFiles(): Error {
  return Object.assign(new Error(", Unknown error: Too many open files '/tmp/gotry-snapshot-scratch'"), { code: '', errno: -4094, syscall: 'rm' })
}

/**
 * A lease store that fails on plan, with a chosen shape. Two plans: the first `n` calls of one operation for one
 * tenant key, and — what the wall itself does — an operation that keeps failing for as long as `failWhile` says so,
 * which is how a check says "this operation is at the wall until that tenant has been shed". `routerOf` is the
 * router the predicate may look at; the fleet fills it in once the router exists.
 */
function failingLeases(inner: LeaseStore, failures: {
  acquire?: Record<string, number>
  renew?: Record<string, number>
  failWhile?: (kind: 'acquire' | 'renew', key: string, router: TenantRouter) => boolean
}, routerOf: { current: TenantRouter | null }, error: () => Error = cantopen): LeaseStore {
  const left = { acquire: new Map(Object.entries(failures.acquire ?? {})), renew: new Map(Object.entries(failures.renew ?? {})) }
  const maybeFail = (kind: 'acquire' | 'renew', key: string): void => {
    if (failures.failWhile?.(kind, key, routerOf.current!) === true) throw error()
    const n = left[kind].get(key) ?? 0
    if (n <= 0) return
    left[kind].set(key, n - 1)
    throw error()
  }
  return {
    read: (key) => inner.read(key),
    acquire: async (key: string, owner: string, ttlMs: number): Promise<LeaseGrant> => { maybeFail('acquire', key); return inner.acquire(key, owner, ttlMs) },
    renew: async (key: string, owner: string, epoch: number, ttlMs: number): Promise<LeaseGrant> => { maybeFail('renew', key); return inner.renew(key, owner, epoch, ttlMs) },
    release: (key: string, owner: string, epoch: number): Promise<LeaseRecord> => inner.release(key, owner, epoch),
    markForgotten: (key: string, owner: string, epoch: number): Promise<LeaseRecord> => inner.markForgotten(key, owner, epoch),
  }
}

/**
 * A durable store that fails the first `n` flushes of one tenant, with a chosen shape. A flush is the only caller
 * that lists its own epoch prefix for `snap-`, so an open of the same tenant is never caught by the plan.
 */
function failingDurable(inner: DurableStore, failures: { list?: Record<string, number> }, error: () => Error = cantopen): DurableStore {
  const left = new Map(Object.entries(failures.list ?? {}))
  return {
    putIfAbsent: (key, bytes) => inner.putIfAbsent(key, bytes),
    get: (key) => inner.get(key),
    list: async (prefix: string): Promise<string[]> => {
      if (prefix.endsWith('snap-')) {
        const entry = [...left.entries()].find(([key]) => prefix.includes(key))
        if (entry !== undefined && entry[1] > 0) {
          left.set(entry[0], entry[1] - 1)
          throw error()
        }
      }
      return inner.list(prefix)
    },
    deletePrefix: (prefix) => inner.deletePrefix(prefix),
  }
}

/** A durable store whose writes under the armed prefixes wait for a gate the suite opens. */
function gatedDurable(inner: DurableStore): DurableStore & { arm(prefix: string): void; open(): void } {
  const armed = new Set<string>()
  let open: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { open = resolve })
  return {
    arm: (prefix) => { armed.add(prefix) },
    open: () => { open() },
    putIfAbsent: async (key, bytes) => {
      for (const prefix of armed) if (key.startsWith(prefix)) await gate
      return inner.putIfAbsent(key, bytes)
    },
    get: (key) => inner.get(key),
    list: (prefix) => inner.list(prefix),
    deletePrefix: (prefix) => inner.deletePrefix(prefix),
  }
}

/** A clock the suite drives by hand, so idle order and cooldowns are facts of the suite and not of the host. */
function manualClock(): MonotonicClock & { advance(ms: number): void } {
  let now = 0
  return { nowMs: (): number => now, advance: (ms: number): void => { now += ms } }
}

/** The probe a policy check injects: exhaustion always, no headroom ever — and it counts, so a check can see it was consulted. */
function blindProbe(): DescriptorWallProbe & { consulted: { exhaustion: number; free: number } } {
  const consulted = { exhaustion: 0, free: 0 }
  return {
    consulted,
    isExhaustion: () => { consulted.exhaustion += 1; return true },
    freeDescriptors: () => { consulted.free += 1; return 0 },
  }
}

// ---- W: the wall signal ---------------------------------------------------------------------------------

async function wallSignalChecks(): Promise<void> {
  console.log('W  the wall signal')

  await check('W1 the two measured shapes of a failure at the wall are recognized, and each is named by its code', () => {
    assert.equal(descriptorExhaustionCode(cantopen()), 'SQLITE_CANTOPEN')
    assert.equal(descriptorExhaustionCode(tooManyFiles()), 'EMFILE', 'the flush cleanup that carries no code is read out of its message')
    assert.equal(descriptorExhaustionCode(Object.assign(new Error('EMFILE: too many open files, open \'/dev/null\''), { code: 'EMFILE' })), 'EMFILE')
    assert.equal(descriptorExhaustionCode(Object.assign(new Error('ENFILE: too many open files (system)'), { code: 'ENFILE' })), 'ENFILE')
    assert.equal(isDescriptorExhaustion(tooManyFiles()), true)
  })

  await check('W2 a failure of another shape is never the wall, and a cause chain is followed a bounded way', () => {
    for (const error of [
      Object.assign(new Error('EACCES: permission denied, mkdir \'/x\''), { code: 'EACCES' }),
      Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' }),
      new Error('plain'),
      new FencedError('lease_expired_locally', 'k', 1),
      null, undefined, 'SQLITE_CANTOPEN', 42, {},
    ]) assert.equal(isDescriptorExhaustion(error), false, String(describe(error).ctor))
    assert.equal(descriptorExhaustionCode(new Error('wrapped', { cause: cantopen() })), 'SQLITE_CANTOPEN')
    assert.equal(descriptorExhaustionCode(new Error('wrapped', { cause: new Error('deeper', { cause: tooManyFiles() }) })), 'EMFILE')
    const cycle: Error & { cause?: unknown } = new Error('cycle')
    cycle.cause = cycle
    assert.equal(isDescriptorExhaustion(cycle), false, 'a cause that is itself is not followed for ever')
  })

  await check('W3 the wall is the error shape AND the headroom: either half alone is not enough', () => {
    const asked: number[] = []
    const twoFree: DescriptorWallProbe = { isExhaustion: (error) => isDescriptorExhaustion(error), freeDescriptors: (bound) => { asked.push(bound); return 2 } }
    assert.equal(isAtDescriptorWall(twoFree, 'open', cantopen()), true, 'two free, and an open needs three')
    assert.equal(isAtDescriptorWall(twoFree, 'renew', cantopen()), false, 'two free is enough to renew')
    assert.equal(isAtDescriptorWall(twoFree, 'snapshot', cantopen()), true)
    assert.equal(isAtDescriptorWall(twoFree, 'snapshot', tooManyFiles()), true, 'the cleanup shape is the wall too')
    assert.deepEqual(asked, [3, 1, 3, 3], 'the probe is asked for exactly what the operation needs, never for more')
    assert.equal(isAtDescriptorWall(twoFree, 'open', Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })), false, 'a failure of another shape is never the wall')
    const cannotTell: DescriptorWallProbe = { isExhaustion: () => true, freeDescriptors: () => null }
    assert.equal(isAtDescriptorWall(cannotTell, 'open', cantopen()), false, 'a probe that cannot tell is never a reason to shed')
    const threeFree: DescriptorWallProbe = { isExhaustion: () => true, freeDescriptors: () => 3 }
    assert.equal(isAtDescriptorWall(threeFree, 'open', cantopen()), false, 'measured: the same SQLITE_CANTOPEN with three free — a database that cannot be opened for a reason of its own')
  })

  await check('W4 what each operation was measured to need, the longest-idle order with its tie-break, and the cooldown default', () => {
    assert.equal([DESCRIPTORS_FOR_OPEN, DESCRIPTORS_FOR_RENEW, DESCRIPTORS_FOR_SNAPSHOT].join('/'), '3/1/3')
    assert.deepEqual((['open', 'renew', 'snapshot'] as const).map(descriptorsFor), [3, 1, 3])
    const candidates: ShedCandidate[] = [
      { key: 'late', lastActivityAtMs: 300 },
      { key: 'early', lastActivityAtMs: 100 },
      { key: 'same-b', lastActivityAtMs: 200 },
      { key: 'same-a', lastActivityAtMs: 200 },
    ]
    assert.equal(longestIdle(candidates)?.key, 'early')
    assert.equal(longestIdle([{ key: 'same-b', lastActivityAtMs: 200 }, { key: 'same-a', lastActivityAtMs: 200 }])?.key, 'same-a', 'a tie is broken by key, so the choice is total')
    assert.equal(longestIdle([]), null)
    assert.equal(DEFAULT_WALL_SHED_COOLDOWN_MS, 60_000)
  })

  await check('W5 the real probe of this process answers with what the kernel gives it, opens no more than it is asked to, and closes what it opened', () => {
    const before = freeCount()
    assert.equal(systemDescriptorWallProbe.freeDescriptors(3), 3, 'a healthy process can open three')
    assert.equal(systemDescriptorWallProbe.freeDescriptors(0), 0)
    assert.equal(systemDescriptorWallProbe.freeDescriptors(-1), 0)
    assert.equal(freeCount(), before, 'and it gave every one of them back')
    assert.equal(systemDescriptorWallProbe.isExhaustion, isDescriptorExhaustion)
  })
}

// ---- S: the policy, on plan -----------------------------------------------------------------------------

interface ShedFleet {
  readonly dir: string
  readonly clock: MonotonicClock & { advance(ms: number): void }
  readonly events: RouterEvent[]
  /** Every line the wall wrote, for as long as this fleet is alive. */
  readonly lines: string[]
  readonly leases: SqliteLeaseStore
  readonly durable: DirDurableStore
  readonly router: TenantRouter
}

interface ShedFleetOptions {
  /** The probe the router consults. Default: the blind one. */
  readonly probe?: DescriptorWallProbe
  readonly shedding?: boolean
  readonly cooldownMs?: number
  /** Fail the first `n` acquires or renewals of a tenant key, with a chosen shape. */
  readonly acquire?: Record<string, number>
  readonly renew?: Record<string, number>
  readonly leaseError?: () => Error
  /** Keep an acquire or a renewal failing, with the chosen shape, for as long as this says so. */
  readonly failWhile?: (kind: 'acquire' | 'renew', key: string, router: TenantRouter) => boolean
  /** Fail the first `n` flushes of a tenant key, with a chosen shape. */
  readonly list?: Record<string, number>
  readonly listError?: () => Error
  /** The durable store the router uses, when a check brings its own. */
  readonly durable?: DurableStore
}

/**
 * A router over fresh local stores, with a clock the suite drives, every event kept and every line the wall writes
 * captured. The stores are wrapped to fail on plan, so a check says exactly which operation meets the wall.
 */
function shedFleet(name: string, options: ShedFleetOptions = {}): ShedFleet {
  const dir = mkdtempSync(join(tmpdir(), 'gotry-wall-shedding-local-'))
  const clock = manualClock()
  const leases = new SqliteLeaseStore({ path: join(dir, 'leases.db') })
  const durable = new DirDurableStore(join(dir, 'durable'))
  const events: RouterEvent[] = []
  const lines: string[] = []
  // The operator channel is captured for the fleet's lifetime and put back when the fleet is dropped: a shed
  // happens during a check, not during construction.
  process.stderr.write = ((chunk: string | Uint8Array): boolean => { lines.push(String(chunk)); return true }) as typeof process.stderr.write
  const routerOf: { current: TenantRouter | null } = { current: null }
  const router = new TenantRouter({
      stateRoot: join(dir, 'nodes', name), replicaId: name,
      leases: failingLeases(leases, { acquire: options.acquire, renew: options.renew, failWhile: options.failWhile }, routerOf, options.leaseError),
      durable: options.durable ?? failingDurable(durable, { list: options.list }, options.listError),
      clock, ttlMs: 600_000, marginMs: 2_000, autoRenew: false,
      wallProbe: options.probe ?? blindProbe(),
      ...(options.shedding === undefined ? {} : { wallShedding: options.shedding }),
      ...(options.cooldownMs === undefined ? {} : { wallShedCooldownMs: options.cooldownMs }),
      onEvent: (event) => { events.push(event) },
    })
  routerOf.current = router
  return { dir, clock, events, lines, leases, durable, router }
}

function dropFleet(fleet: ShedFleet): void {
  fleet.leases.close()
  process.stderr.write = originalStderr
  rmSync(fleet.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

const wallSheds = (fleet: ShedFleet): Array<Extract<RouterEvent, { type: 'wall_shed' }>> =>
  fleet.events.filter((event): event is Extract<RouterEvent, { type: 'wall_shed' }> => event.type === 'wall_shed')
const shedNones = (fleet: ShedFleet): Array<Extract<RouterEvent, { type: 'wall_shed_none' }>> =>
  fleet.events.filter((event): event is Extract<RouterEvent, { type: 'wall_shed_none' }> => event.type === 'wall_shed_none')
const wallLines = (fleet: ShedFleet): string[] => fleet.lines.filter((line) => line.includes('tenant_router_wall_shed'))

/** Writes `n` events of one tenant through its handle. */
const writeEvents = (handle: TenantHandle, count: number, tag: string): void => {
  handle.run((ledger) => {
    for (let index = 1; index <= count; index += 1) {
      assert.notEqual(ledger.insertEvent({ actor: 'test', kind: 'wall-shedding.test', payload: { index }, idemKey: `${tag}-${index}` }), null)
    }
  })
}
const eventCount = (handle: TenantHandle): number => handle.run((ledger) => (ledger.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n)
const readThrough = (handle: TenantHandle): number => handle.run((ledger) => (ledger.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n)

async function policyChecks(): Promise<void> {
  console.log('S  the policy, on plan')

  await check('S1 a failure of another shape is not the wall: nothing is shed, nothing is reported, and the error is the caller\'s again', async () => {
    const fleet = shedFleet('s1', {
      probe: { isExhaustion: (error) => isDescriptorExhaustion(error), freeDescriptors: () => 0 },
      acquire: { [keyOf(900)]: 1 },
      leaseError: () => Object.assign(new Error('EACCES: permission denied, mkdir \'/x\''), { code: 'EACCES' }),
    })
    try {
      const error = await fleet.router.openTenant(ORG, tenantIdOf(900)).then(() => null, (thrown: unknown) => thrown)
      assert.equal(describe(error).code, 'EACCES')
      assert.equal(wallSheds(fleet).length, 0, 'a permissions failure sheds nobody')
      assert.equal(shedNones(fleet).length, 0, 'and it is not the wall, so it is not reported as one')
      assert.equal(fleet.router.openCount(), 0)
      assert.equal(fleet.events.some((event) => event.type === 'acquired'), false, 'the refusal came before any lease was taken')
      assert.equal(wallLines(fleet).length, 0)
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S2 an exhaustion-shaped failure with descriptors to spare is not the wall either: nothing is shed', async () => {
    // The measured false positive: a lease store whose database path is a directory raises exactly the wall's
    // error with three descriptors free. Shedding on that alone would abandon the idle tenants of a replica
    // whose disk is misconfigured, and give up the writes of each.
    const fleet = shedFleet('s2', {
      probe: { isExhaustion: () => true, freeDescriptors: (bound) => bound },
      acquire: { [keyOf(901)]: 99 },
    })
    try {
      const idle = await fleet.router.openTenant(ORG, tenantIdOf(0))
      const error = await fleet.router.openTenant(ORG, tenantIdOf(901)).then(() => null, (thrown: unknown) => thrown)
      assert.equal(describe(error).code, 'SQLITE_CANTOPEN')
      assert.equal(wallSheds(fleet).length, 0, 'the idle tenant beside it was not given up')
      assert.equal(shedNones(fleet).length, 0)
      assert.equal(idle.isOpen(), true)
      assert.equal(fleet.router.openCount(), 1)
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S3 with the switch off the behavior is today\'s: the wall is not even looked for', async () => {
    const probe = blindProbe()
    const fleet = shedFleet('s3', { shedding: false, probe, renew: { [keyOf(1)]: 1 } })
    try {
      const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
      const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
      fleet.clock.advance(500)
      const error = await b.renew().then(() => null, (thrown: unknown) => thrown)
      assert.equal(describe(error).code, 'SQLITE_CANTOPEN')
      assert.equal(wallSheds(fleet).length, 0, 'nothing was shed')
      assert.equal(shedNones(fleet).length, 0)
      assert.deepEqual(probe.consulted, { exhaustion: 0, free: 0 }, 'the off switch never asks the probe')
      assert.equal(a.isOpen(), true, 'the tenants keep serving, as they did before this policy existed')
      assert.equal(b.isOpen(), true)
      assert.equal(fleet.events.some((event) => event.type === 'released'), false)
      assert.deepEqual(await fleet.router.close(), [], 'and both flush on close')
    } finally { dropFleet(fleet) }
  })

  await check('S4 the event and the line say which tenant, why, how idle, what it cost and whose operation met the wall', async () => {
    // The renewal is at the wall for as long as tenant 0 is open: it succeeds exactly when that tenant has been shed.
    const fleet = shedFleet('s4', { failWhile: (kind, key, router) => kind === 'renew' && key === keyOf(1) && router.handleOf(ORG, tenantIdOf(0)) !== null })
    try {
      fleet.clock.advance(100)
      const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(100)
      const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
      fleet.clock.advance(800)
      await b.renew()
      const sheds = wallSheds(fleet)
      assert.equal(sheds.length, 1)
      assert.deepEqual(sheds[0], {
        type: 'wall_shed',
        key: keyOf(0),
        epoch: a.epoch,
        reason: 'descriptor_wall',
        operation: 'renew',
        triggerKey: keyOf(1),
        code: 'SQLITE_CANTOPEN',
        lastActivityAtMs: 100,
        idleMs: 900,
        unsnapshottedEvents: 0,
      })
      const lines = wallLines(fleet)
      assert.equal(lines.length, 1, 'one structured line per shed')
      assert.deepEqual(JSON.parse(lines[0]!), { event: 'tenant_router_wall_shed', replicaId: 's4', ...sheds[0] })
      assert.equal(a.isOpen(), false, 'the longest idle was shed')
      assert.equal(b.isOpen(), true, 'the subject was not')
      assert.equal(fleet.events.some((event) => event.type === 'released' && event.key === keyOf(0) && event.flushed === false), true, 'the shed is an abandon, told as one')
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S5 an open at the wall sheds the longest idle tenant, once, and then succeeds', async () => {
    const fleet = shedFleet('s5', { failWhile: (kind, key, router) => kind === 'acquire' && key === keyOf(900) && router.handleOf(ORG, tenantIdOf(0)) !== null })
    try {
      for (let index = 0; index < 3; index += 1) {
        fleet.clock.advance(100)
        await fleet.router.openTenant(ORG, tenantIdOf(index))
      }
      fleet.clock.advance(100)
      const fresh = await fleet.router.openTenant(ORG, tenantIdOf(900))
      assert.equal(readThrough(fresh), 0, 'the open that shed a tenant then succeeded')
      const sheds = wallSheds(fleet)
      assert.equal(sheds.length, 1, 'one shed was enough')
      assert.equal(sheds[0]!.key, keyOf(0), 'the tenant idle since 100, not its neighbours')
      assert.equal(sheds[0]!.operation, 'open')
      assert.equal(sheds[0]!.triggerKey, keyOf(900))
      assert.equal(sheds[0]!.idleMs, 300)
      assert.equal(fleet.router.openCount(), 3, 'one shed, one open: the count is what it was')
      assert.equal(fleet.router.handleOf(ORG, tenantIdOf(1))?.isOpen(), true)
      assert.equal(fleet.router.handleOf(ORG, tenantIdOf(2))?.isOpen(), true)
      assert.equal(fleet.router.handleOf(ORG, tenantIdOf(0)), null, 'the shed one is gone')
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S6 a tenant with work in flight, one handing off and one taking an image are never shed', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'gotry-wall-shedding-gate-'))
    const gate = gatedDurable(new DirDurableStore(join(gateDir, 'durable')))
    const fleet = shedFleet('s6', { durable: gate, failWhile: (kind, key, router) => kind === 'acquire' && key === keyOf(900) && router.handleOf(ORG, tenantIdOf(3)) !== null })
    // Whatever happens below, the store call and the work are let go before the router is closed: a close that waits
    // for a call that will never settle would leave nothing pending and end the process quietly.
    let releaseWork: () => void = () => undefined
    try {
      for (let index = 0; index < 4; index += 1) {
        fleet.clock.advance(100)
        await fleet.router.openTenant(ORG, tenantIdOf(index))
      }
      // Tenant 0: work that does not come back until the check is over.
      const work = new Promise<void>((resolve) => { releaseWork = resolve })
      const busy = await fleet.router.openTenant(ORG, tenantIdOf(0))
      const working = busy.runAsync(async () => { await work })
      // Tenant 1: a handoff past its drain, its final image waiting for a store call that never answers.
      const handingOff = await fleet.router.openTenant(ORG, tenantIdOf(1))
      gate.arm(epochPrefixOf(keyOf(1), handingOff.epoch))
      const handoff = handingOff.handoff().catch(() => 'failed')
      // Tenant 2: an image of its own that never finishes.
      const flushing = await fleet.router.openTenant(ORG, tenantIdOf(2))
      gate.arm(epochPrefixOf(keyOf(2), flushing.epoch))
      const taking = flushing.snapshot().catch(() => 'failed')
      await sleep(20)
      // Tenant 3 is idle, and it is touched last: the busy one, the one handing off and the one taking an image
      // are all idle longer than it, so any of them wrongly made sheddable would be shed before it.
      fleet.clock.advance(100)
      readThrough(await fleet.router.openTenant(ORG, tenantIdOf(3)))
      fleet.clock.advance(100)
      await fleet.router.openTenant(ORG, tenantIdOf(900))
      const sheds = wallSheds(fleet)
      assert.equal(sheds.length, 1)
      assert.equal(sheds[0]!.key, keyOf(3), 'the idle one — not the busy one, not the one handing off, not the one taking an image')
      assert.equal(busy.isOpen(), true)
      assert.equal(handingOff.isOpen(), false, 'the handoff is still under way')
      assert.equal(flushing.isOpen(), true, 'its image is still being taken')
      // Nothing was shed to make the stalled calls finish either.
      assert.equal(wallSheds(fleet).length, 1)
      gate.open()
      await handoff
      await taking
      releaseWork()
      await working
      assert.equal(wallSheds(fleet).length, 1, 'and the end of all three shed nobody')
    } finally {
      gate.open()
      releaseWork()
      await fleet.router.close().catch(() => undefined)
      dropFleet(fleet)
      rmSync(gateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  await check('S7 a renewal at the wall never sheds its own tenant, though it is the one idle longest', async () => {
    const fleet = shedFleet('s7', { failWhile: (kind, key, router) => kind === 'renew' && key === keyOf(1) && router.handleOf(ORG, tenantIdOf(0)) !== null })
    try {
      // The tenant whose renewal will fail is opened first, so it is idle longest: the only reason it survives is
      // that a tenant is never shed for its own operation.
      fleet.clock.advance(100)
      const subject = await fleet.router.openTenant(ORG, tenantIdOf(1))
      fleet.clock.advance(100)
      const other = await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(500)
      await subject.renew()
      const sheds = wallSheds(fleet)
      assert.equal(sheds.length, 1)
      assert.equal(sheds[0]!.key, keyOf(0), 'the other tenant, idle for less, was shed instead')
      assert.equal(sheds[0]!.operation, 'renew')
      assert.equal(sheds[0]!.triggerKey, keyOf(1), 'the tenant whose renewal failed is named, and it is still here')
      assert.equal(subject.isOpen(), true, 'the subject kept serving')
      assert.equal(other.isOpen(), false)
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S8 a wall nobody can be shed for is reported, and nothing is given up', async () => {
    // The only tenant is the subject, so it is never shed, and the renewal never stops failing.
    const fleet = shedFleet('s8', { failWhile: (kind, key) => kind === 'renew' && key === keyOf(0) })
    try {
      fleet.clock.advance(100)
      const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(500)
      const error = await a.renew().then(() => null, (thrown: unknown) => thrown)
      assert.equal(describe(error).code, 'SQLITE_CANTOPEN', 'the caller sees the wall, not a substitute')
      assert.equal(wallSheds(fleet).length, 0)
      const nones = shedNones(fleet)
      assert.equal(nones.length, 1)
      assert.deepEqual(nones[0], { type: 'wall_shed_none', key: keyOf(0), epoch: a.epoch, operation: 'renew', code: 'SQLITE_CANTOPEN', openTenants: 1 })
      const lines = wallLines(fleet)
      assert.equal(lines.length, 1, 'the none is on the operator channel too')
      assert.deepEqual(JSON.parse(lines[0]!), { event: 'tenant_router_wall_shed_none', replicaId: 's8', ...nones[0] })
      assert.equal(a.isOpen(), true, 'the tenant was not given up')
      assert.equal(fleet.router.openCount(), 1)
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S9 a tenant shed once is left alone inside the cooldown, and may be shed again after it', async () => {
    // Each episode's open is at the wall for as long as its own victim is still open.
    const episode = { tenant: 900, victims: [0] as number[] }
    const fleet = shedFleet('s9', {
      failWhile: (kind, key, router) => kind === 'acquire' && key === keyOf(episode.tenant)
        && episode.victims.some((victim) => router.handleOf(ORG, tenantIdOf(victim)) !== null),
    })
    try {
      fleet.clock.advance(100)
      await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(100)
      await fleet.router.openTenant(ORG, tenantIdOf(1))
      // Episode one: tenant 0 is shed and the open succeeds. The tenant that open brought in is closed again, so
      // that the next episode's only candidates are the two this check is about.
      fleet.clock.advance(100)
      const first = await fleet.router.openTenant(ORG, tenantIdOf(900))
      await first.abandon()
      // Tenant 0 comes back: a new tenure, active now.
      fleet.clock.advance(100)
      await fleet.router.openTenant(ORG, tenantIdOf(0))
      // Episode two: tenant 1 has been idle longer than the tenant that came back, and it is the one shed.
      episode.tenant = 901
      episode.victims = [1]
      fleet.clock.advance(100)
      const second = await fleet.router.openTenant(ORG, tenantIdOf(901))
      await second.abandon()
      fleet.clock.advance(100)
      await fleet.router.openTenant(ORG, tenantIdOf(1))
      // Episode three, inside both cooldowns: nobody may be shed, and the wall is the caller's answer.
      episode.tenant = 902
      episode.victims = [0, 1]
      fleet.clock.advance(100)
      const error = await fleet.router.openTenant(ORG, tenantIdOf(902)).then(() => null, (thrown: unknown) => thrown)
      assert.equal(describe(error).code, 'SQLITE_CANTOPEN')
      assert.equal(shedNones(fleet).length, 1)
      assert.equal(shedNones(fleet)[0]!.openTenants, 2, 'two tenants are open and neither may be shed')
      // Episode four, past the cooldown: tenant 0 has been idle longest since it came back, and may be shed again.
      episode.tenant = 903
      episode.victims = [0]
      fleet.clock.advance(DEFAULT_WALL_SHED_COOLDOWN_MS + 1)
      const fourth = await fleet.router.openTenant(ORG, tenantIdOf(903))
      await fourth.abandon()
      assert.deepEqual(wallSheds(fleet).map((shed) => shed.key), [keyOf(0), keyOf(1), keyOf(0)])
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S10 a cooldown of zero lets the tenant that came back be shed again at once', async () => {
    const episode = { tenant: 900 }
    const fleet = shedFleet('s10', {
      cooldownMs: 0,
      failWhile: (kind, key, router) => kind === 'acquire' && key === keyOf(episode.tenant) && router.handleOf(ORG, tenantIdOf(0)) !== null,
    })
    try {
      fleet.clock.advance(100)
      await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(100)
      const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
      fleet.clock.advance(100)
      const first = await fleet.router.openTenant(ORG, tenantIdOf(900))
      await first.abandon()
      fleet.clock.advance(100)
      await fleet.router.openTenant(ORG, tenantIdOf(0))
      // The neighbour is touched, so the tenant that came back is the one idle longest.
      fleet.clock.advance(100)
      readThrough(b)
      episode.tenant = 901
      fleet.clock.advance(100)
      const second = await fleet.router.openTenant(ORG, tenantIdOf(901))
      await second.abandon()
      assert.deepEqual(wallSheds(fleet).map((shed) => shed.key), [keyOf(0), keyOf(0)], 'no hysteresis: the same tenant twice')
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S11 a shed gives up exactly the writes since the newest durable copy, and hands the lease back at once', async () => {
    const fleet = shedFleet('s11', { failWhile: (kind, key, router) => kind === 'renew' && key === keyOf(1) && router.handleOf(ORG, tenantIdOf(0)) !== null })
    try {
      fleet.clock.advance(100)
      const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
      writeEvents(a, 4, 'before')
      await a.snapshot()
      writeEvents(a, 6, 'after')
      assert.equal(eventCount(a), 10)
      fleet.clock.advance(100)
      const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
      fleet.clock.advance(500)
      await b.renew()
      const sheds = wallSheds(fleet)
      assert.equal(sheds.length, 1)
      assert.equal(sheds[0]!.unsnapshottedEvents, 6, 'the four before the image are safe; the six after it are not')
      // The lease was handed back: another replica takes the tenant over at once, at the next epoch.
      const other = shedFleet('s11-other', { durable: fleet.durable })
      try {
        const takeover = await other.router.openTenant(ORG, tenantIdOf(0))
        assert.ok(takeover.epoch > a.epoch, `epoch ${String(takeover.epoch)} follows ${String(a.epoch)} without waiting out a ttl`)
        assert.equal(eventCount(takeover), 4, 'and it restores the newest durable copy: the six writes are gone')
        await takeover.abandon()
      } finally { await other.router.close().catch(() => undefined); dropFleet(other) }
      // This replica opens it again the ordinary way, and the durable copy is the authority here too.
      const again = await fleet.router.openTenant(ORG, tenantIdOf(0))
      assert.equal(eventCount(again), 4)
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S12 a flush at the wall is relieved in either of its two measured shapes', async () => {
    for (const [label, shape, code] of [['sqlite', cantopen, 'SQLITE_CANTOPEN'], ['cleanup', tooManyFiles, 'EMFILE']] as const) {
      // Tenant 0's flush fails twice: the first attempt and the first retry — the wall only clears once tenant 1,
      // the one to be shed, is gone.
      const fleet = shedFleet(`s12-${label}`, { listError: shape, list: { [keyOf(0)]: 2 } })
      try {
        fleet.clock.advance(100)
        const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
        fleet.clock.advance(100)
        const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
        fleet.clock.advance(500)
        writeEvents(a, 1, 's12')
        const manifest = await a.snapshot()
        assert.equal(manifest.seq, 1, 'the flush went through after one shed')
        const sheds = wallSheds(fleet)
        assert.equal(sheds.length, 1)
        assert.equal(sheds[0]!.operation, 'snapshot')
        assert.equal(sheds[0]!.key, keyOf(1), 'the other tenant was shed for this flush')
        assert.equal(sheds[0]!.code, code, `the ${label} shape is named as it is`)
        assert.equal(a.isOpen(), true)
        assert.equal(b.isOpen(), false)
      } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
    }
  })

  await check('S13 a handoff and a close are never relieved: nothing is shed to make a closing replica flush', async () => {
    const fleet = shedFleet('s13', { list: { [keyOf(0)]: 2 } })
    try {
      fleet.clock.advance(100)
      const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(100)
      const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
      // The handoff's final image fails at the wall; the tenant serves again and nobody was shed for it.
      fleet.clock.advance(500)
      const error = await a.handoff().then(() => null, (thrown: unknown) => thrown)
      assert.equal(describe(error).code, 'SQLITE_CANTOPEN')
      assert.equal(wallSheds(fleet).length, 0, 'a handoff sheds nobody')
      assert.equal(shedNones(fleet).length, 0)
      assert.equal(a.isOpen(), true, 'the tenant serves again')
      assert.equal(b.isOpen(), true)
      // The same for the close: it reports the tenant unflushed and sheds nobody.
      const unflushed = await fleet.router.close()
      assert.deepEqual(unflushed, [keyOf(0)], 'the failing flush is reported, not traded for a tenant')
      assert.equal(wallSheds(fleet).length, 0)
    } finally { dropFleet(fleet) }
  })

  await check('S14 two operations at the wall at once shed once between them: the second retries before it sheds', async () => {
    const fleet = shedFleet('s14', { failWhile: (kind, key, router) => kind === 'renew' && (key === keyOf(1) || key === keyOf(2)) && router.handleOf(ORG, tenantIdOf(0)) !== null })
    try {
      fleet.clock.advance(100)
      const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(100)
      const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
      fleet.clock.advance(100)
      const c = await fleet.router.openTenant(ORG, tenantIdOf(2))
      fleet.clock.advance(500)
      const outcomes = await Promise.all([b.renew().then(() => 'ok', () => 'failed'), c.renew().then(() => 'ok', () => 'failed')])
      assert.deepEqual(outcomes, ['ok', 'ok'], 'both renewals went through')
      const sheds = wallSheds(fleet)
      assert.equal(sheds.length, 1, 'one shed was enough for both: the second episode retried before it shed')
      assert.equal(sheds[0]!.key, keyOf(0))
      assert.equal(a.isOpen(), false)
      assert.equal(b.isOpen(), true)
      assert.equal(c.isOpen(), true)
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })

  await check('S15 the worst case: every tenant it may shed is shed, once each, and then the wall is the caller\'s answer', async () => {
    // A wall that outlives every tenant it could be relieved by.
    const fleet = shedFleet('s15', { failWhile: (kind, key) => kind === 'renew' && key === keyOf(0) })
    try {
      fleet.clock.advance(100)
      const a = await fleet.router.openTenant(ORG, tenantIdOf(0))
      fleet.clock.advance(100)
      const b = await fleet.router.openTenant(ORG, tenantIdOf(1))
      fleet.clock.advance(100)
      const c = await fleet.router.openTenant(ORG, tenantIdOf(2))
      fleet.clock.advance(500)
      const error = await a.renew().then(() => 'ok', (thrown: unknown) => thrown)
      assert.equal(describe(error).code, 'SQLITE_CANTOPEN', 'the caller sees the wall')
      assert.deepEqual(wallSheds(fleet).map((shed) => shed.key), [keyOf(1), keyOf(2)], 'one shed, one retry, longest idle first')
      const nones = shedNones(fleet)
      assert.equal(nones.length, 1)
      assert.equal(nones[0]!.openTenants, 1, 'only the subject is left, and it is not a candidate')
      assert.equal(a.isOpen(), true, 'the subject was never given up')
      assert.equal(b.isOpen(), false)
      assert.equal(c.isOpen(), false)
    } finally { await fleet.router.close().catch(() => undefined); dropFleet(fleet) }
  })
}

// ---- R: the wall, in a child under a lowered soft limit -------------------------------------------------

async function childWallScenario(): Promise<void> {
  const crashes: string[] = []
  process.on('uncaughtException', (error) => { crashes.push(`uncaught:${describe(error).message}`); out({ step: 'crash', error: describe(error) }) })
  process.on('unhandledRejection', (reason) => { crashes.push(`unhandled:${describe(reason).message}`); out({ step: 'crash', error: describe(reason) }) })

  const leases = new SqliteLeaseStore({ path: join(DIR, 'leases.db') })
  const durable = new DirDurableStore(join(DIR, 'durable'))
  const events: RouterEvent[] = []
  const router = new TenantRouter({
    stateRoot: join(DIR, 'nodes', 'wall'), replicaId: 'wall', leases, durable,
    ttlMs: 600_000, marginMs: 2_000, autoRenew: false,
    onEvent: (event) => { events.push(event) },
  })
  const reserved = reserve(16)
  out({ step: 'start', free: freeCount(), limit: LIMIT, reserved })

  // Fill the replica until one more open would not fit, so that the wall is reached by the suite and not by a
  // refused open of its own.
  const handles: TenantHandle[] = []
  while (freeCount() >= 6) handles.push(await router.openTenant(ORG, tenantIdOf(handles.length)))
  const opened = handles.length
  // Every tenant but the first does a little work, in order, so the first is idle longest by a margin.
  for (let index = 1; index < handles.length; index += 1) {
    readThrough(handles[index]!)
    await sleep(2)
  }
  out({ step: 'filled', opened, free: freeCount(), openCount: router.openCount() })

  // ---- an open at the wall: the longest idle is shed and the open then succeeds ----
  squeeze()
  const freeBeforeOpen = freeCount()
  const fresh = await router.openTenant(ORG, tenantIdOf(900))
  out({
    step: 'open',
    freeBefore: freeBeforeOpen,
    sheds: events.filter((event) => event.type === 'wall_shed'),
    nones: events.filter((event) => event.type === 'wall_shed_none'),
    opened: fresh.isOpen(),
    read: readThrough(fresh),
    firstOpen: handles[0]!.isOpen(),
    secondOpen: handles[1]!.isOpen(),
    openCount: router.openCount(),
    freeAfter: freeCount(),
  })

  // ---- a renewal at the wall: the next longest idle is shed, and the subject keeps its lease ----
  squeeze()
  const freeBeforeRenew = freeCount()
  await fresh.renew()
  out({
    step: 'renew',
    freeBefore: freeBeforeRenew,
    sheds: events.filter((event) => event.type === 'wall_shed'),
    subjectOpen: fresh.isOpen(),
    secondOpen: handles[1]!.isOpen(),
    thirdOpen: handles[2]!.isOpen(),
    freeAfter: freeCount(),
  })

  // ---- a flush at the wall: the third is shed and the image lands ----
  squeeze()
  const freeBeforeFlush = freeCount()
  const manifest = await fresh.snapshot()
  out({
    step: 'flush',
    freeBefore: freeBeforeFlush,
    sheds: events.filter((event) => event.type === 'wall_shed'),
    seq: manifest.seq,
    thirdOpen: handles[2]!.isOpen(),
    freeAfter: freeCount(),
  })

  // ---- a wall where every tenant is busy: nothing is shed, and the none is reported ----
  let releaseWork: () => void = () => undefined
  const work = new Promise<void>((resolve) => { releaseWork = resolve })
  const open = router.openCount()
  const running = [...handles.filter((handle) => handle.isOpen()), fresh].map((handle) => handle.runAsync(async () => { await work }))
  squeeze()
  const busyError = await router.openTenant(ORG, tenantIdOf(901)).then(() => null, (thrown: unknown) => thrown)
  out({
    step: 'busy',
    error: busyError === null ? null : describe(busyError),
    sheds: events.filter((event) => event.type === 'wall_shed').length,
    nones: events.filter((event) => event.type === 'wall_shed_none'),
    openCount: router.openCount(),
    openBefore: open,
  })
  releaseWork()
  await Promise.all(running)

  // ---- the switch off: the wall is exactly what it was ----
  const consulted = { exhaustion: 0, free: 0 }
  const counting: DescriptorWallProbe = {
    isExhaustion: () => { consulted.exhaustion += 1; return true },
    freeDescriptors: () => { consulted.free += 1; return 0 },
  }
  const off = new TenantRouter({
    stateRoot: join(DIR, 'nodes', 'off'), replicaId: 'off', leases, durable,
    ttlMs: 600_000, marginMs: 2_000, autoRenew: false, wallShedding: false, wallProbe: counting,
    onEvent: (event) => { events.push(event) },
  })
  const offShedsBefore = events.filter((event) => event.type === 'wall_shed').length
  // The wall is lifted for this one open, and put back for the next.
  release(held.length)
  const offHandle = await off.openTenant(ORG, tenantIdOf(910))
  squeeze()
  const offError = await off.openTenant(ORG, tenantIdOf(911)).then(() => null, (thrown: unknown) => thrown)
  out({
    step: 'off',
    error: offError === null ? null : describe(offError),
    consulted,
    sheds: events.filter((event) => event.type === 'wall_shed').length - offShedsBefore,
    offHandleOpen: offHandle.isOpen(),
    offOpenCount: off.openCount(),
    wallOpenCount: router.openCount(),
  })
  await offHandle.abandon().catch(() => undefined)

  // ---- the measured false positive: the wall's own error, with descriptors to spare ----
  release(held.length)
  const wallError = busyError
  const misled = new TenantRouter({
    stateRoot: join(DIR, 'nodes', 'misled'), replicaId: 'misled',
    leases: failingLeases(leases, { acquire: { [keyOf(921)]: 1 } }, { current: null }, () => wallError as Error),
    durable, ttlMs: 600_000, marginMs: 2_000, autoRenew: false,
    onEvent: (event) => { events.push(event) },
  })
  const misledHandle = await misled.openTenant(ORG, tenantIdOf(920))
  const misledShedsBefore = events.filter((event) => event.type === 'wall_shed').length
  const misledError = await misled.openTenant(ORG, tenantIdOf(921)).then(() => null, (thrown: unknown) => thrown)
  out({
    step: 'misled',
    free: freeCount(),
    error: misledError === null ? null : describe(misledError),
    sameError: misledError === wallError,
    sheds: events.filter((event) => event.type === 'wall_shed').length - misledShedsBefore,
    idleOpen: misledHandle.isOpen(),
    openCount: misled.openCount(),
  })

  // ---- cleanup ----
  release(held.length)
  for (const handle of [...handles, fresh]) await handle.abandon().catch(() => undefined)
  await misledHandle.abandon().catch(() => undefined)
  leases.close()
  out({ step: 'done', crashes })
}

// ---- H: the same at the HTTP boundary -------------------------------------------------------------------

/** The tenants of the HTTP scenario, as the seam derives them for the stub authenticator below. */
const HTTP_ORG = 'acme'
const httpKeyring = new StaticOrganizationKeyring({ [HTTP_ORG]: Buffer.alloc(32, 0x31) })
const httpCallerOf = (index: number): AuthenticatedCaller => ({ organization: HTTP_ORG, issuer: 'https://idp.acme.example', subject: `user${index}`, scope: 'booking:read' })
const httpTenantOf = (index: number): { organization: string; ledgerTenant: string } => {
  const tenant = deriveSeamTenant(httpCallerOf(index), httpKeyring)
  return { organization: tenant.organization, ledgerTenant: tenant.ledgerTenant }
}
const httpKeyOf = (index: number): string => leaseKeyFor(httpTenantOf(index).organization, httpTenantOf(index).ledgerTenant)

/** The HTTP scenario: the in-process multi-tenant server, driven by the parent over real loopback HTTP. */
async function childHttpScenario(): Promise<void> {
  const crashes: string[] = []
  process.on('uncaughtException', (error) => { crashes.push(`uncaught:${describe(error).message}`); out({ step: 'crash', error: describe(error) }) })
  process.on('unhandledRejection', (reason) => { crashes.push(`unhandled:${describe(reason).message}`); out({ step: 'crash', error: describe(reason) }) })

  const leases = new SqliteLeaseStore({ path: join(DIR, 'leases.db') })
  const durable = new DirDurableStore(join(DIR, 'durable'))
  const events: RouterEvent[] = []
  const router = new TenantRouter({
    stateRoot: join(DIR, 'nodes', 'http-replica'), replicaId: 'http-replica', leases, durable,
    // A lease far longer than this run, so nothing but the turn itself meets the wall.
    ttlMs: 600_000, marginMs: 2_000, autoRenew: false, wallShedding: SHEDDING,
    onEvent: (event) => { events.push(event) },
  })
  const quotas = new TenantQuotas({ policy: ROOMY, priceTable: PRICE_TABLE, model: MODEL })
  const authenticator: CallerAuthenticator = {
    authenticate(request) {
      const match = /^Bearer cred-(\d+)$/.exec(String(request.headers.authorization ?? ''))
      return match ? httpCallerOf(Number(match[1])) : null
    },
  }
  const factory: BookingPlannerSessionFactory = () => ({
    async next() { return [{ kind: 'terminal', terminal: { status: 'completed', summary: 'wall shedding probe', factRefs: [] } }] },
    async close() { /* nothing to close */ },
  })
  const tenancy = new BookingTenancy({ authenticator, keyring: httpKeyring, router, quotas, planners: sharedPlannerProvider(factory) })
  const reserved = reserve(8)
  const server = await startBookingCopilotServer({ tenancy, ingressMode: 'bff-bound-turn-only', host: '127.0.0.1', port: 0 })
  // The parent keeps one connection open across the wall; a listener that closed it for being idle would turn
  // "the replica cannot accept a connection" into a different fact than the one being measured.
  server.server.keepAliveTimeout = 120_000
  out({ step: 'ready', port: server.port, free: freeCount(), limit: LIMIT, reserved, shedding: SHEDDING })

  const lines = createInterface({ input: process.stdin })
  for await (const line of lines) {
    if (line.trim() === '') continue
    const command = JSON.parse(line) as { cmd: string; count?: number }
    if (command.cmd === 'state') {
      out({
        step: 'state',
        openCount: router.openCount(),
        free: freeCount(),
        held: held.length,
        sheds: events.filter((event) => event.type === 'wall_shed'),
        nones: events.filter((event) => event.type === 'wall_shed_none'),
        crashes,
      })
    } else if (command.cmd === 'squeeze') {
      out({ step: 'squeeze', taken: squeeze(), free: freeCount() })
    } else if (command.cmd === 'release') {
      out({ step: 'release', given: release(command.count ?? 1), free: freeCount() })
    } else if (command.cmd === 'close') {
      server.server.closeAllConnections()
      let serverError: unknown = null
      await server.close().catch((error: unknown) => { serverError = error })
      const unflushed = await router.close().catch((error: unknown) => [`router.close threw: ${describe(error).message}`])
      out({ step: 'close', serverError: serverError === null ? null : describe(serverError), unflushed: unflushed.length, openCount: router.openCount(), free: freeCount(), crashes })
      release(held.length)
      for (let index = 0; index < 40; index += 1) {
        const tenant = httpTenantOf(index)
        await router.handleOf(tenant.organization, tenant.ledgerTenant)?.abandon().catch(() => undefined)
      }
      leases.close()
      out({ step: 'done', crashes })
      process.exit(0)
    }
  }
}

// ---- the parent ----------------------------------------------------------------------------------------

interface ChildRun {
  next(): Promise<Record<string, unknown>>
  send(command: Record<string, unknown>): Promise<Record<string, unknown>>
  readonly exited: Promise<number | null>
  stop(): void
}

const children: ChildProcess[] = []

function startChild(scenario: string, limit: number, dir: string, shedding: boolean = true): ChildRun {
  const child = spawn('/bin/bash', ['-c', `ulimit -n ${limit} && exec node --import tsx ${JSON.stringify(SCRIPT)} --child --scenario ${scenario} --dir ${JSON.stringify(dir)} --limit ${limit} --shedding ${shedding ? 'on' : 'off'}`], {
    cwd: TS_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  const queue: Array<Record<string, unknown>> = []
  const waiters: Array<{ resolve: (record: Record<string, unknown>) => void; reject: (error: Error) => void }> = []
  const noise: string[] = []
  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => {
      for (const waiter of waiters.splice(0)) waiter.reject(new Error(`the child ended with ${String(code)} before answering: ${noise.join(' | ').slice(0, 400)}`))
      resolve(code)
    })
  })
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.startsWith(MARK)) { noise.push(`stdout: ${line}`); return }
    const record = JSON.parse(line.slice(MARK.length)) as Record<string, unknown>
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(record)
    else queue.push(record)
  })
  child.stderr?.on('data', (chunk: Buffer) => { noise.push(chunk.toString()) })
  // A child that hangs is killed rather than waited for: a suite that failed must not leave a replica behind.
  const timer = setTimeout(() => { child.kill('SIGKILL') }, 180_000)
  timer.unref()
  exited.then(() => clearTimeout(timer))
  const next = async (): Promise<Record<string, unknown>> => {
    const queued = queue.shift()
    if (queued) return queued
    return new Promise<Record<string, unknown>>((resolve, reject) => waiters.push({ resolve, reject }))
  }
  return {
    next,
    send: async (command) => {
      child.stdin?.write(`${JSON.stringify(command)}\n`)
      return next()
    },
    exited,
    stop: () => { child.kill('SIGKILL') },
  }
}

let passed = 0
async function check(label: string, assertion: () => void | Promise<void>): Promise<void> {
  await assertion()
  passed += 1
  console.log(`  ok - ${label}`)
}

async function wallChecks(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gotry-wall-shedding-wall-'))
  const run = startChild('wall', LIMIT, dir)
  try {
    const start = await run.next()
    assert.equal(start.step, 'start')
    assert.equal(start.reserved, 16, 'the child holds a pool of descriptors to give back')

    const filled = await run.next()
    assert.equal(filled.step, 'filled')
    assert.ok((filled.opened as number) >= 3 && (filled.opened as number) < 400, `the replica was filled to the wall (${String(filled.opened)} tenants)`)
    assert.equal(filled.openCount, filled.opened)

    const open = await run.next()
    assert.equal(open.step, 'open')
    assert.equal(open.freeBefore, 0, 'not one descriptor to spare when the open met the wall')
    const openSheds = open.sheds as Array<Record<string, unknown>>
    assert.equal(openSheds.length, 1, 'the open at the wall shed exactly one tenant')
    assert.equal(openSheds[0]!.key, keyOf(0), 'the tenant that had been idle longest')
    assert.equal(openSheds[0]!.operation, 'open')
    assert.equal(openSheds[0]!.triggerKey, keyOf(900))
    assert.equal(openSheds[0]!.code, 'SQLITE_CANTOPEN', 'the wall is the bare SQLite error the baseline measures')
    assert.equal(openSheds[0]!.reason, 'descriptor_wall')
    assert.equal(openSheds[0]!.unsnapshottedEvents, 0, 'it had written nothing since it was opened')
    assert.ok((openSheds[0]!.idleMs as number) > 0, 'and it had been idle for a while')
    assert.equal(open.opened, true, 'and the open that met the wall then succeeded')
    assert.equal(open.read, 0)
    assert.equal(open.firstOpen, false, 'the shed tenant is gone')
    assert.equal(open.secondOpen, true, 'its neighbour is not')
    assert.equal(open.openCount, filled.opened, 'one shed, one open')
    assert.equal((open.nones as unknown[]).length, 0)

    const renew = await run.next()
    assert.equal(renew.step, 'renew')
    assert.equal(renew.freeBefore, 0)
    const renewSheds = renew.sheds as Array<Record<string, unknown>>
    assert.equal(renewSheds.length, 2, 'the renewal at the wall shed one more')
    assert.equal(renewSheds[1]!.key, keyOf(1), 'the next longest idle, not the tenant whose renewal failed')
    assert.equal(renewSheds[1]!.operation, 'renew')
    assert.equal(renewSheds[1]!.triggerKey, keyOf(900))
    assert.equal(renew.subjectOpen, true, 'the subject kept its lease')
    assert.equal(renew.secondOpen, false)
    assert.equal(renew.thirdOpen, true)

    const flush = await run.next()
    assert.equal(flush.step, 'flush')
    assert.equal(flush.freeBefore, 0)
    const flushSheds = flush.sheds as Array<Record<string, unknown>>
    // A flush needs more headroom than an open or a renewal, and an attempt that fails at the wall can leave a
    // descriptor behind (measured, and the same family §115 reports as "a step at one free descriptor left one
    // behind"), so how many tenants this episode sheds is the kernel's answer, not the suite's. What is pinned is
    // that it sheds only the longest idle, in that order, only for this flush, and that it stops when the flush
    // succeeds.
    const flushEpisode = flushSheds.slice(2)
    assert.ok(flushEpisode.length >= 1 && flushEpisode.length <= 3, `the flush at the wall shed ${String(flushEpisode.length)} more`)
    assert.deepEqual(flushEpisode.map((shed) => shed.key), flushEpisode.map((_, index) => keyOf(2 + index)), 'the next longest idle tenants, in order')
    assert.ok(flushEpisode.every((shed) => shed.operation === 'snapshot' && shed.triggerKey === keyOf(900)), 'every one of them was shed for this flush')
    assert.ok(['SQLITE_CANTOPEN', 'EMFILE'].includes(flushEpisode[0]!.code as string), `and the flush failed in one of its two measured shapes (${String(flushEpisode[0]!.code)})`)
    assert.equal(flush.seq, 1, 'and the image landed')
    assert.equal(flush.thirdOpen, false)

    const busy = await run.next()
    assert.equal(busy.step, 'busy')
    assert.equal((busy.error as Record<string, unknown>).code, 'SQLITE_CANTOPEN', 'with every tenant busy the open is the wall\'s answer')
    assert.equal(busy.sheds, flushSheds.length, 'and nothing was shed for it')
    const busyNones = busy.nones as Array<Record<string, unknown>>
    assert.equal(busyNones.length, 1)
    assert.equal(busyNones[0]!.operation, 'open')
    assert.equal(busyNones[0]!.key, keyOf(901))
    assert.equal(busyNones[0]!.epoch, null, 'an open that never got a lease has no epoch to report')
    assert.equal(busyNones[0]!.openTenants, busy.openBefore)
    assert.equal(busy.openCount, busy.openBefore, 'not one tenant was given up')

    const off = await run.next()
    assert.equal(off.step, 'off')
    assert.equal((off.error as Record<string, unknown>).code, 'SQLITE_CANTOPEN')
    assert.deepEqual(off.consulted, { exhaustion: 0, free: 0 }, 'with the switch off the wall is not even looked for')
    assert.equal(off.sheds, 0)
    assert.equal(off.offHandleOpen, true, 'the tenant it holds keeps serving')
    assert.equal(off.offOpenCount, 1)
    assert.equal(off.wallOpenCount, busy.openBefore, 'and the replica beside it lost nothing')

    const misled = await run.next()
    assert.equal(misled.step, 'misled')
    assert.ok((misled.free as number) >= 3, `descriptors are free again (${String(misled.free)})`)
    assert.equal(misled.sameError, true, 'the very error object the wall threw')
    assert.equal((misled.error as Record<string, unknown>).code, 'SQLITE_CANTOPEN')
    assert.equal(misled.sheds, 0, 'an exhaustion-shaped failure with descriptors to spare sheds nobody')
    assert.equal(misled.idleOpen, true, 'not even the idle tenant beside it')
    assert.equal(misled.openCount, 1)

    const done = await run.next()
    assert.equal(done.step, 'done')
    assert.deepEqual(done.crashes, [], 'the replica process survived all of it')
    assert.equal(await run.exited, 0)
  } finally {
    run.stop()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

async function httpChecks(shedding: boolean): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gotry-wall-shedding-http-'))
  const run = startChild('http', LIMIT, dir, shedding)
  const keepAlive = new Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const ready = await run.next()
    assert.equal(ready.step, 'ready')
    assert.equal(ready.shedding, shedding, 'the child was started with the policy the check means')
    const endpoint = `http://127.0.0.1:${String(ready.port)}/a2a/booking-copilot/turn`
    const headers = {
      'content-type': 'application/json',
      'x-booking-surface-version': BOOKING_SURFACE_SCHEMA_VERSION,
      'x-booking-surface-schema-sha256': BOOKING_SURFACE_SCHEMA_SHA256,
    }
    interface Answer { status: number | null; retryAfter: string | null; body: string; transport: string | null }
    const ask = (index: number, label: string, agent: Agent | false): Promise<Answer> => new Promise((resolve) => {
      const payload = JSON.stringify(userTurn(`wall-shedding-${index}-${label}`, `ctx-${index}`, 'Find hotels'))
      const req = httpRequest(endpoint, {
        method: 'POST',
        agent,
        headers: { ...headers, authorization: `Bearer cred-${index}`, 'content-length': Buffer.byteLength(payload), connection: agent === false ? 'close' : 'keep-alive' },
      }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] ?? null, body: text, transport: null }))
      })
      req.setTimeout(10_000, () => { req.destroy(new Error('no answer within 10 s')) })
      req.on('error', (error: Error) => resolve({ status: null, retryAfter: null, body: '', transport: `${error.name}: ${error.message.slice(0, 120)}` }))
      req.end(payload)
    })

    // Six tenants over HTTP, all served: the replica holds them open.
    for (let index = 0; index < 6; index += 1) {
      const answer = await ask(index, 'open', keepAlive)
      assert.equal(answer.status, 200, `tenant ${String(index)} is served`)
    }
    const squeezed = await run.send({ cmd: 'squeeze' })
    assert.equal(squeezed.step, 'squeeze')
    assert.equal(squeezed.free, 0, 'not one descriptor to spare')

    // A new tenant's turn at the wall.
    const atWall = await ask(6, 'wall', keepAlive)
    const state = await run.send({ cmd: 'state' })
    assert.equal(state.step, 'state')
    const sheds = state.sheds as Array<Record<string, unknown>>
    if (shedding) {
      assert.equal(atWall.status, 200, 'with the policy on, the turn is served: an idle tenant made room for it')
      assert.equal(sheds.length, 1, 'exactly one tenant was shed for it')
      assert.equal(sheds[0]!.key, httpKeyOf(0), 'the tenant that had been idle longest')
      assert.equal(sheds[0]!.operation, 'open')
      assert.equal(sheds[0]!.triggerKey, httpKeyOf(6))
      assert.equal(sheds[0]!.code, 'SQLITE_CANTOPEN')
      assert.ok(Number.isInteger(sheds[0]!.unsnapshottedEvents) && (sheds[0]!.unsnapshottedEvents as number) >= 0, 'what the shed gave up is a count')
      assert.equal(state.openCount, 6, 'one shed, one open')
    } else {
      assert.equal(atWall.status, 500, 'with the policy off, the same turn is answered 500, as run-all §115 pins it')
      assert.deepEqual(JSON.parse(atWall.body), { error: { code: 'tenant_seam_failure' } })
      assert.equal(atWall.retryAfter, null)
      assert.equal(sheds.length, 0, 'and nothing was shed')
      assert.equal(state.openCount, 6)
    }
    assert.equal((state.nones as unknown[]).length, 0)

    // A tenant the replica holds is still served at the wall, on the connection that is already open.
    const held = await ask(1, 'held', keepAlive)
    assert.equal(held.status, 200, 'an established tenant is still answered with no descriptor to spare')

    // With the descriptors back, the turn that was refused is served, and so is the tenant that was shed.
    const givenBack = await run.send({ cmd: 'release', count: 1_000 })
    assert.equal(givenBack.step, 'release')
    const after = await ask(shedding ? 0 : 6, shedding ? 'reopened' : 'refused-again', keepAlive)
    assert.equal(after.status, 200, shedding ? 'the shed tenant comes back on its next turn' : 'the refused tenant is served once descriptors are free')
    const reopened = await run.send({ cmd: 'state' })
    assert.equal(reopened.openCount, 7, 'seven tenants are open again')

    const close = await run.send({ cmd: 'close' })
    assert.equal(close.step, 'close')
    assert.equal(close.serverError, null, 'the listener closes')
    assert.equal(close.unflushed, 0, 'every tenant flushed on close: the wall was over')
    const done = await run.next()
    assert.equal(done.step, 'done')
    assert.deepEqual(done.crashes, [], 'the server process survived all of it')
    assert.equal(await run.exited, 0)
  } finally {
    keepAlive.destroy()
    run.stop()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

let finished = false

async function main(): Promise<void> {
  if (CHILD) {
    if (SCENARIO === 'wall') await childWallScenario()
    else await childHttpScenario()
    return
  }
  // A suite that stops with work still waiting on a promise nothing will settle would end quietly, with a zero
  // exit code and no failure. That is the one way a check can be wrong without saying so, so it is made loud.
  process.on('beforeExit', () => {
    if (finished) return
    console.error('the suite ended before it finished: something is waiting on a promise that will never settle')
    process.exitCode = 7
  })
  try {
    await wallSignalChecks()
    await policyChecks()
    await check('R the wall in a child process under a lowered soft limit, with the real probe: a shed frees an open, then a renewal, then a flush; a wall of busy tenants sheds nothing; the off switch and the measured false positive shed nothing', wallChecks)
    await check('H on, at the HTTP boundary: a new tenant\'s turn at the wall is served by shedding the longest idle, and the shed tenant comes back on its next turn', () => httpChecks(true))
    await check('H off, at the HTTP boundary: the same turn is answered 500 exactly as run-all §115 pins it', () => httpChecks(false))
    console.log(`tenant-router-wall-shedding: ${passed} checks passed`)
    finished = true
  } finally {
    for (const child of children) child.kill('SIGKILL')
    rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

main().catch((error: unknown) => {
  // The failure is being reported, so the guard above has nothing left to say.
  finished = true
  if (CHILD) out({ step: 'child-threw', error: describe(error) })
  else console.error(error)
  process.exitCode = 7
})
