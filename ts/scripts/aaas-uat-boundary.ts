/**
 * The evidence boundary of the UAT drill (docs/ops/aaas-uat-drill.md).
 *
 * Every output of the tool carries this sentence: a run on one host, with containers standing in for nodes, is a real
 * network, a real MySQL and a real shared volume, and it is still not the acceptance evidence ADR-27 §8.27 asks for.
 * The run on real nodes stays with the deployment side; the tool leaves the seam for it (`HostDriver`).
 */

export const AAAS_UAT_EVIDENCE_BOUNDARY =
  'Single-host container topology (real network, real MySQL, real shared volume): this run is NOT the ADR-27 §8.27 acceptance evidence; ' +
  'the multi-replica run on real nodes is still owed by the deployment side. ' +
  '单机容器拓扑（真实网络、真实 MySQL、真实共享卷）：本次运行不等于 ADR-27 §8.27 的接受证据；真节点上的那一场仍由部署侧执行。'

/** What the drill's "object store down" fault really injects while the durable store is the shared volume. */
export const AAAS_UAT_STORAGE_FAULT_NOTE =
  'The durable store of this run is DirDurableStore on a shared volume, not an object store: the "object store down" fault makes that volume ' +
  'unreachable from every replica (a self-referencing mount point, ELOOP), it is not an outage of an S3 endpoint. ' +
  '本次运行的持久存储是共享卷上的 DirDurableStore，不是对象存储：「对象存储宕机」注入的是该卷对所有副本不可达，并非 S3 端点故障。'
