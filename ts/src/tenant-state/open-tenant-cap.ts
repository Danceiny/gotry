/**
 * The default cap on the tenants one replica holds open (docs/ops/aaas-capacity-baseline.md §2.1 and §3).
 *
 * An open tenant holds about three descriptors — its ledger file, its write-ahead log and its shared-memory file — and
 * a replica with no cap opens tenants until the process runs out of descriptors, at which point the measured behavior
 * is not a refusal of one tenant but the end of the replica: a renewal cannot write its lease, so every open tenant
 * fences itself within `ttl - margin`, a flush cannot write, so `close()` hands nothing back, and a new connection
 * cannot be accepted. The cap keeps the tenant path from being the thing that reaches that wall.
 *
 * Where the cap comes from, in order:
 *
 *   1. `maxOpenTenants`, when the caller set it. It always wins, and nothing is read.
 *   2. The process's own soft descriptor limit: `floor((soft - 256) / 3)`, where 256 is what the rest of the process
 *      needs (sockets, planner children, the transient descriptors of a flush) and 3 is what one tenant holds.
 *   3. Nothing, where that limit cannot be read or the derived number is below `MIN_DERIVED_OPEN_TENANTS`: a limit
 *      too small for the formula says nothing about capacity, and the deployment has to choose for itself.
 *
 * Reading the limit never throws. An unreadable limit is an unknown limit, and an unknown limit leaves the replica
 * exactly as it was before this file existed: uncapped.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** What one open tenant holds: its ledger file, its write-ahead log and its shared-memory file (capacity baseline §2.1, measured). */
export const DESCRIPTORS_PER_TENANT = 3
/** What the rest of the process needs: sockets, planner children, the transient descriptors of a flush (capacity baseline §3). */
export const RESERVED_DESCRIPTORS = 256
/**
 * The least a derived cap may be. A replica that cannot hold this many tenants cannot serve one turn per tenant at the
 * node's own shipped ceiling of concurrent turns (`DEFAULT_QUOTA_POLICY.globalConcurrentTurns`), so the number would
 * not be a capacity statement; below it the router stays uncapped, as before, and the deployment sets its own.
 */
export const MIN_DERIVED_OPEN_TENANTS = 16

/**
 * Where the effective cap came from: `explicit` is the caller's `maxOpenTenants`, `derived` the process's soft
 * descriptor limit, and `limit_unreadable` and `below_floor` are the two ways nothing bounds the replica.
 */
export type OpenTenantCapSource = 'explicit' | 'derived' | 'limit_unreadable' | 'below_floor'

export interface OpenTenantCap {
  /** The most tenants this replica holds at once, or `null` when nothing bounds it. */
  readonly limit: number | null
  readonly source: OpenTenantCapSource
  /** The soft descriptor limit the cap was derived from; `null` when none was read or used. */
  readonly softDescriptorLimit: number | null
}

/** The two ways this process can be asked for its descriptor limit. Both are synchronous, and both may fail. */
export interface DescriptorLimitProbe {
  /** Reads a file; throws when it cannot be read. */
  readFile(path: string): string
  /** Runs one command and returns its stdout; throws when it cannot be run. */
  exec(command: string, args: readonly string[]): string
}

/**
 * The probe of a real process: the kernel's own table where there is one (Linux), and otherwise one `sh` that prints
 * what the shell inherited. The child gets no stdin and its stderr is dropped, so it can neither eat input nor noise
 * a log; a shell that does not answer in a second is a failed read, not a replica that waits at construction.
 */
export const systemDescriptorLimitProbe: DescriptorLimitProbe = {
  readFile: (path) => readFileSync(path, 'utf8'),
  exec: (command, args) => execFileSync(command, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1_000 }),
}

const PROC_LIMITS = '/proc/self/limits'
const POSIX_SHELL = '/bin/sh'

/** A count of descriptors: a positive integer, or `null` for "unlimited" and for anything that is not one. */
function parseLimit(text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 1 ? value : null
}

/**
 * The soft descriptor limit of this process, or `null` when it cannot be told (no kernel table, no shell, a shell that
 * says `unlimited`, an answer that is not a count). At most one child process is started, and only when the kernel's
 * own table did not answer; nothing here throws.
 */
export function readSoftDescriptorLimit(probe: DescriptorLimitProbe = systemDescriptorLimitProbe): number | null {
  try {
    // `Max open files            1048576              1048576` — the soft limit first, then the hard one.
    const line = /^Max open files\s+(\S+)/m.exec(probe.readFile(PROC_LIMITS))?.[1]
    if (line !== undefined) return parseLimit(line)
  } catch {
    // No kernel table to read (or no descriptor left to read it with): the shell below is the one fallback.
  }
  try {
    return parseLimit(probe.exec(POSIX_SHELL, ['-c', 'ulimit -n']))
  } catch {
    return null
  }
}

export interface OpenTenantCapOptions {
  /** What the caller asked for. It always wins, and nothing is read for it. */
  readonly maxOpenTenants?: number
  /**
   * The soft descriptor limit, for a caller that already knows it and for suites, which must not depend on the machine
   * they run on. Undefined reads this process's own limit once; `null` is "unknown", and derives nothing.
   */
  readonly descriptorSoftLimit?: number | null
  /** How the limit is read when it is not given. Injected by the suites. */
  readonly probe?: DescriptorLimitProbe
}

/** The effective cap of a replica. Total: no input makes it throw. */
export function resolveOpenTenantCap(options: OpenTenantCapOptions = {}): OpenTenantCap {
  if (options.maxOpenTenants !== undefined) return { limit: options.maxOpenTenants, source: 'explicit', softDescriptorLimit: null }
  const given = options.descriptorSoftLimit
  const soft = given === undefined ? readSoftDescriptorLimit(options.probe) : given
  // A limit that was read is whatever the kernel or the shell said; one that is not a count is no limit at all.
  if (soft === null || !Number.isSafeInteger(soft) || soft < 1) return { limit: null, source: 'limit_unreadable', softDescriptorLimit: null }
  const derived = Math.floor((soft - RESERVED_DESCRIPTORS) / DESCRIPTORS_PER_TENANT)
  if (derived < MIN_DERIVED_OPEN_TENANTS) return { limit: null, source: 'below_floor', softDescriptorLimit: soft }
  return { limit: derived, source: 'derived', softDescriptorLimit: soft }
}
