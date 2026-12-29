/**
 * The seam between the orchestrator of the UAT drill and the machines that run its nodes.
 *
 * `HostDriver` is what the orchestrator needs from a host: bring the topology up and down, start, stop, kill and
 * restart a node, cut a node off the drill network and connect it again, make the durable store unreachable from a
 * node, read a node's structured log, and run the in-network helper. Everything above it is the same for a laptop and
 * for a rack of machines; everything below it is how this host does it.
 *
 * `DockerHostDriver` is the implementation that runs: containers of one host stand in for the nodes, so the network
 * between them, the MySQL they share and the durable store they share are real, and the hosts are not. The durable
 * store is an S3-compatible server this driver starts on the host (moto, bound to every interface so the containers
 * reach it at `host.docker.internal`), or the shared volume of the `dir` mode.
 *
 * A driver for real nodes (one process per host over ssh, or an orchestrator's own API) is a separate file:
 * `aaas-uat-ssh-host-driver.ts` is that driver for ssh and for processes of this host. No node operation of the
 * orchestrator names a container, a volume or `docker`.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { resolveS3Target, signS3Request, type S3Addressing } from '../src/tenant-state/s3-durable-store.ts'
import { redactJsonLines, redactSecrets, secretValuesOf } from './aaas-uat-redaction.ts'

export interface HostDriver {
  readonly kind: string
  /** Brings the topology up and waits until every node can serve. */
  up(): Promise<void>
  /** Removes every node and every volume of the run. */
  down(): Promise<void>
  /** The node ids of the topology: the lease store and the replicas. */
  nodes(): Promise<string[]>
  start(node: string): Promise<void>
  /** A graceful stop: the node is asked to hand its tenants off, and is taken down after `graceMs`. */
  stop(node: string, graceMs?: number): Promise<void>
  /** The node dies at once: no handoff, no final image. */
  kill(node: string): Promise<void>
  /** A graceful stop followed by a start. */
  restart(node: string, graceMs?: number): Promise<void>
  /** Cuts the node off the drill network: the lease store, the other replicas and everything else are out of reach. */
  disconnect(node: string): Promise<void>
  reconnect(node: string): Promise<void>
  /**
   * Makes the durable store unreachable from one node, and reachable again. This is the shared-volume stand-in of an
   * outage: a node that is cut off the network cannot reach an object store either, so an object store needs no
   * per-node form of this.
   */
  storeUnreachable(node: string): Promise<void>
  storeReachable(node: string): Promise<void>
  /** Takes the durable store away from every node and gives it back: the object store stops answering, or every node's mount point is pointed away. */
  storeDown(): Promise<void>
  storeUp(): Promise<void>
  /**
   * The structured log this node wrote into the shared log volume. What comes back carries no credential: only the
   * string literals of a line are rewritten, so a log without one is returned byte for byte and every line stays
   * parseable (aaas-uat-redaction.ts).
   */
  readLog(node: string): Promise<string>
  isRunning(node: string): Promise<boolean>
  /** The node that runs the replica the lease record names as `owner`. */
  nodeOf(owner: string): Promise<string>
  /** Runs the in-network helper (`aaas-uat-verifier.ts`) with these arguments and returns what it printed and how it ended. */
  helper(args: readonly string[], env?: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }>
  /** What is left of the run on this host: containers, volumes and processes this run started. */
  leftovers(): Promise<{ containers: string[]; volumes: string[]; processes: string[] }>
  /** What the run was, for the verdict: the machines, the shared services and how each fault was injected. A driver that has nothing to add leaves it out. */
  describe?(): Record<string, unknown>
}

export interface DockerHostDriverOptions {
  readonly runId: string
  /** The repository root: the topology is `ops/aaas-uat` under it and the sources are mounted from its `ts`. */
  readonly repoRoot: string
  readonly image: string
  readonly nodes: readonly string[]
  readonly mysqlRootPassword: string
  readonly mysqlAppUser: string
  readonly mysqlAppPassword: string
  readonly mysqlDatabase: string
  /** What every node of the topology needs in its environment; passed to compose and to the helper. */
  readonly environment: Record<string, string>
  /** Which durable store the topology runs against. */
  readonly durableKind: 'dir' | 's3'
  /** The S3-compatible server this driver starts on the host, when the durable store is an object store. */
  readonly objectStore?: ObjectStoreConfig
  /** How the "object store down" fault takes the store away: stop it from answering (the default) or restart it. */
  readonly storageFault?: 'freeze' | 'restart'
  /** Rebuild the replica image even when it exists. */
  readonly rebuildImage?: boolean
  readonly log?: (line: string) => void
}

export interface ObjectStoreConfig {
  /** The port the server listens on, on this host. */
  readonly port: number
  /** What this host itself uses to reach it — the bucket is created through this one. */
  readonly hostEndpoint: string
  /** What a container uses to reach it. */
  readonly containerEndpoint: string
  readonly bucket: string
  readonly region: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly addressing: S3Addressing
  readonly timeoutMs: number
}

const DEFAULT_GRACE_MS = 30_000
/** The node image the topology is built on; the drill uses only images this host already has. */
const BASE_IMAGE = 'node:24.20.0-bookworm'

export class DockerHostDriver implements HostDriver {
  readonly kind = 'docker'
  private readonly options: DockerHostDriverOptions
  private readonly composeFile: string
  private readonly tsDir: string
  private readonly network: string
  private readonly durableVolume: string
  private readonly logsVolume: string
  /** Every credential value this driver holds: nothing it prints may carry one (aaas-uat-redaction.ts). */
  private readonly secrets: readonly string[]
  private objectStore: ChildProcess | null = null

  constructor(options: DockerHostDriverOptions) {
    this.options = options
    this.secrets = [...new Set([
      options.mysqlRootPassword,
      options.mysqlAppPassword,
      options.objectStore?.secretAccessKey,
      ...secretValuesOf(options.environment),
    ].filter((value): value is string => typeof value === 'string'))]
    this.composeFile = join(options.repoRoot, 'ops', 'aaas-uat', 'docker-compose.yml')
    this.tsDir = join(options.repoRoot, 'ts')
    this.network = `${options.runId}_uat`
    this.durableVolume = `${options.runId}_durable`
    this.logsVolume = `${options.runId}_logs`
  }

  /** The container name of a node: a replica's id is its container name, so the lease record says where it runs. */
  containerOf(node: string): string {
    return `${this.options.runId}-${node}`
  }

  /** The node id of a container name, or the name itself when it belongs to another run. */
  nodeOf(owner: string): Promise<string> {
    const prefix = `${this.options.runId}-`
    return Promise.resolve(owner.startsWith(prefix) ? owner.slice(prefix.length) : owner)
  }

  async up(): Promise<void> {
    await this.ensureImage()
    if (this.options.objectStore) {
      // The bucket is a deployment act: it exists before any replica can ask for a lease, and the product never
      // creates it. The request is signed the way the binding signs its own.
      this.note(`starting the S3-compatible server on port ${this.options.objectStore.port} and creating the bucket ${this.options.objectStore.bucket}`)
      this.startObjectStore()
      await this.waitForObjectStore('the object store to answer')
      await this.createBucket()
    }
    const compose = (...args: string[]): void => { this.docker(['compose', '-f', this.composeFile, '-p', this.options.runId, ...args], 300_000) }
    // The lease store first: the schema is applied by the privileged role before any replica can ask for a lease.
    compose('up', '-d', 'mysql')
    await this.waitFor('the MySQL container to be healthy', () => this.healthOf('mysql'), status => status === 'healthy', 180_000)
    const schema = this.helperSync(['schema'])
    if (schema.status !== 0) throw this.fail(`applying the lease schema failed with exit ${schema.status}: ${schema.stderr.trim().slice(-600)}`)
    compose('up', '-d')
    for (const node of this.options.nodes.filter(entry => entry !== 'mysql')) {
      await this.waitFor(`replica ${node} to log its start`, async () => (await this.readLog(node)).includes('"t":"start"'), started => started, 120_000)
    }
  }

  async down(): Promise<void> {
    this.killObjectStore()
    this.docker(['compose', '-f', this.composeFile, '-p', this.options.runId, 'down', '-v', '--remove-orphans'], 300_000)
    // The helper containers mount the durable and the log volume before compose ever declared them, and a volume that
    // came into being that way carries no compose label: `down -v` does not know it. Remove this run's volumes by name.
    for (const volume of [this.durableVolume, this.logsVolume, `${this.options.runId}_mysql`]) {
      this.tryDocker(['volume', 'rm', volume])
    }
  }

  async nodes(): Promise<string[]> {
    return [...this.options.nodes]
  }

  async start(node: string): Promise<void> {
    this.docker(['start', this.containerOf(node)])
  }

  async stop(node: string, graceMs = DEFAULT_GRACE_MS): Promise<void> {
    this.docker(['stop', '-t', String(Math.ceil(graceMs / 1000)), this.containerOf(node)], graceMs + 60_000)
  }

  async kill(node: string): Promise<void> {
    this.docker(['kill', this.containerOf(node)])
  }

  async restart(node: string, graceMs = DEFAULT_GRACE_MS): Promise<void> {
    this.docker(['restart', '-t', String(Math.ceil(graceMs / 1000)), this.containerOf(node)], graceMs + 120_000)
  }

  async disconnect(node: string): Promise<void> {
    this.docker(['network', 'disconnect', this.network, this.containerOf(node)])
  }

  async reconnect(node: string): Promise<void> {
    this.docker(['network', 'connect', this.network, this.containerOf(node)])
  }

  async storeUnreachable(node: string): Promise<void> {
    // A mount point that points at itself: every path through it fails with ELOOP, which is not one of the "nothing
    // is there" answers of DirDurableStore, so a read fails typed instead of looking like an empty lineage.
    this.docker(['exec', this.containerOf(node), 'ln', '-sfn', '/durable', '/durable'])
  }

  async storeReachable(node: string): Promise<void> {
    this.docker(['exec', this.containerOf(node), 'ln', '-sfn', '/srv/shared/live', '/durable'])
  }

  async storeDown(): Promise<void> {
    if (this.options.objectStore) {
      // moto keeps every object in memory: a restart would destroy the tenant's durable copies, which is a different
      // fault (and the drill reports it as the data loss it is). Stopping the process from answering is what an
      // outage looks like to a client whose data survives it.
      if (this.options.storageFault === 'restart') this.killObjectStore()
      else this.signalObjectStore('SIGSTOP')
      return
    }
    for (const node of this.options.nodes.filter(entry => entry !== 'mysql')) await this.storeUnreachable(node)
  }

  async storeUp(): Promise<void> {
    if (this.options.objectStore) {
      if (this.options.storageFault === 'restart') {
        this.startObjectStore()
        await this.waitForObjectStore('the object store to answer again')
        await this.createBucket()
        return
      }
      this.signalObjectStore('SIGCONT')
      return
    }
    for (const node of this.options.nodes.filter(entry => entry !== 'mysql')) await this.storeReachable(node)
  }

  async readLog(node: string): Promise<string> {
    if (node === 'mysql') return ''
    const container = this.containerOf(node)
    const scratch = mkdtempSync(join(tmpdir(), 'aaas-uat-log-'))
    const file = join(scratch, 'log.jsonl')
    try {
      // `docker cp` reads a running and a stopped container alike, which a replica that was killed or stopped needs.
      const copied = this.tryDocker(['cp', `${container}:/srv/logs/${container}.jsonl`, file])
      // The orchestrator parses this line by line and drops a line it cannot parse, so the log is redacted as JSON
      // lines: a value that ends a string must not take the closing quote with it.
      return copied.status === 0 ? redactJsonLines(readFileSync(file, 'utf8'), this.secrets) : ''
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  async isRunning(node: string): Promise<boolean> {
    return this.probe(['inspect', '-f', '{{.State.Running}}', this.containerOf(node)]).stdout.trim() === 'true'
  }

  async helper(args: readonly string[], env: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
    return this.helperSync(args, env)
  }

  async leftovers(): Promise<{ containers: string[]; volumes: string[]; processes: string[] }> {
    // By name, not by compose label: a volume the helper containers mounted into existence has no label, and a check
    // that filtered on labels would call a leaked volume clean.
    const containers = this.docker(['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n').map(line => line.trim()).filter(name => name.startsWith(`${this.options.runId}-`))
    const volumes = this.docker(['volume', 'ls', '--format', '{{.Name}}']).stdout.split('\n').map(line => line.trim()).filter(name => name.startsWith(`${this.options.runId}_`))
    // The object store of this run, by the port it was given: `pgrep -f` never matches itself, and the pattern names
    // this run's server and nothing else.
    const port = this.options.objectStore?.port
    const processes = port === undefined
      ? []
      : spawnSync('pgrep', ['-f', `moto_server -p ${port}`], { encoding: 'utf8' }).stdout.split('\n').map(line => line.trim()).filter(Boolean)
    return { containers, volumes, processes }
  }

  // ---- the S3-compatible server of the topology ---------------------------------------------------

  private startObjectStore(): void {
    const store = this.options.objectStore
    if (!store) return
    // Bound to every interface, or a container cannot reach it; the pin on botocore keeps the resolution from drifting.
    const child = spawn('uvx', ['--from', 'moto[server]==5.2.7', '--with', 'botocore==1.45.6', 'moto_server', '-p', String(store.port), '-H', '0.0.0.0'], {
      env: { ...process.env, UV_HTTP_TIMEOUT: '120' },
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    this.objectStore = child
  }

  private killObjectStore(): void {
    const child = this.objectStore
    this.objectStore = null
    if (!child?.pid) return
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

  private signalObjectStore(signal: NodeJS.Signals): void {
    const child = this.objectStore
    if (!child?.pid) throw this.fail('the object store of this run is not running')
    process.kill(-child.pid, signal)
  }

  private async waitForObjectStore(label: string): Promise<void> {
    const store = this.options.objectStore
    if (!store) return
    const until = Date.now() + 240_000
    for (;;) {
      try {
        const response = await fetch(store.hostEndpoint, { signal: AbortSignal.timeout(2_000) })
        if (response.status < 500) return
      } catch {
        // Not answering yet.
      }
      if (Date.now() > until) throw this.fail(`timed out after 240000 ms waiting for ${label}`)
      await sleep(500)
    }
  }

  /** The bucket, created the way a deployment creates it: one signed request, before any replica exists. */
  private async createBucket(): Promise<void> {
    const store = this.options.objectStore
    if (!store) return
    const target = resolveS3Target({
      endpoint: store.hostEndpoint,
      bucket: store.bucket,
      region: store.region,
      credentials: { accessKeyId: store.accessKeyId, secretAccessKey: store.secretAccessKey },
      addressing: store.addressing,
      timeoutMs: store.timeoutMs,
    })
    const signed = signS3Request(target, { method: 'PUT', date: new Date() })
    const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, signal: AbortSignal.timeout(store.timeoutMs) })
    if (![200, 201, 204, 409].includes(response.status)) {
      throw this.fail(`creating the bucket ${store.bucket} answered ${response.status}`)
    }
  }

  // ---- docker ------------------------------------------------------------------------------------

  private composeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      RUN_ID: this.options.runId,
      TS_DIR: this.tsDir,
      REPLICA_IMAGE: this.options.image,
      MYSQL_ROOT_PASSWORD: this.options.mysqlRootPassword,
      MYSQL_APP_USER: this.options.mysqlAppUser,
      MYSQL_APP_PASSWORD: this.options.mysqlAppPassword,
      MYSQL_DATABASE: this.options.mysqlDatabase,
      ...this.options.environment,
      ...extra,
    }
  }

  private ensureImage(): Promise<void> {
    const exists = this.tryDocker(['image', 'inspect', this.options.image]).status === 0
    if (exists && !this.options.rebuildImage) return Promise.resolve()
    // What the base image is on this host is an answer this driver acts on (`--platform`), so it is parsed, not reported.
    // The build is pinned to the platform of the node image this host already has, so nothing is pulled: without the
    // pin a builder resolves the tag for the host's platform and fetches a variant this machine never had.
    const base = this.probe(['image', 'inspect', BASE_IMAGE, '--format', '{{.Os}}/{{.Architecture}}']).stdout.trim()
    if (!base) throw this.fail(`the base image ${BASE_IMAGE} is not on this host; the drill uses only images this host already has`)
    this.note(`building ${this.options.image} for ${base} (a Linux install of better-sqlite3, mysql2 and tsx; the host's node_modules is never mounted)`)
    this.docker(['build', '--platform', base, '-t', this.options.image, '-f', join(this.options.repoRoot, 'ops', 'aaas-uat', 'Dockerfile'), join(this.options.repoRoot, 'ops', 'aaas-uat')], 900_000)
    return Promise.resolve()
  }

  private helperSync(args: readonly string[], env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
    const mounts = [
      '-v', `${this.tsDir}/src:/app/ts/src:ro`,
      '-v', `${this.tsDir}/scripts:/app/ts/scripts:ro`,
      '-v', `${this.tsDir}/package.json:/app/ts/package.json:ro`,
      '-v', `${this.durableVolume}:/srv/shared`,
      '-v', `${this.logsVolume}:/srv/logs`,
    ]
    const environment = Object.entries({ ...this.options.environment, ...env }).flatMap(([name, value]) => ['-e', `${name}=${value}`])
    return this.tryDocker([
      'run', '--rm', '--network', this.network, ...mounts, ...environment,
      this.options.image, 'node', '--import', 'tsx', '/app/ts/scripts/aaas-uat-verifier.ts', ...args,
    ], 300_000, [...this.secrets, ...secretValuesOf(env)])
  }

  private healthOf(node: string): string {
    return this.probe(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', this.containerOf(node)]).stdout.trim()
  }

  private async waitFor<T>(label: string, probe: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const value = await probe()
      if (accept(value)) return
      if (Date.now() > until) throw this.fail(`timed out after ${timeoutMs} ms waiting for ${label}`)
      await sleep(500)
    }
  }

  private note(line: string): void {
    this.options.log?.(this.redact(line))
  }

  /** No error leaves this driver with a credential in its message, whatever the text it was built from carried. */
  private fail(message: string): Error {
    return new Error(this.redact(message))
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secrets)
  }

  private docker(args: string[], timeoutMs = 120_000): { status: number; stdout: string; stderr: string } {
    const result = this.tryDocker(args, timeoutMs)
    if (result.status !== 0) {
      // The stderr is redacted already; the command is formatted here, and it is the part that carries `-e NAME=value`.
      throw this.fail(`docker ${args.join(' ')} failed with exit ${String(result.status)}: ${result.stderr.trim().slice(-600)}`)
    }
    return result
  }

  /**
   * A question whose answer this driver acts on (`true`, `healthy`, `linux/arm64`). The answer is parsed, never
   * reported, so it is read as docker printed it: a credential that happens to be a substring of one of those tokens
   * must not be able to change what the driver decides. Nothing a probe prints leaves this driver.
   */
  private probe(args: string[]): { status: number; stdout: string; stderr: string } {
    return this.tryDocker(args, 120_000, null)
  }

  private tryDocker(args: string[], timeoutMs = 120_000, secrets: readonly string[] | null = this.secrets): { status: number; stdout: string; stderr: string } {
    const result = spawnSync('docker', args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: this.composeEnv(),
    })
    const redact = (text: string): string => (secrets === null ? text : redactSecrets(text, secrets))
    if (result.error) throw new Error(redact(`docker ${args.join(' ')} could not run: ${result.error.message}`))
    // What a child printed is redacted where it leaves this driver: the orchestrator builds its own messages from it.
    return { status: result.status ?? 1, stdout: redact(result.stdout ?? ''), stderr: redact(result.stderr ?? '') }
  }
}
