/**
 * The default cap on open tenants, and what a replica does when its descriptors run out (AaaS, #674;
 * docs/ops/aaas-capacity-baseline.md §2.1 and §3).
 *
 * Three things are pinned here.
 *
 *   A  the cap itself: where it comes from (the caller's own number, the process's soft descriptor limit, or
 *      nothing), how the limit is read (at most one child process, never a throw, unknown when it cannot be read),
 *      and that a replica at its cap refuses a new tenant with `ReplicaAtCapacityError` before its lease or any file
 *      exists while the ones it holds keep serving and flush on close
 *   R  what a replica does at the descriptor wall, measured in a child process whose soft limit the suite lowers:
 *      which operation needs how many free descriptors, what a refused open, renewal and flush throw, that a tenant
 *      which cannot renew fences itself and is dropped once its lease has expired, and that `close()` hands nothing
 *      back while `abandon()` hands a tenant's three descriptors back at once
 *
 * Every router here runs with `wallShedding: false`, and that is the point of this suite: these are the mechanism
 * facts of the wall, kept as the control for the active-shedding policy that `tenant-router-wall-shedding-tests.ts`
 * (run-all §116) pins with the policy on. A replica with the policy on sheds the longest idle tenant whose lease
 * has not expired; a replica with it off is exactly what R and H measure.
 *   H  the same at the HTTP boundary of the in-process multi-tenant server: the status and body a new tenant's turn
 *      gets, that an established connection is still answered while a new one gets no status at all, and that the
 *      shedding of the tenants it could not renew gives the descriptors back and makes the replica answer again
 *
 * Everything is offline: local stores, isolated temporary directories, no model call, no network beyond the loopback
 * listener of the HTTP scenario. No limit is taken from the machine this runs on: the cap checks inject theirs, and
 * the child processes are started under a soft limit the suite sets (which needs a hard limit of at least 160).
 *
 * Run: cd ts && npx tsx scripts/tenant-router-open-cap-tests.ts
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from 'node:fs'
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
import { DirDurableStore } from '../src/tenant-state/durable-store.ts'
import { ReplicaAtCapacityError, TenantStateError } from '../src/tenant-state/errors.ts'
import { deriveLedgerTenantId, leaseKeyFor } from '../src/tenant-state/ids.ts'
import { SqliteLeaseStore } from '../src/tenant-state/lease-store.ts'
import {
  DESCRIPTORS_PER_TENANT,
  MIN_DERIVED_OPEN_TENANTS,
  RESERVED_DESCRIPTORS,
  readSoftDescriptorLimit,
  resolveOpenTenantCap,
  type DescriptorLimitProbe,
} from '../src/tenant-state/open-tenant-cap.ts'
import { TenantRouter, type TenantHandle } from '../src/tenant-state/tenant-router.ts'
import { MODEL, PRICE_TABLE, ROOMY, userTurn } from './tenant-seam-test-kit.ts'

const TS_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = fileURLToPath(import.meta.url)
const args = process.argv.slice(2)
const CHILD = args.includes('--child')
const value = (name: string): string | undefined => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
const SCENARIO = value('--scenario') ?? 'limit'
/** The soft descriptor limit a child is started under. The suite sets it; the machine's own limit is never used. */
const LIMIT = Number(value('--limit') ?? 160)
const DIR = value('--dir') ?? mkdtempSync(join(tmpdir(), 'gotry-open-cap-'))
/** Every record of a child is one line with this mark, so that anything else it prints stays diagnostics, not data. */
const MARK = '@@ '
const ORG = 'probe'
const KEY = Buffer.alloc(32, 0x5a)
const ISSUER = 'https://idp.probe.example'

const out = (record: Record<string, unknown>): void => { process.stdout.write(`${MARK}${JSON.stringify(record)}\n`) }

/** What an error is, in words a reader can check: its class, its code, whether the state layer typed it. */
function describe(error: unknown): Record<string, unknown> {
  const typed = error as { constructor?: { name?: string }; name?: unknown; code?: unknown; reason?: unknown; message?: unknown }
  return {
    ctor: typed?.constructor?.name ?? 'unknown',
    name: typeof typed?.name === 'string' ? typed.name : 'unknown',
    code: typeof typed?.code === 'string' ? typed.code : 'none',
    reason: typeof typed?.reason === 'string' ? typed.reason : null,
    message: typeof typed?.message === 'string' ? typed.message.slice(0, 160) : String(error).slice(0, 160),
    typed: error instanceof TenantStateError,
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
 * `squeeze` takes every one that is free, so that `release(n)` then leaves exactly `n`. An operation that left a
 * descriptor behind shows up as a smaller `held`.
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

const tenantIdOf = (index: number): string => deriveLedgerTenantId(KEY, ISSUER, `open-cap-user-${index}`)

// ---- children ------------------------------------------------------------------------------------------

/** The limit as this process reads it, next to what the shell it was started from says. */
function childLimit(): void {
  const shell = execFileSync('/bin/sh', ['-c', 'ulimit -n'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  out({ step: 'limit', shell, read: readSoftDescriptorLimit() })
}

/** A router over the local stores of `DIR`. */
function childRouter(name: string, leases: SqliteLeaseStore, durable: DirDurableStore, counts: Record<string, number>, overrides: Record<string, unknown> = {}): TenantRouter {
  return new TenantRouter({
    stateRoot: join(DIR, 'nodes', name),
    replicaId: name,
    leases,
    durable,
    onEvent: (event) => { counts[event.type] = (counts[event.type] ?? 0) + 1 },
    ...overrides,
  })
}

/** The lease of one tenant, and whether this replica still holds it (`leaseUntilMs` is on the store's wall clock). */
async function leaseState(leases: SqliteLeaseStore, index: number): Promise<{ record: unknown; held: boolean }> {
  const record = await leases.read(leaseKeyFor(ORG, tenantIdOf(index))).catch(() => null)
  return { record: record === null ? null : { owner: record.owner, epoch: record.epoch, leaseUntilMs: record.leaseUntilMs }, held: record !== null && record.leaseUntilMs > Date.now() }
}

/** One attempt to open a tenant, told as it happened: what was thrown, and what it left in the lease store. */
async function tryOpen(router: TenantRouter, leases: SqliteLeaseStore, index: number): Promise<Record<string, unknown>> {
  try {
    await router.openTenant(ORG, tenantIdOf(index))
    return { opened: true }
  } catch (error) {
    const lease = await leaseState(leases, index)
    return { opened: false, error: describe(error), leaseRecord: lease.record, leaseHeldByThisReplica: lease.held }
  }
}

/** What an open tenant can still do, one operation at a time. */
async function probeTenant(handle: TenantHandle, label: string): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = { label, isOpen: handle.isOpen() }
  try { results.read = handle.run((ledger) => (ledger.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n) } catch (error) { results.readError = describe(error) }
  try {
    results.write = handle.run((ledger) => {
      ledger.db.exec('CREATE TABLE IF NOT EXISTS open_cap_probe (id INTEGER PRIMARY KEY)')
      ledger.db.prepare('INSERT INTO open_cap_probe DEFAULT VALUES').run()
      return 'ok'
    })
  } catch (error) { results.writeError = describe(error) }
  try { await handle.renew(); results.renew = 'ok' } catch (error) { results.renewError = describe(error) }
  try { const manifest = await handle.snapshot(); results.snapshot = manifest.seq } catch (error) { results.snapshotError = describe(error) }
  return results
}

/** The router scenario: one replica driven to the descriptor wall, then given exactly as many descriptors as each step needs. */
async function childRouterScenario(): Promise<void> {
  const crashes: string[] = []
  process.on('uncaughtException', (error) => { crashes.push(`uncaught:${describe(error).message}`); out({ step: 'crash', error: describe(error) }) })
  process.on('unhandledRejection', (reason) => { crashes.push(`unhandled:${describe(reason).message}`); out({ step: 'crash', error: describe(reason) }) })

  const leases = new SqliteLeaseStore({ path: join(DIR, 'leases.db') })
  const durable = new DirDurableStore(join(DIR, 'durable'))
  const counts: Record<string, number> = {}
  // A lease far longer than this run and no background renewal, so that nothing but the step itself takes a descriptor
  // while the headroom is being counted.
  const router = childRouter('wall-replica', leases, durable, counts, { ttlMs: 600_000, marginMs: 2_000, autoRenew: false, wallShedding: false })
  // A pool to give back one descriptor at a time, taken before the wall: at the wall itself there is nothing left to hold.
  const reserved = reserve(16)
  out({ step: 'start', free: freeCount(), limit: LIMIT, reserved })

  // ---- the wall as it comes: open tenants until one is refused ----
  const handles: TenantHandle[] = []
  let refusal: Record<string, unknown> | null = null
  for (let index = 0; index < 400; index += 1) {
    try {
      handles.push(await router.openTenant(ORG, tenantIdOf(index)))
    } catch (error) {
      const lease = await leaseState(leases, index)
      refusal = { opened: false, error: describe(error), leaseRecord: lease.record, leaseHeldByThisReplica: lease.held }
      break
    }
  }
  out({ step: 'wall', opened: handles.length, refusal, openCount: router.openCount(), free: freeCount() })
  const probe = handles[0]
  if (probe === undefined) { leases.close(); out({ step: 'done', crashes }); return }

  // ---- no descriptor to spare ----
  squeeze()
  out({ step: 'zero', free: freeCount(), tenant: await probeTenant(probe, 'zero'), fresh: await tryOpen(router, leases, 900) })

  // ---- exactly one: a renewal fits, an open and a flush do not ----
  // The open goes first: a flush that is refused with exactly one descriptor free leaves that descriptor behind
  // (measured, not pinned), and the open would then be answering for a headroom of none.
  squeeze()
  release(1)
  const oneFree = freeCount()
  const oneFresh = await tryOpen(router, leases, 901)
  const oneTenant = await probeTenant(probe, 'one')
  out({ step: 'one', freeBefore: oneFree, freeAfter: freeCount(), tenant: oneTenant, fresh: oneFresh })

  // ---- exactly three: an open and a flush both fit ----
  squeeze()
  release(3)
  const threeFree = freeCount()
  const threeTenant = await probeTenant(probe, 'three')
  const threeFresh = await tryOpen(router, leases, 902)
  out({ step: 'three', freeBefore: threeFree, freeAfter: freeCount(), tenant: threeTenant, fresh: threeFresh })

  // ---- abandoning a tenant gives its descriptors back at once, and a new tenant fits in them ----
  squeeze()
  const victim = handles[handles.length - 1]!
  const freeBeforeAbandon = freeCount()
  let abandonError: unknown = null
  try { await victim.abandon() } catch (error) { abandonError = error }
  out({ step: 'abandon', freeBefore: freeBeforeAbandon, freeAfter: freeCount(), isOpen: victim.isOpen(), openCount: router.openCount(), error: abandonError === null ? null : describe(abandonError), fresh: await tryOpen(router, leases, 903) })

  // ---- the shedding is not monotone: the descriptors a dropped tenant returns let a tenant whose lease is still
  // valid renew through them, so a replica at the wall sheds only the tenants whose lease had already expired ----
  squeeze()
  release(held.length)
  const shedCounts = { short: {} as Record<string, number>, long: {} as Record<string, number> }
  // The control for the policy: with active shedding off, a replica sheds only the tenants whose lease has expired,
  // and the descriptors a drop returns let a tenant whose lease is still valid renew through them.
  const shortLease = childRouter('shed-short', leases, durable, shedCounts.short, { ttlMs: 1_500, marginMs: 1_000, renewEveryMs: 100, wallShedding: false })
  const longLease = childRouter('shed-long', leases, durable, shedCounts.long, { ttlMs: 4_000, marginMs: 1_000, renewEveryMs: 100, wallShedding: false })
  const shortHandle = await shortLease.openTenant(ORG, tenantIdOf(960))
  const longHandle = await longLease.openTenant(ORG, tenantIdOf(961))
  const wallAt = Date.now()
  squeeze()
  // The short lease runs 2.5 s ahead of the long one: by the time its tenant is dropped, the long one's lease is
  // still valid, and its next tick spends one of the three descriptors the drop returned.
  await sleep(3_000)
  const longRecord = await leases.read(leaseKeyFor(ORG, tenantIdOf(961))).catch(() => null)
  out({
    step: 'not-monotone', sinceWallMs: Date.now() - wallAt, free: freeCount(),
    shortOpen: shortHandle.isOpen(), longOpen: longHandle.isOpen(),
    shortLost: shedCounts.short.lost ?? 0, longLost: shedCounts.long.lost ?? 0, longRenewed: shedCounts.long.renewed ?? 0,
    longLeaseUntilMs: longRecord?.leaseUntilMs ?? null, now: Date.now(),
    shortEvents: { ...shedCounts.short }, longEvents: { ...shedCounts.long },
  })
  // Held again, the long lease can no longer be renewed: it expires, and its tenant is dropped like the others.
  squeeze()
  const longBoundAt = (longRecord?.leaseUntilMs ?? Date.now()) + 100 + 2_000
  while (longHandle.isOpen() && Date.now() < longBoundAt) await sleep(50)
  out({ step: 'shed-long', sinceWallMs: Date.now() - wallAt, free: freeCount(), longOpen: longHandle.isOpen(), longLost: shedCounts.long.lost ?? 0, longEvents: { ...shedCounts.long } })
  release(held.length)
  for (const handle of [shortHandle, longHandle]) await handle.abandon().catch(() => undefined)

  // ---- a tenant that cannot renew fences itself; one that renews again serves again; one whose lease is gone is dropped ----
  squeeze()
  release(held.length)
  const fenceCounts: Record<string, number> = {}
  // A lease short enough for the fence to arrive inside a suite's patience, with a margin wide enough that the fence
  // (1000 ms after the last renewal) and the store's own expiry (3000 ms after it) are far apart, and a renewal
  // interval far below both. The mechanism is the product's own; only the numbers are smaller.
  const fenced = childRouter('fence-replica', leases, durable, fenceCounts, { ttlMs: 3_000, marginMs: 2_000, renewEveryMs: 100, wallShedding: false })
  const fencedHandle = await fenced.openTenant(ORG, tenantIdOf(950))
  squeeze()
  await sleep(1_500)
  out({ step: 'fence', free: freeCount(), tenant: await probeTenant(fencedHandle, 'fenced'), events: { ...fenceCounts }, openCount: fenced.openCount() })
  release(6)
  await fencedHandle.renew()
  out({ step: 'resumed', free: freeCount(), tenant: await probeTenant(fencedHandle, 'resumed') })
  // With no descriptor a renewal of a live lease cannot be written, so the tenant stays fenced. Once the store's record
  // has expired, the renewal is refused for good before it needs to write anything, and the router drops the tenant.
  squeeze()
  const freeAtFence = freeCount()
  await sleep(3_600)
  out({ step: 'lost', freeBefore: freeAtFence, freeAfter: freeCount(), isOpen: fencedHandle.isOpen(), openCount: fenced.openCount(), events: { ...fenceCounts } })

  // ---- close at the wall: nothing is flushed and nothing is given back ----
  squeeze()
  const before = freeCount()
  const unflushed = await router.close()
  out({ step: 'close-at-wall', freeBefore: before, freeAfter: freeCount(), unflushed: unflushed.length, opened: handles.length, openCount: router.openCount() })

  // ---- cleanup: descriptors first, then the handles that could not be handed off ----
  release(held.length)
  for (const handle of [...handles, fencedHandle]) await handle.abandon().catch(() => undefined)
  leases.close()
  out({ step: 'done', crashes })
}

/** What one tenant's renewals did, for the diagnostic a failed shed prints. */
interface RenewLedgerEntry {
  ok: number
  failed: number
  lastOkAt: number | null
  /** The headroom measured right after the last successful renewal; `null` while the wall was not being watched. */
  freeAfterLastOk: number | null
  lastFailureAt: number | null
  lastFailureCode: string | null
  /** Renewals that succeeded with no descriptor to spare before or after them: the family of a lingering descriptor. */
  okWhileZero: number
}

/** The HTTP scenario: the in-process multi-tenant server, driven by the parent over real loopback HTTP. */
async function childHttpScenario(): Promise<void> {
  const crashes: string[] = []
  process.on('uncaughtException', (error) => { crashes.push(`uncaught:${describe(error).message}`); out({ step: 'crash', error: describe(error) }) })
  process.on('unhandledRejection', (reason) => { crashes.push(`unhandled:${describe(reason).message}`); out({ step: 'crash', error: describe(reason) }) })

  const org = 'acme'
  const keyring = new StaticOrganizationKeyring({ [org]: Buffer.alloc(32, 0x31) })
  const callerOf = (index: number): AuthenticatedCaller => ({ organization: org, issuer: 'https://idp.acme.example', subject: `user${index}`, scope: 'booking:read' })
  const tenantOf = (index: number): { organization: string; ledgerTenant: string } => {
    const tenant = deriveSeamTenant(callerOf(index), keyring)
    return { organization: tenant.organization, ledgerTenant: tenant.ledgerTenant }
  }
  const leases = new SqliteLeaseStore({ path: join(DIR, 'leases.db') })
  const durable = new DirDurableStore(join(DIR, 'durable'))
  const counts: Record<string, number> = {}
  const HTTP_TTL_MS = 3_000
  const HTTP_MARGIN_MS = 2_000
  const HTTP_RENEW_EVERY_MS = 200
  /** From a `squeeze` with `hold` on, the descriptors a dropped tenant returns are taken again inside that callback. */
  let holdingWall = false
  let retookAtDrops = 0
  const renewLedger = new Map<string, RenewLedgerEntry>()
  const ledgerOf = (key: string): RenewLedgerEntry => {
    const existing = renewLedger.get(key)
    if (existing) return existing
    const entry: RenewLedgerEntry = { ok: 0, failed: 0, lastOkAt: null, freeAfterLastOk: null, lastFailureAt: null, lastFailureCode: null, okWhileZero: 0 }
    renewLedger.set(key, entry)
    return entry
  }
  // A short lease with a wide margin, so that the fence a tenant earns when it cannot renew (1000 ms after its last
  // renewal) and the store's own expiry (3000 ms after it) are far apart, and both arrive inside a suite's patience.
  const router = new TenantRouter({
    stateRoot: join(DIR, 'nodes', 'http-replica'), replicaId: 'http-replica', leases, durable,
    ttlMs: HTTP_TTL_MS, marginMs: HTTP_MARGIN_MS, renewEveryMs: HTTP_RENEW_EVERY_MS, wallShedding: false,
    onEvent: (event) => {
      counts[event.type] = (counts[event.type] ?? 0) + 1
      if (event.type === 'renewed' || event.type === 'renew_failed') {
        const entry = ledgerOf(event.key)
        if (event.type === 'renewed') {
          entry.ok += 1
          entry.lastOkAt = Date.now()
          if (holdingWall) {
            const freeAfter = freeCount()
            entry.freeAfterLastOk = freeAfter
            if (freeAfter === 0) entry.okWhileZero += 1
          }
        } else {
          entry.failed += 1
          entry.lastFailureAt = Date.now()
          entry.lastFailureCode = event.code
        }
      }
      if (event.type === 'lost' && holdingWall) {
        // The drop has just given this tenant's descriptors back. Taking them again here, synchronously, keeps the
        // wall: no renewal tick can run between the drop and the end of this callback.
        retookAtDrops += squeeze()
      }
    },
  })
  const quotas = new TenantQuotas({ policy: ROOMY, priceTable: PRICE_TABLE, model: MODEL })
  const authenticator: CallerAuthenticator = {
    authenticate(request) {
      const match = /^Bearer cred-(\d+)$/.exec(String(request.headers.authorization ?? ''))
      return match ? callerOf(Number(match[1])) : null
    },
  }
  const factory: BookingPlannerSessionFactory = () => ({
    async next() { return [{ kind: 'terminal', terminal: { status: 'completed', summary: 'open cap probe', factRefs: [] } }] },
    async close() { /* nothing to close */ },
  })
  const tenancy = new BookingTenancy({ authenticator, keyring, router, quotas, planners: sharedPlannerProvider(factory) })
  const reserved = reserve(8)
  const server = await startBookingCopilotServer({ tenancy, ingressMode: 'bff-bound-turn-only', host: '127.0.0.1', port: 0 })
  // The parent keeps one connection open across the wait for a fence; a listener that closed it for being idle would
  // turn "the replica cannot accept a connection" into a different fact than the one being measured.
  server.server.keepAliveTimeout = 120_000
  out({ step: 'ready', port: server.port, free: freeCount(), limit: LIMIT, reserved, lease: { ttlMs: HTTP_TTL_MS, marginMs: HTTP_MARGIN_MS, renewEveryMs: HTTP_RENEW_EVERY_MS } })

  const openHandles = (): TenantHandle[] => {
    const found: TenantHandle[] = []
    for (let index = 0; index < 400; index += 1) {
      const tenant = tenantOf(index)
      const handle = router.handleOf(tenant.organization, tenant.ledgerTenant)
      if (handle) found.push(handle)
    }
    return found
  }

  const lines = createInterface({ input: process.stdin })
  for await (const line of lines) {
    if (line.trim() === '') continue
    const command = JSON.parse(line) as { cmd: string; count?: number; hold?: boolean }
    if (command.cmd === 'state') {
      const open: Array<{ key: string; handle: TenantHandle }> = []
      for (let index = 0; index < 400; index += 1) {
        const tenant = tenantOf(index)
        const handle = router.handleOf(tenant.organization, tenant.ledgerTenant)
        if (handle) open.push({ key: leaseKeyFor(tenant.organization, tenant.ledgerTenant), handle })
      }
      const now = Date.now()
      const tenants = await Promise.all(open.map(async ({ key, handle }) => {
        const record = await leases.read(key).catch(() => null)
        return {
          key,
          epoch: handle.epoch,
          isOpen: handle.isOpen(),
          leaseUntilMs: record?.leaseUntilMs ?? null,
          expired: record === null ? null : record.leaseUntilMs <= now,
          ledger: renewLedger.get(key) ?? null,
        }
      }))
      out({
        step: 'state', openCount: router.openCount(), free: freeCount(), held: held.length, now,
        maxLeaseUntilMs: tenants.reduce((most, tenant) => Math.max(most, tenant.leaseUntilMs ?? 0), 0),
        tenants, retookAtDrops, holdingWall, events: { ...counts }, crashes,
      })
    } else if (command.cmd === 'squeeze') {
      if (command.hold === true) holdingWall = true
      out({ step: 'squeeze', taken: squeeze(), free: freeCount(), holdingWall })
    } else if (command.cmd === 'release') {
      out({ step: 'release', given: release(command.count ?? 1), free: freeCount() })
    } else if (command.cmd === 'abandon') {
      const victims = openHandles().slice(-(command.count ?? 1))
      const results: unknown[] = []
      for (const handle of victims) {
        try { await handle.abandon(); results.push('ok') } catch (error) { results.push(describe(error)) }
      }
      out({ step: 'abandon', results, openCount: router.openCount(), free: freeCount() })
    } else if (command.cmd === 'close') {
      server.server.closeAllConnections()
      let serverError: unknown = null
      await server.close().catch((error: unknown) => { serverError = error })
      const unflushed = await router.close().catch((error: unknown) => [`router.close threw: ${describe(error).message}`])
      out({ step: 'close', serverError: serverError === null ? null : describe(serverError), unflushed: unflushed.length, openCount: router.openCount(), free: freeCount(), events: { ...counts }, crashes })
      release(held.length)
      for (const handle of openHandles()) await handle.abandon().catch(() => undefined)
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

function startChild(scenario: string, limit: number, dir: string): ChildRun {
  const child = spawn('/bin/bash', ['-c', `ulimit -n ${limit} && exec node --import tsx ${JSON.stringify(SCRIPT)} --child --scenario ${scenario} --dir ${JSON.stringify(dir)} --limit ${limit}`], {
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

interface LocalFleet {
  readonly dir: string
  readonly leases: SqliteLeaseStore
  readonly router: TenantRouter
  /** The one structured line the router wrote at construction. */
  readonly line: Record<string, unknown>
}

/** A router over fresh local stores, built while its construction line is captured. */
function localFleet(name: string, overrides: Record<string, unknown> = {}): LocalFleet {
  const dir = mkdtempSync(join(tmpdir(), 'gotry-open-cap-local-'))
  const leases = new SqliteLeaseStore({ path: join(dir, 'leases.db') })
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => { lines.push(String(chunk)); return true }) as typeof process.stderr.write
  let router: TenantRouter
  try {
    router = new TenantRouter({
      stateRoot: join(dir, 'nodes', name), replicaId: name, leases, durable: new DirDurableStore(join(dir, 'durable')),
      ttlMs: 60_000, marginMs: 2_000, autoRenew: false, ...overrides,
    })
  } finally {
    process.stderr.write = original
  }
  const written = lines.filter((line) => line.includes('tenant_router_open_cap'))
  assert.equal(written.length, 1, `one construction line, got ${written.length}: ${lines.join(' | ').slice(0, 300)}`)
  assert.ok(written[0]!.endsWith('\n'), 'the line ends with a newline')
  return { dir, leases, router, line: JSON.parse(written[0]!) as Record<string, unknown> }
}

function dropFleet(fleet: LocalFleet): void {
  fleet.leases.close()
  rmSync(fleet.dir, { recursive: true, force: true })
}

async function capChecks(): Promise<void> {
  console.log('A  the default cap')

  await check('A1 a caller\'s own maxOpenTenants always wins, and nothing is read for it', () => {
    let reads = 0
    const probe: DescriptorLimitProbe = { readFile: () => { reads += 1; throw new Error('must not be read') }, exec: () => { reads += 1; throw new Error('must not be run') } }
    for (const soft of [1_024, null, undefined]) {
      const cap = resolveOpenTenantCap({ maxOpenTenants: 7, ...(soft === undefined ? { probe } : { descriptorSoftLimit: soft }) })
      assert.deepEqual(cap, { limit: 7, source: 'explicit', softDescriptorLimit: null })
    }
    assert.equal(reads, 0, 'an explicit cap reads no limit')
  })

  await check('A2 with no cap of its own a replica derives floor((soft limit - 256) / 3)', () => {
    for (const [soft, limit] of [[1_024, 256], [1_048_576, 349_440], [331, 25], [304, 16]] as const) {
      assert.deepEqual(resolveOpenTenantCap({ descriptorSoftLimit: soft }), { limit, source: 'derived', softDescriptorLimit: soft })
    }
    assert.equal(DESCRIPTORS_PER_TENANT, 3)
    assert.equal(RESERVED_DESCRIPTORS, 256)
    assert.equal(MIN_DERIVED_OPEN_TENANTS, 16)
    assert.equal(Math.floor((1_024 - RESERVED_DESCRIPTORS) / DESCRIPTORS_PER_TENANT), 256)
  })

  await check('A3 a limit too small for the formula leaves the replica uncapped, as before', () => {
    for (const soft of [303, 256, 255, 1]) {
      assert.deepEqual(resolveOpenTenantCap({ descriptorSoftLimit: soft }), { limit: null, source: 'below_floor', softDescriptorLimit: soft })
    }
  })

  await check('A4 an unknown limit leaves the replica uncapped, and no input makes the resolver throw', () => {
    assert.deepEqual(resolveOpenTenantCap({ descriptorSoftLimit: null }), { limit: null, source: 'limit_unreadable', softDescriptorLimit: null })
    for (const soft of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(resolveOpenTenantCap({ descriptorSoftLimit: soft }), { limit: null, source: 'limit_unreadable', softDescriptorLimit: null })
    }
    const failing: DescriptorLimitProbe = { readFile: () => { throw new Error('no table') }, exec: () => { throw new Error('no shell') } }
    assert.deepEqual(resolveOpenTenantCap({ probe: failing }), { limit: null, source: 'limit_unreadable', softDescriptorLimit: null })
  })

  await check('A5 the kernel\'s own table is read without starting a child process', () => {
    let children = 0
    const probe: DescriptorLimitProbe = {
      readFile: (path) => { assert.equal(path, '/proc/self/limits'); return 'Max open files            1024                 1048576\nMax processes             63535                63535\n' },
      exec: () => { children += 1; throw new Error('must not be run') },
    }
    assert.equal(readSoftDescriptorLimit(probe), 1_024, 'the soft limit is the first of the two numbers')
    assert.equal(children, 0)
    const unlimited: DescriptorLimitProbe = {
      readFile: () => 'Max open files            unlimited            unlimited\n',
      exec: () => { children += 1; throw new Error('must not be run') },
    }
    assert.equal(readSoftDescriptorLimit(unlimited), null, 'an unlimited soft limit is no limit to derive from')
    assert.equal(children, 0)
  })

  await check('A6 where the kernel table cannot be read, exactly one shell is asked, and a failed read is unknown', () => {
    let children = 0
    const asked: string[][] = []
    const shell = (answer: string): DescriptorLimitProbe => ({
      readFile: () => { throw new Error('ENOENT') },
      exec: (command, argv) => { children += 1; asked.push([command, ...argv]); return answer },
    })
    assert.equal(readSoftDescriptorLimit(shell('4096\n')), 4_096)
    assert.deepEqual(asked, [['/bin/sh', '-c', 'ulimit -n']])
    assert.equal(readSoftDescriptorLimit(shell('unlimited\n')), null)
    assert.equal(readSoftDescriptorLimit(shell('not a number\n')), null)
    assert.equal(readSoftDescriptorLimit(shell('0\n')), null)
    assert.equal(children, 4, 'one shell per read, never a second')
    const failing: DescriptorLimitProbe = { readFile: () => { throw new Error('ENOENT') }, exec: () => { children += 1; throw new Error('EAGAIN') } }
    assert.equal(readSoftDescriptorLimit(failing), null)
    assert.equal(children, 5)
    const noLine: DescriptorLimitProbe = { readFile: () => 'Max processes             63535                63535\n', exec: () => { children += 1; return '512\n' } }
    assert.equal(readSoftDescriptorLimit(noLine), 512, 'a table without the line falls back to the one shell')
    assert.equal(children, 6)
  })

  await check('A7 the real reader answers with the limit the suite set, not with the machine\'s own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gotry-open-cap-limit-'))
    try {
      const run = startChild('limit', 96, dir)
      const record = await run.next()
      assert.equal(await run.exited, 0)
      assert.equal(record.shell, '96', 'the shell the child was started from reports the lowered limit')
      assert.equal(record.read, 96)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('A8 a derived cap refuses the next tenant before its lease or any file exists, and the ones held keep serving', async () => {
    const soft = RESERVED_DESCRIPTORS + DESCRIPTORS_PER_TENANT * 20
    const fleet = localFleet('derived', { descriptorSoftLimit: soft })
    assert.deepEqual(fleet.line, { event: 'tenant_router_open_cap', replicaId: 'derived', maxOpenTenants: 20, source: 'derived', softDescriptorLimit: soft })
    const handles: TenantHandle[] = []
    for (let index = 0; index < 20; index += 1) handles.push(await fleet.router.openTenant(ORG, tenantIdOf(index)))
    const refused = await fleet.router.openTenant(ORG, tenantIdOf(20)).then(() => null, (error: unknown) => error)
    assert.ok(refused instanceof ReplicaAtCapacityError, `a typed refusal, got ${JSON.stringify(describe(refused))}`)
    assert.equal(refused.limit, 20)
    assert.equal(existsSync(fleet.router.tenantRootOf(ORG, tenantIdOf(20))), false, 'no directory for the refused tenant')
    assert.ok(!fleet.leases.history().some((entry) => entry.key.endsWith(tenantIdOf(20))), 'no lease was taken for it')
    // The ones this replica holds are untouched: a read, a write and a renewal, and the same handle for a second ask.
    const served = handles[0]!
    assert.equal(served.run((ledger) => (ledger.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n), 0)
    assert.equal(served.run((ledger) => { ledger.db.exec('CREATE TABLE IF NOT EXISTS open_cap_probe (id INTEGER PRIMARY KEY)'); ledger.db.prepare('INSERT INTO open_cap_probe DEFAULT VALUES').run(); return 'ok' }), 'ok')
    await served.renew()
    assert.strictEqual(await fleet.router.openTenant(ORG, tenantIdOf(0)), served)
    assert.equal(fleet.router.openCount(), 20)
    assert.deepEqual(await fleet.router.close(), [], 'every tenant flushed on close')
    dropFleet(fleet)
  })

  await check('A9 an unknown limit and an explicit cap both reach the router the way the resolver says', async () => {
    const unknown = localFleet('unknown', { descriptorSoftLimit: null })
    assert.deepEqual(unknown.line, { event: 'tenant_router_open_cap', replicaId: 'unknown', maxOpenTenants: null, source: 'limit_unreadable', softDescriptorLimit: null })
    for (let index = 0; index < 25; index += 1) await unknown.router.openTenant(ORG, tenantIdOf(index))
    assert.equal(unknown.router.openCount(), 25, 'more tenants than the floor of a derived cap, with nothing bounding them')
    assert.deepEqual(await unknown.router.close(), [])
    dropFleet(unknown)

    const explicit = localFleet('explicit', { maxOpenTenants: 2, descriptorSoftLimit: 1_048_576 })
    assert.deepEqual(explicit.line, { event: 'tenant_router_open_cap', replicaId: 'explicit', maxOpenTenants: 2, source: 'explicit', softDescriptorLimit: null })
    await explicit.router.openTenant(ORG, tenantIdOf(0))
    await explicit.router.openTenant(ORG, tenantIdOf(1))
    const refused = await explicit.router.openTenant(ORG, tenantIdOf(2)).then(() => null, (error: unknown) => error)
    assert.ok(refused instanceof ReplicaAtCapacityError)
    assert.equal(refused.limit, 2, 'the caller\'s number, not the one the limit would have given')
    assert.deepEqual(await explicit.router.close(), [])
    dropFleet(explicit)

    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => new TenantRouter({ stateRoot: join(DIR, 'bad'), replicaId: 'x', leases: {} as never, durable: {} as never, descriptorSoftLimit: bad }), RangeError, String(bad))
    }
  })
}

async function wallChecks(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gotry-open-cap-wall-'))
  const run = startChild('router', LIMIT, dir)
  try {
    const start = await run.next()
    assert.equal(start.step, 'start')
    assert.equal(start.reserved, 16, 'the child holds a pool of descriptors to give back one at a time')

    const wall = await run.next()
    assert.equal(wall.step, 'wall')
    const refusal = wall.refusal as Record<string, unknown>
    const refusalError = refusal.error as Record<string, unknown>
    assert.ok((wall.opened as number) >= 1 && (wall.opened as number) < 400, `tenants were opened until one was refused (opened ${String(wall.opened)})`)
    assert.equal(refusalError.ctor, 'SqliteError', 'the wall is a bare SQLite error, not a typed refusal')
    assert.equal(refusalError.code, 'SQLITE_CANTOPEN')
    assert.equal(refusalError.typed, false, 'the state layer does not type it')
    assert.equal(refusal.leaseHeldByThisReplica, false, 'the refused tenant is not left leased to this replica')

    const zero = await run.next()
    assert.equal(zero.step, 'zero')
    assert.equal(zero.free, 0, 'not one descriptor to spare')
    const zeroTenant = zero.tenant as Record<string, unknown>
    assert.equal(zeroTenant.isOpen, true)
    assert.equal(zeroTenant.read, 0, 'an open tenant still reads: its descriptors are already held')
    assert.equal(zeroTenant.write, 'ok', 'and still writes')
    assert.equal((zeroTenant.renewError as Record<string, unknown>).code, 'SQLITE_CANTOPEN', 'a renewal needs one descriptor for the lease store\'s journal')
    assert.equal((zeroTenant.renewError as Record<string, unknown>).typed, false)
    assert.equal((zeroTenant.snapshotError as Record<string, unknown>).typed, false, 'a flush fails with something the state layer does not type')
    const zeroFresh = zero.fresh as Record<string, unknown>
    assert.equal(zeroFresh.opened, false)
    assert.equal((zeroFresh.error as Record<string, unknown>).code, 'SQLITE_CANTOPEN')
    assert.equal(zeroFresh.leaseRecord, null, 'with nothing free the refusal comes at the lease itself: no record, no file')

    const one = await run.next()
    assert.equal(one.step, 'one')
    assert.equal(one.freeBefore, 1)
    const oneTenant = one.tenant as Record<string, unknown>
    assert.equal(oneTenant.read, 0)
    assert.equal(oneTenant.write, 'ok')
    assert.equal(oneTenant.renew, 'ok', 'one descriptor is enough to renew')
    assert.ok(oneTenant.snapshotError !== undefined, 'and not enough to flush')
    assert.equal((oneTenant.snapshotError as Record<string, unknown>).typed, false)
    const oneFresh = one.fresh as Record<string, unknown>
    assert.equal(oneFresh.opened, false)
    assert.equal((oneFresh.error as Record<string, unknown>).code, 'SQLITE_CANTOPEN')
    assert.notEqual(oneFresh.leaseRecord, null, 'with one free the lease was taken before the open failed')
    assert.equal(oneFresh.leaseHeldByThisReplica, false, 'and handed back')
    console.log(`     (measured, not pinned: a step at one free descriptor left ${String(one.freeBefore - (one.freeAfter as number))} behind)`)

    const three = await run.next()
    assert.equal(three.step, 'three')
    assert.equal(three.freeBefore, 3)
    const threeTenant = three.tenant as Record<string, unknown>
    assert.equal(threeTenant.renew, 'ok')
    assert.ok(typeof threeTenant.snapshot === 'number', 'three descriptors are enough to flush')
    assert.equal((three.fresh as Record<string, unknown>).opened, true, 'and to open a tenant')

    const abandon = await run.next()
    assert.equal(abandon.step, 'abandon')
    assert.equal(abandon.freeBefore, 0)
    assert.equal(abandon.error, null, 'an abandon needs no descriptor of its own beyond the ones the ledger gives back')
    assert.equal(abandon.freeAfter, 3, 'and gives the tenant\'s three descriptors back at once')
    assert.equal(abandon.isOpen, false)
    assert.equal((abandon.fresh as Record<string, unknown>).opened, true, 'which is what a new tenant needs')

    const notMonotone = await run.next()
    assert.equal(notMonotone.step, 'not-monotone')
    assert.equal(notMonotone.shortOpen, false, 'the tenant whose lease expired at the wall was dropped')
    assert.equal(notMonotone.shortLost, 1)
    assert.equal(notMonotone.longOpen, true, 'the tenant whose lease was still valid renewed through the descriptors the drop returned, and stayed open')
    assert.ok((notMonotone.longRenewed as number) >= 1, `it renewed after the wall ${String(notMonotone.longRenewed)} times`)
    assert.ok((notMonotone.longLeaseUntilMs as number) > (notMonotone.now as number), 'and its store lease reaches past the wall')

    const shedLong = await run.next()
    assert.equal(shedLong.step, 'shed-long')
    assert.equal(shedLong.longOpen, false, 'with the wall held again it expires and is dropped like the others')
    assert.equal(shedLong.longLost, 1)

    const fence = await run.next()
    assert.equal(fence.step, 'fence')
    const fenced = fence.tenant as Record<string, unknown>
    assert.equal(fenced.isOpen, true, 'the router still counts it')
    assert.equal(fence.openCount, 1)
    assert.equal((fenced.readError as Record<string, unknown>).ctor, 'FencedError', 'but it no longer serves: its lease expired locally')
    assert.equal((fenced.readError as Record<string, unknown>).reason, 'lease_expired_locally')
    assert.equal((fenced.readError as Record<string, unknown>).typed, true)
    assert.equal((fenced.writeError as Record<string, unknown>).reason, 'lease_expired_locally')
    assert.ok(((fence.events as Record<string, number>).renew_failed ?? 0) > 0, 'its renewals failed while there was no descriptor')

    const resumed = await run.next()
    assert.equal(resumed.step, 'resumed')
    const resumedTenant = resumed.tenant as Record<string, unknown>
    assert.equal(resumedTenant.renew, 'ok')
    assert.equal(resumedTenant.read, 0, 'a renewal that succeeds resumes the tenant')
    assert.equal(resumedTenant.write, 'ok')

    const lost = await run.next()
    assert.equal(lost.step, 'lost')
    assert.equal(lost.freeBefore, 0, 'the tenant was dropped with no descriptor to spare')
    assert.equal(lost.isOpen, false, 'a tenant whose lease the store has expired is dropped, however long it could not renew')
    assert.equal(lost.openCount, 0)
    assert.equal((lost.events as Record<string, number>).lost, 1)
    assert.ok((lost.freeAfter as number) >= 3, `and its descriptors come back (${String(lost.freeAfter)} free)`)

    const closed = await run.next()
    assert.equal(closed.step, 'close-at-wall')
    assert.equal(closed.unflushed, closed.openCount, 'close() at the wall flushes nothing')
    assert.ok((closed.openCount as number) >= (closed.opened as number), 'every tenant it ever opened is still counted as open')
    assert.equal(closed.freeAfter, 0, 'not one descriptor was freed by it')

    const done = await run.next()
    assert.equal(done.step, 'done')
    assert.deepEqual(done.crashes, [], 'the replica process survived all of it')
    assert.equal(await run.exited, 0)
  } finally {
    run.stop()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

async function httpChecks(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gotry-open-cap-http-'))
  const run = startChild('http', LIMIT, dir)
  const keepAlive = new Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const ready = await run.next()
    assert.equal(ready.step, 'ready')
    const endpoint = `http://127.0.0.1:${String(ready.port)}/a2a/booking-copilot/turn`
    const headers = {
      'content-type': 'application/json',
      'x-booking-surface-version': BOOKING_SURFACE_SCHEMA_VERSION,
      'x-booking-surface-schema-sha256': BOOKING_SURFACE_SCHEMA_SHA256,
    }
    interface Answer { status: number | null; retryAfter: string | null; body: string; transport: string | null }
    const ask = (index: number, label: string, agent: Agent | false): Promise<Answer> => new Promise((resolve) => {
      const payload = JSON.stringify(userTurn(`open-cap-${index}-${label}`, `ctx-${index}`, 'Find hotels'))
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

    // Open tenants through the boundary until a turn is no longer answered with a stream.
    let firstRefused = -1
    let refusedAnswer: Answer | null = null
    for (let index = 0; index < 200; index += 1) {
      const answer = await ask(index, 'open', keepAlive)
      if (answer.status !== 200) { firstRefused = index; refusedAnswer = answer; break }
    }
    assert.ok(firstRefused > 0 && refusedAnswer !== null, `tenants were opened over HTTP until one was refused (first refusal at ${firstRefused})`)
    assert.equal(refusedAnswer.status, 500, 'a new tenant at the wall is a 500, not the typed 503 of a capped replica')
    assert.deepEqual(JSON.parse(refusedAnswer.body), { error: { code: 'tenant_seam_failure' } })
    assert.equal(refusedAnswer.retryAfter, null)

    const open = await ask(0, 'already-open', keepAlive)
    assert.equal(open.status, 200, 'a tenant this replica holds is still served')
    const fresh = await ask(900, 'new', keepAlive)
    assert.equal(fresh.status, 500)
    assert.deepEqual(JSON.parse(fresh.body), { error: { code: 'tenant_seam_failure' } })

    // Window A: not one descriptor to spare, before any lease has had time to expire.
    const squeezed = await run.send({ cmd: 'squeeze' })
    assert.equal(squeezed.step, 'squeeze')
    assert.equal(squeezed.free, 0)

    const zeroOpen = await ask(0, 'zero-already-open', keepAlive)
    assert.equal(zeroOpen.status, 200, 'an established connection is still answered with no descriptor to spare')
    const zeroFresh = await ask(901, 'zero-new', keepAlive)
    assert.equal(zeroFresh.status, 500)
    const zeroNewConnection = await ask(0, 'zero-fresh-connection', false)
    assert.equal(zeroNewConnection.status, null, 'a new connection gets no status at all')
    assert.ok(zeroNewConnection.transport !== null, `the connection failed: ${String(zeroNewConnection.transport)}`)

    // Give the descriptors back, so that the renewals recover, and take them away again for longer than a fence takes.
    // From here on the child holds the wall: a tenant it drops returns its descriptors, and those are taken again
    // inside the callback that reports the drop, so no renewal tick can spend them (see `not-monotone` in R for what
    // happens when they can).
    const givenBack = await run.send({ cmd: 'release', count: 1_000 })
    assert.equal(givenBack.step, 'release')
    const squeezedAgain = await run.send({ cmd: 'squeeze', hold: true })
    assert.equal(squeezedAgain.free, 0)
    await sleep(1_700)
    const fenced = await ask(0, 'fenced', keepAlive)
    assert.equal(fenced.status, 503, 'an open tenant whose lease expired locally is a typed 503')
    assert.deepEqual(JSON.parse(fenced.body), { error: { code: 'tenant_unavailable' } })
    assert.equal(fenced.retryAfter, '1')
    // Anything a finished response gave back goes before the shedding starts, so that the wait below measures the
    // store's own expiry and nothing else.
    await run.send({ cmd: 'squeeze', hold: true })

    // Kept at the wall past the store's own expiry, every tenant whose lease expires is dropped and its descriptors
    // come back: the renewal of an expired lease is refused before it has to write anything. The wait is derived from
    // that mechanism — the last store expiry among the tenants still open, plus one renewal tick, plus explicit slack
    // for one poll and runner jitter — and a failure says which tenants are still open, with what lease, and what
    // their last renewal did.
    const renewEveryMs = Number((ready.lease as Record<string, number>).renewEveryMs)
    const SHED_SLACK_MS = 2_000
    const SHED_HARD_CAP_MS = 45_000
    const shedStart = Date.now()
    let shed: Record<string, unknown> | null = null
    for (;;) {
      shed = await run.send({ cmd: 'state' })
      if ((shed.openCount as number) === 0) break
      const maxLeaseUntilMs = Number(shed.maxLeaseUntilMs) || Date.now()
      const boundAt = maxLeaseUntilMs + renewEveryMs + SHED_SLACK_MS
      if (Date.now() > boundAt || Date.now() > shedStart + SHED_HARD_CAP_MS) {
        assert.fail([
          `the replica did not shed every tenant at the wall: ${String(shed.openCount)} still open ${Math.round(Date.now() - shedStart)} ms after the wall`,
          `past the mechanism bound (last store expiry ${String(maxLeaseUntilMs)} + one renewal tick ${String(renewEveryMs)} ms + slack ${String(SHED_SLACK_MS)} ms)`,
          `still open: ${JSON.stringify(shed.tenants)}`,
          `events: ${JSON.stringify(shed.events)}; free ${String(shed.free)}; held ${String(shed.held)}; descriptors taken back at drops ${String(shed.retookAtDrops)}; holding the wall: ${String(shed.holdingWall)}`,
        ].join(' | '))
      }
      await sleep(200)
    }
    assert.equal((shed.events as Record<string, number>).lost, firstRefused, 'one lost event per tenant it had opened')
    const returned = await run.send({ cmd: 'release', count: 1_000 })
    assert.equal(returned.step, 'release')
    const afterShed = await run.send({ cmd: 'state' })
    assert.ok((afterShed.free as number) >= 3 * firstRefused, `their descriptors came back (${String(afterShed.free)} free)`)

    const healed = await ask(902, 'after-shedding', keepAlive)
    assert.equal(healed.status, 200, 'with its descriptors back the replica answers a new tenant again')
    assert.equal((await ask(0, 'reopened', keepAlive)).status, 200, 'and a tenant it had shed')
    for (let index = 903; index <= 906; index += 1) assert.equal((await ask(index, 'refill', keepAlive)).status, 200)

    const squeezedForClose = await run.send({ cmd: 'squeeze' })
    assert.equal(squeezedForClose.free, 0)
    const close = await run.send({ cmd: 'close' })
    assert.equal(close.step, 'close')
    assert.equal(close.serverError, null, 'the listener closes')
    assert.ok((close.unflushed as number) > 0 && close.unflushed === close.openCount, `nothing was flushed at the wall (${String(close.unflushed)} of ${String(close.openCount)})`)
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

async function main(): Promise<void> {
  if (CHILD) {
    if (SCENARIO === 'limit') childLimit()
    else if (SCENARIO === 'router') await childRouterScenario()
    else await childHttpScenario()
    return
  }
  try {
    await capChecks()
    await check('R a replica at the descriptor wall, in a child process under a lowered soft limit: what each operation needs, what a refusal throws, that a tenant which cannot renew fences itself and is then dropped, and that close() hands nothing back', wallChecks)
    await check('H the same at the HTTP boundary of the in-process multi-tenant server: 500 for a new tenant, 200 for one it holds, no status for a new connection, a typed 503 for a tenant whose lease expired locally, and the shedding that gives the descriptors back', httpChecks)
    console.log(`tenant-router-open-cap: ${passed} checks passed`)
  } finally {
    for (const child of children) child.kill('SIGKILL')
    rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

main().catch((error: unknown) => {
  if (CHILD) out({ step: 'child-threw', error: describe(error) })
  else console.error(error)
  process.exitCode = 7
})
