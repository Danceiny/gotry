[English](aaas-uat-drill.md) | [简体中文](aaas-uat-drill.zh-CN.md)

# AaaS UAT 演练——多副本拓扑、真实 MySQL、S3 兼容持久存储、五类故障

> 定位：在容器拓扑里以真实网络、真实 MySQL 和真实 S3 兼容持久存储，演练 ADR-27 点名的五类故障；并写明这样一场运行不是什么。
> 状态：living
> 上游：[AaaS RFC](../rfc/aaas-rfc.zh-CN.md) §4.2–§4.4 与 §7；ADR-27（[ADR 扩展](../adr-expansions.zh-CN.md) §8.27）。
> 下游：真节点上的 A3 接受演练——仍由部署侧补（§7 是它的运行手册）；S3 绑定 `ts/src/tenant-state/s3-durable-store.ts`（PR #719 已合入）；`ts/scripts/aaas-uat-durable-store.ts` 里的 `makeDurableStore()`。
> 证据边界：一台宿主机，容器充当节点。它们之间的网络、共享的 MySQL 与共享的对象存储都是真的；宿主不是，对象存储是 moto，而 moto 不验签。这样一场运行不是 ADR-27 的接受证据。`--driver ssh` 时节点是真实宿主上的真实进程，网络类故障是转发器切断：见 §7。
> 最后更新：2026-12-27

## 速览

- `cd ts && npx tsx scripts/aaas-uat-drill.ts` 会拉起一个 MySQL、一台 S3 兼容服务器和三个副本容器，注入五类故障（杀 owner、把一个副本从网络断开、停掉租约存储、停掉对象存储、重启全部副本），再由一个全新的副本把每个租户与副本自己的日志、与持久谱系对账，随后拆掉拓扑并打印一行 JSON 裁决。退出码就是裁决。
- 工具的每一次输出都带着上面那句边界声明，副本自己的日志文件与裁决里都有。
- 演练工具失败时说出的任何一句话都不带凭据：宿主驱动拼出的每一条消息都先脱敏——名字里含 `PASSWORD`、`SECRET`、`TOKEN`、`KEY` 或 `CREDENTIAL` 的变量（不分大小写）一律打印成 `NAME=<redacted>`，驱动自己持有的密钥值无论出现在哪里（命令、子进程输出、异常）也一律替换；命令的其余部分保持可读。驱动解析而不报告的答案（探针的 `true`、`healthy`、`linux/arm64`）按原样读取，所以恰好等于这几个词的凭据改变不了它的判定。副本日志也一样：只改写 JSON 行的字符串字面量，所以不带凭据的日志逐字节原样返回、每一行仍可解析，而恰好等于某个数字或某段结构的凭据按日志所写保留（改写其中任何一处都会让该行无法解析，而编排器会丢弃解析不了的行）。`cd ts && npx tsx scripts/aaas-uat-credential-redaction-tests.ts` 在没有 Docker、没有 MySQL 的机器上检查这一切。
- 判定与 run-all §92 是同一套：`ts/scripts/tenant-drill-verdicts.ts` 持有 I1–I6，§92 改为调用它，所以「epoch 连续」「每 epoch 至多一个写者」「下一次授予之后没有确认」「谱系就是持久副本所描述的」「优雅交接一条不丢、崩溃只丢尾部」「两个租户互不可见」在两处是同一件事。
- 「对象存储宕机」就是对象存储停掉：编排器在本机起 moto，容器经 `host.docker.internal:<port>` 通过 `S3DurableStore` 访问它，这一类故障让这台服务器停止应答一段时间再恢复。moto 的对象只在内存里，所以杀掉再重启会毁掉租户的持久副本——那是另一类故障，演练会把它如实报成数据丢失（`AAAS_UAT_STORAGE_FAULT=restart`）。
- moto 不验签，所以本机这一场不是绑定签名正确的证据；签名的证据在 §108 套件（`ts/scripts/s3-durable-store-tests.ts`）。
- 它**不**注册进 `scripts/run-all-tests.sh`：它需要 Docker，且以分钟计。
- `--driver ssh` 在真实节点上跑同样五个阶段：每个宿主一个副本进程（经 ssh），每个节点上有一个转发器，副本经它访问租约存储与对象存储，而共享服务不归驱动所有。运行手册见 §7。
- 真节点上的那一场仍缺两件本仓库给不了的东西：事实 F-3（hotelbyte 的 S3 兼容存储能做到什么），以及 A3.1 的 BFF 断言签发事实。

## 1. 跑起来的是什么

| 部件 | 是什么 | 在哪 |
|---|---|---|
| 租约存储 | 容器里的 MySQL 8.4。应用角色只读写租约行；特权角色建角色、建表、建不变量触发器（AaaS RFC 事实 F-4）。 | `ops/aaas-uat/docker-compose.yml` |
| 副本 | 三个 `node:24.20.0-bookworm` 容器，装了 Linux 版 `better-sqlite3`、`mysql2` 与 `tsx`——宿主的 `node_modules` 绝不挂进去，因为 `better-sqlite3` 是原生模块。副本 id 就是容器名，于是租约记录能说出租户跑在哪。 | `ts/scripts/aaas-uat-replica.ts` |
| 持久存储 | 一台 S3 兼容服务器——moto，由编排器在本机拉起——容器经 `host.docker.internal:<port>` 通过 `S3DurableStore` 访问，桶由编排器在任何一个副本存在之前用签名请求建好。`AAAS_UAT_DURABLE_KIND=dir` 则跑共享卷上的参考实现 `DirDurableStore`；挑选实现只有一个入口 `makeDurableStore()`。 | `ts/scripts/aaas-uat-durable-store.ts` |
| 日志 | 共享卷里每个副本一份结构化日志，条目形状与 `ts/scripts/tenant-state-drill-worker.ts` 一致：`start`、`open`、`open-failed`、`ack`、`refused`、`snap-start`、`snap`、`snap-failed`、`event`、`draining`、`closed`。 | `ts/scripts/aaas-uat-replica.ts` |
| 编排器 | 拉起拓扑、注入故障、校验、拆除、打印裁决。所有节点操作都走 `HostDriver`。 | `ts/scripts/aaas-uat-drill.ts` |
| 宿主驱动 | `DockerHostDriver`：起、停、杀、重启、断网、接回、让存储不可达、读日志。`SshHostDriver` 对「每宿主一个进程、经 ssh」做同样的事。 | `ts/scripts/aaas-uat-host-driver.ts`、`ts/scripts/aaas-uat-ssh-host-driver.ts` |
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
- `--driver ssh` 在真实节点而不是容器上跑同样的阶段；它需要的是 ssh（或 `local` 目标）而不是 Docker，运行手册见 §7。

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

1. **真节点的宿主驱动。** 它已经存在：`ts/scripts/aaas-uat-ssh-host-driver.ts` 里的 `SshHostDriver` 经 ssh 触达每个节点（目标为 `local` 的节点则在本机起进程），在那里跑副本与一个转发器，并通过切断该转发器注入网络类故障。运行手册见 §7。还欠的是那一场本身——在部署侧的节点上跑。
2. **部署用的存储与事实 F-3。** 本次运行的对象存储是 moto。部署用的对象存储是 hotelbyte 的 S3 兼容存储，而事实 F-3（它是否支持本绑定要求的条件写、一组动态的租户文件能否按 epoch 分区路径复制到它上面）尚未确立。本绑定的一致性套件要先在那台存储上跑过，它才能在那里持有真实副本。
3. **BFF 断言签发事实。** A3.1 的生产鉴权器是按组织由 BFF 签发、绑定请求摘要的短时效签名断言，而 BFF 能签发哪种格式仍是 [aaas-security-design](../design/aaas-security-design.zh-CN.md) §6 里的开放问题。本演练完全没有触及鉴权器。

## 7. 在真实节点上跑——部署侧运行手册

`cd ts && npx tsx scripts/aaas-uat-drill.ts --driver ssh` 经 `SshHostDriver` 跑同样五个阶段。下面写明节点、编排器所在宿主与共享服务各自要是什么，以及这样一场运行证明了什么。

**节点。** 一台能用公钥做非交互 ssh 登录的宿主（驱动执行 `ssh -T -o BatchMode=yes`），登录 shell 是 POSIX shell；`AAAS_UAT_SSH_REPO` 指向与编排器同一 commit 的 gotry 检出，且 `ts/node_modules` 已装好（`tsx`、`mysql2`、`better-sqlite3`）；Node 20.6 或更高。驱动不上传代码、不在远端安装任何东西；预检在任何东西启动之前检查二进制、检出、依赖与 commit，检出在别的 commit 上的节点会被拒绝（`AAAS_UAT_SSH_ALLOW_OTHER_COMMIT=1` 可覆盖）。非交互会话的 `PATH` 里没有 `node` 时，用 `AAAS_UAT_SSH_NODE` 指名 `node` 二进制——在 macOS 上实测：经 ssh 的 zsh 会话只有 `/usr/bin:/bin:/usr/sbin:/sbin`，没有 `node`。`AAAS_UAT_SSH_NODES` 写明演练的三个副本及各自目标（`r1=user@host-a,r2=user@host-b,r3=local`）；目标 `local` 是编排器所在宿主上的一个进程，给没有 sshd 的机器用的等价方式，裁决里会写明是哪一种。一次运行的文件放在 `<AAAS_UAT_SSH_WORK_DIR>/<runId>/<node>`（默认 `/tmp/aaas-uat`），权限 0700；在把凭据写进去之前，这段路径的每一级都会被检查是不是登录用户自己的目录。

**编排器所在宿主。** 它经 ssh 触达每个节点，并直接触达租约存储与对象存储：助手（`aaas-uat-verifier.ts`）跑在这里，经它自己的转发器访问两者，于是租约存储被切断期间探针也会失败——与 MySQL 真的停掉时一样。`AAAS_UAT_SSH_OPTIONS` 携带额外的 `ssh` 参数。节点用别的地址访问这两项服务时，用 `AAAS_UAT_SSH_LEASE_UPSTREAM`（`host:port`）与 `AAAS_UAT_SSH_DURABLE_UPSTREAM`（`http://host:port`）写明。

**共享服务。** `AAAS_UAT_SERVICES=external`（这里的默认值）从环境变量取端点、库名与凭据——`AAAS_UAT_MYSQL_HOST` / `_PORT` / `_USER` / `_PASSWORD` / `_DATABASE`，`AAAS_UAT_DURABLE_ENDPOINT` / `_BUCKET` / `_REGION` / `_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY`——只连不建：不建角色、不建表、不建桶。在任何副本启动之前，它检查桶存在且为空（副本会恢复它在那里找到的谱系，所以一次运行要有一个自己的桶）、应用角色能读到租约表（事实 F-4：schema 归 DBA）、以及演练的两个租户上没有被别的运行留下、尚未到期的租约。库里留着此前某次运行的租约没关系：epoch 接着往下走——前提是那些行是存储自己写的；`lease_log` 是判定读取的审计轨迹，手工改过的租约行会让这一场失败。`AAAS_UAT_SERVICES=local` 则在编排器所在宿主上起一个 `mysql:8.4` 容器与 moto 供彩排，节点用哪个地址访问它由 `AAAS_UAT_LOCAL_SERVICES_ADDRESS` 指定。

**凭据。** 只来自环境变量，别处不来。这个驱动关于它们说出的每一句话都走容器驱动用的同一套脱敏（`ts/scripts/aaas-uat-redaction.ts`）：名字里含 `PASSWORD`、`SECRET`、`TOKEN`、`KEY` 或 `CREDENTIAL` 的变量打印成 `NAME=<redacted>`，驱动持有的每个密钥值无论出现在哪里（它自己拼的命令、节点或子进程打印的东西、异常、日志行、它写进裁决的运行说明）都被替换，它读回来的日志逐行脱敏——不带凭据的日志逐字节原样返回，每一行仍可解析。它解析而不报告的答案（转发器自己的回答、节点的版本）按原样读取，所以恰好等于这些词的凭据改变不了它的判定。副本的环境经 ssh 通道的 stdin 写进 `replica.env`（权限 0600，所在目录权限 0700），进程 source 这个文件，因此没有任何凭据是命令行的参数，`ps` 里读不到；这些文件随运行一起删除。同一用户仍能读到的是进程自己的环境（`ps -E`、`/proc/<pid>/environ`）——任何把凭据放在环境里的进程都有这层暴露。驱动知道自己持有的每一个值，都会从它记的日志、打印和抛出的信息里抹掉。

**真实节点上的五类故障。**

| 故障 | 怎么注入 | 它不是什么 |
|---|---|---|
| 杀 owner | 对本次运行启动的副本进程发 SIGKILL（按 pid 文件，并核对命令行） | — |
| 分区 | 切断该节点通往租约存储与对象存储的转发器：已有连接全部被重置，新连接被拒绝 | 不是网络分区：够不到的只有这两个端点，且失败是立刻发生的（`ECONNRESET`、`ECONNREFUSED`），不是超时 |
| 租约存储宕机 | 在每个节点与编排器上切断通往 MySQL 的转发器 | 不是停掉 MySQL：本次运行不拥有的服务器从不会被停 |
| 对象存储宕机 | 在每个节点上切断通往对象存储的转发器 | 不是对象存储故障：它一直在运行，对象也不丢 |
| 恢复 | 对每个副本进程发 SIGTERM（路由器交接租户），再起新进程 | — |

**证据与裁决的含义。** stdout 最后一行是一个 JSON 对象；只有当全部具名断言通过、没有失败、什么都没留下时，退出码才是 0。`topology` 写明驱动、每个节点的传输方式与目标、共享服务、故障模型、每个转发器被切断的次数，以及证据在哪。每个节点的日志、它们的 stdout 与 stderr、以及转发器状态，会在校验器运行之前收集到 `topology.evidence.dir`（`AAAS_UAT_EVIDENCE_DIR`，默认在临时目录下），并在运行结束后留在那里。

**这里的一次绿灯不是什么。** 它是 ADR-27 §8.27 在这些节点上的多副本故障演练；在事实 F-3 与 BFF 断言事实未决之前，它不是接受证据。网络类故障是转发器切断，不是网络真的没了、也不是服务真的停了；目标为 `local` 的节点仍然是编排器所在宿主；三个节点同在一台机器上的一场，说明不了多台机器的事。这句话在这次运行的每一次输出里都有。

**未决的限制。** 转发器只搬运字节：只应答 TLS 的对象存储需要一个终结 TLS 的转发器（未实现）；副本工具连 MySQL 时不带 TLS；寻址必须是 `path`，因为副本是在 `127.0.0.1` 访问存储的。

## 8. 为什么不进 run-all

`scripts/run-all-tests.sh` 必须没有 Docker 也能跑，而且它以秒计，不以分钟计。因此本演练是一个独立命令、有自己的退出码，CI 或操作者在部署面被测试时运行它。它与 run-all 共用的那些套件（§92、租户状态套件、MySQL 一致性套件）仍然在 run-all 里。

## 9. 文件

- `ts/scripts/aaas-uat-drill.ts` —— 编排器。
- `ts/scripts/aaas-uat-replica.ts` —— 一个副本。
- `ts/scripts/aaas-uat-verifier.ts` —— 网络内的助手：以特权角色施加 schema、读租约表、校验。
- `ts/scripts/aaas-uat-host-driver.ts` —— `HostDriver` 与 `DockerHostDriver`。
- `ts/scripts/aaas-uat-ssh-host-driver.ts` —— `SshHostDriver`：每节点一个进程、经 ssh，共享服务外置或本地。
- `ts/scripts/aaas-uat-node-relay.ts` —— 节点在副本旁跑的那个转发器。
- `ts/scripts/aaas-uat-durable-store.ts` —— `makeDurableStore()`；`s3` 返回产品自己的 `S3DurableStore`（`ts/src/tenant-state/s3-durable-store.ts`），`dir` 返回参考实现。
- `ts/scripts/aaas-uat-boundary.ts` —— 每次输出都带的那句证据边界。
- `ts/scripts/aaas-uat-redaction.ts` —— 失败信息与副本日志可以说成什么样：每个宿主驱动拼输出时都走的那个脱敏函数。
- `ts/scripts/aaas-uat-credential-redaction-tests.ts` —— 失败信息不带凭据的离线检查（既不需要 Docker 也不需要 MySQL）。
- `ts/scripts/tenant-drill-verdicts.ts` —— I1–I6，与 §92 共用。
- `ops/aaas-uat/docker-compose.yml`、`ops/aaas-uat/Dockerfile`、`ops/aaas-uat/replica-deps/` —— 拓扑。
