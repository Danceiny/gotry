/**
 * The host driver for real nodes: one replica process per host, reached over ssh (docs/ops/aaas-uat-drill.md §6).
 *
 * It is the implementation of `HostDriver` the drill left open. Every node operation of the orchestrator is the same
 * as with `DockerHostDriver`; what changes is what is below the seam:
 *
 *   - A node is a host. The driver opens an ssh connection (or, for a target of `local`, a process of this host — the
 *     equivalent for a machine without sshd) and runs the drill's own tools there: `aaas-uat-node-relay.ts` and
 *     `aaas-uat-replica.ts` of the gotry checkout that host already has. It uploads no code and installs nothing; the
 *     preflight checks the checkout, its dependencies and its commit.
 *   - A replica's environment travels over the ssh channel's stdin into a file of mode 0600 inside a directory of
 *     mode 0700, and the process sources that file. No credential is ever an argument of a command line, so none can
 *     be read from `ps`; nothing this driver logs, prints or throws contains one — every message it formats goes
 *     through `aaas-uat-redaction.ts`, the rules the container driver uses too.
 *   - Every connection to a shared service goes through a forwarder on the node that owns the connection (see
 *     `aaas-uat-node-relay.ts`): the replica is given `127.0.0.1:<port>`, and "cut this node off", "the lease store is
 *     down" and "the object store is down" are that forwarder dropping its connections and refusing new ones. No root,
 *     no firewall, and in `external` mode nobody else's MySQL or object store is touched.
 *   - The shared services are not owned by this driver. `external` takes the endpoints, the database and the
 *     credentials from the environment and only connects: it creates no role, no table and no bucket, and it refuses
 *     to start when a precondition is missing. `local` starts a MySQL container and an S3-compatible server on this
 *     host for a rehearsal, the way `DockerHostDriver` does.
 *
 * It is a tool, not product code, and it is not in `scripts/run-all-tests.sh`.
 *
 * Environment (the drill reads it; `aaas-uat-drill.ts --driver ssh`):
 *   AAAS_UAT_SSH_NODES        `r1=user@host-a,r2=user@host-b,r3=local` — a node id and its ssh target, or `local`
 *   AAAS_UAT_SSH_REPO         the gotry checkout of the same commit on the ssh nodes
 *   AAAS_UAT_SSH_WORK_DIR     base directory of a run's files on every node (default `/tmp/aaas-uat`; a run gets
 *                             `<work dir>/<runId>/<node>`, mode 0700)
 *   AAAS_UAT_SSH_OPTIONS      extra arguments of `ssh`, separated by spaces
 *   AAAS_UAT_SSH_NODE         the `node` binary on the ssh nodes (default `node`; a non-interactive ssh session often
 *                             has no `/opt/homebrew/bin` or `/usr/local/bin` in its PATH)
 *   AAAS_UAT_SSH_ALLOW_OTHER_COMMIT=1   do not refuse a node whose checkout is at another commit
 *   AAAS_UAT_SERVICES         `external` (default) or `local`
 *   external: AAAS_UAT_MYSQL_HOST / _PORT / _USER / _PASSWORD / _DATABASE, AAAS_UAT_DURABLE_ENDPOINT / _BUCKET /
 *             _REGION / _ACCESS_KEY_ID / _SECRET_ACCESS_KEY (/ _SESSION_TOKEN, / _TIMEOUT_MS, / _ADDRESSING=path)
 *   AAAS_UAT_SSH_LEASE_UPSTREAM / AAAS_UAT_SSH_DURABLE_UPSTREAM   the same services as the nodes reach them, when
 *                             that is not what this host uses (`host:port` and `http://host:port`)
 *   local:    AAAS_UAT_LOCAL_SERVICES_ADDRESS (default 127.0.0.1), AAAS_UAT_MYSQL_IMAGE (default `mysql:8.4`)
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { resolveS3Target, signS3Request, type S3Addressing } from '../src/tenant-state/s3-durable-store.ts'
import type { HostDriver } from './aaas-uat-host-driver.ts'
import { redactJsonLines, redactSecrets, secretValuesOf } from './aaas-uat-redaction.ts'

export type NodeTransport = 'ssh' | 'local'
type Link = 'open' | 'cut'

export interface SshNodeSpec {
  /** The node id of the drill (`r1`, `r2`, `r3`): a replica's id is `<runId>-<node>`, so a lease record says where it runs. */
  readonly id: string
  readonly transport: NodeTransport
  /** The ssh target (`user@host`), or `local` for a process of this host. */
  readonly target: string
  /** The gotry checkout on that host. */
  readonly repo: string
}

export interface SshHostDriverOptions {
  readonly runId: string
  /** This host's checkout: the helper runs from it, and the nodes' checkouts are held against its commit. */
  readonly repoRoot: string
  readonly nodes: readonly SshNodeSpec[]
  readonly workDir: string
  readonly sshOptions: readonly string[]
  /** The `node` binary on the ssh nodes; a local process uses the one that runs the drill. */
  readonly nodeBin?: string
  readonly services: 'external' | 'local'
  /** The address the nodes use to reach this host, when this driver starts the services. */
  readonly localAddress?: string
  readonly mysqlImage?: string
  /** What every replica needs in its environment; the shared services are named in it. */
  readonly environment: Record<string, string>
  /** The services as the nodes reach them, when that differs from the environment's endpoints. */
  readonly nodeLeaseUpstream?: { readonly host: string; readonly port: number }
  readonly nodeDurableUpstream?: { readonly host: string; readonly port: number }
  /** Where the logs collected from the nodes are kept after the run. */
  readonly evidenceDir: string
  readonly allowOtherCommit?: boolean
  readonly log?: (line: string) => void
}

interface Endpoint {
  readonly id: string
  readonly transport: NodeTransport
  readonly target: string
  readonly repo: string
  readonly nodeBin: string
  /** This endpoint's directory on its host: `<workDir>/<runId>/<id>`. */
  readonly dir: string
  readonly replicaId: string
  readonly isReplica: boolean
  lease: Link
  durable: Link
  leasePort: number
  durablePort: number
  /** What the forwarder last reported. */
  state: Record<string, string> | null
}

interface LocalServices {
  readonly container: string
  readonly leasePort: number
  readonly durablePort: number
}

const DEFAULT_GRACE_MS = 30_000
/** The S3-compatible server of a `local` rehearsal: the same pinned moto the container topology uses. */
const MOTO = ['--from', 'moto[server]==5.2.7', '--with', 'botocore==1.45.6', 'moto_server']

/** One word of a POSIX shell, however the value is spelled. */
function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n')
  return lines[lines.length - 1] ?? ''
}

function parseKeyValues(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const separator = line.indexOf('=')
    if (separator > 0) values[line.slice(0, separator)] = line.slice(separator + 1).trim()
  }
  return values
}

/** A port nothing listens on, so a service of this run cannot collide with anything else on the host. */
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

/** `http://host[:port]` to what a forwarder needs. An https endpoint is refused: a forwarder that carries bytes cannot carry TLS to a loopback address the replica does not trust. */
function plainHttpEndpoint(url: string, what: string): { host: string; port: number } {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${what} is not a URL: ${JSON.stringify(url.slice(0, 80))}`)
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${what} is ${parsed.protocol}//; the nodes reach the object store through a plain TCP forwarder on 127.0.0.1, which cannot carry TLS. Use an http endpoint, or terminate TLS in front of the store.`)
  }
  return { host: parsed.hostname, port: parsed.port === '' ? 80 : Number(parsed.port) }
}

/**
 * The nodes of `AAAS_UAT_SSH_NODES`: `r1=user@host-a,r2=local`. A `local` node is a process of this host and uses
 * this host's checkout; a node over ssh uses `AAAS_UAT_SSH_REPO`.
 */
export function sshNodesFromEnv(env: NodeJS.ProcessEnv, repoRoot: string): SshNodeSpec[] {
  const raw = env.AAAS_UAT_SSH_NODES
  if (!raw) throw new Error('AAAS_UAT_SSH_NODES is required with --driver ssh (r1=user@host-a,r2=user@host-b,r3=local)')
  const nodes = raw.split(',').map(entry => entry.trim()).filter(Boolean).map((entry) => {
    const separator = entry.indexOf('=')
    const id = separator < 0 ? entry : entry.slice(0, separator)
    const target = separator < 0 ? '' : entry.slice(separator + 1).trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) throw new Error(`AAAS_UAT_SSH_NODES: ${JSON.stringify(id)} is not a node id of [A-Za-z0-9-]`)
    if (target === 'local') return { id, transport: 'local' as const, target, repo: repoRoot }
    if (!target) throw new Error(`AAAS_UAT_SSH_NODES: node ${id} has no target (user@host or local)`)
    if (!env.AAAS_UAT_SSH_REPO) throw new Error(`AAAS_UAT_SSH_REPO is required: node ${id} is reached over ssh and runs the gotry checkout at that path`)
    return { id, transport: 'ssh' as const, target, repo: env.AAAS_UAT_SSH_REPO }
  })
  const ids = nodes.map(node => node.id)
  if (new Set(ids).size !== ids.length) throw new Error(`AAAS_UAT_SSH_NODES names a node twice: ${ids.join(', ')}`)
  return nodes
}

/**
 * The shared services as the nodes reach them, when that is not what this host uses: `AAAS_UAT_SSH_LEASE_UPSTREAM`
 * (`host:port`) and `AAAS_UAT_SSH_DURABLE_UPSTREAM` (`http://host:port`). A forwarder carries plain TCP, so the
 * object store has to answer plain HTTP on the address the nodes use.
 */
export function nodeUpstreamsFromEnv(env: NodeJS.ProcessEnv): { lease?: { host: string; port: number }; durable?: { host: string; port: number } } {
  const result: { lease?: { host: string; port: number }; durable?: { host: string; port: number } } = {}
  const lease = env.AAAS_UAT_SSH_LEASE_UPSTREAM
  if (lease) {
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(lease)
    if (!match) throw new Error(`AAAS_UAT_SSH_LEASE_UPSTREAM must be host:port, got ${JSON.stringify(lease)}`)
    result.lease = { host: match[1].startsWith('[') ? match[1].slice(1, -1) : match[1], port: Number(match[2]) }
  }
  if (env.AAAS_UAT_SSH_DURABLE_UPSTREAM) result.durable = plainHttpEndpoint(env.AAAS_UAT_SSH_DURABLE_UPSTREAM, 'AAAS_UAT_SSH_DURABLE_UPSTREAM')
  return result
}

export class SshHostDriver implements HostDriver {
  readonly kind: string
  private readonly options: SshHostDriverOptions
  private readonly replicas: Endpoint[]
  /** The helper's own forwarder, on this host: the probe shares the fate of the nodes when the lease store is cut. */
  private readonly helperHost: Endpoint
  private readonly scratch: string
  private readonly logsDir: string
  private readonly nodeFilesDir: string
  /** Every credential value this driver holds: nothing it prints may carry one (aaas-uat-redaction.ts). */
  private readonly secrets: readonly string[]
  private local: LocalServices | null = null
  private objectStore: ChildProcess | null = null
  /** The services as the nodes reach them, and as this host reaches them. */
  private lease: { host: string; port: number }
  private durable: { host: string; port: number }
  private selfLease: { host: string; port: number }
  private selfDurable: { host: string; port: number }

  constructor(options: SshHostDriverOptions) {
    this.options = options
    this.secrets = secretValuesOf(options.environment)
    if (options.nodes.length === 0) throw this.fail('the ssh driver needs at least one node')
    if (options.environment.AAAS_UAT_DURABLE_KIND !== 's3') {
      throw this.fail('the ssh driver runs against an object store (AAAS_UAT_DURABLE_KIND=s3): a shared directory across real hosts is not a fault this driver injects')
    }
    const addressing = options.environment.AAAS_UAT_DURABLE_ADDRESSING ?? 'path'
    if (addressing !== 'path') throw this.fail('the ssh driver needs AAAS_UAT_DURABLE_ADDRESSING=path: a replica reaches the store at 127.0.0.1, which is no DNS name for a virtual host')
    if (options.services === 'external') {
      const host = options.environment.AAAS_UAT_MYSQL_HOST
      if (!host) throw this.fail('AAAS_UAT_MYSQL_HOST is required with external services')
      this.selfLease = { host, port: Number(options.environment.AAAS_UAT_MYSQL_PORT ?? '3306') }
      this.selfDurable = plainHttpEndpoint(options.environment.AAAS_UAT_DURABLE_ENDPOINT ?? '', 'AAAS_UAT_DURABLE_ENDPOINT')
      this.lease = options.nodeLeaseUpstream ?? this.selfLease
      this.durable = options.nodeDurableUpstream ?? this.selfDurable
    } else {
      // The ports are chosen when the services start; every process is given its forwarder's port anyway.
      this.selfLease = this.lease = { host: '127.0.0.1', port: 0 }
      this.selfDurable = this.durable = { host: '127.0.0.1', port: 0 }
    }
    const endpoint = (id: string, transport: NodeTransport, target: string, repo: string, isReplica: boolean): Endpoint => ({
      id,
      transport,
      target,
      repo,
      nodeBin: transport === 'local' ? process.execPath : (options.nodeBin ?? 'node'),
      dir: join(options.workDir, options.runId, id),
      replicaId: `${options.runId}-${id}`,
      isReplica,
      lease: 'open',
      durable: 'open',
      leasePort: 0,
      durablePort: 0,
      state: null,
    })
    this.replicas = options.nodes.map(spec => endpoint(spec.id, spec.transport, spec.target, spec.repo, true))
    this.helperHost = endpoint('orchestrator', 'local', 'local', options.repoRoot, false)
    const transports = new Set(this.replicas.map(node => node.transport))
    this.kind = transports.has('ssh') ? (transports.size === 1 ? 'ssh' : 'ssh+local-process') : 'local-process'
    this.scratch = mkdtempSync(join(tmpdir(), 'aaas-uat-ssh-'))
    this.logsDir = join(options.evidenceDir, 'logs')
    this.nodeFilesDir = join(options.evidenceDir, 'nodes')
  }

  // ---- HostDriver --------------------------------------------------------------------------------

  async up(): Promise<void> {
    await this.preflight()
    if (this.options.services === 'local') await this.startLocalServices()
    await this.startRelay(this.helperHost)
    if (this.options.services === 'local') {
      await this.createBucket()
      await this.applySchema()
    } else {
      await this.checkExternalServices()
    }
    for (const node of this.replicas) {
      await this.startRelay(node)
      await this.startReplica(node)
    }
    for (const node of this.replicas) {
      await this.waitFor(
        `replica ${node.id} to log its start`,
        async () => (await this.readLog(node.id)).includes('"t":"start"'),
        started => started,
        120_000,
        () => this.tail(node, 'replica'),
      )
    }
  }

  async down(): Promise<void> {
    const failures: string[] = []
    for (const ep of [...this.replicas, this.helperHost]) {
      try {
        if (ep.isReplica) await this.stopProcess(ep, 'replica', DEFAULT_GRACE_MS, 'teardown')
        await this.stopProcess(ep, 'relay', 10_000, 'teardown')
        this.readRelayState(ep)
        if (await this.alive(ep, 'relay') || (ep.isReplica && await this.alive(ep, 'replica'))) {
          throw this.fail(`a process of the run is still alive on ${ep.id}`)
        }
        const removed = this.exec(ep, `rm -rf ${q(ep.dir)}`)
        if (removed.status !== 0) throw this.fail(`removing ${ep.dir} failed: ${removed.stderr.trim().slice(-300)}`)
        // The run's directory itself, when this was the last endpoint on the host: `rmdir` only removes it if it is
        // empty, so a host that still holds another endpoint's files keeps them.
        this.exec(ep, `rmdir ${q(join(this.options.workDir, this.options.runId))} 2>/dev/null || true`)
      } catch (error) {
        failures.push(`${ep.id}: ${(error as Error).message}`)
      }
    }
    try {
      this.stopLocalServices()
    } catch (error) {
      failures.push((error as Error).message)
    }
    rmSync(this.scratch, { recursive: true, force: true })
    if (failures.length > 0) throw this.fail(failures.join('; '))
  }

  async nodes(): Promise<string[]> {
    return this.replicas.map(node => node.id)
  }

  async start(node: string): Promise<void> {
    // `mysql` is not a host here: the lease store is "started" when every node can reach it again.
    if (node === 'mysql') return this.openLeaseStore()
    await this.startReplica(this.replica(node))
  }

  async stop(node: string, graceMs = DEFAULT_GRACE_MS): Promise<void> {
    if (node === 'mysql') return this.cutLeaseStore()
    await this.stopProcess(this.replica(node), 'replica', graceMs, `stopping ${node}`)
  }

  async kill(node: string): Promise<void> {
    const ep = this.replica(node)
    await this.signal(ep, 'replica', 'KILL')
    if (!(await this.waitGone(ep, 'replica', 30_000))) throw this.fail(`the replica of ${node} is still running after SIGKILL`)
  }

  async restart(node: string, graceMs = DEFAULT_GRACE_MS): Promise<void> {
    await this.stop(node, graceMs)
    await this.start(node)
  }

  async disconnect(node: string): Promise<void> {
    await this.setLinks(this.replica(node), { lease: 'cut', durable: 'cut' })
  }

  async reconnect(node: string): Promise<void> {
    await this.setLinks(this.replica(node), { lease: 'open', durable: 'open' })
  }

  async storeUnreachable(node: string): Promise<void> {
    const ep = this.replica(node)
    await this.setLinks(ep, { lease: ep.lease, durable: 'cut' })
  }

  async storeReachable(node: string): Promise<void> {
    const ep = this.replica(node)
    await this.setLinks(ep, { lease: ep.lease, durable: 'open' })
  }

  async storeDown(): Promise<void> {
    for (const node of this.replicas) await this.storeUnreachable(node.id)
  }

  async storeUp(): Promise<void> {
    for (const node of this.replicas) await this.storeReachable(node.id)
  }

  async readLog(node: string): Promise<string> {
    const ep = this.replicas.find(entry => entry.id === node)
    if (!ep) return ''
    // The orchestrator parses this line by line and drops a line it cannot parse, so the log is redacted as JSON
    // lines: a value that ends a string must not take the closing quote with it.
    return redactJsonLines(this.exec(ep, `cat ${q(join(ep.dir, 'logs', `${ep.replicaId}.jsonl`))} 2>/dev/null || true`, { timeoutMs: 60_000 }).stdout, this.secrets)
  }

  async isRunning(node: string): Promise<boolean> {
    return this.alive(this.replica(node), 'replica')
  }

  nodeOf(owner: string): Promise<string> {
    const prefix = `${this.options.runId}-`
    return Promise.resolve(owner.startsWith(prefix) ? owner.slice(prefix.length) : owner)
  }

  /**
   * The helper (`aaas-uat-verifier.ts`) runs on this host, through this host's own forwarder, with the logs of every
   * node collected first. It is given its environment as the environment of a process, never as arguments.
   */
  async helper(args: readonly string[], env: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
    if (args[0] === 'verify') await this.collectLogs()
    const result = spawnSync(process.execPath, ['--import', 'tsx', join(this.options.repoRoot, 'ts', 'scripts', 'aaas-uat-verifier.ts'), ...args], {
      cwd: join(this.options.repoRoot, 'ts'),
      env: {
        ...process.env,
        ...this.options.environment,
        AAAS_UAT_HOST_DRIVER: 'ssh',
        AAAS_UAT_MYSQL_HOST: '127.0.0.1',
        AAAS_UAT_MYSQL_PORT: String(this.helperHost.leasePort),
        AAAS_UAT_DURABLE_ENDPOINT: `http://127.0.0.1:${this.helperHost.durablePort}`,
        AAAS_UAT_LOG_DIR: this.logsDir,
        AAAS_UAT_STATE_ROOT: join(this.scratch, 'helper-state'),
        ...env,
      },
      encoding: 'utf8',
      timeout: 300_000,
      maxBuffer: 64 * 1024 * 1024,
    })
    if (result.error) throw this.fail(`the helper could not run: ${result.error.message}`)
    // The values this call was given are the caller's own: they are redacted too.
    const secrets = [...this.secrets, ...secretValuesOf(env)]
    return { status: result.status ?? 1, stdout: redactSecrets(result.stdout ?? '', secrets), stderr: redactSecrets(result.stderr ?? '', secrets) }
  }

  async leftovers(): Promise<{ containers: string[]; volumes: string[]; processes: string[] }> {
    const containers = this.local
      ? this.tryDocker(['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n').map(line => line.trim()).filter(name => name === this.local?.container)
      : []
    const volumes: string[] = []
    const processes: string[] = []
    for (const ep of [this.helperHost, ...this.replicas]) {
      for (const name of ep.isReplica ? ['replica', 'relay'] : ['relay']) {
        if (await this.alive(ep, name)) processes.push(`${ep.id}:${name}`)
      }
      // What is left of the run's files on the node: the replica's env file is one of them.
      if (this.exec(ep, `test -d ${q(ep.dir)}`).status === 0) volumes.push(`${ep.id}:${ep.dir}`)
    }
    if (this.local && spawnSync('pgrep', ['-f', `moto_server -p ${this.local.durablePort}`], { encoding: 'utf8' }).stdout.trim() !== '') {
      processes.push(`orchestrator:object-store:${this.local.durablePort}`)
    }
    return { containers, volumes, processes }
  }

  /** What the run was, for the verdict: the nodes, the services, how each fault was injected, and where the evidence is. No credential is in it. */
  describe(): Record<string, unknown> {
    const env = this.options.environment
    for (const ep of [this.helperHost, ...this.replicas]) this.readRelayState(ep)
    const files = (name: string): string[] => {
      try {
        return readdirSync(name).sort().map(entry => join(name, entry))
      } catch {
        return []
      }
    }
    return this.redactValue({
      hostDriver: this.kind,
      nodes: this.replicas.map(ep => ({ id: ep.id, replica: ep.replicaId, transport: ep.transport, target: ep.target })),
      nodeFiles: `${this.options.workDir}/<runId>/<node> on every node: mode 0700; the replica's env file is 0600 and holds the credentials; both go with the run`,
      services: this.options.services,
      leaseStore: {
        engine: 'MySQL',
        endpoint: `${this.selfLease.host}:${this.selfLease.port}`,
        database: env.AAAS_UAT_MYSQL_DATABASE,
        role: env.AAAS_UAT_MYSQL_USER,
        schema: this.options.services === 'local' ? 'applied by this driver with the privileged role' : 'owned by the deployment (fact F-4); this driver created nothing',
      },
      durableStore: {
        kind: 's3',
        binding: 'S3DurableStore',
        endpoint: `http://${this.selfDurable.host}:${this.selfDurable.port}`,
        bucket: env.AAAS_UAT_DURABLE_BUCKET,
        region: env.AAAS_UAT_DURABLE_REGION,
        addressing: env.AAAS_UAT_DURABLE_ADDRESSING ?? 'path',
        timeoutMs: Number(env.AAAS_UAT_DURABLE_TIMEOUT_MS),
        server: this.options.services === 'local' ? 'moto, started by this driver on this host' : 'the object store the environment named (fact F-3 is not established by this run)',
      },
      helper: 'aaas-uat-verifier.ts on the orchestrator host, through this host\'s own forwarder; the logs of every node are collected first',
      faultModel: {
        killOwner: 'SIGKILL to the replica process this run started (its pid file, checked against the command line)',
        partition: 'the node\'s forwarder is cut on both channels: every existing connection is reset and new ones are refused',
        leaseStoreDown: 'the forwarder to MySQL is cut on every node and on the orchestrator; the MySQL server itself is not stopped',
        durableStoreDown: 'the forwarder to the object store is cut on every node; the object store itself keeps running',
        recovery: 'SIGTERM to every replica process (the router hands its tenants off), then a new process',
        difference: 'a real network partition or a stopped service is not a forwarder that resets connections: it is not the same failure a timeout sees',
      },
      // The state a forwarder was last asked for, and how often it was cut: the evidence that every fault was injected.
      forwarders: [this.helperHost, ...this.replicas].map(ep => ({
        id: ep.id,
        lease: { state: ep.lease, port: ep.leasePort, cuts: Number(ep.state?.leaseCuts ?? 0) },
        durable: { state: ep.durable, port: ep.durablePort, cuts: Number(ep.state?.durableCuts ?? 0) },
      })),
      evidence: { dir: this.options.evidenceDir, logs: files(this.logsDir), nodes: files(this.nodeFilesDir) },
    }) as Record<string, unknown>
  }

  // ---- the lease store of a topology-level fault ---------------------------------------------------

  /** The lease store is down when no node can reach it: the forwarder to MySQL is cut everywhere, the helper's included. */
  private async cutLeaseStore(): Promise<void> {
    for (const ep of [this.helperHost, ...this.replicas]) await this.setLinks(ep, { lease: 'cut', durable: ep.durable })
  }

  private async openLeaseStore(): Promise<void> {
    for (const ep of [this.helperHost, ...this.replicas]) await this.setLinks(ep, { lease: 'open', durable: ep.durable })
  }

  // ---- nodes ---------------------------------------------------------------------------------------

  private replica(node: string): Endpoint {
    const ep = this.replicas.find(entry => entry.id === node)
    if (!ep) throw this.fail(`there is no node ${JSON.stringify(node)} in this run (${this.replicas.map(entry => entry.id).join(', ')})`)
    return ep
  }

  private async preflight(): Promise<void> {
    const head = spawnSync('git', ['-C', this.options.repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
    for (const ep of [this.helperHost, ...this.replicas]) {
      const version = this.must(ep, `${q(ep.nodeBin)} -v`, `the node binary of ${ep.id} (set AAAS_UAT_SSH_NODE when a non-interactive ssh session has no node in its PATH)`).trim()
      const major = Number(/^v(\d+)\./.exec(version)?.[1] ?? 0)
      if (major < 20) throw this.fail(`${ep.id} runs node ${version}; the drill needs node 20.6 or later`)
      // A process is told apart from a recycled pid by its command line; a `ps` that cannot print one would make every stop a silent no-op.
      this.must(ep, 'ps -o command= -p $$ | grep -q sh', `the process listing of ${ep.id} (a POSIX shell whose ps prints a command line)`)
      for (const entry of ['scripts/aaas-uat-replica.ts', 'scripts/aaas-uat-node-relay.ts', 'node_modules/tsx', 'node_modules/mysql2', 'node_modules/better-sqlite3']) {
        const path = join(ep.repo, 'ts', entry)
        if (this.exec(ep, `test -e ${q(path)}`).status !== 0) {
          throw this.fail(`${ep.id} has no ${path}: a node runs the gotry checkout of this commit with its dependencies installed; this driver uploads nothing`)
        }
      }
      let commit = ''
      if (ep.isReplica && head) {
        commit = this.exec(ep, `git -C ${q(ep.repo)} rev-parse HEAD 2>/dev/null`).stdout.trim()
        if (commit !== head && !this.options.allowOtherCommit) {
          throw this.fail(`${ep.id} has ${commit || 'no commit'} checked out at ${ep.repo}, this orchestrator runs ${head}; a node has to run the same commit (AAAS_UAT_SSH_ALLOW_OTHER_COMMIT=1 overrides)`)
        }
      }
      this.note(`${ep.id}: ${ep.transport === 'ssh' ? `ssh ${ep.target}` : 'a process of this host'}, node ${version}${commit === '' ? '' : `, ${ep.repo} at ${commit.slice(0, 12)}`}`)
    }
  }

  private async startRelay(ep: Endpoint): Promise<void> {
    const upstream = ep === this.helperHost ? { lease: this.selfLease, durable: this.selfDurable } : { lease: this.lease, durable: this.durable }
    const args = [
      `--id ${q(ep.replicaId)}`,
      `--control ${q(join(ep.dir, 'relay.ctl'))}`,
      `--state ${q(join(ep.dir, 'relay.state'))}`,
      `--lease ${q(`127.0.0.1:0=${upstream.lease.host}:${upstream.lease.port}`)}`,
      `--durable ${q(`127.0.0.1:0=${upstream.durable.host}:${upstream.durable.port}`)}`,
    ].join(' ')
    // A directory under a world-writable base is only this run's when this user owns every step of it and none is a
    // link: otherwise someone else could have planted the path the replica's credentials are about to be written into.
    const owned = (path: string): string => `{ [ -O ${q(path)} ] && [ ! -L ${q(path)} ] && chmod 700 ${q(path)}; } || { echo ${q(`${path} is not a directory this user owns`)} >&2; exit 1; }`
    this.must(ep, `umask 077 && mkdir -p ${q(ep.dir)} && ${owned(this.options.workDir)} && ${owned(join(this.options.workDir, this.options.runId))} && ${owned(ep.dir)}`, `creating ${ep.dir}`)
    this.launch(ep, 'relay', `exec ${q(ep.nodeBin)} --import tsx scripts/aaas-uat-node-relay.ts ${args}`)
    const state = await this.waitFor(
      `the forwarder of ${ep.id} to listen`,
      async () => this.readRelayState(ep),
      found => found !== null && found.ready === '1' && found.lease === 'open' && found.durable === 'open',
      60_000,
      () => this.tail(ep, 'relay'),
    )
    ep.leasePort = Number(state?.leasePort ?? 0)
    ep.durablePort = Number(state?.durablePort ?? 0)
    ep.lease = 'open'
    ep.durable = 'open'
  }

  private async startReplica(ep: Endpoint): Promise<void> {
    const env: Record<string, string> = {
      ...this.options.environment,
      AAAS_UAT_HOST_DRIVER: 'ssh',
      AAAS_UAT_REPLICA_ID: ep.replicaId,
      AAAS_UAT_MYSQL_HOST: '127.0.0.1',
      AAAS_UAT_MYSQL_PORT: String(ep.leasePort),
      AAAS_UAT_DURABLE_ENDPOINT: `http://127.0.0.1:${ep.durablePort}`,
      AAAS_UAT_LOG_DIR: join(ep.dir, 'logs'),
      AAAS_UAT_STATE_ROOT: join(ep.dir, 'state'),
    }
    this.write(ep, join(ep.dir, 'replica.env'), this.envFile(env))
    this.launch(ep, 'replica', `set -a && . ${q(join(ep.dir, 'replica.env'))} && set +a && exec ${q(ep.nodeBin)} --import tsx scripts/aaas-uat-replica.ts`)
  }

  /**
   * A process that outlives the connection it was started over: it is detached from the session's streams, `nohup`
   * keeps it out of reach of a hangup, and the subshell that carries the environment becomes the process itself, so
   * the pid the shell reports is the pid of the node process.
   */
  private launch(ep: Endpoint, name: string, script: string): void {
    const pid = q(join(ep.dir, `${name}.pid`))
    const out = q(join(ep.dir, `${name}.out`))
    this.must(ep, `cd ${q(join(ep.repo, 'ts'))} && { ( ${script} ) >> ${out} 2>&1 < /dev/null & echo $! > ${pid}; }`, `starting the ${name} of ${ep.id}`)
  }

  /** The credential store of a replica, written to a file of mode 0600 on the node: it is the one place a credential belongs. */
  private envFile(values: Record<string, string>): string {
    return `${Object.entries(values).map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${name} is not the name of an environment variable`)
      return `${name}=${q(value)}`
    }).join('\n')}\n`
  }

  /** A file of mode 0600 on the node, written through the channel's stdin. */
  private write(ep: Endpoint, path: string, content: string): void {
    this.must(ep, `umask 077 && cat > ${q(path)}`, `writing ${basename(path)} on ${ep.id}`, { input: content })
  }

  /** The pid of a process this run started, when it is still that process: a recycled pid is never signalled. */
  private async alive(ep: Endpoint, name: string): Promise<boolean> {
    const pid = q(join(ep.dir, `${name}.pid`))
    const script = `pid=$(cat ${pid} 2>/dev/null) && [ -n "$pid" ] && ps -o command= -p "$pid" 2>/dev/null | grep -q ${q(this.processPattern(name))}`
    return this.exec(ep, script, { timeoutMs: 30_000 }).status === 0
  }

  private async signal(ep: Endpoint, name: string, signal: 'TERM' | 'KILL'): Promise<void> {
    const pid = q(join(ep.dir, `${name}.pid`))
    const script = `pid=$(cat ${pid} 2>/dev/null) && [ -n "$pid" ] && ps -o command= -p "$pid" 2>/dev/null | grep -q ${q(this.processPattern(name))} && kill -${signal} "$pid"`
    const result = this.exec(ep, script, { timeoutMs: 30_000 })
    if (result.status !== 0 && await this.alive(ep, name)) {
      throw this.fail(`sending SIG${signal} to the ${name} of ${ep.id} failed with exit ${result.status}: ${result.stderr.trim().slice(-300)}`)
    }
  }

  private processPattern(name: string): string {
    return name === 'replica' ? 'aaas-uat-replica.ts' : 'aaas-uat-node-relay.ts'
  }

  private async waitGone(ep: Endpoint, name: string, timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs
    for (;;) {
      if (!(await this.alive(ep, name))) return true
      if (Date.now() > until) return false
      await sleep(250)
    }
  }

  private async stopProcess(ep: Endpoint, name: string, graceMs: number, what: string): Promise<void> {
    if (!(await this.alive(ep, name))) return
    await this.signal(ep, name, 'TERM')
    if (await this.waitGone(ep, name, graceMs)) return
    this.note(`${what}: the ${name} of ${ep.id} did not end within ${graceMs} ms, sending SIGKILL`)
    await this.signal(ep, name, 'KILL')
    if (!(await this.waitGone(ep, name, 30_000))) throw this.fail(`${what}: the ${name} of ${ep.id} is still running after SIGKILL`)
  }

  private readRelayState(ep: Endpoint): Record<string, string> | null {
    const result = this.exec(ep, `cat ${q(join(ep.dir, 'relay.state'))} 2>/dev/null || true`, { timeoutMs: 30_000 })
    if (result.status !== 0) return null
    const state = parseKeyValues(result.stdout)
    if (state.id === undefined) return null
    ep.state = state
    return state
  }

  /** Asks the forwarder for a state and returns once it reports that state: the fault has taken effect. */
  private async setLinks(ep: Endpoint, wanted: { lease: Link; durable: Link }): Promise<void> {
    ep.lease = wanted.lease
    ep.durable = wanted.durable
    const control = join(ep.dir, 'relay.ctl')
    // Written beside the file and renamed over it: the forwarder never reads half a control file.
    this.must(ep, `umask 077 && cat > ${q(`${control}.tmp`)} && mv ${q(`${control}.tmp`)} ${q(control)}`, `writing the forwarder control file of ${ep.id}`, { input: `lease=${wanted.lease}\ndurable=${wanted.durable}\n` })
    await this.waitFor(
      `the forwarder of ${ep.id} to be lease=${wanted.lease} durable=${wanted.durable}`,
      async () => this.readRelayState(ep),
      state => state !== null && state.lease === wanted.lease && state.durable === wanted.durable,
      30_000,
      () => this.tail(ep, 'relay'),
    )
  }

  private async collectLogs(): Promise<void> {
    mkdirSync(this.logsDir, { recursive: true })
    mkdirSync(this.nodeFilesDir, { recursive: true })
    for (const dir of [this.logsDir, this.nodeFilesDir]) for (const file of readdirSync(dir)) rmSync(join(dir, file), { force: true })
    for (const ep of this.replicas) {
      writeFileSync(join(this.logsDir, `${ep.replicaId}.jsonl`), await this.readLog(ep.id))
      for (const name of ['replica', 'relay']) {
        const out = this.exec(ep, `cat ${q(join(ep.dir, `${name}.out`))} 2>/dev/null || true`, { timeoutMs: 30_000 }).stdout
        writeFileSync(join(this.nodeFilesDir, `${ep.id}.${name}.out`), this.redact(out))
      }
      this.readRelayState(ep)
      if (ep.state) writeFileSync(join(this.nodeFilesDir, `${ep.id}.relay.state`), this.redact(`${Object.entries(ep.state).map(([key, value]) => `${key}=${value}`).join('\n')}\n`))
    }
  }

  // ---- the shared services -------------------------------------------------------------------------

  private objectStoreTarget(): { endpoint: string; bucket: string; region: string; credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }; addressing: S3Addressing; timeoutMs: number } {
    const env = this.options.environment
    return {
      endpoint: `http://${this.selfDurable.host}:${this.selfDurable.port}`,
      bucket: env.AAAS_UAT_DURABLE_BUCKET,
      region: env.AAAS_UAT_DURABLE_REGION,
      credentials: { accessKeyId: env.AAAS_UAT_DURABLE_ACCESS_KEY_ID, secretAccessKey: env.AAAS_UAT_DURABLE_SECRET_ACCESS_KEY, sessionToken: env.AAAS_UAT_DURABLE_SESSION_TOKEN || undefined },
      addressing: (env.AAAS_UAT_DURABLE_ADDRESSING ?? 'path') as S3Addressing,
      timeoutMs: Number(env.AAAS_UAT_DURABLE_TIMEOUT_MS),
    }
  }

  /** `local` only: the bucket is a deployment act — created with one signed request before any replica exists. */
  private async createBucket(): Promise<void> {
    const config = this.objectStoreTarget()
    const target = resolveS3Target(config)
    const signed = signS3Request(target, { method: 'PUT', date: new Date() })
    const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, signal: AbortSignal.timeout(config.timeoutMs) })
    if (![200, 201, 204, 409].includes(response.status)) throw this.fail(`creating the bucket ${target.bucket} answered ${response.status}`)
  }

  /** `local` only: the privileged role creates the application role, the tables and the triggers (fact F-4). */
  private async applySchema(): Promise<void> {
    const deadline = Date.now() + 120_000
    let last = ''
    for (;;) {
      const result = await this.helper(['schema'])
      if (result.status === 0) return
      last = result.stderr.trim().slice(-400)
      if (Date.now() > deadline) break
      await sleep(1_000)
    }
    throw this.fail(`applying the lease schema failed: ${last}`)
  }

  /**
   * `external` only, and it is all this driver does to services it does not own: it looks. The bucket has to exist
   * and to be this run's own; the application role has to be able to read the lease table; and no replica of another
   * run may be holding one of the drill's tenants right now.
   */
  private async checkExternalServices(): Promise<void> {
    const env = this.options.environment
    const config = this.objectStoreTarget()
    const target = resolveS3Target(config)
    const signed = signS3Request(target, { method: 'GET', query: { 'list-type': '2', 'max-keys': '1' }, date: new Date() })
    const response = await fetch(signed.url, { method: 'GET', headers: signed.headers, signal: AbortSignal.timeout(config.timeoutMs), redirect: 'error' })
    const body = await response.text()
    if (response.status === 404) {
      throw this.fail(`the bucket ${target.bucket} does not exist on ${target.origin}; create it before the drill — in external mode this driver creates nothing`)
    }
    if (response.status === 403) {
      this.note(`the credentials of the object store may not list the bucket ${target.bucket}; whether it is empty was not checked`)
    } else if (response.status !== 200) {
      throw this.fail(`listing the bucket ${target.bucket} on ${target.origin} answered ${response.status}`)
    } else if (body.includes('<Contents>')) {
      throw this.fail(`the bucket ${target.bucket} on ${target.origin} is not empty; a run needs a bucket of its own, because a replica restores whatever lineage it finds there`)
    }
    const probe = await this.helper(['probe'])
    if (probe.status !== 0) {
      // The helper prints the error and its stack; the first line is the one that says what is wrong.
      const reason = probe.stderr.trim().split('\n')[0] ?? ''
      throw this.fail(`the application role ${env.AAAS_UAT_MYSQL_USER} cannot read the lease table on ${this.selfLease.host}:${this.selfLease.port}/${env.AAAS_UAT_MYSQL_DATABASE}: ${reason} — fact F-4: a DBA or migration script owns the schema; in external mode this driver creates nothing`)
    }
    const leases = (JSON.parse(lastLine(probe.stdout)) as { leases: Record<string, { owner: string; epoch: number; leaseUntilMs: number } | null> }).leases
    for (const [label, lease] of Object.entries(leases)) {
      if (!lease) continue
      const foreign = !lease.owner.startsWith(`${this.options.runId}-`)
      // Only a lease that has not expired yet can belong to a live replica: a released or expired one is what the
      // run before this one left behind, and the epochs simply continue. The two clocks are assumed to agree (NTP).
      if (foreign && lease.leaseUntilMs > Date.now()) {
        throw this.fail(`tenant ${label} is held by ${lease.owner} (epoch ${lease.epoch}, lease until ${new Date(lease.leaseUntilMs).toISOString()}): that lease has not expired, so a replica of another run may still be alive against this database`)
      }
      this.note(`tenant ${label} continues at epoch ${lease.epoch} of a lease ${foreign ? `another run left behind (${lease.owner})` : 'this run wrote'}`)
    }
  }

  private async startLocalServices(): Promise<void> {
    const env = this.options.environment
    const address = this.options.localAddress ?? '127.0.0.1'
    const rootPassword = env.AAAS_UAT_MYSQL_DBA_PASSWORD
    if (!rootPassword) throw this.fail('local services need the privileged role\'s password in AAAS_UAT_MYSQL_DBA_PASSWORD')
    const leasePort = await freePort()
    const durablePort = await freePort()
    const container = `${this.options.runId}-mysql`
    // The credentials of the container go through an env file, not through the command line of `docker run`.
    const envFile = join(this.scratch, 'mysql.env')
    writeFileSync(envFile, `MYSQL_ROOT_PASSWORD=${rootPassword}\nMYSQL_DATABASE=${env.AAAS_UAT_MYSQL_DATABASE}\n`, { mode: 0o600 })
    this.note(`starting MySQL (${this.options.mysqlImage ?? 'mysql:8.4'}) as ${container} on ${address}:${leasePort} and an S3-compatible server on ${address}:${durablePort}`)
    this.docker(['run', '-d', '--name', container, '--env-file', envFile, '-p', `${address}:${leasePort}:3306`, this.options.mysqlImage ?? 'mysql:8.4'])
    this.local = { container, leasePort, durablePort }
    this.lease = { host: address, port: leasePort }
    this.durable = { host: address, port: durablePort }
    this.selfLease = { host: '127.0.0.1', port: leasePort }
    this.selfDurable = { host: '127.0.0.1', port: durablePort }
    // The password is read from the container's own environment; it is on no command line of this host.
    const ping = `mysqladmin ping -h 127.0.0.1 -uroot -p"$MYSQL_ROOT_PASSWORD" --silent`
    await this.waitFor('MySQL to answer', async () => this.tryDocker(['exec', container, 'sh', '-c', ping]).status === 0, answered => answered, 180_000)
    this.objectStore = spawn('uvx', [...MOTO, '-p', String(durablePort), '-H', address], { env: { ...process.env, UV_HTTP_TIMEOUT: '120' }, detached: true, stdio: 'ignore' })
    this.objectStore.unref()
    await this.waitFor('the object store to answer', async () => {
      try {
        return (await fetch(`http://127.0.0.1:${durablePort}`, { signal: AbortSignal.timeout(2_000) })).status < 500
      } catch {
        return false
      }
    }, answered => answered, 240_000)
  }

  private stopLocalServices(): void {
    const child = this.objectStore
    this.objectStore = null
    if (child?.pid) {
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
    if (this.local) this.tryDocker(['rm', '-f', '-v', this.local.container])
  }

  // ---- the shell ------------------------------------------------------------------------------------

  private exec(ep: Endpoint, script: string, opts: { input?: string; timeoutMs?: number } = {}): { status: number; stdout: string; stderr: string } {
    const [command, commandArgs] = ep.transport === 'ssh'
      ? ['ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', ...this.options.sshOptions, ep.target, script]]
      : ['/bin/sh', ['-c', script]]
    const result = spawnSync(command, commandArgs, {
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
      input: opts.input ?? '',
    })
    if (result.error) throw this.fail(`${ep.id}: ${command} could not run: ${result.error.message}`)
    // What the node printed is read as it was printed: the answers this driver parses (a forwarder's state, a node's
    // version) must not change because a credential happens to be a word of them.
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }

  private must(ep: Endpoint, script: string, what: string, opts: { input?: string; timeoutMs?: number } = {}): string {
    const result = this.exec(ep, script, opts)
    if (result.status !== 0) {
      const detail = result.stderr.trim().slice(-600) || result.stdout.trim().slice(-600)
      throw this.fail(`${what} failed on ${ep.id} with exit ${result.status}: ${detail}`)
    }
    return result.stdout
  }

  private tail(ep: Endpoint, name: string): string {
    const result = this.exec(ep, `tail -n 20 ${q(join(ep.dir, `${name}.out`))} 2>/dev/null || true`, { timeoutMs: 30_000 })
    return this.redact(result.stdout.trim().slice(-800))
  }

  private docker(args: string[], timeoutMs = 120_000): { status: number; stdout: string; stderr: string } {
    const result = this.tryDocker(args, timeoutMs)
    if (result.status !== 0) throw this.fail(`docker ${args.join(' ')} failed with exit ${String(result.status)}: ${result.stderr.trim().slice(-600)}`)
    return result
  }

  private tryDocker(args: string[], timeoutMs = 120_000): { status: number; stdout: string; stderr: string } {
    const result = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
    if (result.error) throw this.fail(`docker ${args.join(' ')} could not run: ${result.error.message}`)
    // What docker printed is redacted where it leaves this driver: the verdict is built from it.
    return { status: result.status ?? 1, stdout: this.redact(result.stdout ?? ''), stderr: this.redact(result.stderr ?? '') }
  }

  private async waitFor<T>(label: string, probe: () => Promise<T>, accept: (value: T) => boolean, timeoutMs: number, detail?: () => string): Promise<T> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const value = await probe()
      if (accept(value)) return value
      if (Date.now() > until) {
        const more = detail?.() ?? ''
        throw this.fail(`timed out after ${timeoutMs} ms waiting for ${label}${more === '' ? '' : `: ${more}`}`)
      }
      await sleep(250)
    }
  }

  /** Nothing this driver says carries a credential, whatever a tool printed: the rules of aaas-uat-redaction.ts. */
  private redact(text: string): string {
    return redactSecrets(text, this.secrets)
  }

  /** No error leaves this driver with a credential in its message, whatever the text it was built from carried. */
  private fail(message: string): Error {
    return new Error(this.redact(message))
  }

  /** The leaves of a reported structure are text a person reads: every one of them is redacted. */
  private redactValue<T>(value: T): T {
    if (typeof value === 'string') return this.redact(value) as unknown as T
    if (Array.isArray(value)) return value.map(entry => this.redactValue(entry)) as unknown as T
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) out[key] = this.redactValue(entry)
      return out as unknown as T
    }
    return value
  }

  private note(line: string): void {
    this.options.log?.(this.redact(line))
  }
}
