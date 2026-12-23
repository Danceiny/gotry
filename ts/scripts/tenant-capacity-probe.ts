/**
 * Capacity probe of the AaaS tier (docs/rfc/aaas-rfc.md §3.4 switch trigger 4; docs/ops/aaas-capacity-baseline.md).
 *
 * The RFC's fallback to a different storage design compares "tenants per node times the cost of a file" with the
 * replica budget. This probe measures, on the machine it runs on and with the real code, the three things that decide
 * how many tenants a replica can hold and how many turns it can run:
 *
 *   density  what N open tenants cost in resident memory, file descriptors and time to open, and whether closing them
 *            gives the handles back
 *   restore  how long it takes a new owner to take a tenant over from the durable copy, as the ledger grows
 *   planner  what one booted planner process tree costs idle, and how long it takes to boot (no model call is made)
 *
 * It is a measurement, not a verdict. Two forms:
 *
 *   - the local form: the SQLite lease store and a local directory as the durable store. It needs nothing but Node.
 *   - `--real`: the MySQL lease binding and the S3-compatible durable binding, against a temporary topology this probe
 *     starts and removes again (ts/scripts/tenant-capacity-topology.ts: a `mysql:8.4` container whose schema the
 *     privileged role owns, and `moto` on this host). What that topology is not is written into the evidence boundary
 *     of the document; a node that matters has to be probed itself.
 *
 *   cd ts && npx tsx --expose-gc scripts/tenant-capacity-probe.ts [--smoke] [--real] [--json <file>] [--only density|restore|planner]
 *        [--tenants 1,10,100] [--sizes-mb 1,10] [--repeats 3] [--trees 1,4] [--warmup off|once|always|both|all] [--no-planner]
 *        [--max-open-tenants N] [--cap-probe N] [--ttl-ms N] [--pool-size N] [--durable-timeout-ms N] [--memory-floor-mib N]
 *
 * `--smoke` is the regression form: small numbers, the local stores, and it asserts correctness only (everything opened,
 * handles returned, a restored ledger holds what was written), never a speed. It never starts a container or a server.
 *
 * A planner step that does not fit the memory this host can still hand out is skipped and says so: a swapped-out tree
 * reports a resident size that is not its size, so the number would be wrong and the host would pay for it.
 */

import assert from 'node:assert/strict'
import { cpus, platform, arch, totalmem, freemem, tmpdir } from 'node:os'
import { mkdtempSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

import { createRealRunPort, resetReplicaWarmupAttempt } from '../src/booking-surface/dsh-planner.ts'
import { DirDurableStore, type DurableStore } from '../src/tenant-state/durable-store.ts'
import { deriveLedgerTenantId, leaseKeyFor } from '../src/tenant-state/ids.ts'
import { SqliteLeaseStore, type LeaseStore } from '../src/tenant-state/lease-store.ts'
import { TenantRouter, type TenantRouterOptions } from '../src/tenant-state/tenant-router.ts'
import { parsePsTable, PS_ARGS, treeOf } from '../src/tenant-seam/process-governor.ts'
import type { RealTopology } from './tenant-capacity-topology.ts'

const args = process.argv.slice(2)
const flag = (name: string): boolean => args.includes(name)
const value = (name: string): string | undefined => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
const list = (name: string, fallback: number[]): number[] => {
  const raw = value(name)
  if (raw === undefined) return fallback
  const parsed = raw.split(',').map(Number)
  if (parsed.some((n) => !Number.isFinite(n) || n <= 0)) throw new Error(`${name} takes a comma-separated list of positive numbers`)
  return parsed
}
const integer = (name: string, fallback: number): number => {
  const raw = value(name)
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} takes a non-negative integer`)
  return parsed
}

const ONLY = value('--only')
if (ONLY !== undefined && !['density', 'restore', 'planner'].includes(ONLY)) throw new Error('--only takes density, restore or planner')
const SMOKE = flag('--smoke')
const REAL = flag('--real')
if (SMOKE && REAL) throw new Error('--smoke is the local regression form and never takes --real')
const TENANT_STEPS = list('--tenants', SMOKE ? [5, 20] : REAL ? [100, 500, 1000, 2000] : [1, 10, 50, 100, 250, 500])
const SIZES_MB = list('--sizes-mb', SMOKE ? [1] : [1, 10, 50, 100])
const TREE_STEPS = list('--trees', REAL ? [16, 32, 64] : [1, 4])
const REPEATS = integer('--repeats', SMOKE ? 1 : 3)
if (REPEATS < 1) throw new Error('--repeats takes a positive integer')
const WITH_PLANNER = !SMOKE && !flag('--no-planner')
const WARMUP = value('--warmup') ?? (REAL ? 'both' : 'off')
if (!['off', 'once', 'on', 'always', 'both', 'all'].includes(WARMUP)) throw new Error('--warmup takes off, once, always, both or all')
// `on` was this probe's name for the production default, which is now one warm-up tree per replica process; `both`
// is that default next to the warm-up turned off, and `all` adds a warm-up tree on every port.
const WARMUP_FORMS = WARMUP === 'all' ? (['warmup-off', 'warmup-once', 'warmup-always'] as const)
  : WARMUP === 'both' ? (['warmup-off', 'warmup-once'] as const)
    : WARMUP === 'always' ? (['warmup-always'] as const)
      : WARMUP === 'once' || WARMUP === 'on' ? (['warmup-once'] as const)
        : (['warmup-off'] as const)
/** The product's own lease settings in the real form (DEFAULT_TTL_MS of the router); the local form keeps the probe's own. */
const TTL_MS = integer('--ttl-ms', 10_000)
const POOL_SIZE = integer('--pool-size', 16)
const DURABLE_TIMEOUT_MS = integer('--durable-timeout-ms', 60_000)
/** The density run's own cap. Unset, as before, in the local form. */
const MAX_OPEN_TENANTS = integer('--max-open-tenants', REAL ? TENANT_STEPS[TENANT_STEPS.length - 1]! : 0) || undefined
/** How many tenants the typed-refusal probe opens before it asks for one more. Zero leaves it out; the smoke form never runs it. */
const CAP_PROBE = SMOKE ? 0 : integer('--cap-probe', 100)
/** A planner step stops itself when the host's reclaimable memory falls below this. */
const MEMORY_FLOOR_MIB = integer('--memory-floor-mib', 1_024)
const MIB = 1024 * 1024
const ORG = 'probe'
const KEY = Buffer.alloc(32, 0x5a)
const ISSUER = 'https://idp.probe.example'
const LIST_SAMPLES = 20
const ROUND_TRIP_SAMPLES = 30

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length === 0 ? Number.NaN : sorted[Math.floor((sorted.length - 1) / 2)]!
}
const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length === 0 ? Number.NaN : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]!
}
const round = (n: number, digits = 1): number => Number(n.toFixed(digits))
const mib = (bytes: number): number => round(bytes / MIB)

function fdCount(): number {
  return readdirSync('/dev/fd').length
}

function tenantIdOf(i: number): string {
  return deriveLedgerTenantId(KEY, ISSUER, `probe-user-${i}`)
}

/** The soft descriptor limit of this process, as the shell reports it. */
function fdLimit(): number {
  try {
    return Number(execFileSync('/bin/sh', ['-c', 'ulimit -n'], { encoding: 'utf8' }).trim())
  } catch {
    return Number.NaN
  }
}

/**
 * What this host can still hand out without swapping: free, inactive, speculative and purgeable pages. `os.freemem()`
 * on macOS is the free page count alone, which says nothing about what a new process can get.
 */
function availableMiB(): number {
  if (platform() !== 'darwin') return mib(freemem())
  try {
    const text = execFileSync('/usr/bin/vm_stat', [], { encoding: 'utf8' })
    const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096)
    const pages = (name: string): number => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1] ?? 0)
    return mib((pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * pageSize)
  } catch {
    return mib(freemem())
  }
}

/** Swap in use on this host, in MiB. A step that leaves more of it behind was measured under pressure. */
function swapUsedMiB(): number {
  if (platform() !== 'darwin') return Number.NaN
  try {
    const used = /used = ([0-9.]+)M/.exec(execFileSync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' }))?.[1]
    return used === undefined ? Number.NaN : Number(used)
  } catch {
    return Number.NaN
  }
}

function describeRefusal(error: unknown, at: number): { at: number; name: string; code: string; message: string } {
  const typed = error as { name?: unknown; code?: unknown; message?: unknown }
  return {
    at,
    name: typeof typed.name === 'string' ? typed.name : 'Error',
    code: typeof typed.code === 'string' ? typed.code : 'unknown',
    message: typeof typed.message === 'string' ? typed.message.slice(0, 200) : String(error).slice(0, 200),
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'gotry-capacity-probe-'))
const cleanups: Array<() => void> = []

interface Fleet {
  readonly leases: LeaseStore
  readonly durable: DurableStore
  router(replica: string, overrides?: Partial<TenantRouterOptions>): TenantRouter
}

/** The local form: one SQLite lease file and one directory per fleet, exactly as before. */
function localFleet(name: string): Fleet {
  const dir = join(scratch, name)
  const leases = new SqliteLeaseStore({ path: join(dir, 'leases.db') })
  const durable = new DirDurableStore(join(dir, 'durable'))
  cleanups.push(() => leases.close())
  return {
    leases,
    durable,
    router: (replica, overrides = {}) => new TenantRouter({
      stateRoot: join(dir, 'nodes', replica), replicaId: replica, leases, durable,
      ttlMs: 60_000, marginMs: 2_000, autoRenew: false, snapshotEveryMs: 0, ...overrides,
    }),
  }
}

interface DensityRow {
  tenants: number
  rssMiB: number
  rssDeltaMiB: number
  heapUsedMiB: number
  externalMiB: number
  fds: number
  fdDelta: number
  /** The opens since the previous step only, so a row is that step's own cost and not the average of every open so far. */
  openMsMedian: number
  openMsP95: number
  /** One list call of the durable store against an open tenant's prefix, median of LIST_SAMPLES. */
  listMsMedian: number
  renewed: number
  renewFailed: number
  lost: number
}
interface RestoreRow { ledgerMiB: number; snapshotMs: number; restoreMs: number; restoredRows: number; writtenRows: number }
interface PlannerRow {
  trees: number
  form: 'warmup-off' | 'warmup-once' | 'warmup-always'
  processes: number
  rssMiB: number
  rssPerTreeMiB: number
  peakProcesses: number
  peakRssMiB: number
  cpuSeconds: number
  bootMs: number
  settleMs: number
  /** What the host could still hand out when the step started, and the least it had while the trees were up. */
  availableMiB: number
  minAvailableMiB: number
  /** Swap in use when the step started, and how much more of it the step left behind. */
  swapUsedMiB: number
  swapDeltaMiB: number
  /** What the step was expected to cost at its peak, from the last measured step of the same form. */
  projectedPeakMiB: number
  skipped?: string
  aborted?: string
  error?: string
}
interface GrowthRow { metric: string; basis: string; first: number; last: number; ratio: number; marginals: number[]; fasterThanLinear: boolean }
interface DensityResult {
  rows: DensityRow[]
  afterClose: { fds: number; fdDelta: number; closeMs: number; unflushed: number }
  refusal?: { at: number; name: string; code: string; message: string }
  capProbe?: { cap: number; opened: number; refused?: { name: string; code: string; message: string }; stillServing: number; closeMs: number }
}

// ---- density -------------------------------------------------------------------------------------------------

async function density(fleet: Fleet): Promise<DensityResult> {
  const events = { renewed: 0, renew_failed: 0, lost: 0 }
  const router = fleet.router('density-replica', {
    ...(MAX_OPEN_TENANTS === undefined ? {} : { maxOpenTenants: MAX_OPEN_TENANTS }),
    onEvent: (event) => {
      if (event.type === 'renewed' || event.type === 'renew_failed' || event.type === 'lost') events[event.type] += 1
    },
  })
  const baseFds = fdCount()
  const baseRss = process.memoryUsage().rss
  const rows: DensityRow[] = []
  let refusal: { at: number; name: string; code: string; message: string } | undefined
  let opened = 0
  let window: number[] = []
  for (const step of TENANT_STEPS) {
    while (opened < step) {
      const started = performance.now()
      try {
        await router.openTenant(ORG, tenantIdOf(opened))
      } catch (error) {
        // A cliff is reported as it is: a typed refusal when `maxOpenTenants` is what stopped it, whatever the store
        // or the descriptors threw when it is not.
        refusal = describeRefusal(error, opened)
        break
      }
      window.push(performance.now() - started)
      opened += 1
    }
    global.gc?.()
    const memory = process.memoryUsage()
    const listTimes: number[] = []
    for (let sample = 0; sample < LIST_SAMPLES && opened > 0; sample += 1) {
      const tenant = tenantIdOf(Math.floor((sample * opened) / LIST_SAMPLES))
      const started = performance.now()
      await fleet.durable.list(`${leaseKeyFor(ORG, tenant)}/e`)
      listTimes.push(performance.now() - started)
    }
    rows.push({
      tenants: opened,
      rssMiB: mib(memory.rss),
      rssDeltaMiB: mib(memory.rss - baseRss),
      heapUsedMiB: mib(memory.heapUsed),
      externalMiB: mib(memory.external),
      fds: fdCount(),
      fdDelta: fdCount() - baseFds,
      openMsMedian: round(median(window), 2),
      openMsP95: round(percentile(window, 0.95), 2),
      listMsMedian: round(median(listTimes), 2),
      renewed: events.renewed,
      renewFailed: events.renew_failed,
      lost: events.lost,
    })
    window = []
    if (refusal) break
  }
  const closing = performance.now()
  const unflushed = await router.close()
  const closeMs = performance.now() - closing
  const afterClose = { fds: fdCount(), fdDelta: fdCount() - baseFds, closeMs: round(closeMs), unflushed: unflushed.length }

  if (CAP_PROBE === 0) return { rows, afterClose, ...(refusal === undefined ? {} : { refusal }) }
  // What a replica does at its cap: the next tenant is refused with a type, the open ones keep serving, and a drain
  // still flushes every one of them. A separate router, so the density numbers above are not touched by it.
  const capRouter = fleet.router('cap-replica', { maxOpenTenants: CAP_PROBE })
  for (let i = 0; i < CAP_PROBE; i += 1) await capRouter.openTenant(ORG, tenantIdOf(2_000_000 + i))
  let refused: { name: string; code: string; message: string } | undefined
  try {
    await capRouter.openTenant(ORG, tenantIdOf(2_000_000 + CAP_PROBE))
  } catch (error) {
    refused = describeRefusal(error, CAP_PROBE)
  }
  const stillServing = capRouter.openCount()
  const capClosing = performance.now()
  const capUnflushed = await capRouter.close()
  return {
    rows,
    afterClose,
    ...(refusal === undefined ? {} : { refusal }),
    capProbe: { cap: CAP_PROBE, opened: CAP_PROBE, ...(refused === undefined ? {} : { refused }), stillServing, closeMs: round(performance.now() - capClosing) },
  }
}

// ---- restore -------------------------------------------------------------------------------------------------

async function restoreOnce(fleet: Fleet, sizeMiB: number, run: number, tenantIndex: number): Promise<RestoreRow> {
  const owner = fleet.router('owner')
  const successor = fleet.router('successor')
  const tenant = tenantIdOf(1_000_000 + tenantIndex)
  const handle = await owner.openTenant(ORG, tenant)
  const rowsToWrite = Math.max(1, Math.round((sizeMiB * MIB) / 65_536))
  handle.run((ledger) => {
    ledger.db.exec('CREATE TABLE IF NOT EXISTS capacity_probe (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)')
    const insert = ledger.db.prepare('INSERT INTO capacity_probe(payload) VALUES (randomblob(65536))')
    ledger.db.transaction(() => { for (let i = 0; i < rowsToWrite; i += 1) insert.run() })()
  })
  const snapshotting = performance.now()
  await handle.handoff()
  const snapshotMs = performance.now() - snapshotting
  const restoring = performance.now()
  const taken = await successor.openTenant(ORG, tenant)
  const restoreMs = performance.now() - restoring
  const restoredRows = taken.run((ledger) => (ledger.db.prepare('SELECT COUNT(*) AS n FROM capacity_probe').get() as { n: number }).n)
  const sizeBytes = taken.run((ledger) => {
    const pages = ledger.db.pragma('page_count', { simple: true }) as number
    const pageSize = ledger.db.pragma('page_size', { simple: true }) as number
    return pages * pageSize
  })
  if (REAL) {
    // The stores are shared by every run of the real form, so a run takes its own tenant with it instead of publishing
    // a second image of a ledger nobody will read again.
    await taken.forget()
  } else {
    await taken.handoff()
  }
  await owner.close()
  await successor.close()
  return { ledgerMiB: mib(sizeBytes), snapshotMs: round(snapshotMs), restoreMs: round(restoreMs), restoredRows, writtenRows: rowsToWrite }
}

async function restore(fleetFor: (name: string) => Fleet): Promise<Array<RestoreRow & { requestedMiB: number; snapshotMsRange: [number, number]; restoreMsRange: [number, number] }>> {
  const out: Array<RestoreRow & { requestedMiB: number; snapshotMsRange: [number, number]; restoreMsRange: [number, number] }> = []
  for (const [sizeIndex, size] of SIZES_MB.entries()) {
    const runs: RestoreRow[] = []
    for (let run = 0; run < REPEATS; run += 1) {
      // The local form has a lease file and a directory per run, so it kept one tenant per repeat; the real form shares
      // both stores and needs a tenant of its own for every size as well.
      const tenantIndex = REAL ? sizeIndex * 1_000 + run : run
      runs.push(await restoreOnce(fleetFor(`restore-${size}-${run}`), size, run, tenantIndex))
    }
    const middle = [...runs].sort((a, b) => a.restoreMs - b.restoreMs)[Math.floor((runs.length - 1) / 2)]!
    // Over HTTP the spread between repeats is part of the answer, so the range of every size travels with its median.
    const range = (values: number[]): [number, number] => [Math.min(...values), Math.max(...values)]
    out.push({
      requestedMiB: size,
      ...middle,
      snapshotMsRange: range(runs.map((row) => row.snapshotMs)),
      restoreMsRange: range(runs.map((row) => row.restoreMs)),
    })
  }
  return out
}

// ---- planner -------------------------------------------------------------------------------------------------

/** The process trees below this process, measured as they are now. The `ps` that reads the table is itself a child and is left out. */
function ownTreeSample(): { processes: number; rssBytes: number; cpuSeconds: number } {
  const text = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,command='], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } })
  const withoutPs = text.split('\n').filter((line) => !/^\s*\d+\s+\d+\s+\d+\s+\S+\s+(?:\S*\/)?ps(?:\s|$)/.test(line)).join('\n')
  const table = parsePsTable(withoutPs.replace(/^(\s*\d+\s+\d+\s+\d+\s+\S+)\s+.*$/gm, '$1'))
  let processes = 0
  let rssBytes = 0
  let cpuSeconds = 0
  for (const child of table.filter((row) => row.ppid === process.pid)) {
    const tree = treeOf(table, { rootPid: child.pid, parentPid: process.pid })
    if (!tree) continue
    processes += tree.pids.length
    rssBytes += tree.rssBytes
    cpuSeconds += tree.cpuSeconds
  }
  return { processes, rssBytes, cpuSeconds }
}

async function plannerStep(trees: number, form: PlannerRow['form'], perTreePeakEstimateMiB: number): Promise<PlannerRow> {
  const row: PlannerRow = {
    trees, form, processes: 0, rssMiB: 0, rssPerTreeMiB: 0, peakProcesses: 0, peakRssMiB: 0, cpuSeconds: 0, bootMs: 0, settleMs: 0,
    availableMiB: availableMiB(),
    minAvailableMiB: Number.NaN,
    swapUsedMiB: swapUsedMiB(),
    swapDeltaMiB: 0,
    projectedPeakMiB: round(trees * perTreePeakEstimateMiB),
  }
  // The warm-up forms: off starts one tree per port, once starts a second short-lived tree beside the first port of
  // the replica, always starts one beside every port. The probe's own default turns it off.
  if (form === 'warmup-off') process.env.GOTRY_BOOKING_COPILOT_WARMUP = '0'
  else if (form === 'warmup-always') process.env.GOTRY_BOOKING_COPILOT_WARMUP = 'always'
  else delete process.env.GOTRY_BOOKING_COPILOT_WARMUP
  // Every step is a replica of its own, so the `once` form gets its one warm-up attempt back before it starts.
  resetReplicaWarmupAttempt()
  // A tree that does not fit what this host can still hand out is not measured: a swapped-out tree reports a resident
  // size that is not its size, and a host that is already swapping would be pushed further into it by the measurement
  // itself. The projection is the row's finding.
  if (row.projectedPeakMiB > row.availableMiB) {
    row.skipped = `projected peak ${row.projectedPeakMiB} MiB does not fit the ${row.availableMiB} MiB this host can hand out`
    return row
  }
  const stateRoot = mkdtempSync(join(scratch, 'planner-'))
  const ports: Awaited<ReturnType<typeof createRealRunPort>>[] = []
  try {
    const created = await Promise.all(Array.from({ length: trees }, () => createRealRunPort({
      stateRoot,
      env: { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'probe-key-not-used', DEEPSEEK_BASE_URL: 'http://127.0.0.1:9/v1', DEEPSEEK_PROVIDER: 'gateway-chat', DEEPSEEK_MODEL: 'probe-model' },
    })))
    ports.push(...created)
    const booting = performance.now()
    await Promise.all(ports.map((port) => port.warmup!()))
    row.bootMs = round(performance.now() - booting)
    // The warm-up tree of the production default closes itself when its own warm-up ends, so the tree is sampled until
    // it has stopped changing: the peak is what a node has to hold, the settled figure is what it holds afterwards.
    const sampling = performance.now()
    let last = ownTreeSample()
    let peak = last
    let minAvailable = row.availableMiB
    for (;;) {
      const available = availableMiB()
      if (available < minAvailable) minAvailable = available
      if (available < MEMORY_FLOOR_MIB) {
        row.aborted = `reclaimable memory fell to ${available} MiB while ${trees} trees were up`
        break
      }
      await sleep(1_000)
      const next = ownTreeSample()
      const stable = next.processes === last.processes
      last = next
      if (next.rssBytes > peak.rssBytes) peak = next
      const elapsed = performance.now() - sampling
      if ((stable && elapsed >= 1_500) || elapsed > 30_000) break
    }
    row.settleMs = round(performance.now() - sampling)
    row.processes = last.processes
    row.rssMiB = mib(last.rssBytes)
    row.rssPerTreeMiB = mib(last.rssBytes / trees)
    row.peakProcesses = peak.processes
    row.peakRssMiB = mib(peak.rssBytes)
    row.cpuSeconds = round(last.cpuSeconds, 2)
    row.minAvailableMiB = minAvailable
  } catch (error) {
    row.error = `${(error as Error).name}: ${(error as Error).message}`.slice(0, 300)
  } finally {
    await Promise.allSettled(ports.map((port) => port.close()))
    row.swapDeltaMiB = round(swapUsedMiB() - row.swapUsedMiB)
  }
  return row
}

async function planner(): Promise<PlannerRow[]> {
  const rows: PlannerRow[] = []
  for (const form of WARMUP_FORMS) {
    // What the next step is projected to cost per tree: what the last measured step of this form really peaked at, and
    // before anything was measured a figure from the runs this probe has made on other hosts.
    let perTreePeakEstimateMiB = 320
    for (const trees of TREE_STEPS) {
      const row = await plannerStep(trees, form, perTreePeakEstimateMiB)
      if (row.peakRssMiB > 0) perTreePeakEstimateMiB = row.peakRssMiB / trees
      rows.push(row)
      console.log(`planner ${form} ${trees} trees: ${row.skipped ?? row.aborted ?? row.error ?? `${row.rssMiB} MiB settled, ${row.peakRssMiB} MiB peak, boot ${row.bootMs} ms`}`)
    }
  }
  return rows
}

// ---- the stores themselves --------------------------------------------------------------------------------------

/**
 * What one call of each store costs when nothing else is running. The capacity arithmetic needs it: a replica renews
 * every open tenant every `ttlMs / 3`, so the number of tenants a node can hold is bounded by how many of those calls
 * the lease store answers per second, not by memory alone.
 */
async function storeRoundTrips(fleet: Fleet): Promise<Record<string, { medianMs: number; p95Ms: number }>> {
  const keys = Array.from({ length: ROUND_TRIP_SAMPLES }, (_, i) => `probe-roundtrip/tenant-${i}`)
  const objectOf = (key: string): string => `${key}/e00000001/snap-000001.json`
  const payload = Buffer.alloc(1_024, 0x41)
  const taken: Record<string, number[]> = { acquire: [], renew: [], release: [], putIfAbsent: [], get: [], list: [] }
  const timed = async (bucket: keyof typeof taken, work: () => Promise<unknown>): Promise<void> => {
    const started = performance.now()
    await work()
    taken[bucket]!.push(performance.now() - started)
  }
  const grants: Array<Awaited<ReturnType<LeaseStore['acquire']>>> = []
  for (const key of keys) {
    let grant: Awaited<ReturnType<LeaseStore['acquire']>> | undefined
    await timed('acquire', async () => { grant = await fleet.leases.acquire(key, 'round-trip', TTL_MS) })
    grants.push(grant!)
  }
  for (const [i, key] of keys.entries()) await timed('renew', () => fleet.leases.renew(key, 'round-trip', grants[i]!.record.epoch, TTL_MS))
  for (const [i, key] of keys.entries()) await timed('release', () => fleet.leases.release(key, 'round-trip', grants[i]!.record.epoch))
  for (const key of keys) await timed('putIfAbsent', () => fleet.durable.putIfAbsent(objectOf(key), payload))
  for (const key of keys) await timed('get', () => fleet.durable.get(objectOf(key)))
  for (const key of keys) await timed('list', () => fleet.durable.list(`${key}/e`))
  await fleet.durable.deletePrefix('probe-roundtrip/')
  return Object.fromEntries(Object.entries(taken).map(([name, times]) => [name, { medianMs: round(median(times), 2), p95Ms: round(percentile(times, 0.95), 2) }]))
}

// ---- growth ------------------------------------------------------------------------------------------------------

/**
 * Whether a quantity grows faster than the thing it is a cost of.
 *
 * A cost is read as the **marginal** cost of one more unit between two neighbouring steps, not as the average over a
 * step: a fixed overhead (the connection pool, the HTTP client) would otherwise be charged to the first step's tenants
 * and would make every later step look cheaper than it is. A latency is compared as it is measured, against the
 * smallest step of ten or more units. The last interval is compared with the first one; a ratio above the threshold is
 * reported as faster than linear, which is the shape the RFC's fallback trigger asks about, not a verdict. Every
 * interval's value is in `marginals`, so the reader can see what the ratio was made of.
 */
function growth(metric: string, basis: string, points: Array<{ size: number; value: number }>, options: { perUnit: boolean; threshold: number }): GrowthRow | null {
  const usable = points.filter((point) => Number.isFinite(point.value) && point.size > 0)
  if (usable.length < 2) return null
  const marginals: number[] = []
  for (let index = 1; index < usable.length; index += 1) {
    const size = usable[index]!.size - usable[index - 1]!.size
    if (size > 0) marginals.push((usable[index]!.value - usable[index - 1]!.value) / size)
  }
  if (marginals.length === 0) return null
  const baseline = usable.find((point) => point.size >= 10) ?? usable[0]!
  const first = options.perUnit ? marginals[0]! : baseline.value
  const last = options.perUnit ? marginals[marginals.length - 1]! : usable[usable.length - 1]!.value
  if (!(first > 0)) return null
  const ratio = last / first
  return {
    metric,
    basis: options.perUnit ? `${basis}, marginal per unit` : `${basis}, as measured`,
    first: round(first, 3),
    last: round(last, 3),
    ratio: round(ratio, 2),
    marginals: marginals.map((value) => round(value, 3)),
    fasterThanLinear: ratio > options.threshold,
  }
}

// ---- run -------------------------------------------------------------------------------------------------

const environment = {
  date: new Date().toISOString().slice(0, 10),
  node: process.version,
  platform: `${platform()}/${arch()}`,
  cpu: `${cpus()[0]?.model ?? 'unknown'} x${cpus().length}`,
  memoryGiB: round(totalmem() / (1024 * MIB)),
  fdLimit: fdLimit(),
  durableStore: 'local directory (no network, no object store)',
  leaseStore: 'SQLite file',
  mode: SMOKE ? 'smoke' : REAL ? 'real' : 'full',
  router: { ttlMs: REAL ? TTL_MS : 60_000, marginMs: 2_000, autoRenew: REAL, snapshotEveryMs: 0, maxOpenTenants: MAX_OPEN_TENANTS ?? null },
}

const report: {
  environment: typeof environment
  topology?: unknown
  density: DensityResult
  restore: Array<RestoreRow & { requestedMiB: number; snapshotMsRange: [number, number]; restoreMsRange: [number, number] }>
  planner: PlannerRow[]
  storeRoundTrips?: Record<string, { medianMs: number; p95Ms: number }>
  growth: GrowthRow[]
  cleanup?: { containers: string[]; processes: string[]; scratchRemoved: boolean }
} = {
  environment,
  density: { rows: [], afterClose: { fds: 0, fdDelta: 0, closeMs: 0, unflushed: 0 } },
  restore: [],
  planner: [],
  growth: [],
}

const out = value('--json')
function writeReport(): void {
  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
}

/** The topology of this run while it is up. A holder, so the teardown in `finally` sees the same value the run left. */
const live: { topology?: RealTopology } = {}
let exitCode = 0

try {
  let fleetFor: (name: string) => Fleet = localFleet
  // The planner dimension touches no store, so a run that asks for it alone does not start a topology it would not use.
  if (REAL && ONLY !== 'planner') {
    const { startRealTopology } = await import('./tenant-capacity-topology.ts')
    live.topology = await startRealTopology({
      poolSize: POOL_SIZE,
      durableTimeoutMs: DURABLE_TIMEOUT_MS,
      log: (line) => console.log(`topology: ${line}`),
    })
    // A signal must not leave a container or a server behind: the topology is torn down before the process ends.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.on(signal, () => {
        void live.topology?.down().finally(() => process.exit(130))
      })
    }
    report.topology = live.topology.facts
    environment.durableStore = `S3-compatible (${live.topology.facts.objectStore.kind}) at ${live.topology.facts.objectStore.endpoint}, objects in memory, signatures not verified`
    environment.leaseStore = `MySQL ${live.topology.facts.mysql.image} on ${live.topology.facts.mysql.host}:${live.topology.facts.mysql.port}, application role ${live.topology.facts.mysql.applicationRole}, pool ${live.topology.facts.mysql.poolSize}`
    const shared = live.topology
    fleetFor = (name) => ({
      leases: shared.leases,
      durable: shared.durable,
      router: (replica, overrides = {}) => new TenantRouter({
        stateRoot: join(scratch, name, 'nodes', replica),
        replicaId: `${shared.runId}-${replica}`,
        leases: shared.leases,
        durable: shared.durable,
        ttlMs: TTL_MS, marginMs: 2_000, autoRenew: true, snapshotEveryMs: 0, ...overrides,
      }),
    })
  }

  report.density = ONLY === undefined || ONLY === 'density' ? await density(fleetFor('density')) : report.density
  writeReport()
  report.restore = ONLY === undefined || ONLY === 'restore' ? await restore(fleetFor) : []
  writeReport()
  if (REAL && (ONLY === undefined || ONLY === 'density')) report.storeRoundTrips = await storeRoundTrips(fleetFor('roundtrip'))
  writeReport()
  // The planner dimension is the one that needs the host's memory, so the stores are gone before it starts: their
  // container and server would otherwise sit inside the very measurement that says what a node can hold.
  if (live.topology) {
    await live.topology.down()
    const leftovers = live.topology.leftovers()
    report.cleanup = { ...leftovers, scratchRemoved: false }
    live.topology = undefined
    writeReport()
    console.log(`topology removed: ${JSON.stringify(leftovers)}`)
  }
  global.gc?.()
  report.planner = WITH_PLANNER && (ONLY === undefined || ONLY === 'planner') ? await planner() : []
  writeReport()

  const densityRows = report.density.rows
  report.growth = [
    growth('resident memory per tenant (MiB)', 'tenants', densityRows.map((row) => ({ size: row.tenants, value: row.rssDeltaMiB })), { perUnit: true, threshold: 1.5 }),
    growth('descriptors per tenant', 'tenants', densityRows.map((row) => ({ size: row.tenants, value: row.fdDelta })), { perUnit: true, threshold: 1.5 }),
    growth('time to open a tenant (ms)', 'tenants', densityRows.map((row) => ({ size: row.tenants, value: row.openMsMedian })), { perUnit: false, threshold: 2 }),
    growth('list of the durable store (ms)', 'tenants', densityRows.map((row) => ({ size: row.tenants, value: row.listMsMedian })), { perUnit: false, threshold: 2 }),
    growth('publish the final snapshot (ms per MiB)', 'ledger MiB', report.restore.map((row) => ({ size: row.ledgerMiB, value: row.snapshotMs })), { perUnit: true, threshold: 1.5 }),
    growth('restore on the new owner (ms per MiB)', 'ledger MiB', report.restore.map((row) => ({ size: row.ledgerMiB, value: row.restoreMs })), { perUnit: true, threshold: 1.5 }),
    ...WARMUP_FORMS.flatMap((form) => {
      const measured = report.planner.filter((row) => row.form === form && !row.skipped && !row.error && !row.aborted)
      return [
        growth(`planner resident memory per tree, ${form} (MiB)`, 'trees', measured.map((row) => ({ size: row.trees, value: row.rssMiB })), { perUnit: true, threshold: 1.5 }),
        growth(`planner boot per tree, ${form} (ms)`, 'trees', measured.map((row) => ({ size: row.trees, value: row.bootMs })), { perUnit: true, threshold: 2 }),
      ]
    }),
  ].filter((row): row is GrowthRow => row !== null)

  if (SMOKE) {
    const last = report.density.rows.at(-1)!
    assert.equal(last.tenants, TENANT_STEPS.at(-1), 'every tenant opened')
    assert.ok(report.density.afterClose.fdDelta <= 8, `closing the tenants returned their handles (fd delta ${report.density.afterClose.fdDelta})`)
    assert.equal(report.density.afterClose.unflushed, 0, 'every tenant flushed on close')
    for (const row of report.restore) {
      assert.ok(row.writtenRows > 0 && row.restoredRows === row.writtenRows, `a restored ledger holds exactly what was written (${row.restoredRows} of ${row.writtenRows})`)
      assert.ok(Number.isFinite(row.restoreMs) && row.restoreMs >= 0 && Number.isFinite(row.snapshotMs))
    }
    console.log(`tenant-capacity-probe: smoke ok (${last.tenants} tenants, fd delta after close ${report.density.afterClose.fdDelta}, ${report.restore.length} restore sizes)`)
  } else {
    console.log(`environment: ${JSON.stringify(environment)}`)
    if (report.topology) console.log(`topology: ${JSON.stringify(report.topology)}`)
    if (report.density.rows.length > 0) {
      console.log('\ndensity (one process, tenants opened one after another; open times are the step\'s own):')
      console.table(report.density.rows)
      console.log(`after close: ${JSON.stringify(report.density.afterClose)}`)
      if (report.density.refusal) console.log(`refused at ${report.density.refusal.at} tenants: ${JSON.stringify(report.density.refusal)}`)
      if (report.density.capProbe) console.log(`cap probe: ${JSON.stringify(report.density.capProbe)}`)
    }
    if (report.restore.length > 0) {
      console.log('\nrestore (a new owner takes over from the durable copy; median of ' + REPEATS + '):')
      console.table(report.restore)
    }
    if (report.storeRoundTrips) {
      console.log('\nstore round trips (nothing else running; median / p95 of ' + ROUND_TRIP_SAMPLES + '):')
      console.table(report.storeRoundTrips)
    }
    if (report.planner.length > 0) {
      console.log('\nplanner (booted, idle, no model call):')
      console.table(report.planner)
    }
    if (report.growth.length > 0) {
      console.log('\ngrowth (per unit at the largest step over per unit at the smallest step of ten or more):')
      console.table(report.growth)
    }
  }
} finally {
  if (live.topology) {
    // A failure between the start of the topology and its removal above: nothing of it may stay behind.
    await live.topology.down().catch(() => undefined)
    report.cleanup = { ...live.topology.leftovers(), scratchRemoved: false }
    live.topology = undefined
  }
  for (const cleanup of cleanups) { try { cleanup() } catch { /* best effort */ } }
  try { rmSync(scratch, { recursive: true, force: true }) } catch { /* already gone */ }
  if (report.cleanup) report.cleanup = { ...report.cleanup, scratchRemoved: !existsSync(scratch) }
  writeReport()
}
if (report.cleanup) {
  console.log(`cleanup: ${JSON.stringify(report.cleanup)}`)
  if (report.cleanup.containers.length > 0 || report.cleanup.processes.length > 0 || !report.cleanup.scratchRemoved) exitCode = 1
}
process.exit(exitCode)
