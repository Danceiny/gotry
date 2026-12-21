[English](user-guide.md) | [简体中文](user-guide.zh-CN.md)

# GoTry 使用指南

> 一行启动，浏览器对话。LLM 负责听懂你，数学求解器负责判定与算术——每个数字带证据来源。

## 启动（两种）

**npm（推荐，免克隆）**：

```bash
npx @danceiny/gotry web
# LLM key 由 dsh 宿主 UI 配置,gotry CLI 不出声
```

> 任何 npm 兼容 registry（npmjs / npmmirror / 公司内部镜像）都能跑这条命令；镜像 `latest` 滞后时钉精确版本即可（如 `npx @danceiny/gotry@0.2.0-rc.33 web`）。注意：**在 gotry 仓库目录内**请改用源码入口 `./gotry web`——仓内裸名 npx 会被 npm exec 误判为「本地已装」，报 `sh: gotry: command not found`。

**源码（开发者）**：

```bash
git clone https://github.com/Danceiny/gotry && cd gotry
npm ci && npm --prefix ts ci                     # root/TS 锁定闭包
node scripts/build-dist.mjs                      # 构建源码 runtime
./gotry web
```

浏览器开 **http://127.0.0.1:3080**（dsh 界面，首次冷启动 6-15 秒）。

**没 key？** 运行 `npx @danceiny/gotry demo`（源码检出：`./gotry demo`；备选 `cd ts && npx tsx scripts/gotry-try-demo.ts`）：把一份示例行程 deck 渲染到临时目录——免 LLM key、免 dsh、免网络。产物是明确的离线示例（0 条事实、标明未核验），证据边界声明保留在页面内。

## 怎么用：对话即界面

没有表单、没有导航——直接像跟人说话一样输入。GoTry 会先问清多数人都会答的缺失信息
（出发城市、日期、预算、已订的航班酒店）；只有你提到远程办公或时区时，才会问工作时间。
每道待决问题都是**带 trade-off 的选择题**；写操作永远先问你。

web 形态说明：对话由 dsh 宿主 LLM 驱动，受 GoTry persona 契约（`cordis.gotry-patch.yml`）与 `gotry_*` 工具约束。`ts/src/loop.ts` 的 `runTurn`/`interviewNext` 确定性访谈链是脚本／测试内核（`replay`、`persona-sim` 等），不在 web 请求路径上——因此访谈几轮、何时给出方案取决于模型是否遵守 persona 契约，而非固定轮数。

新会话的空对话页会在输入框上方给出 4 条示例提问（随界面语言显示中文或英文）。点一下只是把这句话填进输入框，你可以改完再发送——不会自动提交，也不会因此调用模型。

### 试一试：不可行的憧憬被接住

```
我想去洱海边发呆,就这周末,我在上海,预算3000,别让我早起。年假了不用办公,还没订任何东西。
```

预期：引擎判定「2 天装不下洱海式放空（冲突：duration）」→ 洱海**不说不**，进
「下一次出发」清单（成行条件：5 天+/春秋），当场给你**可行**的替代（千岛湖/太湖，
含起床时间、到达精力、门到门全成本、证据链）。

### 试一试：多段行程与工作窗口

```
7.17周五22:40落地深圳,7.18早上去香港办银行开户;争取当天飞普吉岛,8.10周一凌晨从深圳起飞去迪拜上班前到。请给我做机票和酒店的行程规划。
```

预期：引擎按段判定班次（工作窗口生效，撞班的航班被排除并说明理由），红眼段
算「到达精力」而不只看票价；你之前订过的航班或酒店会原样保留，不推倒重排。

### 试一试：回访（跨会话记忆）

第二次打开 GoTry 说「想出去走走」：它**不再重复问**日期、预算、工作窗口这些答过的
字段（画像已在系统提示里）；你之前许过的「下一次出发」愿望若条件命中，它至多
提 1 条，不命中就不打扰。

## 你的数据在哪（可见、可导出、可删除）

数据目录由运行形态决定：源码普通运行落在 `ts/dsh-runtime/gotry-state/`，npm 包运行落在调用目录的 `gotry-state/`，benchmark opt-in 使用隔离调用目录，避免写入共享状态。权威写面是同目录的 `gotry-state.db` SQLite 账本；下面这些 JSON/JSONL 文件是兼容旧形态的导出视图，便于你查看与备份，**不会反向回流进账本**。

| 视图/文件 | 内容 |
|---|---|
| `motivation-profile.json` | 动机画像（权重/硬约束，每条带你的原话证据） |
| `wish-pool.json` | 「下一次出发」清单（带成行条件；muted=休眠不删除） |
| `memory-utility.jsonl` | 愿望效用事件（召回/确认；归因只认你亲口说的） |

开发者排障或备份时可用仓内账本 CLI（示例均用隔离 root）：

```bash
cd ts
npx tsx scripts/state-cli.ts stats --state-root <root>
npx tsx scripts/state-cli.ts export --state-root <root>       # 仅 local:DB → legacy 视图
npx tsx scripts/state-cli.ts forget --state-root <root> wish <wish_id>
```

`--tenant <tenant>` 只是账本 scope 参数，不是认证或授权。`tick` / `export` / `whatif` 三个命令只支持 `--tenant local`： `tick` 会调用本地异步结算路径，`export` 会写共享 legacy 文件名，`whatif` 是整库管理员 snapshot 而不是租户导出；传入非 local 时会在创建目录、打开数据库、求解或写文件前拒绝。

想删除某个愿望/同行人/动机画像，优先用 `state-cli forget` 或在对话里要求 GoTry 清理；不要把手改 legacy 视图当作账本更新。

**想看生成的文件（行程 md、工单交付）不用去翻目录**，两条路：

1. 在 Web 右侧工作台打开**新标签页 → GoTry 产物**，即可搜索、翻页查看已保存行程、工单交付和工作区文件，点击文件打开原生预览。刷新列表无需发送对话消息。新渲染的行程也会以原生文件交付卡显示在助手结束语下方。仍可在对话里说「看看我生成的行程／打开上次的规划」，获取可点击列表和带内容版本的行号源码视图。源码读取仅限 GoTry 状态目录与会话工作目录，排除 `node_modules`／`.git`，拒绝不支持的类型、超过 2 MB 的文件和越界路径。HTML 源码仅作为文本显示；打开 HTML 预览时，文档脚本可能在原生沙箱内运行；
2. **dsh web 侧栏工作台**（dsh-better-sidebar，dsh-market 第一 UI 组件）：`gotry web` 页面右侧展开工作台，文件树里点开工作区里的行程 md/工单交付，即见产品级渲染（表格/图表/PDF 都支持）。装法：`npx @danceiny/gotry doctor --fix`（体检报告 `gotry-state/doctor-report.md` 也在这个工作台里预览）；未装也不影响路 1。

## 可选数据源配置

运行 `npx @danceiny/gotry doctor` 查看可选通道。Stai Travel Bridge 的安装与连接是两个状态：doctor 检查浏览器配置和已有本机桥。已安装扩展或本地文件已就位，都不等于账号会话检索已就绪。若连接未确认，打开安装扩展的浏览器，在 `chrome://extensions` 启用它。启动 GoTry Web，在对话中发起账号会话检索，按授权提示启动连接。保持该会话运行时再复检；仅启动 Web 不会启动桥。

FlyAI 在 Web 中打开**插件 → GoTry → FlyAI**：点击控制台链接，将 Key 粘贴到密码输入框，再点**验证并保存**。页面显示实际生效来源与验证状态；候选 Key 验证失败或取消时保留旧 Key。网页与 `npx @danceiny/gotry setup flyai` 共用官方本机配置；同页可刷新状态或清除本机 Key。环境变量提供 Key 时，页面只读。交互式 `npx @danceiny/gotry doctor --fix` 也会在依赖补装后询问是否接着配置；拒绝时凭据不变。CI 和非交互运行不询问密钥。见[凭据获取与状态命令](tokens.zh-CN.md#飞猪-flyai官方-agent-通道匿名试用额度共享易达限2026-09-02-勘误)。

源码版本的 HotelByte 同样在**插件 → GoTry**页配置；这项新增功能等待确认后的 npm 发布。点击沙箱申请链接，填写 App Key 和 App Secret，再点**验证并保存**。页面分别显示酒店查询完成和账号未开通供应商的状态。详见[HotelByte 配置指引](capability-onboarding.zh-CN.md#22-hotelbyte-沙箱凭证)。

## 首次启动 onboarding（`gotry web`，issue #258/#267）

首次 `npx @danceiny/gotry web` 在交互式 TTY 启动时，如果 startup doctor 发现 gotry 能自动安装的可选能力（`hbcli` 二进制 / Agent-Reach `.venv` / dsh-better-sidebar），会**只问一次**："现在配置可选能力吗？(y/N)"。`y` 复用现有幂等的 `doctor --fix` 安装器（不建第二套）；`n` 立即继续启动 web。每项缺漏以三态之一回报，附具体原因——`installed`（本机已自动安装）/ `needs-user-action`（Chrome Web Store 扩展、`hbcli` 登录、FlyAI key、`dsh-calendar` profile 配置——永不冒充自动完成）/ `unavailable`（如随包 vendor 缺失需重装 gotry）。部分失败不挡 web；再跑不重装已健康项。重试命令：`npx @danceiny/gotry doctor --fix`。

**零 prompt、零安装、web 仍照常启动** 的场景：CI、benchmark、非 TTY、全健康环境、`GOTRY_SETUP_SKIP=1`、onboarding 专用 opt-out `GOTRY_ONBOARDING_SKIP=1`（或 `--no-onboarding`）。gotry 永不在 `postinstall` 或 detached 后台任务里安装。这是带确定性隔离测试的 M4 UX 证明；按 founder 2026-12-19 决策，用户体验优化提前，#20 真实 repeat-cohort 不再是前置门，保留为后续证据项与观测指标。条件与三态结果完整说明：[`docs/tools.md`](tools.zh-CN.md#web-启动-onboarding-258267)。

## 进阶：headless 一问一答

```bash
npx @danceiny/gotry "我想从深圳休整两天,预算3000,别早起"   # stdout 拿判定+证据链
npx @danceiny/gotry help
```

## 你看到的每个数字

| 你看到 | 来源 | 含义 |
|---|---|---|
| ¥850/人 | 求解器 | 门到门全成本（票+接驳+住宿+当地） |
| 06:35 起床 | 引擎计算 | 家→枢纽+提前值机+班期倒推 |
| 到达精力 84% | 精力模型 | 100 − 起床惩罚 − 接驳消耗（公式，非拍脑袋） |
| [实时API:open-meteo] | Open-Meteo | 天气/气候，判定前必查 |
| [骨架：openflights] | OpenFlights | 航线通航三值验证（否定≠证伪） |
| [静态包：估算] | 人工调研 | 价格是估算，下单前核实 |

行程产物里的航班号/时刻/机场/价格/政策另有交付前闸：agent 交付含这些「可下单事实」的产物前必须调 `gotry_fact_gate` 对账——每条都要回溯到**精确日期检索**的工具结果（查到什么、哪天没查到，都会落账）。查不到的班次会标「未确认/当前不可售，到 D-xx 复核」，不会拿历史班期或相邻日期填上；闸不过，agent 不得宣称「已验证方案」。

## 已知限制

- 中文优先（中国出境首发场景）；英文界面在后续版本
- 机票价格为估算口径时已明确标注，实时票价在后续里程碑
- 连续跑多个求解可能偶发 z3 WASM 内存错误（重试即可，已登记已知问题）
- 遇到 bug：`gotry-state/incidents.jsonl` 里有事故证据，提 issue 时附上
