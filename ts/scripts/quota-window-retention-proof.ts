/**
 * What the quota meter's rolling windows hold over hours of turns (issue #674; §2.8 of
 * docs/ops/aaas-capacity-baseline.md).
 *
 * The heap snapshots of the sustained load probe say what a replica keeps per turn: four entries in the meter's
 * hour-long windows (`tokens` and `costMicro`, for the tenant and for its organization) and two in its minute-long
 * ones (`turns`, both scopes), each entry a two-number array of about 80 bytes. This script asks what those windows
 * add up to when the turns keep coming for hours, which a real soak can only answer in hours: it drives the real
 * `TenantQuotas` with a synthetic clock, one admission and one usage report a turn — the calls the server makes —
 * and writes a heap snapshot every so many simulated minutes, so that
 * `heap-snapshot-diff.ts --retained object:TenantQuotas --split object:Array` can count what each window holds.
 *
 * The policy is the probe's lifted one, which raises limits and leaves every window length as shipped; what a run
 * costs is therefore set by `--turns-per-minute` alone, and a rate the shipped quota allows (about 287 turns a tenant
 * an hour at the shipped 4,000,000 tokens) is run by passing that rate.
 *
 * Nothing here starts a server, a port or a planner, and nothing leaves the process: no model call, no cloud call, no
 * request, no state root, no credential. It is a manual instrument like the probe's full form and is not part of
 * `run-all-tests.sh`.
 *
 * Run: cd ts && NODE_OPTIONS=--expose-gc npx tsx scripts/quota-window-retention-proof.ts [--hours 3]
 *        [--turns-per-minute 322] [--tenants 8] [--orgs 2] [--every-minutes 20] [--heap-snapshot-prefix <path>]
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeHeapSnapshot } from 'node:v8'

import { loadPriceTable } from '../src/llm-price-table.ts'
import {
  DEFAULT_QUOTA_POLICY, StaticOrganizationKeyring, TenantQuotas, deriveSeamTenant,
  type AuthenticatedCaller, type QuotaPolicy, type SeamTenant,
} from '../src/tenant-seam/index.ts'

const MIB = 1024 * 1024
/** The collector, when the process was started with `--expose-gc`; every reading below is taken after a collection. */
const collect = (globalThis as { gc?: () => void }).gc
const TS_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const PRICE_TABLE = loadPriceTable(join(TS_ROOT, 'data', 'llm-price-table.json'))
/** The model and the prompt the sustained load probe measured: 13,934 input tokens and 18 output tokens a turn. */
const MODEL = 'deepseek-v4-flash'
const USAGE = { inputTokens: 13_934, outputTokens: 18 } as const

const flagValue = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}
const numberFlag = (name: string, fallback: number): number => {
  const raw = flagValue(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`--${name} must be a positive integer`)
  return value
}

const HOURS = numberFlag('hours', 3)
const TURNS_PER_MINUTE = numberFlag('turns-per-minute', 322)
const TENANTS = numberFlag('tenants', 8)
const ORGS = numberFlag('orgs', 2)
const EVERY_MINUTES = numberFlag('every-minutes', 20)
const SNAPSHOT_PREFIX = flagValue('heap-snapshot-prefix')

/** The probe's measurement configuration: only the rolling turn-rate and LLM budgets are raised, never a window. */
const LIFTED_QUOTA_POLICY: QuotaPolicy = {
  ...DEFAULT_QUOTA_POLICY,
  tenant: {
    ...DEFAULT_QUOTA_POLICY.tenant,
    turns: { limit: 1_000_000, windowMs: 60_000 },
    llm: { tokens: 1_000_000_000_000, costUsd: 1_000_000, windowMs: 3_600_000 },
  },
  organization: {
    ...DEFAULT_QUOTA_POLICY.organization,
    turns: { limit: 1_000_000, windowMs: 60_000 },
    llm: { tokens: 1_000_000_000_000_000, costUsd: 1_000_000_000, windowMs: 3_600_000 },
  },
}

const orgs = Array.from({ length: Math.max(1, Math.min(ORGS, TENANTS)) }, (_value, index) => `org${index + 1}`)
const keyring = new StaticOrganizationKeyring(Object.fromEntries(orgs.map((org, index) => [org, Buffer.alloc(32, 0x31 + index)])))
const tenants: Array<{ label: string; tenant: SeamTenant }> = Array.from({ length: TENANTS }, (_value, index) => {
  const organization = orgs[index % orgs.length]!
  const subject = `user${String(index + 1).padStart(3, '0')}`
  const caller: AuthenticatedCaller = { organization, issuer: `https://idp.${organization}.example`, subject, scope: 'booking:read' }
  return { label: `${organization}-${subject}`, tenant: deriveSeamTenant(caller, keyring) }
})

// The clock the meter reads: simulated milliseconds, advanced by the same step every turn, so an entry's timestamp is
// a double exactly as `performance.now()` makes it in a real run.
let now = 0
const quotas = new TenantQuotas({ policy: LIFTED_QUOTA_POLICY, priceTable: PRICE_TABLE, model: MODEL, clock: () => now })

const stepMs = 60_000 / TURNS_PER_MINUTE
const totalTurns = Math.round(TURNS_PER_MINUTE * 60 * HOURS)
const everyTurns = Math.max(1, Math.round(TURNS_PER_MINUTE * EVERY_MINUTES))
let refusals = 0

console.log(`quota window retention proof: ${HOURS} simulated hours at ${TURNS_PER_MINUTE} turns a minute over ${TENANTS} tenants in ${orgs.length} organizations (${totalTurns} turns), a reading every ${EVERY_MINUTES} minutes`)
console.log(`windows: turns ${DEFAULT_QUOTA_POLICY.tenant.turns.windowMs} ms, llm ${DEFAULT_QUOTA_POLICY.tenant.llm.windowMs} ms, both scopes`)
console.log(`minute   turns   heap MiB   tenant accounts   tokens in the hour window (first tenant)   turns in the minute window (first tenant)`)

/**
 * One turn, in a function of its own: the permit's closure names the two accounts it was admitted against, and a
 * snapshot written while that closure is still in a register of the calling frame would find those two accounts held
 * by the stack instead of by the meter — which is exactly what the census must not mistake for the meter's own.
 */
function runTurn(spec: { label: string; tenant: SeamTenant }): void {
  const permit = quotas.admitTurn(spec.tenant)
  quotas.recordLlmUsage(spec.tenant, MODEL, USAGE)
  permit.release()
}

/** A reading: the heap after a collection, what the meter's own snapshot says, and the heap snapshot file. */
function takeReading(turn: number): void {
  const minute = Math.round(now / 60_000)
  collect?.()
  const heapUsedMiB = process.memoryUsage().heapUsed / MIB
  const snapshot = quotas.snapshot()
  const first = snapshot.tenants[0]
  const file = SNAPSHOT_PREFIX === undefined ? undefined : `${SNAPSHOT_PREFIX}-${String(minute).padStart(4, '0')}min.heapsnapshot`
  if (file !== undefined) writeHeapSnapshot(file)
  console.log(`${String(minute).padStart(6)} ${String(turn).padStart(7)}   ${heapUsedMiB.toFixed(2).padStart(8)}   ${String(snapshot.tenants.length).padStart(15)}   ${String(first?.llmTokens ?? 0).padStart(36)}   ${String(first?.turnsInWindow ?? 0).padStart(40)}${file === undefined ? '' : `   ${file}`}`)
}

for (let turn = 1; turn <= totalTurns; turn += 1) {
  now += stepMs
  try {
    runTurn(tenants[turn % tenants.length]!)
  } catch {
    refusals += 1
  }
  if (turn % everyTurns === 0) takeReading(turn)
}

console.log(`turns: ${totalTurns} admitted and charged, ${refusals} refused by a quota`)
process.exit(refusals === 0 ? 0 : 1)
