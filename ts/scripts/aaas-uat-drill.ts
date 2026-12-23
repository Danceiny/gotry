/**
 * The orchestrator of the UAT drill of the AaaS state layer (docs/ops/aaas-uat-drill.md, ADR-27 §8.27).
 *
 * It brings the topology of `ops/aaas-uat/docker-compose.yml` up — an S3-compatible server on this host included, its
 * bucket created by a signed request before any replica exists — waits until it serves, runs the five fault phases
 * (kill the owner, cut a replica off the network, stop the lease store, stop the object store, restart every
 * replica), stops the replicas gracefully, has the in-network verifier hold every tenant against its logs and its
 * durable lineage, tears the topology down and prints one JSON verdict. Its exit code is the verdict.
 *
 * It is a tool, not product code, and it is not registered in `scripts/run-all-tests.sh`: it needs Docker and takes
 * minutes. Every node operation goes through `HostDriver`, so the same phases can run against real nodes once a
 * driver for them exists; the phases themselves name no container, no volume and no `docker`.
 *
 *   cd ts && npx tsx scripts/aaas-uat-drill.ts [--rebuild-image] [--keep-on-failure]
 *
 * What a run here is not: the acceptance evidence of ADR-27. Containers of one host stand in for the nodes. The
 * sentence below is printed at the start of every run, is in the replica's own log, and is in the verdict.
 */

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { deriveLedgerTenantId } from '../src/tenant-state/ids.ts'
import { AAAS_UAT_EVIDENCE_BOUNDARY, storageFaultNote, type DurableKind } from './aaas-uat-boundary.ts'
import { DockerHostDriver, type HostDriver } from './aaas-uat-host-driver.ts'
import type { DrillEntry } from './tenant-drill-verdicts.ts'

const TS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(TS_DIR, '..')

function integer(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  return value
}

const args = process.argv.slice(2)
const ORG = 'acme'
const ORG_KEY = Buffer.alloc(32, 7)
const TENANT_A = deriveLedgerTenantId(ORG_KEY, 'https://idp.example/acme', 'user-1')
const TENANT_B = deriveLedgerTenantId(ORG_KEY, 'https://idp.example/acme', 'user-2')
const NODES = ['mysql', 'r1', 'r2', 'r3'] as const
const REPLICAS = NODES.filter(node => node !== 'mysql')
const IMAGE = process.env.AAAS_UAT_IMAGE ?? 'aaas-uat-replica:local'

// The lease of a replica and its local fence margin. The margin has to cover a round trip to MySQL and the scheduling
// jitter of a container that may run emulated on this host; the fence closes `ttl - margin` after the last renewal.
const TTL_MS = integer('AAAS_UAT_TTL_MS', 5_000)
const MARGIN_MS = integer('AAAS_UAT_MARGIN_MS', 2_000)
const SNAPSHOT_EVERY_MS = integer('AAAS_UAT_SNAPSHOT_EVERY_MS', 500)
const RETRY_AFTER_HELD_MS = integer('AAAS_UAT_RETRY_AFTER_HELD_MS', 400)
const WRITE_PAUSE_MS = integer('AAAS_UAT_WRITE_PAUSE_MS', 5)
/** A crashed epoch may lose what it acknowledged in one fence window and one snapshot interval, and no more. */
const MAX_LOST_TAIL = integer('AAAS_UAT_MAX_LOST_TAIL', 800)
/** Every tenant has to change hands at least once beyond its first owner, or the drill injected nothing. */
const MIN_GRANTS = integer('AAAS_UAT_MIN_GRANTS', 2)

const MYSQL_DATABASE = 'gotry_uat'
const MYSQL_APP_USER = 'gotry_app'
const MYSQL_APP_PASSWORD = `gotry-app-${randomBytes(6).toString('hex')}`
const MYSQL_ROOT_PASSWORD = `gotry-root-${randomBytes(6).toString('hex')}`

const runId = `aaas-uat-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`

/** The durable store of the run. `s3` is the evidence configuration; `dir` keeps the reference store runnable. */
const DURABLE_KIND: DurableKind = (() => {
  const raw = process.env.AAAS_UAT_DURABLE_KIND ?? 's3'
  if (raw !== 'dir' && raw !== 's3') throw new Error(`AAAS_UAT_DURABLE_KIND must be "dir" or "s3", got ${JSON.stringify(raw)}`)
  return raw
})()
const STORAGE_FAULT: 'freeze' | 'restart' = (() => {
  const raw = process.env.AAAS_UAT_STORAGE_FAULT ?? 'freeze'
  if (raw !== 'freeze' && raw !== 'restart') throw new Error(`AAAS_UAT_STORAGE_FAULT must be "freeze" or "restart", got ${JSON.stringify(raw)}`)
  return raw
})()
const S3_REGION = process.env.AAAS_UAT_DURABLE_REGION ?? 'us-east-1'
const S3_BUCKET = runId
const S3_ACCESS_KEY_ID = `gotryuat${randomBytes(6).toString('hex')}`
const S3_SECRET_ACCESS_KEY = randomBytes(16).toString('hex')
const S3_ADDRESSING = 'path' as const
/** Every request of the binding has a deadline; an outage is felt as that deadline, not as a hang for ever. */
const S3_TIMEOUT_MS = integer('AAAS_UAT_DURABLE_TIMEOUT_MS', 3_000)

/** A port nothing listens on, so the object store of this run cannot collide with anything else on the host. */
function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => { if (port > 0) resolvePort(port); else reject(new Error('the host handed out no port')) })
    })
  })
}

interface LeaseProbe {
  readonly owner: string
  readonly epoch: number
  readonly leaseUntilMs: number
}

interface Markers {
  nodes: string[]
  killOwner?: { node: string; label: string; epochBefore: number; at: number }
  partition?: { node: string; label: string; epochBefore: number; at: number; reconnectAt: number }
  leaseStoreDown?: { at: number; backAt: number }
  durableStoreDown?: { at: number; backAt: number }
  recovery?: { restartAt: number }
}

const markers: Markers = { nodes: [...NODES] }

function note(line: string): void {
  process.stderr.write(`[${runId}] ${line}\n`)
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n')
  return lines[lines.length - 1] ?? ''
}

function parseEntries(text: string): DrillEntry[] {
  const entries: DrillEntry[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line) as DrillEntry)
    } catch {
      // A replica killed mid-write leaves one torn last line.
    }
  }
  return entries
}

async function waitFor<T>(label: string, probe: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 120_000): Promise<T> {
  const until = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (accept(value)) return value
    if (Date.now() > until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)
    await sleep(750)
  }
}

class Drill {
  constructor(private readonly driver: HostDriver) {}

  async leases(): Promise<Record<string, LeaseProbe | null>> {
    const { status, stdout, stderr } = await this.driver.helper(['probe'])
    if (status !== 0) throw new Error(`the lease probe failed with exit ${status}: ${stderr.trim().slice(-400)}`)
    return (JSON.parse(lastLine(stdout)) as { leases: Record<string, LeaseProbe | null> }).leases
  }

  /** Every entry every replica logged so far. A replica that is not running any more is read from its stopped container. */
  async logs(): Promise<DrillEntry[]> {
    const parts = await Promise.all(REPLICAS.map(node => this.driver.readLog(node)))
    return parseEntries(parts.join('\n'))
  }

  async waitForOwner(label: string, previousEpoch: number, notOwner: string): Promise<LeaseProbe> {
    const lease = await waitFor<LeaseProbe | null>(
      `a new owner of tenant ${label}`,
      async () => (await this.leases())[label] ?? null,
      found => found !== null && found.epoch > previousEpoch && found.owner !== notOwner,
      120_000,
    )
    if (lease === null) throw new Error(`tenant ${label} has no owner`)
    return lease
  }
}

async function main(): Promise<number> {
  note(AAAS_UAT_EVIDENCE_BOUNDARY)
  note(storageFaultNote(DURABLE_KIND))

  // The S3-compatible server runs on this host and the containers reach it by the host's Docker name; the bucket is
  // created through the loopback address by the driver, before any replica exists.
  const s3Port = DURABLE_KIND === 's3' ? await freePort() : 0
  const containerEndpoint = `http://host.docker.internal:${s3Port}`
  const hostEndpoint = `http://127.0.0.1:${s3Port}`

  const environment: Record<string, string> = {
    AAAS_UAT_ORG: ORG,
    AAAS_UAT_TENANT_A: TENANT_A,
    AAAS_UAT_TENANT_B: TENANT_B,
    AAAS_UAT_DURABLE_KIND: DURABLE_KIND,
    AAAS_UAT_DURABLE_ENDPOINT: containerEndpoint,
    AAAS_UAT_DURABLE_BUCKET: S3_BUCKET,
    AAAS_UAT_DURABLE_REGION: S3_REGION,
    AAAS_UAT_DURABLE_ACCESS_KEY_ID: S3_ACCESS_KEY_ID,
    AAAS_UAT_DURABLE_SECRET_ACCESS_KEY: S3_SECRET_ACCESS_KEY,
    AAAS_UAT_DURABLE_ADDRESSING: S3_ADDRESSING,
    AAAS_UAT_DURABLE_TIMEOUT_MS: String(S3_TIMEOUT_MS),
    AAAS_UAT_TTL_MS: String(TTL_MS),
    AAAS_UAT_MARGIN_MS: String(MARGIN_MS),
    AAAS_UAT_SNAPSHOT_EVERY_MS: String(SNAPSHOT_EVERY_MS),
    AAAS_UAT_RETRY_AFTER_HELD_MS: String(RETRY_AFTER_HELD_MS),
    AAAS_UAT_WRITE_PAUSE_MS: String(WRITE_PAUSE_MS),
    AAAS_UAT_MAX_LOST_TAIL: String(MAX_LOST_TAIL),
    AAAS_UAT_MIN_GRANTS: String(MIN_GRANTS),
    AAAS_UAT_MYSQL_HOST: 'mysql',
    AAAS_UAT_MYSQL_PORT: '3306',
    AAAS_UAT_MYSQL_USER: MYSQL_APP_USER,
    AAAS_UAT_MYSQL_PASSWORD: MYSQL_APP_PASSWORD,
    AAAS_UAT_MYSQL_DATABASE: MYSQL_DATABASE,
    AAAS_UAT_MYSQL_DBA_USER: 'root',
    AAAS_UAT_MYSQL_DBA_PASSWORD: MYSQL_ROOT_PASSWORD,
  }

  const driver: HostDriver = new DockerHostDriver({
    runId,
    repoRoot: REPO_ROOT,
    image: IMAGE,
    nodes: NODES,
    mysqlRootPassword: MYSQL_ROOT_PASSWORD,
    mysqlAppUser: MYSQL_APP_USER,
    mysqlAppPassword: MYSQL_APP_PASSWORD,
    mysqlDatabase: MYSQL_DATABASE,
    environment,
    durableKind: DURABLE_KIND,
    objectStore: DURABLE_KIND === 's3'
      ? {
        port: s3Port,
        hostEndpoint,
        containerEndpoint,
        bucket: S3_BUCKET,
        region: S3_REGION,
        accessKeyId: S3_ACCESS_KEY_ID,
        secretAccessKey: S3_SECRET_ACCESS_KEY,
        addressing: S3_ADDRESSING,
        timeoutMs: S3_TIMEOUT_MS,
      }
      : undefined,
    storageFault: STORAGE_FAULT,
    rebuildImage: args.includes('--rebuild-image'),
    log: note,
  })
  const drill = new Drill(driver)
  // The verifier reads the durable copies of the `dir` mode straight from the volume; an object store needs no path.
  const helperEnv = { AAAS_UAT_DURABLE_ROOT: '/srv/shared/live' }

  let verdict: unknown = null
  let failure: string | null = null
  let teardownFailure: string | null = null
  let ok = false
  let leftovers: { containers: string[]; volumes: string[]; processes: string[] } = { containers: [], volumes: [], processes: [] }

  try {
    note(`bringing the topology up: one MySQL, three replicas, a shared log volume and the durable store (${DURABLE_KIND})`)
    await driver.up()

    // ---- steady state ---------------------------------------------------------------------------
    await waitFor('both tenants to be owned', async () => drill.leases(), leases => leases.a !== null && leases.b !== null, 180_000)
    await waitFor('both tenants to acknowledge writes', async () => drill.logs(),
      entries => ['a', 'b'].every(label => entries.filter(entry => entry.t === 'ack' && entry.tenant === label).length >= 20), 180_000)
    note('both tenants are served; injecting the first fault')

    // ---- 1. kill the owner of tenant a ------------------------------------------------------------
    const beforeKill = (await drill.leases()).a as LeaseProbe
    markers.killOwner = { node: beforeKill.owner, label: 'a', epochBefore: beforeKill.epoch, at: Date.now() }
    note(`kill owner: docker kill ${beforeKill.owner}, which holds tenant a at epoch ${beforeKill.epoch}`)
    await driver.kill(await driver.nodeOf(beforeKill.owner))
    const afterKill = await drill.waitForOwner('a', beforeKill.epoch, beforeKill.owner)
    note(`kill owner: ${afterKill.owner} took tenant a over at epoch ${afterKill.epoch}`)
    await waitFor('the new owner to acknowledge writes', async () => drill.logs(),
      entries => entries.some(entry => entry.t === 'ack' && entry.tenant === 'a' && entry.epoch === afterKill.epoch), 120_000)
    // The node that was killed comes back as a fresh process of the same container, the way an orchestrator replaces a
    // dead replica: its local ledger is whatever it left behind, and the router restores from the durable copies.
    const killedNode = await driver.nodeOf(beforeKill.owner)
    const startsBefore = (await driver.readLog(killedNode)).split('"t":"start"').length - 1
    note(`kill owner: starting ${beforeKill.owner} again`)
    await driver.start(killedNode)
    await waitFor(`${beforeKill.owner} to log a new start`, async () => (await driver.readLog(killedNode)).split('"t":"start"').length - 1,
      starts => starts > startsBefore, 120_000)

    // ---- 2. cut the owner of tenant b off the network ---------------------------------------------
    const beforePartition = (await drill.leases()).b as LeaseProbe
    const cutOff = beforePartition.owner
    const cutOffNode = await driver.nodeOf(cutOff)
    markers.partition = { node: cutOff, label: 'b', epochBefore: beforePartition.epoch, at: Date.now(), reconnectAt: 0 }
    note(`partition: ${cutOff} is disconnected from the drill network and from the durable store while it holds tenant b at epoch ${beforePartition.epoch}`)
    await driver.disconnect(cutOffNode)
    // A node that is cut off the network cannot reach an object store either; only the shared volume of the `dir`
    // mode needs its mount point pointed away as well.
    if (DURABLE_KIND === 'dir') await driver.storeUnreachable(cutOffNode)
    const afterPartition = await drill.waitForOwner('b', beforePartition.epoch, cutOff)
    note(`partition: ${afterPartition.owner} took tenant b over at epoch ${afterPartition.epoch}; waiting for the cut-off replica's own gate to close`)
    await waitFor('the cut-off replica to be refused by its local gate', async () => drill.logs(),
      entries => entries.some(entry => entry.t === 'refused' && entry.replica === cutOff && entry.tenant === 'b'), 120_000)
    await sleep(1_500)
    await driver.reconnect(cutOffNode)
    if (DURABLE_KIND === 'dir') await driver.storeReachable(cutOffNode)
    ;(markers.partition as { reconnectAt: number }).reconnectAt = Date.now()
    note(`partition: ${cutOff} is connected again`)
    await sleep(3_000)

    // ---- 3. stop the lease store ------------------------------------------------------------------
    markers.leaseStoreDown = { at: Date.now(), backAt: 0 }
    note('lease store down: stopping MySQL')
    await driver.stop('mysql', 5_000)
    await waitFor('writes to be refused while the lease store is down', async () => drill.logs(),
      entries => entries.some(entry => entry.t === 'refused' && (entry.wall ?? 0) >= (markers.leaseStoreDown?.at ?? 0)), 120_000)
    await sleep(3_000)
    note('lease store down: starting MySQL again')
    await driver.start('mysql')
    await waitFor('MySQL to answer again', async () => {
      try {
        await drill.leases()
        return true
      } catch {
        return false
      }
    }, answered => answered, 180_000)
    ;(markers.leaseStoreDown as { backAt: number }).backAt = Date.now()
    await waitFor('the replicas to serve again after the store returned', async () => drill.logs(),
      entries => entries.some(entry => entry.t === 'ack' && (entry.wall ?? 0) > (markers.leaseStoreDown?.backAt ?? 0)), 180_000)
    note('lease store down: the replicas serve again')

    // ---- 4. make the durable store unreachable ----------------------------------------------------
    markers.durableStoreDown = { at: Date.now(), backAt: 0 }
    note(DURABLE_KIND === 's3' ? 'object store down: the S3-compatible server stops answering' : 'durable store down: every replica loses its mount point of the shared durable volume')
    await driver.storeDown()
    await waitFor('a snapshot to fail with a typed code', async () => drill.logs(),
      entries => entries.some(entry => entry.t === 'snap-failed' && (entry.wall ?? 0) >= (markers.durableStoreDown?.at ?? 0)), 120_000)
    // Long enough for a second round of attempts: every request of an object store that stopped answering runs into
    // its deadline, so one round is a few seconds.
    await sleep(6_000)
    await driver.storeUp()
    ;(markers.durableStoreDown as { backAt: number }).backAt = Date.now()
    note('object store down: the store answers again')
    await waitFor('publishing to resume', async () => drill.logs(),
      entries => entries.some(entry => entry.t === 'snap' && (entry.wall ?? 0) > (markers.durableStoreDown?.backAt ?? 0)), 120_000)

    // ---- 5. restart every replica -----------------------------------------------------------------
    markers.recovery = { restartAt: Date.now() }
    note('recovery: restarting every replica')
    for (const node of REPLICAS) await driver.restart(node, 30_000)
    await waitFor('the replicas to serve again after the restart', async () => drill.logs(),
      entries => entries.some(entry => entry.t === 'ack' && (entry.wall ?? 0) > (markers.recovery?.restartAt ?? 0)), 180_000)
    await sleep(2_000)

    // ---- stop gracefully and verify ---------------------------------------------------------------
    note('stopping every replica gracefully (SIGTERM, the router hands every tenant off)')
    for (const node of REPLICAS) await driver.stop(node, 30_000)
    note('verifying: a fresh replica takes every tenant over and the ledger is held against the logs')
    const verified = await driver.helper(['verify'], { ...helperEnv, AAAS_UAT_PHASES: JSON.stringify(markers) })
    const line = lastLine(verified.stdout)
    if (!line.startsWith('{')) throw new Error(`the verifier printed no verdict (exit ${verified.status}): ${verified.stderr.trim().slice(-600)}`)
    verdict = JSON.parse(line)
    ok = (verdict as { ok: boolean }).ok === true && verified.status === 0
    if (!ok) note('the verifier refused the run; its verdict is in the last line')
  } catch (error) {
    failure = (error as Error).message
    note(`the drill failed: ${failure}`)
  } finally {
    if (args.includes('--keep-on-failure') && !(ok && failure === null)) {
      note('--keep-on-failure: the topology is left standing for inspection; `docker compose -p <runId> down -v` removes it')
    } else {
      try {
        await driver.down()
      } catch (error) {
        // A teardown that failed is a failure of the run, whatever failed before it: nothing may be reported clean.
        teardownFailure = `teardown failed: ${(error as Error).message}`
        note(teardownFailure)
      }
    }
    leftovers = await driver.leftovers().catch(() => ({ containers: ['unknown'], volumes: ['unknown'], processes: ['unknown'] }))
  }

  const clean = leftovers.containers.length === 0 && leftovers.volumes.length === 0 && leftovers.processes.length === 0
  const finalOk = ok && failure === null && teardownFailure === null && clean
  process.stdout.write(`${JSON.stringify({
    tool: 'aaas-uat-drill',
    runId,
    ok: finalOk,
    evidenceBoundary: AAAS_UAT_EVIDENCE_BOUNDARY,
    storageFaultNote: storageFaultNote(DURABLE_KIND),
    notEvidenceFor: 'ADR-27 §8.27 acceptance (multi-replica UAT on real nodes)',
    topology: {
      hostDriver: driver.kind,
      nodes: NODES,
      leaseStore: 'MySQL 8.4 in a container (application role; the schema is applied by the privileged role)',
      durableStore: DURABLE_KIND === 's3'
        ? { kind: 's3', binding: 'S3DurableStore', server: 'moto on this host', endpoint: containerEndpoint, bucket: S3_BUCKET, region: S3_REGION, addressing: S3_ADDRESSING, timeoutMs: S3_TIMEOUT_MS, fault: STORAGE_FAULT }
        : { kind: 'dir', binding: 'DirDurableStore on a volume shared by the replicas' },
      image: IMAGE,
    },
    phases: markers,
    verdict,
    failure,
    teardownFailure,
    cleanup: { ...leftovers, clean },
  })}\n`)
  return finalOk ? 0 : 1
}

process.exitCode = await main()
