/**
 * The one place a replica of the UAT drill chooses its durable store (docs/ops/aaas-uat-drill.md).
 *
 * A replica never constructs a store itself: it calls `makeDurableStore()` with what the topology configured, so that
 * swapping the implementation is one line here and nothing else in the drill moves.
 *
 * `kind: 's3'` is the S3-compatible binding of the product (`ts/src/tenant-state/s3-durable-store.ts`): every
 * configuration value is injected by the topology, and the bucket has to exist before a replica starts, because
 * creating it is a deployment act the orchestrator performs. `kind: 'dir'` is the reference store on a directory,
 * which the drill can still run against; the evidence of this repository's UAT runs uses `s3`.
 */

import { DirDurableStore, type DurableStore } from '../src/tenant-state/durable-store.ts'
import { S3DurableStore, type S3Addressing, type S3Credentials } from '../src/tenant-state/s3-durable-store.ts'

export type DurableStoreConfig =
  | { readonly kind: 'dir'; readonly root: string }
  | {
    readonly kind: 's3'
    readonly endpoint: string
    readonly bucket: string
    readonly region: string
    readonly credentials: S3Credentials
    readonly addressing: S3Addressing
    readonly timeoutMs: number
  }

export function makeDurableStore(config: DurableStoreConfig): DurableStore {
  switch (config.kind) {
    case 'dir':
      return new DirDurableStore(config.root)
    case 's3':
      return new S3DurableStore({
        endpoint: config.endpoint,
        bucket: config.bucket,
        region: config.region,
        credentials: config.credentials,
        addressing: config.addressing,
        timeoutMs: config.timeoutMs,
      })
    default: {
      const unknown: never = config
      throw new TypeError(`makeDurableStore: unknown kind ${JSON.stringify(unknown)}`)
    }
  }
}

function positiveInteger(name: string, value: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new RangeError(`makeDurableStore: ${name} must be a positive integer, got ${JSON.stringify(value)}`)
  return parsed
}

/**
 * The configuration the topology passes in the environment.
 *
 *   AAAS_UAT_DURABLE_KIND                 `dir` (the default) or `s3`
 *   dir: AAAS_UAT_DURABLE_ROOT
 *   s3:  AAAS_UAT_DURABLE_ENDPOINT, _BUCKET, _REGION, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY, _SESSION_TOKEN (optional),
 *        _ADDRESSING (`path` by default), _TIMEOUT_MS (5000 by default)
 */
export function durableStoreConfigFromEnv(env: NodeJS.ProcessEnv): DurableStoreConfig {
  const kind = env.AAAS_UAT_DURABLE_KIND ?? 'dir'
  if (kind === 'dir') {
    const root = env.AAAS_UAT_DURABLE_ROOT
    if (!root) throw new Error('makeDurableStore: AAAS_UAT_DURABLE_ROOT is required for kind "dir"')
    return { kind, root }
  }
  if (kind === 's3') {
    const endpoint = env.AAAS_UAT_DURABLE_ENDPOINT
    const bucket = env.AAAS_UAT_DURABLE_BUCKET
    const region = env.AAAS_UAT_DURABLE_REGION
    const accessKeyId = env.AAAS_UAT_DURABLE_ACCESS_KEY_ID
    const secretAccessKey = env.AAAS_UAT_DURABLE_SECRET_ACCESS_KEY
    if (!endpoint || !bucket || !region || !accessKeyId || !secretAccessKey) {
      throw new Error('makeDurableStore: kind "s3" needs AAAS_UAT_DURABLE_ENDPOINT, _BUCKET, _REGION, _ACCESS_KEY_ID and _SECRET_ACCESS_KEY')
    }
    const addressing = env.AAAS_UAT_DURABLE_ADDRESSING ?? 'path'
    if (addressing !== 'path' && addressing !== 'virtual-host') {
      throw new TypeError(`makeDurableStore: AAAS_UAT_DURABLE_ADDRESSING must be "path" or "virtual-host", got ${JSON.stringify(addressing)}`)
    }
    return {
      kind,
      endpoint,
      bucket,
      region,
      credentials: { accessKeyId, secretAccessKey, sessionToken: env.AAAS_UAT_DURABLE_SESSION_TOKEN || undefined },
      addressing,
      timeoutMs: env.AAAS_UAT_DURABLE_TIMEOUT_MS === undefined ? 5_000 : positiveInteger('AAAS_UAT_DURABLE_TIMEOUT_MS', env.AAAS_UAT_DURABLE_TIMEOUT_MS),
    }
  }
  throw new TypeError(`makeDurableStore: unknown AAAS_UAT_DURABLE_KIND ${JSON.stringify(kind)}`)
}
