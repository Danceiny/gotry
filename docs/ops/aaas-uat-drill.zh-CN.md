[English](aaas-uat-drill.md) | [简体中文](aaas-uat-drill.zh-CN.md)

# AaaS UAT 演练——多副本拓扑、真实 MySQL、S3 兼容持久存储、五类故障

> 定位：在容器拓扑里以真实网络、真实 MySQL 和真实 S3 兼容持久存储，演练 ADR-27 点名的五类故障；并写明这样一场运行不是什么。
> 状态：living
> 上游：[AaaS RFC](../rfc/aaas-rfc.zh-CN.md) §4.2–§4.4 与 §7；ADR-27（[ADR 扩展](../adr-expansions.zh-CN.md) §8.27）。
> 下游：真节点上的 A3 接受演练——仍由部署侧补；S3 绑定 `ts/src/tenant-state/s3-durable-store.ts`（PR #719 已合入）；`ts/scripts/aaas-uat-durable-store.ts` 里的 `makeDurableStore()`。
> 证据边界：一台宿主机，容器充当节点。它们之间的网络、共享的 MySQL 与共享的对象存储都是真的；宿主不是，对象存储是 moto，而 moto 不验签。这样一场运行不是 ADR-27 的接受证据。
> 最后更新：2026-12-23

## 速览

- `cd ts && npx tsx scripts/aaas-uat-drill.ts` 会拉起一个 MySQL、一台 S3 兼容服务器和三个副本容器，注入五类故障（杀 owner、把一个副本从网络断开、停掉租约存储、停掉对象存储、重启全部副本），再由一个全新的副本把每个租户与副本自己的日志、与持久谱系对账，随后拆掉拓扑并打印一行 JSON 裁决。退出码就是裁决。
- 工具的每一次输出都带着上面那句边界声明，副本自己的日志文件与裁决里都有。
- 判定与 run-all §92 是同一套：`ts/scripts/tenant-drill-verdicts.ts` 持有 I1–I6，§92 改为调用它，所以「epoch 连续」「每 epoch 至多一个写者」「下一次授予之后没有确认」「谱系就是持久副本所描述的」「优雅交接一条不丢、崩溃只丢尾部」「两个租户互不可见」在两处是同一件事。
- 「对象存储宕机」就是对象存储停掉：编排器在本机起 moto，容器经 `host.docker.internal:<port>` 通过 `S3DurableStore` 访问它，这一类故障让这台服务器停止应答一段时间再恢复。moto 的对象只在内存里，所以杀掉再重启会毁掉租户的持久副本——那是另一类故障，演练会把它如实报成数据丢失（`AAAS_UAT_STORAGE_FAULT=restart`）。
- moto 不验签，所以本机这一场不是绑定签名正确的证据；签名的证据在 §108 套件（`ts/scripts/s3-durable-store-tests.ts`）。
- 它**不**注册进 `scripts/run-all-tests.sh`：它需要 Docker，且以分钟计。
- 真节点上的那一场仍缺三件本演练给不了的东西：真节点的宿主驱动、事实 F-3（hotelbyte 的 S3 兼容存储能做到什么），以及 A3.1 的 BFF 断言签发事实。

## 1. 跑起来的是什么

| 部件 | 是什么 | 在哪 |
|---|---|---|
| 租约存储 | 容器里的 MySQL 8.4。应用角色只读写租约行；特权角色建角色、建表、建不变量触发器（AaaS RFC 事实 F-4）。 | `ops/aaas-uat/docker-compose.yml` |
| 副本 | 三个 `node:24.20.0-bookworm` 容器，装了 Linux 版 `better-sqlite3`、`mysql2` 与 `tsx`——宿主的 `node_modules` 绝不挂进去，因为 `better-sqlite3` 是原生模块。副本 id 就是容器名，于是租约记录能说出租户跑在哪。 | `ts/scripts/aaas-uat-replica.ts` |
| 持久存储 | 一台 S3 兼容服务器——moto，由编排器在本机拉起——容器经 `host.docker.internal:<port>` 通过 `S3DurableStore` 访问，桶由编排器在任何一个副本存在之前用签名请求建好。`AAAS_UAT_DURABLE_KIND=dir` 则跑共享卷上的参考实现 `DirDurableStore`；挑选实现只有一个入口 `makeDurableStore()`。 | `ts/scripts/aaas-uat-durable-store.ts` |
| 日志 | 共享卷里每个副本一份结构化日志，条目形状与 `ts/scripts/tenant-state-drill-worker.ts` 一致：`start`、`open`、`open-failed`、`ack`、`refused`、`snap-start`、`snap`、`snap-failed`、`event`、`draining`、`closed`。 | `ts/scripts/aaas-uat-replica.ts` |
| 编排器 | 拉起拓扑、注入故障、校验、拆除、打印裁决。所有节点操作都走 `HostDriver`。 | `ts/scripts/aaas-uat-drill.ts` |
| 宿主驱动 | `DockerHostDriver`：起、停、杀、重启、断网、接回、让存储不可达、读日志。 | `ts/scripts/aaas-uat-host-driver.ts` |
| 校验器 | 跑在演练网络里，接管每个租户，把恢复出来的账本与日志、与持久谱系对账；打印每类故障的具名断言。 | `ts/scripts/aaas-uat-verifier.ts` |

副本一直尝试同时持有两个租户，一次写一条带幂等键的编号事件，并按 `AAAS_UAT_SNAPSHOT_EVERY_MS` 周期发布快照。收到 SIGTERM 时它走路由器既有的优雅关闭（排空、最后镜像、释放租约），然后让进程自己结束；它从不调用 `process.exit`。

## 2. 怎么跑

```sh
cd ts && npx tsx scripts/aaas-uat-drill.ts
```

它需要 Docker、`uvx`（跑 moto）和本机的 `node:24.20.0-bookworm`、`mysql:8.4`；它不拉任何镜像。第一次运行会构建副本镜像（`aaas-uat-replica:local`），要几分钟，之后的运行复用它。这个镜像是运行唯一留在宿主机上的东西；`docker image rm aaas-uat-replica:local` 可以删掉它。

- 每次运行都有新的 project 名、全新的容器、全新的卷，因此也是全新的数据库。
- `--rebuild-image` 重建镜像；`--keep-on-failure` 在失败后留下拓扑供查看。
- 可调项都是环境变量：`AAAS_UAT_TTL_MS`（5000）、`AAAS_UAT_MARGIN_MS`（2000）、`AAAS_UAT_SNAPSHOT_EVERY_MS`（500）、`AAAS_UAT_MAX_LOST_TAIL`（800）、`AAAS_UAT_MIN_GRANTS`（2）、`AAAS_UAT_DURABLE_KIND`（默认 `s3`，`dir` 为参考实现）、`AAAS_UAT_STORAGE_FAULT`（默认 `freeze`，`restart` 把存储的数据也拿走）、`AAAS_UAT_DURABLE_TIMEOUT_MS`（3000）。
- 运行自己负责起 moto、建桶、停服务器；跑完不留任何 moto 进程。
- stdout 最后一行是一个 JSON 对象：裁决、各阶段标记、每条具名断言，以及留下了什么。只有当全部断言通过且什么都没留下时，退出码才是 0。

## 3. 五类故障

每一类都是真的注入，每一类都有校验器连同证据打印出来的具名断言。

| 故障 | 怎么注入 | 证明了什么 |
|---|---|---|
| 杀 owner | 对持有租户 a 的副本执行 `docker kill` | 另一个副本接管该租户，epoch 往前走，死掉的 epoch 只丢了最后一次快照之后的尾部，且每个 epoch 仍只有一个写者。 |
| 分区 | 对持有租户 b 的副本执行 `docker network disconnect`，于是它既够不到 MySQL，也够不到对象存储，够不到其它副本（`dir` 模式下同时把它的挂载点指向别处） | 被切开的副本被自己的本地闸以带类型的错误拒绝，在失去的 epoch 上没有任何确认，不污染谱线，接回之后也不会用过期 epoch 写入。 |
| 租约存储宕机 | 把 MySQL 停掉十秒 | 写入被带类型地拒绝，任何时刻都没有双主，存储一恢复副本就继续服务。 |
| 对象存储宕机 | S3 兼容服务器停止应答，窗口结束后恢复应答；它的对象仍在 | 发布以带类型的代码失败，副本在租约内继续服务，之后发布恢复，且没有一条已确认的写入从谱系里丢失。 |
| 恢复 | 重启每一个副本 | 副本重新服务，而一个全新副本的账本恰好就是持久副本所描述的谱系。 |

最后一个阶段优雅地停掉每个副本，并检查每个副本都完成了租户交接。

## 4. 判定

`ts/scripts/tenant-drill-verdicts.ts` 持有 run-all §92 的六条不变量，两场演练都调用它：

- **I1** 一个租户的 epoch 是连续的：没有 epoch 被授予两次，也没有被跳过；
- **I2** 每个 epoch 至多一个写者；
- **I3** 下一次 owner 拿到租约之后，没有写入被确认；
- **I4** 恢复出来的账本恰好是持久副本所描述的谱系：每个被钉住的快照恰好含它开始之前已确认的写入；
- **I5** 优雅交接一条不丢，崩溃只丢最后一次快照之后的尾部；
- **I6** 两个租户互不可见。

§92 改为调用共享模块，不再自带一份；它的行为与它的五处变异清单原样不变，`scripts/mutation-check.ts scripts/tenant-state-drill-mutations.json` 仍然五处全杀。

## 5. 证据边界

本演练跑在一台宿主机上。它的容器是节点——各有自己的进程、自己的状态根、自己的网络身份和自己的故障——但它们不是各有自己故障域、自己网络延迟和自己时钟的机器。

所以一次绿灯运行说的是：在五类故障下，当节点是同一台宿主机上的容器、网络是真的、MySQL 是真的、S3 兼容服务器也是真的时，状态层的行为如常。它没说同样的话在多台宿主上成立，也不是 ADR-27 的接受证据。工具在它产出的每一次输出里都这么说，副本自己的日志文件里也有，裁决里也有。

本次运行的对象存储还有两点不是证据。moto 不验签，所以这里证明不了绑定签得对——那是 §108 套件的事。而 moto 也不是部署用的存储：hotelbyte 的 S3 兼容存储是否支持本绑定要求的条件写，是事实 F-3，仍未确立。

## 6. 真节点上的那一场还缺什么

1. **真节点的宿主驱动。** `HostDriver` 就是这条缝：起、停、杀、重启、断网、接回、让存储不可达、读日志。跑起来的是 `DockerHostDriver`。经 ssh 触达真宿主的驱动（或者编排器自己的 API）刻意不在这里写：上面的阶段不出现任何容器、卷或 `docker`，因此那条驱动一旦存在，同一场演练就能对着它跑。
2. **部署用的存储与事实 F-3。** 本次运行的对象存储是 moto。部署用的对象存储是 hotelbyte 的 S3 兼容存储，而事实 F-3（它是否支持本绑定要求的条件写、一组动态的租户文件能否按 epoch 分区路径复制到它上面）尚未确立。本绑定的一致性套件要先在那台存储上跑过，它才能在那里持有真实副本。
3. **BFF 断言签发事实。** A3.1 的生产鉴权器是按组织由 BFF 签发、绑定请求摘要的短时效签名断言，而 BFF 能签发哪种格式仍是 [aaas-security-design](../design/aaas-security-design.zh-CN.md) §6 里的开放问题。本演练完全没有触及鉴权器。

## 7. 为什么不进 run-all

`scripts/run-all-tests.sh` 必须没有 Docker 也能跑，而且它以秒计，不以分钟计。因此本演练是一个独立命令、有自己的退出码，CI 或操作者在部署面被测试时运行它。它与 run-all 共用的那些套件（§92、租户状态套件、MySQL 一致性套件）仍然在 run-all 里。

## 8. 文件

- `ts/scripts/aaas-uat-drill.ts` —— 编排器。
- `ts/scripts/aaas-uat-replica.ts` —— 一个副本。
- `ts/scripts/aaas-uat-verifier.ts` —— 网络内的助手：以特权角色施加 schema、读租约表、校验。
- `ts/scripts/aaas-uat-host-driver.ts` —— `HostDriver` 与 `DockerHostDriver`。
- `ts/scripts/aaas-uat-durable-store.ts` —— `makeDurableStore()`；`s3` 返回产品自己的 `S3DurableStore`（`ts/src/tenant-state/s3-durable-store.ts`），`dir` 返回参考实现。
- `ts/scripts/aaas-uat-boundary.ts` —— 每次输出都带的那句证据边界。
- `ts/scripts/tenant-drill-verdicts.ts` —— I1–I6，与 §92 共用。
- `ops/aaas-uat/docker-compose.yml`、`ops/aaas-uat/Dockerfile`、`ops/aaas-uat/replica-deps/` —— 拓扑。
