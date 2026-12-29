[English](AGENTS.md) | [简体中文](AGENTS.zh-CN.md)

# GoTry 仓库 Agent 契约

- 上游文档优先：技术权威面是 `docs/architecture.md`（系统/ADR/演进/债务）；程序层决策看 `docs/gotry-master-outline.md`（总纲）；复用矩阵（§2）是硬约束——代码级引入仅限 open-source import，内部资产只 bridge/reference。
- **进入本仓的每个 agent/tick 先做异步工单清扫**：`ts/gotry-state/async/` 若有 `*.json` 而无同名 `.deliverable.md`，执行 `cd ts && npx tsx scripts/async-collect.ts <工单id>`（「一小时后回来」的调度闭环由这条驱动）。
- 分层纪律：算术只在 `model.ts`/`unified.py` 的 evaluate 层；求解只在 `unified.ts`/`unified.py`；engine.*/journey.* 是 deprecated 兼容层，新代码不得调用。改任何一侧必须跑全栈回归（`scripts/run-all-tests.sh`，Python 20/20 + TS 套件全绿）。
- TS↔Python 无桥：py/gotry_feasibility 仅作历史对照 oracle，产品运行时与工具链零引用；不得新增任何 Python 依赖面。
- dsh 永远跟最新发布线（创始人决策 2026-11-17：gotry 是实验性项目，不为旧线降速）：升级后先跑 `cd ts && npx tsc --noEmit && npx tsx scripts/smoke.ts`。
- 文档纪律：单一文件承载单一关注点，版本历史归 git，不设 vN 后缀；GoTry 文档一律放本仓；目录税则/命名/头部块/生命周期/可读性纪律与总索引见 `docs/README.md`。**双语纪律（2026-09-10 founder 拍板，loopx 约定）**：每篇文档成对维护——英文基座 `x.md` + 中文镜像 `x.zh-CN.md`（机器生成的 `CHANGELOG.md` 豁免）；改任何一侧必须同提交同步另一侧，**双语不一致视为 bug**；`node scripts/check-docs-i18n.mjs` 是机械校验，已接入 `run-all-tests.sh` 回归闸。**中文标点（硬性规则，2026-09-10 founder 拍板）**：中文文档散文一律用中文全角标点（，；：！？（）「」）——代码块、行内码、链接目标、HTML 标签、URL 与代码字面量（如 `node:sqlite`、`ok:false`、`[实时API:open-meteo]`）除外。
- 状态同步纪律：只更新 `architecture.md` §11 所列且事实确实变化的专职权威面，其他文档保留短指针。把 issue 段落重复塞入 README、路线图、架构与历史设计属于文档缺陷。M-exit 提交在提交信息中附保鲜清单勾稽结果。
- 红线进代码：动机画像无 evidence 拒绝落盘；wish pool 条目强制 conditions；写操作（预订/支付类工具）未来必须过 WriteGate（确认前不得实现任何直接写）。
- 提交前跑 `git status --short` 并能解释每个条目；**只暂存自己负责的具名文件，禁止 `git add -A`/`git commit -am` 席卷工作区**——多 agent 并行时工作区常混有他人在制品；提交信息一句话说清「为什么」；测试红着不许合。
- **每个任务写明为什么做**（`harness task new "<标题>" --goal "<为谁，改变什么>"`）：创始人说过的，照原话写；没说过的，写明这是你的假设，接着做，同时去问。不许替创始人编理由。
- **PR 开头写三句**，各带一个标签：「为谁做、改变什么：」；「替创始人做的选择：」，没有就写「无」；「怎么撤回：」。创始人事后就看这三句，证据照旧写在后面。
- **到 2027-01-05 为止，席位可以合并自己开的或接手的 PR，不用再问创始人**（[实测](docs/evaluation/context-trial.zh-CN.md)）。席位就是一个 Agent 会话。三个前提缺一不可，说的都是**要合并的那个提交**，之后又有新提交就重来：
  1. 本地全量回归绿。
  2. GitHub 检查全部跑完，而且都是绿的，以 `gh pr checks` 显示的为准。
  3. 没写过这个 PR 的另一个席位看过，结论是「可以合并」；提过意见、改完再看的也行。它代替维护者 review，可以是你派出的子代理，但不要把你自己的结论告诉它。
- **合并前在 PR 里留一行评论**：`合并前提 <提交前 8 位>：回归绿 <证据>；GitHub 检查绿；评审 <谁> 可以合并 <原话在哪>`。有一样没做到，就不合并。
- **放行不看内容，这些照旧先问创始人**：发版和对外发布、花钱、给外人发消息、动创始人的真实数据、凭证和权限、改红线、改方向、放松回归或 CI 的检查、放宽这次实测的规则或判法、外部贡献者的 PR。主干连着红两次（重跑变绿的也算），或者有合并得回滚，就不再自己合并，先问。
- 对外发布纪律（2026-08-28 founder 改为确认制）：**发不发、发哪个版本由 founder 确认；确认后打 tag / 推 remote / npm 发布 / 发版说明由执行 agent 完成，无需 owner 亲为**。npm publish 与 dist-tag 写操作受账号级 2FA 保护——**标准动作 = 浏览器 approve 由 founder 点击：web 登录一次、发布一次、每次 dist-tag 写操作再一次**（bypass-2FA token 正被 npm 收紧，凭据见 `docs/tokens.md`，完整流程见 `docs/ops/npm-release-runbook.md`；founder 为该包设置好 Trusted Publishing 之后，`.github/workflows/npm-publish.yml` 以 workflow 的 OIDC 身份取代点击——闸与回拉不变，见手册 §7，点击路径保留为退路）；dist-tag 维护（rc tag 迁移/deprecate/杂散清理）在同一次授权窗口内顺手完成（#50③）。发布命令 dist-tag 必须显式传（`TAG=latest ./scripts/publish-npm.sh`，#50①）。发布前必过发布闸——① 全栈回归绿 ② 按 `architecture.md` §11 对账受影响权威面 ③ README 用法逐条实测（npm 形态必须真装真跑插件加载，web 200 不算数）④ License 明确 ⑤ 版本号在 tag 与全部文档间一致；发布后必须从 registry 实测回拉验证（npm view dist-tags + 干净安装；`scripts/publish-npm.sh` 以 `scripts/verify-published.mjs` 执行并写出回执 `.release-verified.json`，文档由 `scripts/post-release-docs.mjs` 据此回执更新）——**回拉未做不得在任何权威面写「已发布」**（rc.16 教训：tag 已推、文档宣称已发布，registry 实无此版本，#50 勘误）。未经 founder 确认不得发布；未过闸不得宣称「已发布」。

- **CHANGELOG 机制（2026-08-30 owner 拍板补）**：`ts/scripts/build-changelog.ts` + `CHANGELOG.md` 是版本变更的机器权威面（Keep a Changelog 1.1.0 + Conventional Commits 解析）；`docs/release-notes.md` 是人写决策面（创始人/闸面），二者并存——CHANGELOG 由 commit log 自动衍生，release-notes 由人写「为什么」（ADR-19 类决策面）；`scripts/publish-npm.sh` 闸含 build-changelog + git 校验，发布成功且回拉通过后自动 `gh release create` 建 GitHub Release（notes 由 `scripts/release-notes.mjs` 拼自 CHANGELOG + release-notes 同段）。

## 巡检/测试的状态纪律

dsh 运行时状态目录（`ts/dsh-runtime/gotry-state/`）是创始人的真实产品数据
（动机画像/愿望池）。巡检或测试 prompt **不得写入共享状态**：
- 只做只读验证（读文件/doctor/无副作用工具调用）；
- 需要验证写路径（动机保存/愿望池入池）时，用隔离 `stateRoot` 跑插件
  （如 smoke 的做法），绝不用 `./gotry` 直跑写型测试 prompt；
- 历史教训：2026-08-26 巡检曾用真会话写入愿望池/改写动机画像，污染了
  创始人数据（愿望池 4 条均为测试来源）。
