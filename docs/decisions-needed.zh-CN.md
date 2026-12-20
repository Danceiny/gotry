[English](decisions-needed.md) | [简体中文](decisions-needed.zh-CN.md)

# Decisions Needed — 创始人拍板项汇总

> 定位：当前所有需 founder 拍板才能解锁的事项入口；每条含路径、上下文、影响范围、建议，各项独立、按优先级逐条回。
> 状态：living（拍板队列；已结算项原地标注归档）
> 上游：拍板触发的设计/里程碑文档——[`milestones/m6-b2b-reuse-walkthrough.md`](milestones/m6-b2b-reuse-walkthrough.md)（P6 walkthrough）、[`design/milestone-delivery-plan.md`](design/milestone-delivery-plan.md)（M4→M6 任务图）、[`design/external-event-seam.md`](design/external-event-seam.md)（D-31 接缝）。
> 下游：按回执推进的实现/Exit 证据与 issue gate 更新；founder YES 只满足对应决策门，不自动改写里程碑 Entry。
> 各项独立——你可以按优先级逐条回；按回执推进。

**速览：ADR-27 无在追项——两项决策均于 2026-11-19 落定（鉴权器形态：绑定请求摘要的短时效签名断言，实装以「BFF 能签发」事实为前置；Litestream 引入：确认，§2 矩阵行定案，import 以事实 F-3 为前置）；ADR-27 整体已接受，运营验收等 UAT 演练；2 项已推迟——#137 P6 founder review（整体方案批准；决策简报：[`design/p6-founder-decision-brief.md`](design/p6-founder-decision-brief.md)）与 #136 M5-0 协议矩阵具名值填写（可填矩阵：[`design/m5-supplier-agreement-matrix.md`](design/m5-supplier-agreement-matrix.md)）。** 2026-10-05 founder 已将 #20、#136、#137 按「推迟」关闭（状态：not planned），原因是 M4–M6 暂非产品核心能力；此后本文为它们的权威。关闭不是回执：没有 P6 YES 或修改稿批准，没有填写任何具名值。按 founder 2026-12-19 决策，真实回访用户 cohort 不再是前置门（原 M3／M4 退出指标保留为后续证据项与观测指标，见路线图 [§1／§3](roadmap.zh-CN.md)）；P6 明确 YES 仍不满足 M6 Entry：M5 Exit 仍是前置门，P6 批准不旁路 M5。M5 Entry 需供应协议（M4 用户 cohort 不再是前置门）。D-1~D-9、D-4a 均已结算；D-31 的纯契约切片已获批（2026-09-12，issue #432）：惰性、默认关闭、仅精确白名单四元组才映射的元数据适配器，不激活任何链路；仅真实 bridge/sensor/auth/消费者接入仍为触发式，原由 #82 跟踪（已于 2026-10-05 按「推迟」关闭，本节为权威；等第一个真实 world2agent 回调方出现再拍，决策模板：[`design/callback-party-decision-template.md`](design/callback-party-decision-template.md)，见下）。

## 未决

### #137 P6 founder review（整体方案批准）

**已推迟（founder，2026-10-05；issue #137 按 not planned 关闭）**：founder 尚未批准 M6 整体方案或修改稿，并决定暂不推进。推迟不等于批准——只有明确 YES 或对修改稿明确批准才满足 P6 Exit。**P6 YES 仍不满足 M6 Entry**——M5 Exit 仍是前置门，P6 批准不旁路 M5；两者并列前置，任一未满足则 M6 不开闸。要恢复时，由 founder 在链接 #137 的新 issue 里回复（或重新打开它）。
**位置**：[`milestones/m6-b2b-reuse-walkthrough.md`](milestones/m6-b2b-reuse-walkthrough.md)（draft，待 founder 评审）；issue #137（已关闭）；任务图见 [`design/milestone-delivery-plan.md`](design/milestone-delivery-plan.md) M6-1/M6-2；一页决策简报 [`design/p6-founder-decision-brief.md`](design/p6-founder-decision-brief.md)。

### #136 M5-0 供应链协议矩阵（具名值填写）

**已推迟（founder，2026-10-05；issue #136 按 not planned 关闭）**：M5-0 协议矩阵字段（A 块加 C–J 块）仍等 founder 与 HotelByte 填具名值——Buyer/tenantEntityId selector、路由、凭据目录、环境、商业字段、对账 SLA、UAT 护栏。填好的具名值加签署/内部授权证据构成 M5 Entry 的必要组成项；按 founder 2026-12-19 决策，M4 用户 cohort（#20，同样于 2026-10-05 按「推迟」关闭）不再是前置门，保留为后续证据项与观测指标。仅填矩阵不开任何运行时路径。要恢复时，在链接 #136 的新 issue 里填矩阵并附证据（或重新打开它）。
**位置**：[`design/m5-supplier-agreement-matrix.md`](design/m5-supplier-agreement-matrix.md)；issue #136（已关闭）；任务图 [`design/milestone-delivery-plan.md`](design/milestone-delivery-plan.md) M5-0。

### D-31 外部事件写入信任模型（纯契约已结算；仅真实接入为触发式）

**纯契约已结算（2026-09-12，issue #432）**：founder 已授权 w2a/0.1 envelope 的纯函数式、确定性、惰性适配器——默认关闭、调用方显式开启、仅精确匹配已评审的 source/package/version/type 白名单四元组。sender/source 字段是不可信声明，四元组匹配不是鉴权；无常驻监听/token、无基于环境变量的产品开关、无账本/事实/愿望池/通道健康面写入、无预订、无消费者注册。它不激活任何真实链路；已落地的本地通道探针与愿望池消费保留。
**仍为触发式——仅真实接入**：真实 bridge/sensor 选型、auth/token 归属与消费者接入，等第一个真实 world2agent 回调方出现再拍（签名/通道绑定）；拍板前真实远程面不开。触发跟踪原为 issue #82（已于 2026-10-05 按「推迟」关闭，本节为权威；首个真实回调方出现时另开 issue）；issue #119 为已关闭的设计记录。
**位置**：[`design/external-event-seam.md`](design/external-event-seam.md)；决策模板 [`design/callback-party-decision-template.md`](design/callback-party-decision-template.md)；触发跟踪原为 issue #82（已于 2026-10-05 按「推迟」关闭）；设计记录 issue #119（已关闭）。

---

## 已结算（归档，新置顶的决策在最上）

| # | 事项 | 决策 | 结算 |
|---|---|---|---|
| 2026-12-19 | 用户体验优化提前／真实回访用户不再作前置门 | **不再等真实回访用户，用户体验优化提前（先做到能吸引用户）**（founder 原话：「不需要等真实回访用户。现在太粗糙了，没有真实用户。所以你得考虑将用户体验优化提前，至少要吸引用户吧。」「可以，不用等真实回访用户了。」）。真实种子／回访用户 cohort 不再是前置门；原 M3／M4 退出指标（定稿率、NPS、规划时长下降等）保留为后续证据项与观测指标。红线不变：不启封 M5 写路径（WriteGate 封存）、供应商登录态不进云、M6 仍需创始人批准。口径落于[路线图](roadmap.zh-CN.md) §1／§3，架构 §1.5／§9.1／§10 D-18、D-19、D-33 同步 | ✅ 2026-12-19（founder 决策；本文为决策记录） |
| ADR-27 | AaaS Litestream 引入与复用矩阵修订 | **确认**：Litestream（Apache-2.0）作为 D-a 持久化 sidecar 引入——独立守护进程，绝不链接进 gotry 代码；§2 复用矩阵行定案；C1 成文修订（仅准入一类 sidecar）随本确认生效；retention 取已声明窗口形态，且恢复不得跨过 forget。import 本体以事实 F-3 为前置（hotelbyte S3 兼容存储的条件写语义、per-tenant per-epoch 路径）。同日鉴权器形态落定，ADR-27 整体就此接受 | ✅ 2026-11-19（founder 在 A3 车道回复拍板；决策正文：[ADR 展开](adr-expansions.zh-CN.md) §8.27） |
| ADR-27 | AaaS 生产鉴权器形态 | **绑定请求摘要的短时效签名断言**，由 BFF 按组织签发（生产鉴权器上线前共享 bearer key 以过渡形态存续）。「BFF 能签发哪种断言格式」这一事实（[aaas-security-design](design/aaas-security-design.zh-CN.md) §6 开放问题）是 A3.1 的实装前置；若被证伪，本决定重开。mTLS 为被拒备选（接缝守卫等同，证书运维更重） | ✅ 2026-11-19（founder 在 A3 车道回复拍板；决策正文：[ADR 展开](adr-expansions.zh-CN.md) §8.27） |
| #674 | AaaS A0 RFC（七个决策） | **按建议接受**：按租户 keyed 单写者（ADR-15 重新表述）；账本 owner 为个人；租约存储为 hotel-be MySQL、每租户一行；持久性 A3 之前用 D-a、AaaS 上启封 M5 之前须 D-b；专用内网层并新增边界 ADR；v1 范围为 `gotry-backend` 服务面；各节点现有的 `local` 账本只读归档、不迁移 | ✅ 2026-10-28（founder 合并 [#675](https://github.com/Danceiny/gotry/pull/675) 并指示 A1 开工） |
| D-9 | dsh-calendar 分发面 | **默认不挂载**；挂载与否进 setup 状态面（`~/.gotry/calendar.json`，`npx @danceiny/gotry setup calendar` on/off），禁止环境变量控制产品行为（founder 2026-09-03 纠偏）；doctor 增宿主插件节 | ✅ 2026-09-03（ADR-25，run-all §50） |
| D-8 | 工具编排策略 | **静态平铺 + 健康态驱动的动态建议**：工具面平铺不变、解译器不做隐藏派发；通道健康面 + verdict≠hit 时结果内注入 `routing` 顺位表（可用性>证据级>效率）；persona （19） 收缩为注册表生成片段 | ✅ 2026-09-03（同上） |
| D-7 | 有额度工具的配额归属 | **分层归属**：匿名 trial 池=首次体验导流层，正式使用升级 user-key/user-session；产品统一 key 池暂缓，M3 真实 cohort 规模出现时复审；doctor 增配额探测 | ✅ 2026-09-03（同上） |
| D-2 | M4 校准七题 | auto-guess 5/7 + founder 提供剩余 4 题（2026-08-26）：f1~16:xx 起飞 23:00 落/f4 实际昆明→珠海+顺风车返深/Rawai 公寓首夜失败次日换酒店/EK329 后按摩店过夜；附带原则：校准永不阻塞，动态 follow 动机 | ✅ 真值吸收进 data/*.json meta.reconcil |
| D-6 | OSM 兜底 | **删 OSM 计划**——Anything/agent-reach 已统一，OSM 是兜底的兜底，过度工程；M4 scale-up 视 HBc 配额再议 | ✅ 2026-08-24 |
| D-5 | OpenSky 实时观测 | 保留 1 tick | ✅ |
| D-4a | agent-reach 残余渠道 | 100% follow → wrapper 化（反射桥，删 13 渠道 switch）；8 渠道需 cookie（founder 0 工作记 pending，谁有 cookie 接谁） | ✅ 2026-08-22/23 |
| D-4 | hotel-be Anything 通用搜索接入 | 选 A：复用 hotel-be 既有 Anything + hbcli 当统一 transport | ✅ 2026-08-23 三仓 commit 闭环 |
| D-3 | npm publish | 已打通 2026-08-22：`@danceiny/gotry` scoped 发布（gotry 裸名撞 go-try）；founder 开 2FA + 恢复码当 OTP；发布命令全隔离 NPM_CONFIG_USERCONFIG | ✅ scripts/publish-npm.sh |
| D-1 | License | **MIT** | ✅ 2026-08-23 |

## 已结算详情（留有后续操作价值的三项）

### D-2 校准真值（YAML 快照，已吸收进引擎）

```yaml
# f1 实际 HKG→HKT 班次
f1_actual: "HX741 20:20"          # (b)HX741 晚班:Kimi 7.18 当天飞撞早高峰,CX773 12:15 太紧
# f4 8.9 KMG→SZX 实际到达时间
f4_szx_arrival: "22:00"             # 中间值 — EK328/DZ6252 跨日,给 EK329 红眼留 4h 缓冲
# Rawai 房型 + 价格档(你长住+工作型)
rawai_room_type: "Studio"          # (a) 单房舒适档;非套间
rawai_nightly_price: 400           # 约 ¥400/晚
# 8.10 凌晨 EK329 落地→躺床上
szt_arrival_hours: 1.5             # SZX→南山车程(你住南山)
# 8.10 凌晨红眼→办公室精力自评(0-100,基线 D-6 落地模型)
energy_8_10: 80                    # 估算:红眼 11h 落地精力 75% + 1.5h 路上补眠 10% 80%;>70 算"可行"
# 全程总花费拆分(2 周 普吉+云南+迪拜往返;Kimi 7.18-8.10)
total_spend_breakdown:
  flights_international: 4000     # SZX-HKG 1k + HKG-OMDB 1.6k + OMDB-HKT 0.5k + KMG-SZX 0.9k
  accommodation_2w: 4200          # Rawai 6 晚*¥400 + 甲米周末 2 晚*¥600 + 云南 5 晚*¥300
  ground_transport: 1200           # 普吉+甲米包车 + 云南段包车 + 机场接送
  meals_2w: 1500
  activities_diving_hot_spring: 1000
  total: 11900                      # 上 4 项加总(实测典型预算 ≈¥12k,落在 demo 预算分层 ¥12.6k/¥16.3k 中间)
```

### D-4 架构链路（实测通）

```
dsh LLM
  └─(gotry_anything_search 工具)→ gotry capabilities/anything.ts
    └─(spawn hbcli search anything --json)─→ hotelbyte-cli
      └─(POST /api/search/anything)─→ hotel-be api/dispatcher
        └─(go-zero analyzer + @path注解)─→ search/service.Anything
          └─(混合 城市+酒店 search)─→ candidates[]
```

落地位置：`hotel-be/search/service/geography.go`（@path 注解暴露 `/api/search/anything`）、`hotelbyte-cli/src/commands/search.ts`（anything 子命令）、`gotry/ts/capabilities/anything.ts` + `ts/scripts/anything-tests.ts`（5/5）+ `ts/src/index.ts` 挂工具。遗留（不挡 go-live）：hotel-be `registerInternalServices` 可加 `SearchSrv` 走 internal 路径（M4 scale-up 后再说）；Anything 无 `lat/lng` fallback（`region.latitude` 已够用）。

### D-7/D-8/D-9 选项记录（2026-09-03，设计全文 `docs/design/tool-orchestration-design.md`）

- **D-7 配额归属**：选 A 分层归属。否决 B（产品统一 key 池——成本/滥用面/上游 ToS 三个未定量立即到期）与 C（维持现状，配额不可见）。起因：flyai 匿名试用共享池 429 达限（2026-09-02 迪拜 session 实测）暴露「额度归属」无定义。
- **D-8 编排策略**：选 A 静态平铺+动态建议。否决 B（解译器层自动改道——模型调 A 实际走 B，破坏调用可审计性，推翻 ADR-18 判定记录）与 C（反转静态优先级——每个新用户先付一次扩展安装成本）。A 下「session bridge 优先级」从常量变为健康面投影：flyai 健康时首荐 flyai（零摩擦），429 当刻 session 升首荐并附安装/登录指引。
- **D-9 calendar 分发**：选 A 默认不挂载。否决 B（保留默认挂载+doctor 引导——治标：模型仍会先撞一次报错）。起因：dsh-calendar 在 gotry 分发面内且未配置时工具报错降级，模型会话中段撞「未配置 username」；gotry 对 calendar 的唯一诉求是工作窗口读取，而 persona （1） 访谈本就首轮必问工作窗口。
