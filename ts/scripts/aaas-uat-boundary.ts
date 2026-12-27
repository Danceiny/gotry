/**
 * The evidence boundary of the UAT drill (docs/ops/aaas-uat-drill.md).
 *
 * Every output of the tool carries this sentence: a run on one host, with containers standing in for nodes, is a real
 * network, a real MySQL and a real durable store, and it is still not the acceptance evidence ADR-27 §8.27 asks for.
 * The run on real nodes is what `SshHostDriver` makes possible; it has a sentence of its own, and it is not the
 * acceptance evidence either while facts outside this repository are open.
 *
 * The tools that run as processes of their own (the replica, the verifier) read the constant; which sentence it is
 * depends on `AAAS_UAT_HOST_DRIVER`, which the topology sets and the container topology does not set at all.
 */

export type DurableKind = 'dir' | 's3'
export type HostDriverKind = 'docker' | 'ssh'

const CONTAINER_BOUNDARY =
  'Single-host container topology (real network, real MySQL, real durable store): this run is NOT the ADR-27 §8.27 acceptance evidence; ' +
  'the multi-replica run on real nodes is still owed by the deployment side. ' +
  '单机容器拓扑（真实网络、真实 MySQL、真实持久存储）：本次运行不等于 ADR-27 §8.27 的接受证据；真节点上的那一场仍由部署侧执行。'

const REAL_NODE_BOUNDARY =
  'Real-node topology: one replica process per node, started over ssh or as a local process of this host (the verdict names which), each with its own state root and clock, against a real MySQL and a real S3-compatible store. ' +
  'The network faults are injected by cutting each node\'s TCP forwarder, not by taking a network or a service down. ' +
  'This run is the multi-replica fault drill of ADR-27 §8.27 on these nodes; it is NOT the acceptance evidence while fact F-3 (the deployment\'s object store) and the BFF assertion fact are open, and a node whose target is "local" is still this host. ' +
  '真实节点拓扑：每个节点一个副本进程，经 ssh 启动，或作为本机的本地进程启动（verdict 写明是哪一种），各有自己的状态根与时钟，对着真实 MySQL 与真实 S3 兼容存储。' +
  '网络类故障是在各节点上切断 TCP 转发器注入的，并非真的断网或停服务。' +
  '本次运行是 ADR-27 §8.27 在这些节点上的多副本故障演练；在事实 F-3（部署侧的对象存储）与 BFF 断言格式未决之前，它仍不是接受证据；目标为「local」的节点仍然是本机。'

export function evidenceBoundary(kind: HostDriverKind = 'docker'): string {
  return kind === 'ssh' ? REAL_NODE_BOUNDARY : CONTAINER_BOUNDARY
}

export const AAAS_UAT_EVIDENCE_BOUNDARY = evidenceBoundary(process.env.AAAS_UAT_HOST_DRIVER === 'ssh' ? 'ssh' : 'docker')

/** What the drill's "object store down" fault really injects, and what the store of this run is. */
export function storageFaultNote(kind: DurableKind, driver: HostDriverKind = 'docker'): string {
  if (driver === 'ssh') {
    if (kind === 's3') {
      return (
        'The durable store of this run is an S3-compatible server reached through each node\'s TCP forwarder: the "object store down" fault cuts that forwarder on every node ' +
        '(existing connections are reset, new ones are refused) and restores it; the server itself keeps running and its objects survive the outage. ' +
        '本次运行的持久存储是经每个节点的 TCP 转发器访问的 S3 兼容服务器：「对象存储宕机」注入的是在每个节点上切断该转发器（已有连接被重置、新连接被拒绝）再恢复；服务器本身一直在运行，对象在故障期间不丢。'
      )
    }
    return (
      'The ssh driver runs against an object store only; a shared directory across real hosts is not a fault it injects. ' +
      'ssh driver 只对着对象存储运行；跨真实主机的共享目录不是它注入的故障。'
    )
  }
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
