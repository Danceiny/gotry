/**
 * The evidence boundary of the UAT drill (docs/ops/aaas-uat-drill.md).
 *
 * Every output of the tool carries this sentence: a run on one host, with containers standing in for nodes, is a real
 * network, a real MySQL and a real durable store, and it is still not the acceptance evidence ADR-27 §8.27 asks for.
 * The run on real nodes stays with the deployment side; the tool leaves the seam for it (`HostDriver`).
 */

export const AAAS_UAT_EVIDENCE_BOUNDARY =
  'Single-host container topology (real network, real MySQL, real durable store): this run is NOT the ADR-27 §8.27 acceptance evidence; ' +
  'the multi-replica run on real nodes is still owed by the deployment side. ' +
  '单机容器拓扑（真实网络、真实 MySQL、真实持久存储）：本次运行不等于 ADR-27 §8.27 的接受证据；真节点上的那一场仍由部署侧执行。'

export type DurableKind = 'dir' | 's3'

/** What the drill's "object store down" fault really injects, and what the store of this run is. */
export function storageFaultNote(kind: DurableKind): string {
  if (kind === 's3') {
    return (
      'The durable store of this run is an S3-compatible server (moto, on this host, reached from the containers at host.docker.internal): ' +
      'the "object store down" fault stops that server from answering for a while and resumes it, and its objects survive the outage. ' +
      'moto does not verify signatures, so a run here is not evidence that the signing is right — that evidence is the §108 suite. ' +
      '本次运行的持久存储是一台 S3 兼容服务器（moto，跑在本机，容器经 host.docker.internal 访问）：' +
      '「对象存储宕机」注入的是这台服务器停止应答一段时间再恢复，对象在故障期间不丢。' +
      'moto 不验签，因此本机这一场不是签名正确的证据——签名的证据在 §108 套件里。'
    )
  }
  return (
    'The durable store of this run is DirDurableStore on a shared volume, not an object store: the "object store down" fault makes that volume ' +
    'unreachable from every replica (a self-referencing mount point, ELOOP), it is not an outage of an S3 endpoint. ' +
    '本次运行的持久存储是共享卷上的 DirDurableStore，不是对象存储：「对象存储宕机」注入的是该卷对所有副本不可达，并非 S3 端点故障。'
  )
}
