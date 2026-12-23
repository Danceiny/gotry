/**
 * The verdicts of a tenant-state fault drill, shared by the offline drill (`tenant-state-drill-tests.ts`, run-all §92)
 * and the container drill of `aaas-uat-drill.ts`.
 *
 * A drill is only as good as the bookkeeping that survives the replica that wrote it: every replica logs, before and
 * after each step, what it was about to do and what was acknowledged, into a file that outlives its own death. These
 * functions read those logs, walk the lineage the durable copies describe, and hold the restored ledger against them:
 *
 *   I1  the lease epochs of a tenant are consecutive: no epoch was granted twice or skipped;
 *   I2  each epoch has at most one writer;
 *   I3  no write is acknowledged after the next owner took the lease;
 *   I4  the restored ledger is intact, holds only this tenant, and is exactly the lineage the durable copies describe:
 *       every pinned snapshot holds exactly the writes acknowledged before it began, and nothing else is there;
 *   I5  a graceful handoff loses nothing, a crash loses only the writes after the last snapshot;
 *   I6  the two tenants never see each other's writes.
 *
 * The logs are the evidence, so the shape of an entry is part of the contract between a replica and these verdicts:
 * `ack` (tenant, epoch, n, at), `snap-start` (covered), `snap` (seq, covered), `snap-failed` (code), `refused` (code),
 * `open` / `open-failed` (epoch, code) and the router's own `event` entries (event, key, epoch, flushed).
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import type { DurableStore } from '../src/tenant-state/durable-store.ts'
import type { TenantHandle } from '../src/tenant-state/tenant-router.ts'

/** One line of a replica's structured log. */
export interface DrillEntry {
  t: string
  replica: string
  via?: string
  wall: number
  tenant?: string
  epoch?: number
  n?: number
  at?: number
  seq?: number
  covered?: number
  code?: string
  event?: string
  key?: string
  flushed?: boolean
}

/** The assertions of a suite: the shared verdicts count through them, so a caller keeps its own tally. */
export interface DrillAssertions {
  ok(condition: unknown, message: string): void
  eq(actual: unknown, expected: unknown, message: string): void
}

/** Every entry of every replica log in the directory, oldest first. A replica killed mid-write leaves one torn line. */
export function readDrillLogs(logDir: string): DrillEntry[] {
  const entries: DrillEntry[] = []
  for (const file of readdirSync(logDir)) {
    for (const line of readFileSync(join(logDir, file), 'utf8').split('\n')) {
      if (!line) continue
      try {
        entries.push(JSON.parse(line) as DrillEntry)
      } catch {
        // A replica killed mid-write leaves one torn last line.
      }
    }
  }
  return entries.sort((a, b) => a.wall - b.wall)
}

/** How many writes one tenant acknowledged in one epoch. */
export function acksIn(logs: readonly DrillEntry[], label: string, epoch: number): number {
  return logs.filter(e => e.t === 'ack' && e.tenant === label && e.epoch === epoch).length
}

/**
 * The `covered` sample of every snapshot of one tenant that was published, by epoch and sequence number.
 *
 * A sample belongs to the snapshot that was taken for it, and only the sequence number says which one that is. An
 * attempt that failed to publish leaves no number behind (the next attempt takes the number it would have had),
 * and the final flush of a handoff takes a number without a sample at all. A sample read by its position among
 * the attempts is therefore the sample of another snapshot as soon as one attempt fails in the middle of an epoch.
 */
export function coveredSamples(logs: readonly DrillEntry[], label: string): Map<number, Map<number, number>> {
  const samples = new Map<number, Map<number, number>>()
  for (const entry of logs) {
    if (entry.t !== 'snap' || entry.tenant !== label || entry.epoch === undefined || entry.seq === undefined || entry.covered === undefined) continue
    const bySeq = samples.get(entry.epoch) ?? new Map<number, number>()
    if (!bySeq.has(entry.seq)) bySeq.set(entry.seq, entry.covered)
    samples.set(entry.epoch, bySeq)
  }
  return samples
}

/**
 * Pins the bookkeeping I4 reads the samples with, on the shape that turned main red on Node 22 (run 50967872886):
 * an attempt that failed to publish in the middle of an epoch, and a handoff flush that took the next number
 * without a sample of its own. Read by position, the flush was given the sample of the attempt before it.
 */
export function checkSampleBookkeeping(assertions: DrillAssertions): void {
  const probe: DrillEntry[] = [
    { t: 'snap-start', replica: 'w1', wall: 1, tenant: 'a', epoch: 3, covered: 20 },
    { t: 'snap', replica: 'w1', wall: 2, tenant: 'a', epoch: 3, seq: 1, covered: 20 },
    { t: 'snap-start', replica: 'w1', wall: 3, tenant: 'a', epoch: 3, covered: 40 },
    { t: 'snap-failed', replica: 'w1', wall: 4, tenant: 'a', epoch: 3, code: 'GOTRY_TENANT_FENCED' },
    { t: 'snap-start', replica: 'w1', wall: 5, tenant: 'a', epoch: 3, covered: 60 },
    { t: 'snap', replica: 'w1', wall: 6, tenant: 'a', epoch: 3, seq: 2, covered: 60 },
    { t: 'snap-start', replica: 'w2', wall: 7, tenant: 'b', epoch: 1, covered: 9 },
    { t: 'snap', replica: 'w2', wall: 8, tenant: 'b', epoch: 1, seq: 1, covered: 9 },
  ]
  const a = coveredSamples(probe, 'a')
  assertions.eq(a.get(3)?.get(1), 20, 'I4 a sample is read by the sequence number of the snapshot it was taken for')
  assertions.eq(a.get(3)?.get(2), 60, 'I4 an attempt that failed to publish takes no number, so the next snapshot keeps its own sample')
  assertions.eq(a.get(3)?.get(3), undefined, 'I4 the final flush of a handoff has no sample of its own and is given no other one')
  assertions.eq(coveredSamples(probe, 'b').get(1)?.get(1), 9, 'I4 the samples of another tenant are not read')
}

/** The epochs of every tenant that ended in a handoff whose final image was published, by lease key. */
export function gracefulEpochsOf(logs: readonly DrillEntry[]): Map<string, Set<number>> {
  const gracefulEpochs = new Map<string, Set<number>>()
  for (const entry of logs) {
    if (entry.t === 'event' && entry.event === 'released' && entry.flushed === true && entry.key !== undefined && entry.epoch !== undefined) {
      gracefulEpochs.set(entry.key, (gracefulEpochs.get(entry.key) ?? new Set<number>()).add(entry.epoch))
    }
  }
  return gracefulEpochs
}

/** One grant of a lease: what the store's own audit trail says, on the store's clock. */
export interface LeaseGrantRecord {
  readonly epoch: number
  readonly owner: string
  readonly atMs: number
}

export interface TenantVerdict {
  /** How many epochs the tenant had. */
  readonly grants: number
  readonly acks: number
  /** Acknowledged writes that no snapshot of the lineage holds: the tails of the epochs that did not end gracefully. */
  readonly lost: number
  /** Snapshots of the lineage whose content was held against the sample their replica logged. */
  readonly checkedLinks: number
  /** Snapshots in the lineage the verifier restored from. */
  readonly chain: number
  /** Events the lineage describes. */
  readonly events: number
  /** The restored ledger holds exactly those events, and no event twice. */
  readonly lineageMatchesLedger: boolean
  /** Per epoch that acknowledged a write: what it acknowledged and what the lineage holds of it. */
  readonly perEpoch: ReadonlyArray<{ readonly epoch: number; readonly acks: number; readonly written: number }>
}

export interface TenantVerdictInput {
  readonly label: string
  /** The lease key of the tenant: `<organization>/<ledger tenant>`. */
  readonly key: string
  /** An open handle of the tenant on the verifying replica. */
  readonly handle: TenantHandle
  readonly durable: DurableStore
  /** Every `acquire` of this tenant's lease, in order. */
  readonly grants: readonly LeaseGrantRecord[]
  readonly logs: readonly DrillEntry[]
  /** The epochs of this tenant that ended in a flushed handoff. */
  readonly gracefulEpochs: ReadonlySet<number> | undefined
  /** How often the tenant must have changed hands for the drill to mean anything. */
  readonly minGrants: number
  /** The most acknowledged writes a crashed epoch may lose: a few snapshot intervals of this replica. */
  readonly maxLostTail: number
  readonly assertions: DrillAssertions
}

/**
 * Holds one tenant's restored ledger against its logs and its durable lineage. Throws on the first violation; a
 * violation that is a broken drill rather than a broken guard (no lineage to restore, a manifest that is not there)
 * throws the plain assertion of the suite that called it.
 */
export async function verifyTenant(input: TenantVerdictInput): Promise<TenantVerdict> {
  const { label, key, handle, durable, logs, assertions } = input
  const { ok, eq } = assertions
  let checkedLinks = 0

  // I1: consecutive epochs, one grant each.
  const grants = input.grants
  eq(grants.map(entry => entry.epoch), grants.map((_, index) => index + 1), `I1 tenant ${label}: lease epochs are consecutive`)
  ok(grants.length >= input.minGrants, `tenant ${label} changed hands at least ${input.minGrants} times (${grants.length} grants)`)
  const grantedAt = new Map(grants.map(entry => [entry.epoch, entry.atMs]))

  // I2 and I3: one writer per epoch, and no acknowledgement after the next owner took the lease.
  const acks = logs.filter(e => e.t === 'ack' && e.tenant === label)
  const writers = new Map<number, Set<string>>()
  for (const ack of acks) writers.set(ack.epoch as number, (writers.get(ack.epoch as number) ?? new Set<string>()).add(ack.replica))
  for (const [epoch, who] of writers) ok(who.size === 1, `I2 tenant ${label} epoch ${epoch}: written by ${[...who].join(', ')}`)
  for (const ack of acks) {
    const next = grantedAt.get((ack.epoch as number) + 1)
    if (next !== undefined) ok((ack.at as number) < next, `I3 tenant ${label}: ack of epoch ${ack.epoch} #${ack.n} at ${ack.at} is before the next grant at ${next}`)
  }

  // I4: the lineage described by the durable copies, and the ledger equal to it.
  const restored = handle.restoredFrom
  assert.ok(restored, `tenant ${label} has a durable lineage to restore`)
  const chain: Array<{ epoch: number; seq: number }> = []
  for (let cursor: { epoch: number; seq: number } | null = restored; cursor !== null;) {
    chain.unshift({ epoch: cursor.epoch, seq: cursor.seq })
    const baseBytes = await durable.get(`${key}/e${String(cursor.epoch).padStart(8, '0')}/base.json`)
    assert.ok(baseBytes, `epoch ${cursor.epoch} pinned its base`)
    const base = JSON.parse(Buffer.from(baseBytes).toString('utf8')) as { from: { epoch: number; seq: number } | null }
    cursor = base.from
  }
  const samples = coveredSamples(logs, label)
  const expected = new Set<string>()
  const writesInChain = new Map<number, number>()
  let previousEvents = 0
  for (const link of chain) {
    const manifestBytes = await durable.get(`${key}/e${String(link.epoch).padStart(8, '0')}/snap-${String(link.seq).padStart(6, '0')}.json`)
    assert.ok(manifestBytes, `the manifest of e${link.epoch}/snap-${link.seq} exists`)
    const manifest = JSON.parse(Buffer.from(manifestBytes).toString('utf8')) as { events: number }
    const written = manifest.events - previousEvents
    previousEvents = manifest.events
    writesInChain.set(link.epoch, written)
    const covered = samples.get(link.epoch)?.get(link.seq)
    // The final flush of a handoff has no sample: it is taken by the router, after the drain, and I5 holds it to
    // every acknowledged write of its epoch instead.
    if (covered !== undefined) {
      eq(written, covered, `I4 tenant ${label}: e${link.epoch}/snap-${link.seq} holds exactly the ${covered} writes acknowledged before it began`)
      checkedLinks += 1
    }
    for (let n = 1; n <= written; n += 1) expected.add(`${label}:${link.epoch}:${n}`)
  }
  const present = handle.run(ledger => (ledger.db.prepare("SELECT idem_key FROM events WHERE kind = 'tenant-state.drill'").all() as Array<{ idem_key: string }>).map(row => row.idem_key))
  const presentSet = new Set(present)
  const lineageMatchesLedger = present.length === expected.size && present.every(idemKey => expected.has(idemKey))
  eq(presentSet, expected, `I4/I6 tenant ${label}: the ledger holds exactly the lineage, no write of another epoch, replica or tenant`)
  eq(present.length, expected.size, `I4 tenant ${label}: no event twice`)

  // I5: graceful epochs lose nothing; crashed epochs lose only the tail after their last pinned snapshot.
  for (const epoch of input.gracefulEpochs ?? []) {
    eq(writesInChain.get(epoch) ?? 0, acksIn(logs, label, epoch), `I5 tenant ${label}: graceful epoch ${epoch} lost no acknowledged write`)
  }
  let lost = 0
  const perEpoch: Array<{ epoch: number; acks: number; written: number }> = []
  for (const [epoch, who] of writers) {
    void who
    const acknowledged = acksIn(logs, label, epoch)
    const written = writesInChain.get(epoch) ?? 0
    const tail = acknowledged - written
    ok(tail >= 0, `I5 tenant ${label} epoch ${epoch}: the lineage holds no more than was acknowledged`)
    ok(tail <= input.maxLostTail, `I5 tenant ${label} epoch ${epoch}: the lost tail (${tail}) stays within a few snapshot intervals`)
    lost += tail
    perEpoch.push({ epoch, acks: acknowledged, written })
  }

  return { grants: grants.length, acks: acks.length, lost, checkedLinks, chain: chain.length, events: expected.size, lineageMatchesLedger, perEpoch }
}
