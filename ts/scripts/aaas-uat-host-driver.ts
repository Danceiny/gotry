/**
 * The seam between the orchestrator of the UAT drill and the machines that run its nodes.
 *
 * `HostDriver` is what the orchestrator needs from a host: bring the topology up and down, start, stop, kill and
 * restart a node, cut a node off the drill network and connect it again, make the durable store unreachable from a
 * node, read a node's structured log, and run the in-network helper. Everything above it is the same for a laptop and
 * for a rack of machines; everything below it is how this host does it.
 *
 * `DockerHostDriver` is the implementation that runs: containers of one host stand in for the nodes, so the network
 * between them, the MySQL they share and the volume they share are real, and the hosts are not.
 *
 * A driver for real nodes (one process per host over ssh, or an orchestrator's own API) is deliberately NOT written
 * here: it is the seam, and the run on real nodes has to be executed by the deployment side (docs/ops/aaas-uat-drill.md
 * lists what such a driver has to do). No node operation of the orchestrator names a container, a volume or `docker`.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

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
   * Makes the durable store unreachable from one node, and reachable again. With an object store this is the store's
   * endpoint or credentials; with the shared volume of this topology it is the node's mount point (see the doc).
   */
  storeUnreachable(node: string): Promise<void>
  storeReachable(node: string): Promise<void>
  /** The structured log this node wrote into the shared log volume. */
  readLog(node: string): Promise<string>
  isRunning(node: string): Promise<boolean>
  /** The node that runs the replica the lease record names as `owner`. */
  nodeOf(owner: string): Promise<string>
  /** Runs the in-network helper (`aaas-uat-verifier.ts`) with these arguments and returns what it printed and how it ended. */
  helper(args: readonly string[], env?: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }>
  /** What is left of the run on this host: containers and volumes. */
  leftovers(): Promise<{ containers: string[]; volumes: string[] }>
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
  /** Rebuild the replica image even when it exists. */
  readonly rebuildImage?: boolean
  readonly log?: (line: string) => void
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

  constructor(options: DockerHostDriverOptions) {
    this.options = options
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
    const compose = (...args: string[]): void => { this.docker(['compose', '-f', this.composeFile, '-p', this.options.runId, ...args], 300_000) }
    // The lease store first: the schema is applied by the privileged role before any replica can ask for a lease.
    compose('up', '-d', 'mysql')
    await this.waitFor('the MySQL container to be healthy', () => this.healthOf('mysql'), status => status === 'healthy', 180_000)
    const schema = this.helperSync(['schema'])
    if (schema.status !== 0) throw new Error(`applying the lease schema failed with exit ${schema.status}: ${schema.stderr.trim().slice(-600)}`)
    compose('up', '-d')
    for (const node of this.options.nodes.filter(entry => entry !== 'mysql')) {
      await this.waitFor(`replica ${node} to log its start`, async () => (await this.readLog(node)).includes('"t":"start"'), started => started, 120_000)
    }
  }

  async down(): Promise<void> {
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

  async readLog(node: string): Promise<string> {
    if (node === 'mysql') return ''
    const container = this.containerOf(node)
    const scratch = mkdtempSync(join(tmpdir(), 'aaas-uat-log-'))
    const file = join(scratch, 'log.jsonl')
    try {
      // `docker cp` reads a running and a stopped container alike, which a replica that was killed or stopped needs.
      const copied = this.tryDocker(['cp', `${container}:/srv/logs/${container}.jsonl`, file])
      return copied.status === 0 ? readFileSync(file, 'utf8') : ''
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  async isRunning(node: string): Promise<boolean> {
    return this.tryDocker(['inspect', '-f', '{{.State.Running}}', this.containerOf(node)]).stdout.trim() === 'true'
  }

  async helper(args: readonly string[], env: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
    return this.helperSync(args, env)
  }

  async leftovers(): Promise<{ containers: string[]; volumes: string[] }> {
    // By name, not by compose label: a volume the helper containers mounted into existence has no label, and a check
    // that filtered on labels would call a leaked volume clean.
    const containers = this.docker(['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n').map(line => line.trim()).filter(name => name.startsWith(`${this.options.runId}-`))
    const volumes = this.docker(['volume', 'ls', '--format', '{{.Name}}']).stdout.split('\n').map(line => line.trim()).filter(name => name.startsWith(`${this.options.runId}_`))
    return { containers, volumes }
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
    // The build is pinned to the platform of the node image this host already has, so nothing is pulled: without the
    // pin a builder resolves the tag for the host's platform and fetches a variant this machine never had.
    const base = this.tryDocker(['image', 'inspect', BASE_IMAGE, '--format', '{{.Os}}/{{.Architecture}}']).stdout.trim()
    if (!base) throw new Error(`the base image ${BASE_IMAGE} is not on this host; the drill uses only images this host already has`)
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
    ], 300_000)
  }

  private healthOf(node: string): string {
    return this.tryDocker(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', this.containerOf(node)]).stdout.trim()
  }

  private async waitFor<T>(label: string, probe: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const value = await probe()
      if (accept(value)) return
      if (Date.now() > until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)
      await sleep(500)
    }
  }

  private note(line: string): void {
    this.options.log?.(line)
  }

  private docker(args: string[], timeoutMs = 120_000): { status: number; stdout: string; stderr: string } {
    const result = this.tryDocker(args, timeoutMs)
    if (result.status !== 0) {
      throw new Error(`docker ${args.join(' ')} failed with exit ${String(result.status)}: ${result.stderr.trim().slice(-600)}`)
    }
    return result
  }

  private tryDocker(args: string[], timeoutMs = 120_000): { status: number; stdout: string; stderr: string } {
    const result = spawnSync('docker', args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: this.composeEnv(),
    })
    if (result.error) throw new Error(`docker ${args.join(' ')} could not run: ${result.error.message}`)
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}
