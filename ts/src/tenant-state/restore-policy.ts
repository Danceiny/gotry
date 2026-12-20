/**
 * Explicit rollback guard and retention window of the AaaS state layer (A3.2 of #674, docs/rfc/aaas-rfc.md §4.3,
 * ADR-27 §8.27, threat S-12). Outside the kernel; pure functions plus one restore entry that reuses the existing
 * verified restore path.
 *
 * Two rules from ADR-27 are written here as code:
 *
 *   1. Retention first. An explicit rollback to an earlier snapshot is allowed only after a retention window
 *      has been declared (`declareRetentionWindow`), and only while the target snapshot's `createdAtMs` lies
 *      inside it (`nowMs - createdAtMs <= retentionMs`). Without a declared window every explicit rollback is
 *      refused; the automatic restore (newest verified snapshot of the newest lineage) is unchanged.
 *   2. No rollback across a forget. A target at or below `forgottenAtEpoch` is refused even inside the window and
 *      even while its objects still exist in the durable store: restoring it would resurrect a forgotten tenure
 *      from an immutable snapshot (S-12).
 *
 * The guard reuses `parseManifest` + `verifyCandidate` for the candidate and `resolveRestorePoint` for the newest
 * lineage (never a second walk or a second verification path), and returns the same `RestoreResolution` shape the
 * automatic path uses. `restoreTenantLedgerTo` installs it through `applyRestoreResolution`, which shares the local
 * file replacement and `base.json` pin with `restoreTenantLedger`.
 */

import type { DurableStore } from './durable-store.ts'
import {
  applyRestoreResolution,
  checkedContext,
  parseManifest,
  resolveRestorePoint,
  snapshotKeyOf,
  verifyCandidate,
  type EpochCopyContext,
  type RestoreResolution,
  type RestoreResult,
} from './epoch-copies.ts'
import {
  RestoreCrossesForgetError,
  RestoreOutsideRetentionError,
  RestoreTargetInvalidError,
  RestoreTargetNotEarlierError,
  RestoreVerificationError,
  RestoreWindowUndeclaredError,
} from './errors.ts'

/**
 * The declared retention window. `null` means no window has been declared, in which case every explicit
 * rollback is refused. `declareRetentionWindow({ retentionMs })` validates and freezes one.
 */
export interface RetentionWindow {
  readonly retentionMs: number
}

export interface RetentionWindowInput {
  readonly retentionMs: number
}

/**
 * Declares a retention window. `retentionMs` must be a positive integer number of milliseconds; zero, negative,
 * fractional, NaN, Infinity and non-numbers are refused with a RangeError (the window is configuration, not a
 * stable error surface). There is no ambient/global window: the window is passed to the guard explicitly.
 */
export function declareRetentionWindow(input: RetentionWindowInput): RetentionWindow {
  if (typeof input !== 'object' || input === null) throw new RangeError('retention window must be an object with retentionMs')
  const { retentionMs } = input
  if (typeof retentionMs !== 'number' || !Number.isInteger(retentionMs) || retentionMs <= 0) {
    throw new RangeError(`retentionMs must be a positive integer number of milliseconds, got ${String(retentionMs)}`)
  }
  return Object.freeze({ retentionMs })
}

/** The snapshot an explicit rollback should land on: an epoch and sequence inside the durable store. */
export interface RollbackTarget {
  readonly epoch: number
  readonly seq: number
}

export interface RollbackGuardInput {
  readonly durable: DurableStore
  readonly leaseKey: string
  readonly ledgerTenant: string
  readonly ownEpoch: number
  readonly forgottenAtEpoch: number
  readonly target: RollbackTarget
  /** `null` or omitted means no window has been declared: every explicit rollback is refused. */
  readonly window: RetentionWindow | null
  /** Injected clock (wall-clock milliseconds); the guard never reads the system clock. */
  readonly nowMs: number
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function assertWindow(window: RetentionWindow): void {
  if (typeof window !== 'object' || window === null || typeof window.retentionMs !== 'number' || !Number.isInteger(window.retentionMs) || window.retentionMs <= 0) {
    throw new RangeError(`retentionMs must be a positive integer number of milliseconds, got ${String((window as RetentionWindow | null)?.retentionMs)}`)
  }
}

/**
 * Checks the target against the two ADR-27 rules and the "really earlier" requirement, then loads and verifies
 * the target snapshot through the existing manifest parse and image verification. Returns the resolution the
 * install path (`applyRestoreResolution`) consumes.
 *
 * Order of refusals:
 *   1. malformed target or target epoch >= ownEpoch -> RestoreTargetInvalidError
 *   2. target epoch <= forgottenAtEpoch -> RestoreCrossesForgetError (S-12; even if the objects still exist)
 *   3. no declared window -> RestoreWindowUndeclaredError
 *   4. manifest missing/malformed, image missing, or verify fails -> RestoreTargetInvalidError / RestoreVerificationError
 *   5. target is not strictly earlier than the newest verified snapshot of the newest lineage -> RestoreTargetNotEarlierError
 *   6. target createdAtMs older than the window (nowMs - createdAtMs > retentionMs) -> RestoreOutsideRetentionError
 *
 * A future-dated target (createdAtMs > nowMs) is inside the window: the age is negative, which is <= retentionMs.
 */
export async function resolveRollbackPoint(input: RollbackGuardInput): Promise<RestoreResolution> {
  const { durable, leaseKey, ledgerTenant, ownEpoch, forgottenAtEpoch, target, window, nowMs } = input
  if (!isPositiveInt(target.epoch) || !isPositiveInt(target.seq)) {
    throw new RestoreTargetInvalidError(`rollback target must name a positive epoch and sequence, got e${String(target.epoch)}/snap-${String(target.seq)}`)
  }
  if (target.epoch >= ownEpoch) {
    throw new RestoreTargetInvalidError(`rollback target epoch ${target.epoch} is not below this holder's epoch ${ownEpoch}`)
  }
  if (target.epoch <= forgottenAtEpoch) {
    throw new RestoreCrossesForgetError(target.epoch, forgottenAtEpoch)
  }
  if (window === null || window === undefined) {
    throw new RestoreWindowUndeclaredError(`no retention window is declared: explicit rollback to e${target.epoch}/snap-${target.seq} is refused`)
  }
  assertWindow(window)
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) throw new RangeError(`nowMs must be a finite number, got ${String(nowMs)}`)

  const label = `e${target.epoch}/snap-${target.seq}`
  const manifestBytes = await durable.get(snapshotKeyOf(leaseKey, target.epoch, target.seq, 'json'))
  if (!manifestBytes) throw new RestoreTargetInvalidError(`rollback target ${label} has no manifest in the durable store`)
  const manifest = parseManifest(manifestBytes, ledgerTenant, target.epoch, target.seq)
  if (!manifest) throw new RestoreTargetInvalidError(`rollback target ${label} has a malformed manifest`)
  const bytes = await durable.get(snapshotKeyOf(leaseKey, target.epoch, target.seq, 'db'))
  if (!bytes) throw new RestoreTargetInvalidError(`rollback target ${label} has no image in the durable store`)
  verifyCandidate(bytes, manifest, ledgerTenant)

  // The automatic restore picks the newest verified snapshot of the newest lineage; a rollback must name an
  // earlier one. When that lineage is entirely corrupt (resolveRestorePoint throws) no automatic point exists,
  // and a verified target is by definition earlier than it.
  let newest: RestoreResolution | null = null
  try {
    newest = await resolveRestorePoint(
      durable, leaseKey, ledgerTenant, ownEpoch, forgottenAtEpoch,
      (candidateBytes, candidate) => verifyCandidate(candidateBytes, candidate, ledgerTenant),
    )
  } catch (error) {
    if (!(error instanceof RestoreVerificationError)) throw error
  }
  if (newest?.point) {
    const newestRef = newest.point.manifest
    const strictlyEarlier = target.epoch < newestRef.epoch || (target.epoch === newestRef.epoch && target.seq < newestRef.seq)
    if (!strictlyEarlier) throw new RestoreTargetNotEarlierError(target.epoch, target.seq)
  }

  const ageMs = nowMs - manifest.createdAtMs
  if (ageMs > window.retentionMs) throw new RestoreOutsideRetentionError(label, ageMs, window.retentionMs)
  return { point: { manifest, bytes }, skipped: [] }
}

export interface RollbackContextInput {
  readonly context: EpochCopyContext
  readonly target: RollbackTarget
  readonly window: RetentionWindow | null
  readonly nowMs: number
}

/**
 * Explicit rollback through the same verified restore path as `restoreTenantLedger`: checks the context and the
 * lease, runs `resolveRollbackPoint` (which verifies the target with the existing verification functions), then
 * installs the resolution with `applyRestoreResolution` (local files replaced, `base.json` pinned to the target,
 * ledger opened). The epoch of the holder is already the bumped one; a rollback is itself an epoch bump.
 */
export async function restoreTenantLedgerTo(input: RollbackContextInput): Promise<RestoreResult> {
  const { context, target, window, nowMs } = input
  const { key } = checkedContext(context)
  context.lease.assertHeld()
  const resolution = await resolveRollbackPoint({
    durable: context.durable,
    leaseKey: key,
    ledgerTenant: context.ledgerTenant,
    ownEpoch: context.lease.epoch,
    forgottenAtEpoch: context.lease.forgottenAtEpoch,
    target,
    window,
    nowMs,
  })
  context.lease.assertHeld()
  return applyRestoreResolution(context, resolution)
}
