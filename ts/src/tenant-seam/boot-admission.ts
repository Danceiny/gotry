/**
 * Boot admission for the planner process trees of a replica (docs/rfc/aaas-rfc.md §4.8; measured in
 * docs/ops/aaas-capacity-baseline.md).
 *
 * One planner tree's start is cheap alone (about 0.15 s of CPU on a 10-core node) and bounded by its own budget
 * (`PLANNER_BOOT_BUDGET_MS`). A burst of cold starts is neither: every tree in the burst pays for every other tree's
 * start, and past a few dozen trees none of them finishes inside the budget. What the caller gets then is a boot
 * timeout — a statement about a stuck runtime — for what is really a replica that was asked to start more trees at
 * once than it can. This gate makes the replica's capacity for *starting* trees an explicit, bounded resource: at
 * most `maxConcurrentBoots` trees are starting at any instant, the rest wait first-come-first-served, and a caller
 * that cannot be served within `maxWaitMs` is turned away with a typed, retryable refusal carrying a retry hint.
 *
 * What the gate is, and is not:
 * - It is per replica (one process), and it counts trees: one slot per tree that is about to start. A port that
 *   starts two trees (its task tree and the production warmer) takes their slots together, so a port never holds one
 *   slot while it waits for another, and a lease can never wait for itself.
 * - It is not a quota. It knows no tenant, reads no policy and changes no counter of `TenantQuotas`. A turn keeps
 *   its concurrency permit while it waits here, and a refusal here is not a `QuotaExceededError`: the turn was
 *   admitted by its quota and was then turned away by the replica's capacity to start trees.
 * - It is not a budget for a running turn. A slot is held from just before a tree is spawned until that tree's own
 *   initialize handshake has settled (completed, failed or been closed), never for the provider run that follows.
 * - The wait is not part of a tree's boot budget: a tree is spawned only once it holds a slot, so a tree that was
 *   admitted and then cannot come up still reports its own boot timeout rather than a queueing artefact.
 *
 * The gate holds no process and no file, and nothing in it outlives a wait: a waiting caller's timer is bounded by
 * `maxWaitMs` and cleared the moment it is admitted or turned away, and an abandoned wait (its signal aborts)
 * leaves the queue at once.
 */

export type BootAdmissionOutcome = 'queued' | 'admitted' | 'refused' | 'released'
export type BootAdmissionRefusalReason = 'wait_budget' | 'caller_aborted'

/** What happened at the gate, with the facts an observer needs and nothing about who asked. */
export interface BootAdmissionEvent {
  readonly outcome: BootAdmissionOutcome
  /** How long the caller waited for its slot before this event. Zero for a caller that never queued, and for a release. */
  readonly waitedMs: number
  /** Callers still waiting for a slot after this event. */
  readonly queueDepth: number
  /** Trees holding a slot after this event. */
  readonly booting: number
  /** Refusals only: how long to wait before asking again. `null` for every other outcome. */
  readonly retryAfterMs: number | null
  /** Refusals only: why. `null` for every other outcome. */
  readonly reason: BootAdmissionRefusalReason | null
}

export interface BootAdmissionSnapshot {
  readonly maxConcurrentBoots: number
  readonly maxWaitMs: number
  /** Trees holding a slot right now. */
  readonly booting: number
  /** Callers waiting for a slot right now. */
  readonly queued: number
  /** Callers that were given a lease since construction. */
  readonly admitted: number
  /** Callers turned away since construction, including one that was admitted and then gave its lease back unused. */
  readonly refused: number
  /** Queue wait of the most recent admission; zero until the first. */
  readonly lastWaitMs: number
  /** Longest queue wait of any admission so far. */
  readonly longestWaitMs: number
  /** Mean time a slot was held, over the slots released so far; `null` until the first. */
  readonly meanBootMs: number | null
}

export interface BootLease {
  /** Trees this lease still holds a slot for. */
  readonly trees: number
  /** How long the caller waited for this lease, in milliseconds. */
  readonly waitedMs: number
  /** Frees one tree's slot. Harmless once every slot of the lease is free. */
  releaseTree(): void
  /** Frees every slot the lease still holds. Harmless to call again. */
  release(): void
}

/**
 * Turned away by the gate. Carries why, how long the caller waited, what the queue looked like and a retry hint;
 * no tenant, no task and nothing personal. The caller started nothing: no process, no file, no port.
 */
export class PlannerBootAdmissionRefused extends Error {
  readonly reason: BootAdmissionRefusalReason
  readonly waitedMs: number
  readonly maxWaitMs: number
  readonly maxConcurrentBoots: number
  /** Callers still waiting when this one was turned away. */
  readonly queueDepth: number
  readonly retryAfterMs: number

  constructor(facts: {
    reason: BootAdmissionRefusalReason
    waitedMs: number
    maxWaitMs: number
    maxConcurrentBoots: number
    queueDepth: number
    retryAfterMs: number
  }) {
    super(`planner_boot_admission_refused: ${facts.reason}`)
    this.name = 'PlannerBootAdmissionRefused'
    this.reason = facts.reason
    this.waitedMs = facts.waitedMs
    this.maxWaitMs = facts.maxWaitMs
    this.maxConcurrentBoots = facts.maxConcurrentBoots
    this.queueDepth = facts.queueDepth
    this.retryAfterMs = facts.retryAfterMs
  }
}

export interface BootAdmissionOptions {
  /** Trees that may be starting at the same instant on this replica. */
  readonly maxConcurrentBoots: number
  /** Longest a caller waits for a slot before it is refused. */
  readonly maxWaitMs: number
  /** Observes every queueing, admission, refusal and release, with the facts of that moment. A broken observer never changes the outcome. */
  readonly onEvent?: (event: BootAdmissionEvent) => void
  /** Monotonic milliseconds. Suites drive it by hand. */
  readonly clock?: () => number
}

interface Waiter {
  readonly trees: number
  readonly queuedAt: number
  readonly admit: (lease: BootLease) => void
  readonly refuse: (error: PlannerBootAdmissionRefused) => void
  readonly signal: AbortSignal | undefined
  onAbort: (() => void) | undefined
  timer: ReturnType<typeof setTimeout> | undefined
}

function positiveInteger(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`)
  return value
}

function wholeMilliseconds(value: number): number {
  return Math.max(0, Math.round(value))
}

class Lease implements BootLease {
  private remaining: number

  constructor(
    private readonly gate: PlannerBootGate,
    trees: number,
    private readonly grantedAt: number,
    readonly waitedMs: number,
  ) {
    this.remaining = trees
  }

  get trees(): number {
    return this.remaining
  }

  releaseTree(): void {
    if (this.remaining < 1) return
    this.remaining -= 1
    this.gate.settle(1, this.grantedAt)
  }

  release(): void {
    if (this.remaining < 1) return
    const freed = this.remaining
    this.remaining = 0
    this.gate.settle(freed, this.grantedAt)
  }
}

export class PlannerBootGate {
  readonly maxConcurrentBoots: number
  readonly maxWaitMs: number
  private readonly onEvent: ((event: BootAdmissionEvent) => void) | undefined
  private readonly clock: () => number
  private readonly queue: Waiter[] = []
  private bootingTrees = 0
  private admittedCount = 0
  private refusedCount = 0
  private lastWaitMs = 0
  private longestWaitMs = 0
  private releasedSlots = 0
  private heldMsTotal = 0

  constructor(options: BootAdmissionOptions) {
    this.maxConcurrentBoots = positiveInteger('maxConcurrentBoots', options.maxConcurrentBoots)
    this.maxWaitMs = positiveInteger('maxWaitMs', options.maxWaitMs)
    this.onEvent = options.onEvent
    this.clock = options.clock ?? (() => performance.now())
  }

  /**
   * Takes a slot for `trees` trees, waiting in line if the replica is already starting its share. The lease is
   * granted in the order the calls arrived; a caller is never admitted ahead of one that was already waiting, and a
   * caller that needs more slots than are free holds the line until they all are.
   *
   * Rejects with `PlannerBootAdmissionRefused` when the wait exceeds `maxWaitMs`, or when `signal` aborts while the
   * caller is waiting — in both cases nothing was started and no slot is held. A signal that aborts after the lease
   * was granted does not take it back: the caller releases it (or gives it back with `refuse`).
   *
   * @throws RangeError for a tree count that is not a positive integer, or one this gate could never admit
   */
  async acquire(trees = 1, signal?: AbortSignal): Promise<BootLease> {
    const wanted = positiveInteger('trees', trees)
    if (wanted > this.maxConcurrentBoots) {
      throw new RangeError(`a lease for ${wanted} trees could never be admitted: maxConcurrentBoots is ${this.maxConcurrentBoots}`)
    }
    const now = this.clock()
    if (signal?.aborted) throw this.turnAway('caller_aborted', 0)
    if (this.queue.length === 0 && this.bootingTrees + wanted <= this.maxConcurrentBoots) {
      return this.grant(wanted, now, 0)
    }
    return new Promise<BootLease>((resolve, reject) => {
      const waiter: Waiter = { trees: wanted, queuedAt: now, admit: resolve, refuse: reject, signal, onAbort: undefined, timer: undefined }
      // Bounded by the wait budget and cleared on admission, so it can never outlive the wait; unlike an interval
      // it needs no unref, and a caller that waits for nothing else still gets its refusal.
      waiter.timer = setTimeout(() => this.turnAwayWaiter(waiter, 'wait_budget'), this.maxWaitMs)
      if (signal) {
        waiter.onAbort = () => this.turnAwayWaiter(waiter, 'caller_aborted')
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.queue.push(waiter)
      this.emit('queued', 0, null, null)
    })
  }

  /**
   * The refusal a caller gets when it was given a lease and then found it could not start after all (its own
   * deadline passed, or it was shut down). Counted like any other refusal; the caller releases its lease.
   */
  refuse(reason: BootAdmissionRefusalReason, waitedMs: number): PlannerBootAdmissionRefused {
    return this.turnAway(reason, waitedMs)
  }

  snapshot(): BootAdmissionSnapshot {
    return {
      maxConcurrentBoots: this.maxConcurrentBoots,
      maxWaitMs: this.maxWaitMs,
      booting: this.bootingTrees,
      queued: this.queue.length,
      admitted: this.admittedCount,
      refused: this.refusedCount,
      lastWaitMs: this.lastWaitMs,
      longestWaitMs: this.longestWaitMs,
      meanBootMs: this.releasedSlots > 0 ? Math.round(this.heldMsTotal / this.releasedSlots) : null,
    }
  }

  /** A slot came back: the next caller in line is admitted if its trees fit. Called by a lease, never by a caller. */
  settle(trees: number, grantedAt: number): void {
    this.bootingTrees -= trees
    this.releasedSlots += trees
    this.heldMsTotal += Math.max(0, this.clock() - grantedAt)
    this.emit('released', 0, null, null)
    this.admitInLine()
  }

  private grant(trees: number, grantedAt: number, waitedMs: number): BootLease {
    const waited = wholeMilliseconds(waitedMs)
    this.bootingTrees += trees
    this.admittedCount += 1
    this.lastWaitMs = waited
    if (waited > this.longestWaitMs) this.longestWaitMs = waited
    this.emit('admitted', waited, null, null)
    return new Lease(this, trees, grantedAt, waited)
  }

  private admitInLine(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]!
      if (this.bootingTrees + head.trees > this.maxConcurrentBoots) return
      this.queue.shift()
      this.detach(head)
      const now = this.clock()
      head.admit(this.grant(head.trees, now, now - head.queuedAt))
    }
  }

  private turnAwayWaiter(waiter: Waiter, reason: BootAdmissionRefusalReason): void {
    const index = this.queue.indexOf(waiter)
    if (index < 0) return
    this.queue.splice(index, 1)
    this.detach(waiter)
    waiter.refuse(this.turnAway(reason, this.clock() - waiter.queuedAt))
    // The one that left may have been holding the line for a caller whose trees now fit.
    this.admitInLine()
  }

  private turnAway(reason: BootAdmissionRefusalReason, waitedMs: number): PlannerBootAdmissionRefused {
    const queueDepth = this.queue.length
    this.refusedCount += 1
    const refusal = new PlannerBootAdmissionRefused({
      reason,
      waitedMs: wholeMilliseconds(waitedMs),
      maxWaitMs: this.maxWaitMs,
      maxConcurrentBoots: this.maxConcurrentBoots,
      queueDepth,
      retryAfterMs: this.retryHint(queueDepth + 1),
    })
    this.emit('refused', refusal.waitedMs, refusal.retryAfterMs, reason)
    return refusal
  }

  /**
   * How long a caller that would join the line now should wait before asking again: its place in the line times the
   * mean time a slot has been held, shared between the trees that start at once. A hint, not a promise; with no slot
   * released yet there is nothing to go on and the hint is the whole wait it would have been given.
   */
  private retryHint(position: number): number {
    if (this.releasedSlots === 0) return this.maxWaitMs
    const meanBootMs = this.heldMsTotal / this.releasedSlots
    return Math.min(this.maxWaitMs, Math.max(1, Math.ceil((position * meanBootMs) / this.maxConcurrentBoots)))
  }

  private detach(waiter: Waiter): void {
    clearTimeout(waiter.timer)
    waiter.timer = undefined
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
    waiter.onAbort = undefined
  }

  private emit(outcome: BootAdmissionOutcome, waitedMs: number, retryAfterMs: number | null, reason: BootAdmissionRefusalReason | null): void {
    if (!this.onEvent) return
    try {
      this.onEvent({ outcome, waitedMs: wholeMilliseconds(waitedMs), queueDepth: this.queue.length, booting: this.bootingTrees, retryAfterMs, reason })
    } catch {
      // A broken observer must never change the outcome.
    }
  }
}
