/**
 * The temporary topology of the at-scale capacity probe (docs/ops/aaas-capacity-baseline.md §1).
 *
 * The probe measures the real bindings: leases on a real MySQL server and durable copies on a real S3-compatible
 * server, both started here, used by nothing else, and removed again by `down()`. Nothing of a run outlives it: the
 * MySQL container and its anonymous volume go with `docker rm -f -v`, the object store goes with its process group,
 * and the probe removes its own scratch directory. No cloud account, no credential file and no environment file is
 * read: the passwords and keys below are generated in this process and die with it.
 *
 * What the topology is, and what it is not:
 *
 *   - MySQL is the `mysql:8.4` image on this host, published on a random loopback port. Under the owner's F-4
 *     decision (docs/rfc/aaas-rfc.md) a privileged role owns the schema: it creates the application role with
 *     `SELECT`, `INSERT` and `UPDATE` only and applies the tables and the invariant triggers through
 *     `ensureSchema()`; the probe then measures on the application role, which cannot create anything. That the
 *     application role really is refused a `CREATE TABLE` is checked here and reported in `facts`.
 *   - The object store is `moto` on this host (`moto[server]==5.2.7` with `botocore==1.45.6`, the pin that keeps the
 *     resolution from drifting). It speaks S3 over HTTP, so every durable call of the probe is a real request with a
 *     real body. It does not verify the signatures it is sent, and it keeps every object in memory, so it says
 *     nothing about authorization or about the latency of a store that goes to disk: both limits travel into the
 *     evidence boundary of the document.
 *
 * It is a stand-in for the deployment's stores, not the deployment's stores: a probe of a real node has to run
 * against that node's MySQL and object store (docs/ops/aaas-capacity-baseline.md §4).
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPool, type Pool } from 'mysql2/promise'

import { MySqlLeaseStore } from '../src/tenant-state/mysql-lease-store.ts'
import { resolveS3Target, S3DurableStore, signS3Request, type S3Addressing } from '../src/tenant-state/s3-durable-store.ts'

export interface RealTopologyOptions {
  /** The MySQL image. The probe uses the one this host already has; nothing is pulled. */
  readonly mysqlImage?: string
  /** The database the privileged role creates and the application role is granted. */
  readonly database?: string
  /** The application role: an identifier of `[A-Za-z0-9_]`, quoted without a driver helper. */
  readonly appUser?: string
  /** Connections the application pool may hold. Every lease call takes one and gives it back. */
  readonly poolSize?: number
  /** The deadline of one durable request, in milliseconds. */
  readonly durableTimeoutMs?: number
  /** The port the object store listens on; a free one is picked when this is absent. */
  readonly objectStorePort?: number
  readonly log?: (line: string) => void
}

export interface RealTopologyFacts {
  readonly runId: string
  readonly mysql: {
    readonly image: string
    readonly container: string
    readonly host: string
    readonly port: number
    readonly database: string
    readonly applicationRole: string
    readonly poolSize: number
    /** The application role was refused a `CREATE TABLE`: the schema is owned by the privileged role alone. */
    readonly applicationRoleCannotCreate: boolean
  }
  readonly objectStore: {
    readonly kind: 'moto'
    readonly endpoint: string
    readonly bucket: string
    readonly region: string
    readonly addressing: S3Addressing
    readonly timeoutMs: number
    readonly verifiesSignatures: false
    readonly objectsInMemory: true
  }
}

export interface RealTopology {
  readonly runId: string
  readonly leases: MySqlLeaseStore
  readonly durable: S3DurableStore
  readonly pool: Pool
  readonly facts: RealTopologyFacts
  /** Removes the container, its volume and the object store. Safe to call twice. */
  down(): Promise<void>
  /** What is left of this run on the host: containers and object-store processes. */
  leftovers(): { containers: string[]; processes: string[] }
}

const DEFAULT_IMAGE = 'mysql:8.4'
const DEFAULT_DATABASE = 'gotry_capacity'
const DEFAULT_APP_USER = 'gotry_capacity_app'
const DEFAULT_POOL_SIZE = 16
const DEFAULT_DURABLE_TIMEOUT_MS = 60_000
const REGION = 'us-east-1'
const ADDRESSING: S3Addressing = 'path'
/** moto does not look at the credentials it is sent; they only have to be well-formed, and they are not anybody's. */
const ACCESS_KEY_ID = 'capacity-probe'
const SECRET_ACCESS_KEY = 'capacity-probe-not-a-secret'

function identifier(name: string, value: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(value)) throw new Error(`tenant-capacity-topology: ${name} must be an identifier of [A-Za-z0-9_], got ${JSON.stringify(value)}`)
  return value
}

function docker(args: string[], timeoutMs = 120_000): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw new Error(`docker ${args.join(' ')} could not run: ${result.error.message}`)
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function dockerOrThrow(args: string[], timeoutMs?: number): { stdout: string; stderr: string } {
  const result = docker(args, timeoutMs)
  if (result.status !== 0) throw new Error(`docker ${args.join(' ')} failed with exit ${String(result.status)}: ${result.stderr.trim().slice(-600)}`)
  return result
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('tenant-capacity-topology: no free port'))))
    })
  })
}

async function waitFor<T>(label: string, probe: () => Promise<T>, accept: (value: T) => boolean, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs
  let last = 'nothing yet'
  for (;;) {
    try {
      const value = await probe()
      if (accept(value)) return
      last = `answered ${JSON.stringify(value).slice(0, 120)}`
    } catch (error) {
      last = (error as Error).message.slice(0, 200)
    }
    if (Date.now() > until) throw new Error(`tenant-capacity-topology: timed out after ${timeoutMs} ms waiting for ${label} (${last})`)
    await sleep(500)
  }
}

/** Brings the topology up: MySQL first (it takes the longest), then the object store. Every failure tears down what was started. */
export async function startRealTopology(options: RealTopologyOptions = {}): Promise<RealTopology> {
  const log = options.log ?? (() => undefined)
  const image = options.mysqlImage ?? DEFAULT_IMAGE
  const database = identifier('database', options.database ?? DEFAULT_DATABASE)
  const appUser = identifier('appUser', options.appUser ?? DEFAULT_APP_USER)
  const poolSize = options.poolSize ?? DEFAULT_POOL_SIZE
  const timeoutMs = options.durableTimeoutMs ?? DEFAULT_DURABLE_TIMEOUT_MS
  if (!Number.isSafeInteger(poolSize) || poolSize < 1) throw new RangeError('tenant-capacity-topology: poolSize must be a positive integer')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError('tenant-capacity-topology: durableTimeoutMs must be a positive integer')

  const runId = `gotry-capacity-${process.pid.toString(36)}-${Date.now().toString(36)}`
  const container = `${runId}-mysql`
  const rootPassword = randomBytes(16).toString('hex')
  const appPassword = randomBytes(16).toString('hex')
  const bucket = `gotry-capacity-${process.pid.toString(36)}-${Date.now().toString(36)}`
  const port = options.objectStorePort ?? await freePort()
  const endpoint = `http://127.0.0.1:${port}`

  let objectStore: ChildProcess | null = null
  let pool: Pool | null = null
  let mysqlPort = 0
  let applicationRoleCannotCreate = false

  const down = async (): Promise<void> => {
    const child = objectStore
    objectStore = null
    if (child?.pid) {
      // The whole process group: uvx starts the server as a child, and killing the parent alone would leave it behind.
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          process.kill(child.pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
    }
    const closing = pool
    pool = null
    if (closing) await closing.end().catch(() => undefined)
    if (mysqlPort > 0 || docker(['inspect', container]).status === 0) {
      // `-v` takes the anonymous volume of the datadir with it, so nothing of the run stays on the host's disk.
      docker(['rm', '-f', '-v', container], 120_000)
    }
  }

  try {
    log(`starting ${image} as ${container} on a random loopback port`)
    dockerOrThrow([
      'run', '-d', '--name', container,
      '-e', `MYSQL_ROOT_PASSWORD=${rootPassword}`,
      '-e', `MYSQL_ROOT_HOST=%`,
      '-e', `MYSQL_DATABASE=${database}`,
      '-v', '/var/lib/mysql',
      '-p', '127.0.0.1::3306',
      image,
    ], 300_000)
    const published = dockerOrThrow(['port', container, '3306/tcp']).stdout.trim().split('\n')[0]?.trim() ?? ''
    mysqlPort = Number(published.slice(published.lastIndexOf(':') + 1))
    if (!Number.isSafeInteger(mysqlPort) || mysqlPort <= 0) throw new Error(`tenant-capacity-topology: could not read the published port of ${container} from ${JSON.stringify(published)}`)

    // `caching_sha2_password` over a plain connection needs the server's public key to send the password. That is this
    // host's own bridge to its own container; a deployment connects over TLS instead (same note as the UAT verifier).
    const connection = { host: '127.0.0.1', port: mysqlPort, database, allowPublicKeyRetrieval: true }
    const rootPool = createPool({ ...connection, user: 'root', password: rootPassword, connectionLimit: 2 })
    try {
      await waitFor('the MySQL server to answer', async () => { await rootPool.query('SELECT 1'); return 'ok' }, value => value === 'ok', 180_000)
      // The privileged role's whole job: the application role, its grants, and the schema with its invariant triggers.
      const conn = await rootPool.getConnection()
      try {
        await conn.query(`CREATE USER IF NOT EXISTS '${appUser}'@'%' IDENTIFIED BY ?`, [appPassword])
        await conn.query(`ALTER USER '${appUser}'@'%' IDENTIFIED BY ?`, [appPassword])
        await conn.query(`GRANT SELECT, INSERT, UPDATE ON \`${database}\`.* TO '${appUser}'@'%'`)
      } finally {
        conn.release()
      }
      await new MySqlLeaseStore({ pool: rootPool }).ensureSchema()
      log(`the privileged role applied the lease schema; the application role ${appUser} has SELECT, INSERT and UPDATE on ${database}`)
    } finally {
      await rootPool.end().catch(() => undefined)
    }

    pool = createPool({ ...connection, user: appUser, password: appPassword, connectionLimit: poolSize, waitForConnections: true, queueLimit: 0 })
    try {
      await pool.query(`CREATE TABLE gotry_capacity_denied (id INT)`)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code !== 'ER_TABLEACCESS_DENIED_ERROR' && code !== 'ER_DBACCESS_DENIED_ERROR') throw error
      applicationRoleCannotCreate = true
    }
    if (!applicationRoleCannotCreate) throw new Error('tenant-capacity-topology: the application role was allowed to create a table, so this run would not be the two-role topology the F-4 decision asks for')

    log(`starting moto on ${endpoint} and creating the bucket ${bucket}`)
    objectStore = spawn('uvx', ['--from', 'moto[server]==5.2.7', '--with', 'botocore==1.45.6', 'moto_server', '-p', String(port), '-H', '127.0.0.1'], {
      env: { ...process.env, UV_HTTP_TIMEOUT: '120' },
      detached: true,
      stdio: 'ignore',
    })
    objectStore.unref()
    await waitFor('the object store to answer', async () => (await fetch(endpoint, { signal: AbortSignal.timeout(2_000) })).status, status => status < 500, 240_000)

    const target = resolveS3Target({ endpoint, bucket, region: REGION, credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY }, addressing: ADDRESSING, timeoutMs })
    const signed = signS3Request(target, { method: 'PUT', date: new Date() })
    const created = await fetch(signed.url, { method: 'PUT', headers: signed.headers, signal: AbortSignal.timeout(timeoutMs) })
    if (![200, 201, 204, 409].includes(created.status)) throw new Error(`tenant-capacity-topology: creating the bucket ${bucket} answered ${created.status}`)

    const leases = new MySqlLeaseStore({ pool })
    const durable = new S3DurableStore({
      endpoint, bucket, region: REGION,
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
      addressing: ADDRESSING, timeoutMs,
    })
    return {
      runId,
      leases,
      durable,
      pool,
      facts: {
        runId,
        mysql: { image, container, host: '127.0.0.1', port: mysqlPort, database, applicationRole: appUser, poolSize, applicationRoleCannotCreate },
        objectStore: { kind: 'moto', endpoint, bucket, region: REGION, addressing: ADDRESSING, timeoutMs, verifiesSignatures: false, objectsInMemory: true },
      },
      down,
      leftovers: () => ({
        containers: docker(['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n').map(line => line.trim()).filter(name => name.startsWith(runId)),
        // By the port this run was given: `pgrep -f` never matches itself, and the pattern names this run's server and nothing else.
        processes: spawnSync('pgrep', ['-f', `moto_server -p ${port}`], { encoding: 'utf8' }).stdout.split('\n').map(line => line.trim()).filter(Boolean),
      }),
    }
  } catch (error) {
    await down()
    throw error
  }
}
