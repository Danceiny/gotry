/**
 * The one place a replica of the UAT drill chooses its durable store (docs/ops/aaas-uat-drill.md).
 *
 * A replica never constructs a store itself: it calls `makeDurableStore()` with what the topology configured, so that
 * swapping the implementation is one line here and nothing else in the drill moves.
 *
 * Today the only implementation is `DirDurableStore` on the volume the topology shares between the replicas. The
 * S3-compatible binding is being written on the branch `feat/aaas-s3-durable-store` and is not merged; this factory
 * does not implement it and does not touch its files. When it lands, `kind: 's3'` below is where the factory starts
 * returning it, and the drill's "object store down" fault becomes an outage of a real object store instead of an
 * unreachable shared volume.
 */

import { DirDurableStore, type DurableStore } from '../src/tenant-state/durable-store.ts'

export type DurableStoreConfig =
  | { readonly kind: 'dir'; readonly root: string }
  | { readonly kind: 's3'; readonly endpoint: string; readonly bucket: string; readonly region?: string; readonly prefix?: string }

export function makeDurableStore(config: DurableStoreConfig): DurableStore {
  switch (config.kind) {
    case 'dir':
      return new DirDurableStore(config.root)
    case 's3':
      throw new Error(
        'makeDurableStore: kind "s3" has no implementation yet — S3DurableStore lives on the unmerged branch ' +
        'feat/aaas-s3-durable-store; run the drill with AAAS_UAT_DURABLE_KIND=dir until it lands',
      )
    default: {
      const unknown: never = config
      throw new TypeError(`makeDurableStore: unknown kind ${JSON.stringify(unknown)}`)
    }
  }
}

/** The configuration the topology passes in the environment: `AAAS_UAT_DURABLE_KIND` (`dir` by default) and the root. */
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
    if (!endpoint || !bucket) throw new Error('makeDurableStore: AAAS_UAT_DURABLE_ENDPOINT and AAAS_UAT_DURABLE_BUCKET are required for kind "s3"')
    return { kind, endpoint, bucket, region: env.AAAS_UAT_DURABLE_REGION, prefix: env.AAAS_UAT_DURABLE_PREFIX }
  }
  throw new TypeError(`makeDurableStore: unknown AAAS_UAT_DURABLE_KIND ${JSON.stringify(kind)}`)
}
