/**
 * Active shedding at the descriptor wall (owner decision of 2026-12-25, item 78 of #674;
 * docs/ops/aaas-capacity-baseline.md §2.1 and §3; docs/rfc/aaas-rfc.md §4.8, threat S-17).
 *
 * A replica that has no descriptor left cannot open a tenant, cannot renew a lease and cannot flush. Until this
 * file existed it shed only the tenants whose lease had already expired in the store, because the descriptors a
 * dropped tenant returns let a tenant whose lease is still valid renew through them (measured, capacity baseline
 * §2.1). The decision: at the wall a replica sheds the tenant that has been idle longest and whose lease has not
 * expired, and retries the operation that failed, until the operation succeeds.
 *
 * What is here is what makes that safe rather than what makes it fast:
 *
 *   - **A wall signal that is not one error code.** `SQLITE_CANTOPEN` is what SQLite says about a database it
 *     cannot open for any reason: measured, a lease store whose database path is a directory raises exactly the
 *     error the wall raises, with three descriptors free. Shedding on that alone would abandon every idle tenant
 *     of a replica whose disk is misconfigured, and lose the writes of each. So the signal is the error shape AND
 *     the headroom this process really has.
 *   - **The headroom**, read by opening `/dev/null` at most as often as the operation needs descriptors — three
 *     times — and closing what it opened. A healthy replica with a million descriptors is never walked to its
 *     limit, and a probe that cannot tell (no device, no permission) answers "unknown", which never sheds.
 *   - **The order**, as a pure function of what the router knows about its tenants.
 *
 * Nothing here touches a lease, a fence or a ledger. The router sheds by abandoning a tenant, which is a path that
 * already existed: the three descriptors come back at once, the lease is released at once, and the writes after
 * the last durable copy are given up.
 */

import { closeSync, openSync } from 'node:fs'

/** The operations that meet the wall, and that a replica relieves by shedding. */
export type WallOperation = 'open' | 'renew' | 'snapshot'

/** What an open needs in free descriptors: the ledger file, its write-ahead log and its shared-memory file (measured, capacity baseline §2.1). */
export const DESCRIPTORS_FOR_OPEN = 3
/** What a renewal needs: one, for the lease store's rollback journal (measured, capacity baseline §2.1). */
export const DESCRIPTORS_FOR_RENEW = 1
/** What a flush needs: the image, its journal and its shared-memory file (measured, capacity baseline §2.1). */
export const DESCRIPTORS_FOR_SNAPSHOT = 3

/** How many free descriptors an operation was measured to need. */
export function descriptorsFor(operation: WallOperation): number {
  switch (operation) {
    case 'open': return DESCRIPTORS_FOR_OPEN
    case 'renew': return DESCRIPTORS_FOR_RENEW
    case 'snapshot': return DESCRIPTORS_FOR_SNAPSHOT
  }
}

/**
 * The codes that say a failure came from having no descriptor left. `SQLITE_CANTOPEN` is SQLite's one answer for a
 * database file it cannot open, whatever the reason; `EMFILE` and `ENFILE` are the kernel's own.
 */
export const DESCRIPTOR_EXHAUSTION_CODES: readonly string[] = ['SQLITE_CANTOPEN', 'EMFILE', 'ENFILE']

/**
 * What the kernel's own message says when a library reports the failure without a code. Measured at the wall: the
 * cleanup of a flush that could not write throws an `Error` whose `code` is the empty string, whose `errno` is a
 * libuv value and whose message is "… Unknown error: Too many open files '<path>'". A code-only test would not
 * see it, and a flush would never be relieved.
 */
const TOO_MANY_OPEN_FILES = /too many open files/i

/** How far a `cause` chain is followed. A cycle or a long chain says nothing about the wall. */
const MAX_CAUSE_DEPTH = 8

function codeOf(value: unknown): string | null {
  const code = (value as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && code.length > 0 ? code : null
}

function messageOf(value: unknown): string {
  const message = (value as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' ? message : ''
}

/**
 * The code that says this failure came from having no descriptor left, or `null` when nothing in the error or its
 * `cause` chain says so. An error whose shape is only a message counts as `EMFILE`, which is what the message says.
 */
export function descriptorExhaustionCode(error: unknown): string | null {
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== null && typeof current === 'object'; depth += 1) {
    const code = codeOf(current)
    if (code !== null && DESCRIPTOR_EXHAUSTION_CODES.includes(code)) return code
    if (TOO_MANY_OPEN_FILES.test(messageOf(current))) return 'EMFILE'
    current = (current as { cause?: unknown }).cause
  }
  return null
}

/** Whether an error looks like the process having run out of descriptors. The shape alone: it says nothing about whether the process is at the wall. */
export function isDescriptorExhaustion(error: unknown): boolean {
  return descriptorExhaustionCode(error) !== null
}

/**
 * How a replica tells whether it is at the wall. Both halves are injectable, so a suite never depends on the
 * machine it runs on.
 */
export interface DescriptorWallProbe {
  /** Does this failure look like descriptor exhaustion? */
  isExhaustion(error: unknown): boolean
  /**
   * How many descriptors this process can still open, at most `bound` of them. `null` when it cannot be told — which
   * is not zero, and never a reason to shed.
   */
  freeDescriptors(bound: number): number | null
}

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

/**
 * The probe of a real process. It opens the null device at most `bound` times and closes every one it opened, so it
 * costs at most `bound` descriptors for the length of a system call. At the wall the kernel answers `EMFILE` (or
 * `ENFILE` for a full system table) and the count is what was left; any other failure means the probe itself cannot
 * be used here, and it says so rather than guessing.
 */
export const systemDescriptorWallProbe: DescriptorWallProbe = {
  isExhaustion: isDescriptorExhaustion,
  freeDescriptors(bound: number): number | null {
    const wanted = Number.isSafeInteger(bound) && bound > 0 ? bound : 0
    const opened: number[] = []
    try {
      for (let index = 0; index < wanted; index += 1) {
        try {
          opened.push(openSync(NULL_DEVICE, 'r'))
        } catch (error) {
          const code = codeOf(error)
          return code === 'EMFILE' || code === 'ENFILE' ? opened.length : null
        }
      }
      return opened.length
    } finally {
      for (const fd of opened) {
        try { closeSync(fd) } catch { /* it is already gone */ }
      }
    }
  },
}

/**
 * Whether this failure is the wall: the error looks like descriptor exhaustion, and this process really has fewer
 * free descriptors than the operation needs. A failure that only looks like the wall — a database that cannot be
 * opened for a reason of its own — is not the wall, and nothing is shed for it.
 */
export function isAtDescriptorWall(probe: DescriptorWallProbe, operation: WallOperation, error: unknown): boolean {
  if (!probe.isExhaustion(error)) return false
  const needed = descriptorsFor(operation)
  const free = probe.freeDescriptors(needed)
  return free !== null && free < needed
}

/** What the router knows about a tenant when it chooses which one to shed. */
export interface ShedCandidate {
  readonly key: string
  /** The monotonic moment of the last work through the handle. */
  readonly lastActivityAtMs: number
}

/**
 * The candidate that has been idle longest. Two tenants that were last active at the same moment are ordered by
 * key, so the choice is total and a suite can pin it.
 */
export function longestIdle<T extends ShedCandidate>(candidates: readonly T[]): T | null {
  let chosen: T | null = null
  for (const candidate of candidates) {
    if (chosen === null) { chosen = candidate; continue }
    if (candidate.lastActivityAtMs < chosen.lastActivityAtMs) { chosen = candidate; continue }
    if (candidate.lastActivityAtMs === chosen.lastActivityAtMs && candidate.key < chosen.key) chosen = candidate
  }
  return chosen
}

/**
 * How long a tenant that was shed at the wall is left alone. A tenant that is shed, asked for again and opened
 * again would otherwise be the next one shed as soon as the replica is at the wall once more. One minute is longer
 * than the default lease (10 s) and several renewal intervals, so no tenant is shed twice within one lease period,
 * and short enough that a tenant is not protected for ever.
 */
export const DEFAULT_WALL_SHED_COOLDOWN_MS = 60_000
