[English](adr-expansions.md) | [简体中文](adr-expansions.zh-CN.md)

# ADR 展开——决策索引背后的正文

> 定位:`docs/architecture.md` §8 ADR 表中「见 §8.x」引用的逐决策证据正文(issue #477)。表留在 architecture.md 作决策索引,长正文归本文件。
> 状态:living。每条正文与其 ADR 行同改。


#### 8.12 时间感分层
- 时间评测集进仓（`data/time-slot-eval.json`，只增不改语义），质量层首块落地。
- 备选与取舍：全 LLM 感知——锚点缺失实测（legacy 路径无「今天」注入，过期无从判）；代码全量解析中文相对日期——表达开放，维护黑洞。
- **复审补充的边界**：解析层只认锚点卡词表 + 绝对表达 + 「+N」后缀；词表外 unresolved 逐字保留，**不做开放式解析**（锚点 `slot-spec.ts`；time-eval §5）。

#### 8.14 记忆效用 sidecar
- `recalled`/`applied`/`verified_outcome` 三类事件 append-only（`gotry-state/memory-utility.jsonl`）。
- **归因纪律**：attribution 只能在 confirm-outcome 由用户明说落盘，**模型不许自评「有用」**。
- wish 稳定 `wish_id` + muted（休眠不删除）；召回 0..1/轮（`gotry_wish_pool_list` 条件评分，muted 永不召回，无命中不硬推）——M4 北极星「下一次出发率」的度量底座。
- 备选与取舍：召回即记「有用」——自称用了 ≠ 让结果变好；wish 删除制——憧憬不该被拒绝。
- **AaaS 复审（2026-10-28，#674）：按租户成立。** 归因仍需租户本人确认；不做跨租户的效用聚合；出现第二个消费方时仍重新打开本 ADR。

#### 8.15 事务化状态基座
单文件 SQLite 账本（better-sqlite3，WAL）= 唯一权威，业界 durable-execution 五件套收敛：
1. **events append-only**：语义幂等键 UNIQUE 物理化，`wish_id` 语义派生。
2. **投影表 fold 可重建**：纯函数守门原样复用，语义层零改造。
3. **红线进事务**：evidence/conditions 拒绝即回滚。
4. **durable 工单**：`workflow_steps` intent-before-execute，崩溃恢复 exactly-once。
5. **pending_writes saga**：WriteGate L2/L3 基座（幂等键/receipt/补偿）+ what-if 分叉（VACUUM INTO）。

旧 JSON/JSONL 降级为单向导出视图（红线 6）；one-shot 迁移（首写自动 + 快照 `pre-ledger-backup/`）。

备选与取舍：Postgres/DBOS/Temporal/Restate 平台——单用户本地产品不需要服务端（SQLite durable 学派「一文件即控制面」）；纯文件加固 tmp+rename——修不了跨文件分叉与并发；`node:sqlite`——零依赖但较新，D1 落选备选。

**AaaS 复审（2026-10-28，#674）：作为 keyed 单写者成立。** 每个租户一本账本是该租户的唯一权威，任一时刻至多一个写者并由 epoch 做 fencing，异地持久性按声明的 RPO：写路径封存期间用异步副本，在 AaaS 上启封 M5 之前须做到 RPO 0。租约、路由与复制都在内核之外；在 `state-ledger.ts` 内加 epoch 守卫须 founder 明确批准。cr-sqlite 不用于服务状态。契约与证伪计划见 [AaaS RFC](rfc/aaas-rfc.zh-CN.md) §3–§5。

#### 8.16 双形态架构冻结
- **一套账本语义，两种宿主绑定**：本地 = better-sqlite3 直读文件；Web = 同一 schema 跑在每用户 SQLite 文件（或 Postgres，schema 同构）。
- **`tenant_id` 从第一天就是一等字段**：events/投影/工单/pending_writes 全部带租户列，单用户期恒为 `'local'`，主键空间化防跨用户撞。
- **执行边界（issue #224 修复）**：`insertEvent` 必写当前 ledger tenant；`readEvents(kind?)`、投影 fold 与 `rebuildProjections(toSeq?)` 必带 tenant 条件；`wish.updated` fold 查当前租户已有 item，跨租户同 `wish_id` 不串读。legacy JSON/JSONL 与 v1 DB 只迁入 `local`；已经被旧 bug 写成 `local` 的非 local 事件缺少可审计 owner，不可由 schema 迁移猜回，只能在有外部证据时另走人工 data-repair issue/PR。
- **同步 = 账本事件的复制，而非状态的翻译**：events 行带 `tenant_id` + 幂等键，双端合并天然幂等。写必经账本，读必带租户上下文进不变量表。
- 备选与取舍：本地与 Web 各长一套逻辑——多用户期合并只能推倒重来；云端权威 + 本地缓存——违反红线 6 本地优先；同步投影而非事件——投影是派生态，合并会分叉。
- **AaaS（2026-10-28，#674）：冻结成立，后置事项激活。** 每用户一个 SQLite 文件成为服务端绑定，同步仍是事件复制，claim/CAS 实装属于 A1（[AaaS RFC](rfc/aaas-rfc.zh-CN.md) §4.2）。

#### 8.17 预订 saga 状态机具名化
预订/支付/退改的 saga **不引入编排框架（LangGraph 等）**，FSM 落为账本 `pending_writes` 的词汇层（`ts/src/booking-saga.ts`，`booking_saga_fsm.v1` 纯函数）：状态字母表与 CHECK 约束逐字一致，边全函数化。

备选与取舍：LangGraph/Temporal 式框架——第二运行时，违反 harness 基线与复用矩阵；状态散落 SQL 字符串——边语义漂移无词表；多 Agent 提示词协同——隐式依赖。

**AaaS 复审（2026-10-28，#674）：成立。** keyed 单写者把一个租户的 saga 串行化，因此不准入并行写者。在 AaaS 上 saga 状态存于租户账本，且须先具备 RPO 0（持久性模式 D-b）才能启封 M5，详见 [AaaS RFC](rfc/aaas-rfc.zh-CN.md) §4.3。

#### 8.18 效应解译器 `effect_interpreter.v1`
「效应描述 + 解译器」下沉到 L4 渠道边界——工具/编排层只产纯数据效应值 `{effect, params}`；渠道访问、退避重试、断路器、编译期 mock 全部收敛到解译层。

备选与取舍：逐工具自由调用能力层——横切逻辑复制，无退避/熔断/mock 面；Python browser-use——违反零 Python 依赖；解译器内置多渠道路由排序——违反 OTA 平铺。

#### 8.19 可下单事实单一数据源 + 产物事实闸
每个可下单事实（航班号/时刻/机场/价格/政策）**只允许存在于结构化事实层**（`gotry_bookable_fact.v1`），产物渲染前过闸。

本切片补齐机/火共享原语的行内硬价边界：exact-date 事实价为 CNY 时，仅绑定航班/车次自身窗口内的 `¥NNN`/`CNY NNN` 做可靠一致性校验；不一致产生 `price_contradicted`，源事实缺价、不支持的硬币种、或无锚点且价格超出启发式 120 字窗口产生 `unverified_price_claim`；起价/约价、非数字仍不比较，不做换算或容忍度推断，酒店 `priceRaw` 保持打码语义。不关闭 [#273](https://github.com/Danceiny/gotry/issues/273) 或 D-26 全部残余。

**证据日期绑定的强制执行（rc.33 行程实测）。** 过了软截止后，规划者跳过了这道需要主动调用的闸，把两条标为已核验的红眼航班写到了从未查询的日期上（所引结果早一天出发）。内核闸的 claim 抽取只认 `7.17`/`07-17`，`12/1` 写法的行没有日期，同号事实不论哪天都算可回溯。`ts/src/evidence-date-binding.ts` 在内核闸旁边补上绑定、不改内核：声称证据的航班行（行或祖先标题标 ✅/实证/已核验、带事实锚点、或写明该航班票价）必须引用同号、同一出发日的可下单事实；票价若只出现在别的日期的事实里，就算借来的。出发日读 `12/1`、`12月1日`、ISO、`7.17`、`07-17`；到达日、查询日／截至日与区间都不冒充，日期只沿祖先标题继承。`ts/src/evidence-date-guard.ts` 在 DSH `tools/pre-execute` 瀑布上对原生 `write` 与 `present` 的 md/html/txt 产物执行该规则；这一层不看时钟，硬截止后 `present` 仍可调用，所以截止模式同样覆盖。`gotry_fact_gate` 报告并入同一批违例。范围之外：编辑或 shell 写出的文件在交付时把关，最终聊天回复不经过本闸。内核闸自身的 claim 日期要与本解析对齐，需要重钉内核清单。

备选与取舍：LLM 自觉标注——无强制力（issue #46 实证失败）；渲染时宽松放行——未核验事实出门；政策面接实时签证 API——v1 政策事实仅渲染侧 + 闸侧，生产端记 D-26。

**根治方向**：产物只由渲染原语生成（结构化 → markdown 单向），反向抽取降为过渡态。

#### 8.21 扩展分发三通道
Chrome 平台禁止非商店 CRX 直装——GitHub Releases 只做「下载」（稳定资产名 tar.gz/store-zip/dist-manifest），Web Store 才是「一键装 + 自动更新」。三通道同一扩展：**Chrome Web Store（2026-09-02 上架，推荐）** 一键装/自动更新；GitHub 通道显式 opt-in（免审核、版本更新更快）；bundled 保离线确定性兜底。

**上架实测**：商店用自己生成的签名 key 重签，不认 manifest 固定 key——商店版扩展 ID（`oeajpiccmonococjcegddlooeeohlbgd`）与 unpacked 固定 ID（`olpgkofjhhiiiahdkkbcninhjmegghfe`）不同；桥 Origin 白名单双通道同信（`EXTENSION_ORIGINS`，run-all §38），端口池/host 白名单不随通道漂移。

备选与取舍：任意 URL 装 CRX——平台禁止；npm 包唯一通道——扩展更新被迫跟 rc 发版火车；独立 pinning——与解耦目标冲突；自建更新服务器——违反零基建面。

#### 8.22 static golden = 可审计 comparator
route/carrier 只取 OpenFlights 固定 revision；时刻/价格取 manual band 且逐字段标 estimated；`requested`/`effective` source、revision/license 与 fallback reason 同条 evidence 落盘。**快照或路由失败必须 stderr 告警后回退 manual，禁止静默换源或伪装 live availability。**

备选与取舍：`hbcli search-flight`——本机与上游均无此能力（N/A）；携程免凭证开放 API——未找到且公开页 432（N/A）；直接把 manual 改名 static——来源造假；仅保 manual——继续 vendor 锁。

#### 8.23 ADR-23：embedded Booking Copilot 安全边界与 BFF request identity binding

> **状态更新（2026-09-05）**：复审条件「所有消费方迁移 v2 后再退 v1」**已触发**——#133（栈式合流 #134）把双协议收敛为单一 `booking.surface` 契约：v1-only runtime 删除，v2 栈转正为无后缀 canonical 文件（`contracts.ts`/`runtime.ts`/`server.ts`/`startup.ts`），`SCHEMA_VERSION='booking.surface'`，单一 HTTP 路径单一握手，ledger 去掉版本词表；JSON wire 字段名不变。以下为双协议时代的决策原文（边界设计仍然成立），当前形态以本条为准。

Booking Copilot 是既有工作台内的 BFF-only embedded read-action 面：

- **协议形态（历史）**：v1 曾保持兼容，v2 曾以 closed typed contract 并行；同一 listener、task ownership 与 ledger 按请求 version+schema hash dispatch。**2026-09-05 起收敛为单一契约，v1 退役**。
- **概率 planner 边界与契约演进**：`booking.surface` 表示兼容线，因此兼容性增量沿用版本号，schema hash 仅用于诊断；只有 wire-incompatible 变更才建立新兼容线。可选的发送方行为取所有可路由 release identity 的新鲜 feature advertisement 交集；缺失或混合 advertisement 时禁用，随机命中一个实例的 `/status` 不能代表整个集群。认证 BFF 通过 `X-Booking-Surface-Features` 传递该交集；GoTry 会从同兼容线的新任务中剥离未协商的可选动作与权威投影，因此旧 BFF 的基础动作矩阵既不会误开能力，也不会令请求失败。模型只看到 provider dialect 投影，tool executor 在同一个有界 run 内重验完整 canonical schema，并以精确 `INVALID_ARGS` 回灌修复。每个可执行 operation 都必须重复持久化的 `booking.intent.v1` 停靠点；runtime-owned authority 字段、action-to-intent 路径、权威 receipt、报价数量与 terminal 证据均独立于模型文本验证。缺少 intent 的旧 ledger action 只作为历史可读，必须经新用户 turn 重新锚定，绝不从 action 猜测目标后恢复执行。
- **identity binding**：生产 standalone 的 `bff-bound-turn-only` 只接受已由 BFF 绑定的 internal `user.turn`/receipt continuation；v2 浏览器只提交安全 opaque `requestKey`/可选 `taskHandle`，只有完整 authenticated principal/scope + BFF trusted binding seam 才能把 `user.turn.ingress` 原子映射为服务端生成并持久绑定的 `taskId + turnId + contextRef + surface + allowedActions`。bound-turn-only 下 ingress 在任何 ledger/planner side effect 前返回 typed 503；taskHandle 在 actor scope 内只能绑定一个 task/context。
- **approval 一次性**：must blocker 只能经 runtime 持久化并实际呈现的 option 放行；approval 逐字段绑定 task、context、source turn、source action、source receipt digest、canonical presentation key、随机 delivery nonce 与 option digest，只能消费一次。
- **availability reducer（typed 恢复子状态机）**：一次 recovery 冻结最多 5 家候选酒店；每家 generation 最多 3 个当前 OfferRef，每家生命周期最多 2 次 CheckAvail、2 次 offers/HotelRates generation。`unavailable`、material `changed` 或不可确认 gap 使整个 generation 失效并要求 fresh query；partial evidence 只产生 inconclusive exhaustion，不能宣称市场无房。generation/attempt/candidate/receipt digest/workspace revision 随 ledger fold，重启与相同 replay 不增加预算；terminal 是吸收态。恢复链契约层（`ts/src/booking-surface/recovery-chain.ts`，run-all §65）把该 reducer 投影到用户沟通与审计面：供应商 changed/unavailable 判定显式披露、不静默换房换报价、`booking.copilot.recovery.*` saga 形态审计事件——#142 合并 gate 的真实库存证据仍 gated no-spend。
- **同 revision 重放守门（ordinary TURN 分支）**：先做 confirmed-availability 的 `confirmed_workspace_drift` 拒绝（保持历史特定诊断稳定），再做 generic same-revision 守门；`BookingCopilotTaskRuntime.resumeTask` 对每条普通 `booking.copilot.user.turn.observed` 行做 same-revision 比较——把 durable workspace 语义摘要（剥除 contextRef/revision）与同 revision 上的前一态对比；silent drift 以 `ledger_corrupt:<task>:same_revision_turn_workspace_drift` fail-closed，而不是让旧 public `startTask`（无 live-time CAS）写下的行把 verifiedOffer/loadedOffer/selection 漂移带进重放、把 replayed workspace 变成 checkout authority。显式 `replayUpgradeRequired` reanchor 与 confirmed-availability 的 `confirmed_workspace_drift` 拒绝保留原行为；live-time `startTask` 守门（同 revision 且无 active reanchor → `workspace_mismatch`）仍是首要防线。

明确拒绝的备选：独立聊天预订页；用 breaking v2 替换 v1；自由文本/JSON 执行；把 server outbox 意图当作已展示；在 embedded 面暴露 `Book`。当前能力不包含 portal token、PII 或供应商成本出站；离页自动写/支付已让渡到 M5 WriteGate proposal（`design/write-gate-production-design.md`），多写者或跨 host 则按 ADR-15/16 复审。

**AaaS 复审（2026-10-28，#674）：成立。** 跨主机的连续性来自租户路由，而不是共享状态。接受后的增量：租户在可信接缝处派生，`requestKey` 与 `taskHandle` 以租户为作用域，服务离开回环后以按组织的凭证取代共享 bearer key（A2、A3）。

#### 8.24 ADR-24：turn 预算 = 路由 + wall-clock 双出口（turn-policy / turn-deadline）

**问题（2026-09-02 轨迹定形）**：任何一轮对话必须终结在三态之一——①当面答完 ②转异步并给出回访承诺 ③收敛作答；绝不允许第四态「流死掉、什么都没交付」。原步数闸（16 软/18 硬）与 v1 固定 wall-clock 闸（60s/120s）同属一个错误形状：到点「拒绝工具 + 逼出 final」——模型仍可能在流中死掉，轨迹用户拿不到任何东西。

**v2 设计（复杂度决定出口结构，不是映射到更大的常数）**：

- **路由层**（`ts/src/turn-policy.ts`）：每个 user/message（source.kind=user；plugin/skill 注入不参与）确定性分类 quick / sync-planning / deep-planning。纯函数、零 LLM、零 IO——控制面判定必须确定性（责任铁律；ADR-9 同型先例）；路由器不能花它要分配的资源；LLM 路由会破坏评测可复现（§45 离线 E2E 零真 LLM）。v1 规则输入只有 Tier 0（日期跨度提取器+约束词表+消息长度）；`loop.ts` 的 `isComplex` 是 S5 循环架构的访谈后复核，不在产品路径（唯一调用者是 replay 脚本），且对轨迹首消息判 false，**不进此层**。误分有界：最坏结局是「本可当面答的被转后台」（下一轮可救），所以路由器只需够用不需完美。
- **分配层**：分类 → `TurnPolicy={softMs,hardMs,exit}`。阈值表是数据不是代码（评测/部署换表不换执行器）：quick 120s/180s converge；sync-planning 300s/600s converge；deep-planning 120s/240s **handoff**（同步窗口只够摸底+落单）。
- **执行层**（`ts/src/turn-deadline.ts`）：硬阈拒绝时抑制继承的研究工具 schema，并拦截后续作用域调用。收尾阶段仍放行原生 `present`、用户刚批准的调用和一次 `write`，因为保存答复产物是收敛而不是调研；这次写入可以是越过期限的那次调用，也可以在其后发起。这些调用保留注册表的真实结果，期限说明通过执行后钩子附加，不能把失败写入说成文件已创建。被拒绝的 `write` 或 `edit` 会写明未改动的文件；本轮更新被拒绝或失败的文件，`present` 也拒绝展示，并给出旧版本的修改时间，旧文件不会被当作重写后的交付物。等待用户的时间不计入本轮：DSH 在 `tools/pre-execute` 中等待审批，早于本闸，所以预算从 `approval/asked` 暂停到 `approval/decided`，重叠的等待只算一次。`ask_user_question` 调用同样暂停预算，直到用户作答。深规划将 `gotry_turn_handoff.v1` 工单落在 `<stateRoot>/gotry-state/turn-handoffs/`，保留会话工作目录、归属、用户原文及完整的既有用户回答。用户回答超出 64000 字符的上下文容量时，工单明确失败，不启动规划器；只有工具证据可以在 18000 字符内摘录。产品通过 `turn-handoff-job.ts` 注册归属于本会话的 DSH 后台任务；只有已注册执行器才能称为运行中。缺少 jobs／subprocess 服务或处于一次式 headless 进程时，`open` 只表示待启动，不承诺完成时间。
- **装配**：产品路径 `apply()` 默认装（路由+handoff 是产品行为）；benchmark opt-in 钉死 `{60s,120s,converge}` 固定 policy 保可复现。`GOTRY_TURN_DEADLINE_SOFT_MS`/`_HARD_MS` 仅 pin 数值不改出口；`GOTRY_TURN_HANDOFF_ROOT` 钉工单隔离根（source 模式 dsh cwd 是创始人真实数据目录 `ts/dsh-runtime`，测试必须钉，巡检状态纪律）。无 agent 的程序化调用不计，turn/session 终态释放状态与限制。CI 先打当前 SHA 的 tarball、在隔离 pnpm consumer 中解析 dsh peer closure，再把该安装入口交给同一 E2E，不借 root 开发树冒充发布形态。
- **验证**（`run-all §45`）：`turn-policy-tests.ts` 表测（首条 fixture=轨迹用户原文，canonical deep case 必须命中——整个重设计的回归锚点）；`agent-planning-turn-deadline-tests.ts` Cordis 集成（converge/handoff 双出口、工单字段、plugin 消息纪律、生命周期，按 rc.33 实地会话重放的收尾写入与过期展示拒绝，经真实注册表、审批服务与授权闸的审批等待，以及 `ask_user_question` 的作答等待）；E2E 以合成 deep 消息+relay 拖过硬阈，断言 handoff 结果、工单落隔离根、最终请求 text-only、非空 final。

**收集闭环（2026-09-02 v2 补全，「一小时后回来看看」的后台半段）**：

- `ts/scripts/turn-handoff-collect.ts`（单张 `<ticketId>` / `--all`，async-collect 的 turn-handoff 对位）加载 open 工单 → 以 `GOTRY_HANDOFF_CHILD=1` 派生 headless 规划会话（`bin/gotry-inner.js`，可经 `GOTRY_HANDOFF_PLANNER_BIN` 覆盖；递归防护：子会话唯一出口 converge + 长 leash（300s/900s），父进程的数值 pin 与工单根在子环境清除——前台转后台、后台必须产出交付物，不得再次 handoff）→ 捕获最终答复结算。
- `settleTurnHandoffTicket` 原子写 `<id>.deliverable.md` + 工单 status settled/failed（settledAt/deliverableFile/error）。终态幂等：已结算工单复诵交付物与 `gotry_turn_handoff_terminal.v1` JSON（succeeded exit 0 / failed exit 2），零重算零再花；failed 交付物是诚实失败说明（「没有完成，请重新发起，无部分结果可交付」）。
- 复访面：产品路径注册只读工具 `gotry_turn_handoff_list`——用户回问「规划好了吗」时模型查工单状态，settled 附交付物摘录（≤600 字，全文在同目录 .deliverable.md），禁止编造不存在的交付物。
- 调度：产品通过原生 DSH jobs 和受管 subprocess 启动一次式收集器，提供按会话隔离的跟踪、取消和完成通知。工单记录 `open`／`running`／`settled`／`failed` 及原生 job id；宿主重启会重置原生编号，因此活跃匹配必须同时核对工单标签、归属、任务类型及编号，匹配失败的运行记录如实报告中断。产品子会话沿用原工作目录和已配置 profile，将有界前序证据作为数据传入，不得递归 handoff；旧工单仍按隔离模式收集。只把 stdout 作为规划结果，只有 stderr、空输出、启动失败和超时均如实失败。超时／取消先发送 TERM，并等待 wrapper 清理其子进程，再按有界宽限强制 KILL；收集器及宿主的宽限均大于 wrapper 的 5 秒 TERM 与 1 秒 KILL 等待。完成通知给出交付物的准确路径并要求原生 `present`，handoff 交付物同时纳入 `gotry_artifacts_list` 和裸工单 id 阅读。人工 `--all` 仍只扫描待启动工单，不重复运行中的任务。
- 直接命令退出与原生受管进程范围退出是不同的事实：适配器在命令成功或报错后都等待后者；范围观察失败时，请求终止并明确报告未能确认清理，不能把失败状态解释为进程已经停稳。

复审触发：路由误分成系统性问题时先扩 Tier 0 词表；原生任务中断后需要自动恢复时，再设计跨进程的持久调度。当前原生注册表依赖所属宿主／代理生命周期，保存工单本身绝不构成后台活跃证据。

明确拒绝的备选：到点杀 turn 的任何常数闸（固定或 LLM 动态生成——形态不变则轨迹失败模式不变）；LLM 路由（一致性/可复现/成本三输；若未来信号不足，走 loopx RFC S4 的 L1 shadow→L2 advisory 影子对比路径挣授权，不默认给）；handoff 复用 loop 工单格式（async-collect 假失败）；阈值交 dsh 宿主传（违反 gotry/dsh 分层）。

#### 8.26 原生网页配置与产物入口

**采纳：**网页客户端在原生插件页面提供 GoTry 配置页，在原生右侧栏提供产物页，复用 DSH 的表单、密码输入、导航和预览组件。文件交付使用原生 `present` 背后的 `deliverables/presented` 协议；有界渲染成功且文件真实存在，才可声明交付。

FlyAI 网页与终端配置共用官方 CLI 配置文件和验证回执。已认证的 Connection API 负责浏览器准入；凭据输入不进入模型工具、对话日志、配置 YAML 或响应。候选 Key 的只读验证通过后才可串行保存；取消、环境变量覆盖、配置并发变化或持久化失败时保留旧配置。会话标识由宿主解析为其工作目录，客户端不能提交任意根目录。

HotelByte 复用同一原生入口与官方 hbcli 凭证存储。供应商未开通的回包允许保存候选凭证，但库存状态仍为未验证，必须与完成的酒店查询区分。配置流程见[能力配置指引](capability-onboarding.zh-CN.md#22-hotelbyte-沙箱凭证)。

备选取舍：独立配置应用重复宿主界面与认证；第二套 Key 存储使终端与网页行为分叉；仅提供对话产物卡片，历史文件仍须调用模型才能发现。

执行锚点：`ts/src/gotry-web-api.ts`、`ts/src/artifact-delivery.ts`、`client/client.js` 及隔离的 API／浏览器回归。凭据存储或会话文件系统归属变化时复审。

#### 8.27 AaaS A3 部署边界

**Accepted（2026-11-19）：** gotry 服务离开回环，成为专用内网层——边界=内网网段+按组织凭证，永不进公网 nginx，永不被浏览器触达；该层只准入一类额外守护单元，即持久化 sidecar。依据：[AaaS RFC](rfc/aaas-rfc.zh-CN.md) §4.5。两项排队的 founder 决策均已落定——鉴权器形态（2026-11-19：绑定请求摘要的短时效签名断言）与 Litestream 引入（2026-11-19：确认）；回执见[决策队列](decisions-needed.zh-CN.md)的已结算表。边界的运营验收仍等 UAT 多副本演练（见下方接受证据）。

- **边界（仅为该层取代 C2）。** 副本改绑内网网卡，`127.0.0.1:3082` 不再是边界。新边界是：内网可达 + `CallerAuthenticator` 接缝处的按组织凭证 + 永不进公网 nginx upstream/vhost + 永不被浏览器触达。C16 原样不变——桥面仍只经 hotel-be BFF 同源代理触达 gotry，供应商会话密钥永不离开客户端；C10（执行平面在客户端）同样不动。
- **C1 成文修订，条件式（sidecar 的许可形态）。** 一台主机仍只承载一个 gotry 部署单元；修订只准入一类额外守护单元——持久化 sidecar，独立打包的二进制，绝不链接进 gotry 代码，负责把租户账本复制到异地。按 RFC 的条件式表述（§4.5：介质需要 sidecar 才修订 C1），founder 已于 2026-11-19 确认 Litestream 引入；事实 F-3（尚未确立）是剩余前置，Litestream 既为已确认介质，准入类即 Litestream sidecar——介质变更时准入的 sidecar 类随之改写。其余任何服务或守护单元仍属 C1 违例。
- **C9 维持（端口单一归属）。** 每台主机 `3082` 仍只允许一个进程；副本扩容靠分散到多台主机，绝不共享主机端口。
- **C12 的处置（RFC 未点名的一点）。** hotel-be 两处 BFF BaseURL 的 `http://127.0.0.1:3082` 从回环 pin 改为层地址 pin（内网层地址取代回环）；归类为 A3 拓扑的部署面变更，与酒店侧仓配合执行——离开回环不会悄悄弄断 BFF 合同。
- **C14 沿用；C13 收紧。** `supervisord` 托管基线（autostart、autorestart=unexpected、umask 0077、`GOTRY_BACKEND_PORT`）保留，改指内网绑定。密钥仍只落主机 env 文件、三面独立 key；回环部署 key（唯一入仓豁免）在离开回环时终止，共享 bearer key 只以过渡形态存续。
- **生产鉴权器（2026-11-19 已拍板：签名断言）。** 绑定请求摘要的短时效签名断言，由 BFF 按组织签发。两候选对接缝的守卫等同（S-7 全覆盖；S-5 的组织等值残余已大部分关闭；S-11 的残余等的是 A3 桥面的 tenant-bearing bridge credential，不在本接缝范围）；断言形态额外封掉 S-8/S-14 的重放残余，并省去按组织的证书签发与轮换。草案原推荐 mTLS，理由正是不悬在未核验能力上；founder 知情地接受了这一依赖——「BFF 能签发哪种断言格式」这一事实（[aaas-security-design](design/aaas-security-design.zh-CN.md) §6 的开放问题）就此升格为 A3.1 的实装前置，若被证伪，本形态决定重开（见下方复审触发）。共享 bearer key 仍以过渡形态存续到生产鉴权器上线（RFC §4.4）。
- **Litestream（D-a 介质）。** Apache-2.0，以上文 sidecar 形态独立引入；它只执行租户账本文件的按 epoch 分区副本，写入按租户、按 epoch 的路径——完整性仍是 A1 的租约/epoch 契约，sidecar 绝不仲裁所有权、绝不写账本。按租户的动态副本路径以事实 F-3 为前置（hotelbyte S3 兼容存储的条件写语义）。retention 取「已声明窗口」的形态，参数留给部署事实（今天没有定值）；两条规则现在成文、并为 A3 前置：先有已声明的保留窗口，恢复才允许回退到更早镜像；**恢复不得跨过 forget**——forget 之后再恢复更早镜像，会从不可变快照里复活被遗忘的主体（S-12）。两条规则已由 A3.2 守卫在显式回退路径上落地（`restore-policy.ts`：`declareRetentionWindow` + `resolveRollbackPoint` + `restoreTenantLedgerTo`；run-all §105），自动恢复路径不变。总纲 §2 矩阵行已为定案（2026-11-19 确认）；import 本体以事实 F-3 为前置推进（RFC §9）。
- **与相邻 ADR 的衔接。** ADR-15：sidecar 是「异地持久化并声明 RPO」的 D-a 实现形态；keyed 单写者与 epoch fencing 不动。ADR-23：离开回环激活其已接受的增量——按组织凭证在鉴权接缝处取代共享 bearer key；`requestKey`/`taskHandle` 仍按租户作用域，绑定语义不变。
- **可观测骨架的范围。** 进程内 hub 先交付按类型全局分桶的计数；RFC §4.5 的键控形态——以 HMAC id 为键的按租户、按组织指标——随 A3 UAT 部署的指标 sink 一并到来。骨架是该形态的基座，在那之前配额拒绝保持按维度分桶。
- **接受证据。** UAT 多副本运行加真实故障演练——杀 owner、分区、租约存储宕机、对象存储宕机、恢复——是本 ADR 的接受条件；离线套件与夹具永远不算 A3 证据（RFC §7）。D-b（RPO 0）仍是 M5 启封前置、不在 A3 范围内；AaaS 仍是并行工程线，M3 证据门不动。

备选与取舍：保留按节点回环实例并在 hotel-be 做租户粘滞路由（RFC Q5）——不作目标，扩容继续与 hotel-be 节点耦合、边界永不离开共享 key；在 gotry 进程内跑复制——拒绝，把第三方代码链接进部署单元并重开内核清单面；只有网络层边界（mesh/VPN）而无按组织凭证——拒绝，表达不了组织身份（S-5/S-7）；按组织凭证 + mTLS 作为形态——拒绝（2026-11-19）：接缝守卫等同，按组织的证书签发与轮换负担更重；若「BFF 能签发」事实被证伪，它作为回退形态。

执行锚点：`docs/rfc/aaas-rfc.zh-CN.md` §4.5、§7；hotel-be 部署架构文档（C1–C16）；run-all §93–§95（本边界依赖的 A2 套件；A3 UAT 演练是待补的接受证据）；run-all §104（A3.1 签名断言鉴权器骨架：按组织的验签密钥、注入的线上格式、过期与请求摘要绑定；线上格式在「BFF 能签发」事实落地前仍待定）；run-all §105（A3.2 显式回退守卫与保留窗口：`declareRetentionWindow`、`resolveRollbackPoint`、`restoreTenantLedgerTo`，两条 ADR-27 规则在显式路径上落地并含 S-12 的 forget 下限）。hotel-be 部署约束（C1–C16）修订、F-3 推翻 Litestream 在 hotelbyte 存储上的可行性、「BFF 能签发」事实被证伪（断言形态重开）、第二个组织加入该层、或 D-b 工作启动时复审。
