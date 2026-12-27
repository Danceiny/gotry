/**
 * The per-node TCP forwarder of the UAT drill on real nodes (docs/ops/aaas-uat-drill.md §6).
 *
 * One process per node, started by `SshHostDriver` next to the replica. The replica reaches the lease store and the
 * object store only through it, so "cut this node off the network" and "the store is unreachable from this node" are
 * this process dropping its existing connections and refusing new ones, and letting them through again: no root, no
 * firewall, nothing outside this process. It carries no credential — it is handed two endpoints and nothing else.
 *
 * It is a tool, not product code, and it is not in `scripts/run-all-tests.sh`.
 *
 *   cd ts && node --import tsx scripts/aaas-uat-node-relay.ts --id <id> --control <file> --state <file> \
 *     --lease 127.0.0.1:0=<host>:<port> --durable 127.0.0.1:0=<host>:<port>
 *
 * `--control` is the file the driver writes what it wants (`lease=open`, `durable=cut`), `--state` the file this
 * process writes what it has applied and the loopback ports it was given (`lease=cut`, `leasePort=…`, `leaseCuts=…`).
 * The driver waits for the state file, so a cut has taken effect before the drill moves on. A port of `0` asks the
 * kernel for a free one; the port is then kept for the life of the process, so a channel that is cut and connected
 * again keeps the address the replica already knows.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'

type ChannelName = 'lease' | 'durable'
type Link = 'open' | 'cut'
interface Pair { readonly client: Socket; readonly upstream: Socket }
interface Channel {
  readonly name: ChannelName
  readonly listenHost: string
  readonly upstreamHost: string
  readonly upstreamPort: number
  listenPort: number
  server: Server | null
  link: Link
  cuts: number
  readonly pairs: Set<Pair>
}

const POLL_MS = 100

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`)
  const value = index >= 0 ? process.argv[index + 1] : undefined
  if (!value) throw new Error(`aaas-uat-node-relay: --${name} <value> is required`)
  return value
}

/** `host:port`, with brackets around an IPv6 literal. A listen port of `0` asks the kernel for a free one. */
function endpoint(text: string, what: string, ephemeral: boolean): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(text)
  if (!match) throw new Error(`aaas-uat-node-relay: ${what} must be host:port, got ${JSON.stringify(text)}`)
  const port = Number(match[2])
  if (port > 65535 || (port === 0 && !ephemeral)) throw new Error(`aaas-uat-node-relay: ${what} has no port in ${ephemeral ? '0..65535' : '1..65535'}, got ${JSON.stringify(text)}`)
  return { host: match[1].startsWith('[') ? match[1].slice(1, -1) : match[1], port }
}

function channel(name: ChannelName, spec: string): Channel {
  const separator = spec.indexOf('=')
  if (separator < 0) throw new Error(`aaas-uat-node-relay: --${name} must be <listen>=<upstream>, got ${JSON.stringify(spec)}`)
  const listen = endpoint(spec.slice(0, separator), `--${name} listen address`, true)
  const upstream = endpoint(spec.slice(separator + 1), `--${name} upstream address`, false)
  return { name, listenHost: listen.host, listenPort: listen.port, upstreamHost: upstream.host, upstreamPort: upstream.port, server: null, link: 'cut', cuts: 0, pairs: new Set() }
}

const id = argument('id')
const controlPath = argument('control')
const statePath = argument('state')
const channels = [channel('lease', argument('lease')), channel('durable', argument('durable'))]

function log(line: string): void {
  process.stderr.write(`aaas-uat-node-relay ${id}: ${line}\n`)
}

/** A reset, not a graceful close: the peer is told at once that the connection is gone, as a vanished network does. */
function reset(socket: Socket): void {
  if (typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy()
  else socket.destroy()
}

function attach(ch: Channel, client: Socket): void {
  const upstream = connect({ host: ch.upstreamHost, port: ch.upstreamPort })
  const pair: Pair = { client, upstream }
  ch.pairs.add(pair)
  client.setNoDelay(true)
  upstream.setNoDelay(true)
  client.pipe(upstream)
  upstream.pipe(client)
  let ended = false
  const end = (abrupt: boolean): void => {
    if (ended) return
    ended = true
    ch.pairs.delete(pair)
    if (abrupt) {
      reset(client)
      reset(upstream)
    } else {
      client.destroy()
      upstream.destroy()
    }
  }
  client.on('error', () => end(true))
  upstream.on('error', () => end(true))
  client.on('close', () => end(false))
  upstream.on('close', () => end(false))
}

async function open(ch: Channel): Promise<void> {
  const server = createServer(client => attach(ch, client))
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once('error', onError)
    server.listen(ch.listenPort, ch.listenHost, () => {
      server.off('error', onError)
      resolve()
    })
  })
  server.on('error', (error: Error) => {
    log(`the ${ch.name} listener failed: ${error.message}`)
    if (ch.server === server) {
      ch.server = null
      ch.link = 'cut'
    }
  })
  const address = server.address()
  if (ch.listenPort === 0 && typeof address === 'object' && address !== null) ch.listenPort = address.port
  ch.server = server
  ch.link = 'open'
}

/** What the driver asks for. A missing file, or a line this process does not understand, leaves the channel as it is. */
function wanted(): Record<ChannelName, Link> {
  const ask: Record<ChannelName, Link> = { lease: 'open', durable: 'open' }
  let text: string
  try {
    text = readFileSync(controlPath, 'utf8')
  } catch {
    return ask
  }
  for (const line of text.split('\n')) {
    const [name, value] = line.trim().split('=')
    if ((name === 'lease' || name === 'durable') && (value === 'open' || value === 'cut')) ask[name] = value
  }
  return ask
}

function writeState(ready: boolean): void {
  const lines = [`id=${id}`, `pid=${process.pid}`, `ready=${ready ? 1 : 0}`]
  for (const ch of channels) lines.push(`${ch.name}=${ch.link}`, `${ch.name}Port=${ch.listenPort}`, `${ch.name}Cuts=${ch.cuts}`)
  writeFileSync(`${statePath}.tmp`, `${lines.join('\n')}\n`, { mode: 0o600 })
  renameSync(`${statePath}.tmp`, statePath)
}

/** Brings the channel to what the driver asked for; `true` when something changed. */
async function apply(ch: Channel, ask: Link): Promise<boolean> {
  if (ask === ch.link) return false
  if (ask === 'cut') {
    ch.link = 'cut'
    ch.cuts += 1
    const server = ch.server
    ch.server = null
    server?.close()
    for (const pair of [...ch.pairs]) {
      reset(pair.client)
      reset(pair.upstream)
    }
    ch.pairs.clear()
    return true
  }
  try {
    await open(ch)
  } catch (error) {
    // The port may still be held for a moment by the listener that was just closed; the next tick tries again.
    log(`the ${ch.name} listener could not start: ${(error as Error).message}`)
    return false
  }
  return true
}

function stop(): void {
  for (const ch of channels) {
    ch.server?.close()
    ch.server = null
    ch.link = 'cut'
    for (const pair of [...ch.pairs]) {
      reset(pair.client)
      reset(pair.upstream)
    }
    ch.pairs.clear()
  }
  writeState(false)
  process.exit(0)
}

try {
  for (const ch of channels) await open(ch)
  writeState(true)
  process.stdout.write(`aaas-uat-node-relay ${id}: ${channels.map(ch => `${ch.name} 127.0.0.1:${ch.listenPort} -> ${ch.upstreamHost}:${ch.upstreamPort}`).join(', ')}\n`)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  for (;;) {
    await sleep(POLL_MS)
    const ask = wanted()
    let changed = false
    for (const ch of channels) if (await apply(ch, ask[ch.name])) changed = true
    if (changed) writeState(true)
  }
} catch (error) {
  log(`could not start: ${(error as Error).message}`)
  process.exitCode = 1
}
