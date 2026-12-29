#!/usr/bin/env bash
# 全栈回归入口(D4 评测集 v0 的 CI 形态):任何提交前必须全绿。
# 覆盖:TS 三套件(engine/journey/unified)+ 对话循环重放(mock)
# + 异步工单跨进程闭环 + 插件 smoke + hbcli + 进程护栏 + 双路径稳定性。
# v0.0.1-rc.2 起去 Python oracle——运行此脚本无需 Python 运行时。
# 真 LLM 巡检(replay-real)见 ADR-11 巡检层。
set -euo pipefail
cd "$(dirname "$0")/.."
set +eu; source ~/.nvm/nvm.sh 2>/dev/null || true; set -eu  # nvm.sh 遇 npmrc prefix 冲突在 set -e 下会 exit 整个脚本(日工作具反复回写 prefix);source 期间放宽 -e/-u

FAIL=0

echo "=== 0. 全量测试运行时前置(一次 dist 构建 + 本地 tsx 路径;packaged/runtime E2E must not reuse stale generated JS) ==="
TSX_BIN="$PWD/ts/node_modules/.bin/tsx"
if [ ! -x "$TSX_BIN" ]; then
  echo "FAIL: 本地 tsx 不存在: $TSX_BIN"
  FAIL=1
else
  # Some proof suites spawn tsx directly. Keep the repository-local runner
  # ahead of ambient/npm-managed PATH so those children use the same binary.
  export PATH="$(dirname "$TSX_BIN"):$PATH"
fi
(node scripts/run-all-tests-wiring-tests.mjs) || FAIL=1
(node scripts/check-docs-i18n.mjs) || FAIL=1  # 双语对存在性+结构对等(不一致视为 bug)
(node scripts/check-doc-readability.mjs) || FAIL=1  # 读者入口可读性预算+防追加式 issue/date 台账
(node scripts/check-doc-readability.mjs --self-test) || FAIL=1  # 内部正面/反面夹具栅栏与多语标题回归
(node scripts/context-trial.mjs --self-test) || FAIL=1  # 「合并不再逐次问」实测的分段与计数口径(docs/evaluation/context-trial.zh-CN.md);不联网,不读台账
(node scripts/build-dist.mjs) || FAIL=1
(node scripts/build-dist-compat-tests.mjs) || FAIL=1

echo
echo "=== 0b. 发布工具链(预检/回拉校验/发布后文档/Release notes/发布脚本编排/构建守卫/OIDC 发布工具与工作流结构;全离线:无网络、无浏览器、无真 npm) ==="
(node scripts/release-preflight-tests.mjs) || FAIL=1
(node scripts/verify-published-tests.mjs) || FAIL=1
(node scripts/post-release-docs-tests.mjs) || FAIL=1  # 含「真实文档形状仍可被识别」的漂移守卫:改 README/路线图措辞要同步改它
(node scripts/release-notes-tests.mjs) || FAIL=1
(node scripts/publish-npm-tests.mjs) || FAIL=1  # 在 sh 与 dash 下各跑一遍(脚本是 POSIX sh)
(node scripts/build-dist-guard-tests.mjs) || FAIL=1
(node scripts/release-oidc-tests.mjs) || FAIL=1
(node scripts/npm-publish-workflow-tests.mjs) || FAIL=1  # 零点击发布工作流的结构纪律(最小权限/钉死 action/无机密);变异用例证明检查不是空的

echo
echo "=== 1. TS engine(洱海金标准,8 断言) ==="
# Z3 WASM race 已根治(2026-08-29,z3-shared.ts 单一实例+会话级互斥):不再需要「重试一次」
# 止血;并发形态的回归闸见 §30 z3-race-tests。
(cd ts && npx tsx scripts/engine-tests.ts) || FAIL=1

echo
echo "=== 2. TS journey(五段链,5 断言) ==="
(cd ts && npx tsx scripts/journey-tests.ts) || FAIL=1

echo
echo "=== 3. TS unified(统一模型+时区+工作窗口,4 断言) ==="
(cd ts && npx tsx scripts/unified-tests.ts) || FAIL=1

echo
echo "=== 3b. Issue #341 ground-transfer bounded public-map seam + 2026-09-11 wider D-39 边界冻结(模式/位置词汇封闭/回退完备性含矛盾路线事实/静态↔动态切换契约/证据标注完整/缓存有界;全离线) ==="
(cd ts && GOTRY_SESSION_LIVE=0 npx tsx scripts/ground-transfer-tests.ts) || FAIL=1

echo
echo "=== 4. 对话循环重放(mock,ADR-8/9/10 行为级回归,带终态断言) ==="
(cd ts && npx tsx scripts/replay.ts | tail -3) || FAIL=1

echo
echo "=== 5. 异步深度规划:隔离 stateRoot 种工单 → 另一进程回收(跨进程闭环,不触真实产品状态) ==="
REPO_ROOT=$PWD
ASYNC_FIXTURE=$(mktemp -d)
mkdir -p "$ASYNC_FIXTURE/ts" "$ASYNC_FIXTURE/data"
ln -s "$REPO_ROOT/data/flights_2026.json" "$ASYNC_FIXTURE/data/flights_2026.json"
(cd "$ASYNC_FIXTURE/ts" && "$REPO_ROOT/ts/node_modules/.bin/tsx" "$REPO_ROOT/ts/scripts/replay-async.ts" --request-only > /dev/null) || FAIL=1
TICKET=$({ ls "$ASYNC_FIXTURE"/ts/gotry-state/async/*.json 2>/dev/null || true; } | while read -r f; do b="${f%.json}"; [ -f "$b.deliverable.md" ] || basename "$b"; done | sed -n '1p')  # sed 非 head:head -1 早关管道,pipefail 下未回收工单 ≥2 时 SIGPIPE 整脚本 141
if [ -z "$TICKET" ]; then echo "FAIL: 未种下待回收工单"; FAIL=1; else (cd ts && npx tsx scripts/async-collect.ts "$TICKET" "$ASYNC_FIXTURE/ts" > /dev/null) || FAIL=1; echo "工单 $TICKET 已在隔离 stateRoot 跨进程回收"; fi
rm -rf "$ASYNC_FIXTURE"

echo
echo "=== 6. 插件 smoke(注册/execute/红线断言) ==="
(cd ts && npx tsx scripts/smoke-session-gate-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/smoke.ts | tail -2) || FAIL=1

echo
echo "=== 6b. 产物视图能力与 Host 合同(客户端导出/运行时 block 卡片/路径护栏/版本更新,全离线) ==="
(cd ts && npx tsx scripts/artifact-client-contract-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/artifact-delivery-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/gotry-web-client-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/artifacts-capability-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/dsh-artifact-e2e.ts) || FAIL=1

echo
echo "=== 6c. 行程 HTML 渲染器与产物生成入口(#442/父 #438:纯渲染器有界契约/日期与枚举反例/计划面与证据面分离;注册工具 gotry_itinerary_render 从隔离事实注册表选 id→独占新建 HTML→落盘字节断言,未知/重复/超量 id 与畸形登记行拒绝、撞车不覆盖、符号链接与路径逃逸拒绝、非法输入零写入;全离线合成夹具) ==="
(cd ts && npx tsx scripts/itinerary-html-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/itinerary-artifact-tests.ts) || FAIL=1

echo "=== 6d. 行程 deck 渲染器与共享契约层(#564,研究决策 docs/research/karpo-deck-web-research.md #1:幻灯页确定性派生/纯 CSS scroll-snap 零脚本翻页;校验与证据卡单一事实源 itinerary-doc-shared,拒绝集与单页文档逐字一致的反漂移锁;纯度源检查双模块;逐字节确定性+共享字节上限;全离线合成夹具) ==="
(cd ts && npx tsx scripts/itinerary-deck-tests.ts) || FAIL=1

echo "=== 6e. 行程 deck 产物生成入口(#566,Phase B 切片 2:与 gotry_itinerary_render 对称的产品路径;共享 normalizeDocInput / 同一路径护栏 / gotry-deck- 命名前缀;注册工具 E2E——未知-重复-超量 id 拒绝/撞车不覆盖/符号链接与路径逃逸拒绝/进程 cwd 零新增/真实链路 list+read) ==="
(cd ts && npx tsx scripts/itinerary-deck-artifact-tests.ts) || FAIL=1

echo "=== 6f. 行程 deck 静态导出 bundle(#568 切片 3a + #569 切片 3b QR 真矩阵:在 host 给出的 target_dir 写三件 <basename>.html+<basename>.manifest.json+<basename>.qr.svg(qrcode 库渲染,target_url 或本地占位串);manifest 携带 sha256+bytes+facts 计数+source_tags+evidence_chain+target_url+share_intent.qr=generated;O_CREAT|O_EXCL bundle 三件任一存在即拒;拒绝符号链接跟随;进程 cwd 零新增) ==="
(cd ts && npx tsx scripts/itinerary-deck-export-tests.ts) || FAIL=1

echo "=== 6g. gotry demo 离线 deck 示例(#571,Phase A;UX 速效改后为 gotry demo 正式入口:免 LLM key/免 dsh 主机;子进程跑 scripts/gotry-try-demo.ts→stdout 落盘路径/字节/幻灯数;产物含 scroll-snap 与共享双面文案;全离线合成示例数据) ==="
(cd ts && npx tsx scripts/gotry-try-demo-tests.ts) || FAIL=1

echo "=== 6h. Share 契约层(#573,Phase C:adapters 4 个 stub + HMAC share token sign/verify + consent state machine + shareDeck 主流程;不接真实 SDK、不挂 dsh 工具面;7 类 ShareFailureReason 全部真实触发;全离线合成) ==="
(cd ts && npx tsx scripts/share-tests.ts) || FAIL=1

echo "=== 6i. Recall 触发契约层(#577,Phase D:tick source(InMemory + Periodic 默认关)+ evaluator 5 类 RecallReason 闭集 + why-now card(source tag 必现)+ wish-pool 只读编排 + RecallTickScheduler 端到端;产品代码零 setInterval 激活(测试启停有界 interval 验证契约);不推送、不 mutation wish-pool;全离线合成) ==="
(cd ts && npx tsx scripts/recall-tests.ts) || FAIL=1

echo "=== 6j. Session-link 契约层(#580,Phase E:HMAC 签名 token(schema 闭集未知键拒绝/plan_it⇔wish_id 成对/session_ref 路径护栏/action 词位无写动词)+ format/parse 互逆(query/hash 拒绝)+ plan-it 行动卡(wish_id 与 payload 同源);无 scheme handler 注册(消费端 M4 激活);不碰写路径 WriteGate 保持 sealed;全离线合成) ==="
(cd ts && npx tsx scripts/session-link-tests.ts) || FAIL=1

echo "=== 6k. gotry demo 正式入口(UX 速效改:bin/gotry-inner.js demo 子命令,隔离 fixture 无 dsh/无 key/无 .git;包形态 dist 优先、源码形态 TS 源 strip-types 与 tsx loader 回退、缺脚本人话指引 exit 1、help 列出 demo、零 HOME/状态写入) ==="
(cd ts && npx tsx scripts/gotry-demo-cli-tests.ts) || FAIL=1

echo
echo "=== 7. hbcli 能力层(hotelbyte-cli 调用 + 降级封装 + ENOENT 人话化 + 候选路径,7 断言) ==="
(cd ts && npx tsx scripts/hbcli-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/hotel-result-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/spawn-bounded-abort-tests.ts) || FAIL=1

echo
echo "=== 7b. flyai 能力层(离线假 CLI,4 断言:Sentinel 非业务形状→error/空 itemList→miss/命中→hit/exit≠0→error;issue #24) ==="
(cd ts && npx tsx scripts/flyai-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/flyai-setup-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/gotry-web-api-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/hbcli-web-setup-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/flyai-setup-tool-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/flyai-tool-registration-contract-tests.ts) || FAIL=1

echo
echo "=== 7c. 外部依赖自举(check-only 探测/跳过开关/postinstall 非致命;真安装属发布前干净安装实测) ==="
(cd ts && npx tsx scripts/bootstrap-tests.ts) || FAIL=1

echo
echo "=== 7d. hbcli 全流程端到端(仅 GOTRY_HBCLI_LIVE=1 显式启用真实 UAT;默认零 binary/网络/凭证探测) ==="
(cd ts && GOTRY_SESSION_LIVE="${GOTRY_SESSION_LIVE:-0}" GOTRY_HBCLI_LIVE="${GOTRY_HBCLI_LIVE:-0}" GOTRY_HOTELBYTE_SKILLS_LIVE="${GOTRY_HOTELBYTE_SKILLS_LIVE:-0}" npx tsx scripts/hbcli-e2e-tests.ts) || FAIL=1

echo "=== 7f. hbcli live opt-in 隔离证明(可发现 fixture + blocked network:默认 binary=0/network=0/credential=0) ==="
(cd ts && GOTRY_SESSION_LIVE=0 GOTRY_HBCLI_LIVE=0 GOTRY_HOTELBYTE_SKILLS_LIVE=0 npx tsx scripts/hbcli-live-optin-tests.ts) || FAIL=1

echo
echo "=== 7g. hbcli 升级(官方 0.0.4 基线、旧版升级与安装后复检；可选 HBCLI_RELEASE_BINARY 校验实际发布文件，隔离凭证、零供应商请求) ==="
(cd ts && npx tsx scripts/hbcli-upgrade-tests.ts) || FAIL=1

echo
echo "=== 7e. hbcli historical release-contract(staicli@0.0.3 actual tarball bytes + packaged help/parser; test-only, no supplier request) ==="
if [ -n "${STAICLI_TARBALL:-}" ]; then
  (cd ts && GOTRY_SESSION_LIVE=0 GOTRY_HBCLI_LIVE=0 GOTRY_HOTELBYTE_SKILLS_LIVE=0 npx tsx scripts/hbcli-release-contract-tests.ts "$STAICLI_TARBALL") || FAIL=1
else
  echo "SKIP: STAICLI_TARBALL not set; targeted artifact proof requires a local staicli-0.0.3.tgz path"
fi

echo
echo "=== 8. 进程护栏(D-NEW,incident-log + uncaughtException 写盘 + guardToolExecute 异常隔离,3 断言) ==="
(cd ts && npx tsx scripts/incident-tests.ts) || FAIL=1

echo
echo "=== 9. 天气能力层(Open-Meteo 免费无 key,6 断言:地理/预报/气候/降级/WMO/地名别名阶梯;issue #24) ==="
(cd ts && npx tsx scripts/weather-tests.ts) || FAIL=1

echo
echo "=== 10. 航班实时观测(OpenSky 免费匿名,3 断言:observed 三值/降级/超时) ==="
(cd ts && npx tsx scripts/opensky-tests.ts) || FAIL=1

echo
echo "=== 11. Anything 能力层(hbcli search anything 5 断言:hit/miss/error/timeout/empty) ==="
(cd ts && npx tsx scripts/anything-tests.ts) || FAIL=1

echo
echo "=== 12. probePoi 单测(datasources 编排层,6 类覆盖) ==="
(cd ts && npx tsx scripts/probe-poi-tests.ts) || FAIL=1

echo
echo "=== 13. agent-reach web 读取(readUrl 薄壳,3 断言:非法/超时/live 降级容忍) ==="
(cd ts && npx tsx scripts/agent-reach-tests.ts) || FAIL=1

echo
echo "=== 14. agent-reach 深度(yt-dlp/gh 可选工具,4 断言:三值/not-installed/证据链/超时) ==="
(cd ts && npx tsx scripts/agent-reach-deep-tests.ts) || FAIL=1

echo
echo "=== 15. agent-reach wrapper(反射桥 + 真 doctor,7 断言) ==="
(cd ts && npx tsx scripts/agent-reach-wrapper-tests.ts) || FAIL=1

echo
echo "=== 15b. agent-reach 确定性失败面(fake python 注入,14 段:缺可执行/缺包/超时/坏 JSON/stderr 与凭证不漏/形状错型不抛错/readUrl 产品边界 + 透传回归锁) ==="
(cd ts && npx tsx scripts/agent-reach-error-tests.ts) || FAIL=1

echo
echo "=== 15c. doctor 可选依赖体检(注入式三态分级/LLM key 让渡/报告渲染/gotry_doctor 工具面落盘,6 段) ==="
(cd ts && npx tsx scripts/doctor-tests.ts) || FAIL=1

echo
echo "=== 16. 双路径稳定性(纯 TS,unified vs unified 同 spec) ==="
(cd ts && npx tsx scripts/diff-test.ts | tail -1) || FAIL=1

echo
echo "=== 17. hotelbyte-skills 契约对齐(本地描述离线校验;远端读取仅 GOTRY_HOTELBYTE_SKILLS_LIVE=1) ==="
(cd ts && GOTRY_SESSION_LIVE="${GOTRY_SESSION_LIVE:-0}" GOTRY_HBCLI_LIVE="${GOTRY_HBCLI_LIVE:-0}" GOTRY_HOTELBYTE_SKILLS_LIVE="${GOTRY_HOTELBYTE_SKILLS_LIVE:-0}" npx tsx scripts/skills-contract-tests.ts) || FAIL=1

echo
echo "=== 18. T1 记忆合并守门(M4,纯函数:追加不删史/P0 权重校验/幂等) ==="
(cd ts && npx tsx scripts/memory-capture-tests.ts) || FAIL=1

echo
echo "=== 18b. Issue #338 持久默认出发地 E2E(fresh stateRoot/真实 system-prompt 读回+exact evidence 绑定/显式优先/幂等/跨租户/显式清除/重建/不压算术;隔离临时 stateRoot 全离线) ==="
(cd ts && GOTRY_SESSION_LIVE=0 npx tsx scripts/issue-338-home-city-e2e.ts) || FAIL=1

echo
echo "=== 19. 时间感评测(时间锚点卡 + 槽位过期校验 + 评分器 + mock 回放管道,确定性;真模型巡检走 --real) ==="
(cd ts && npx tsx scripts/time-eval-tests.ts) || FAIL=1

echo
echo "=== 20. 旅行时间线(memory-design P1 守门面:必填/幂等/重叠冲突/交叉一致) ==="
(cd ts && npx tsx scripts/travel-timeline-tests.ts) || FAIL=1

echo
echo "=== 21. 同行人档案(memory-design P2 守门面:负面清单/合并/幂等) ==="
(cd ts && npx tsx scripts/companion-tests.ts) || FAIL=1

echo
echo "=== 22. 记忆效用指标投影(M4 北极星过程面,只读,空态优雅) ==="
(cd ts && npx tsx scripts/memory-metrics.ts) || FAIL=1

echo
echo "=== 23. 时间窗衰减(memory-design P3:分级窗口/单调/地板/上界/动机零衰减) ==="
(cd ts && npx tsx scripts/memory-decay-tests.ts) || FAIL=1

echo
echo "=== 23b. 发布前离线预验证(pack→解 tarball→依赖声明完整→入口文件→import 面静态检查;rc.9 教训的永久闸;原误标 25 与会话面重号,当日修正) ==="
(cd ts && npx tsx scripts/publish-preverify.ts) || FAIL=1
(cd ts && npx tsx scripts/dsh-runtime-closure-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/dsh-target-closure-proof.ts) || FAIL=1

echo
echo "=== 23a. Issue #289 DSH model-request retry contracts + native loopback request proof ==="
(cd ts && npx tsx scripts/issue-289-model-retry-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/issue-289-model-retry-real-tests.ts) || FAIL=1

echo
echo "=== 23c. Session V3 确定性迁移证明(#268:隔离临时目录文件字节——V2 编解码器编码→JSONL 写盘→catalog 读盘分类 migration-required→V3 恢复→独立 V3 继任者写盘→validation:current 完全解码→迁移后源文件字节比较不变) ==="
(cd ts && npx tsx scripts/dsh-session-v3-migration-proof.ts) || FAIL=1

echo
echo "=== 23d. dsh-subprocess-local 确定性证明(#268:仅公共 API 挂载 Cordis/provider+真实活跃父进程 spawn 非分离子进程+收集 stdout 观察 CHILD_PID+公共 terminate/waitForExit+进程组信号终止整组→子进程 PID 消失+真实 spawnTerminal 每平台输出 'pty-line' 与 exitCode=0;Darwin 预构建下额外断言 node-pty spawn-helper 0755 模式;非 Darwin 平台 helper 不适用,仅报告 platform-pty 事实而不伪造 stat 不存在的 helper;平台中立,不调用私有方法,不传整个环境变量) ==="
(cd ts && npx tsx scripts/dsh-subprocess-local-proof.ts) || FAIL=1
echo "=== 23f. issue #271 dsh child liveness(真实安装 dsh 五个既有 seam + 实际 bin/gotry-inner.js package-shaped inherited-pipe/nonzero/zero/TERM-resistant + benchmark stdout success 与 inherited-pipe/TERM-resistant proof;Node24 外部有界/fresh root/child group descendants/marker/stderr/产品 incident evidence) ==="
(cd ts && npx tsx scripts/issue-271-liveness-tests.ts) || FAIL=1

echo
echo "=== 23e. dsh-http-proxy 本地 SSE + 中毒代理反例(#268:真实 fetch 回环 SSE=200+中毒命中=0+proxyRouteFor 回环直接/非回环代理+proxyEnvironmentForChild NODE_USE_ENV_PROXY/NO_PROXY+finally await disposer+await 两服务器关闭+全局路由恢复直接) ==="
(cd ts && npx tsx scripts/dsh-http-proxy-sse-proof.ts) || FAIL=1

echo
echo "=== 23f. Issue #194 continuable subagent durable id 与 jobs id 边界(真实 dsh ToolRuntime 调用链+可恢复 pre-execute guard+direct-child ownership) ==="
(cd ts && npx tsx scripts/issue-194-job-id-guard-tests.ts) || FAIL=1

echo
echo "=== 24. 「下一次出发」回访骨架(nudge-digest:匹配/file 通道/可关闭/无命中不硬推/lark 缺 key 降级) ==="
NUDGE_FIXTURE=$(mktemp -d)
mkdir -p "$NUDGE_FIXTURE/gotry-state"
cat > "$NUDGE_FIXTURE/gotry-state/wish-pool.json" <<'EOF'
[{"wish_id":"wA","name":"普吉","conditions":{"days":5,"budget_cny":7000,"best_months":[11,12]},"added_at":"2026-08-01T00:00:00Z"},
 {"wish_id":"wB","name":"千岛湖","conditions":{"days":2,"budget_cny":1000,"best_months":[4,5]},"added_at":"2026-08-02T00:00:00Z"},
 {"wish_id":"wC","name":"洱海(休眠)","muted":true,"conditions":{"days":5,"budget_cny":4950,"best_months":[11]},"added_at":"2026-08-03T00:00:00Z"}]
EOF
(cd ts && GOTRY_NUDGE_CHANNEL=file GOTRY_NUDGE_FILE="$NUDGE_FIXTURE/digest.md" npx tsx scripts/nudge-digest.ts --state-root "$NUDGE_FIXTURE" --days 6 --budget 8000 --month 11 >/dev/null) || FAIL=1
grep -q "普吉" "$NUDGE_FIXTURE/digest.md" || { echo "FAIL: file 摘要应含命中的普吉"; FAIL=1; }
grep -q "洱海" "$NUDGE_FIXTURE/digest.md" && { echo "FAIL: muted 洱海不得召回"; FAIL=1; }
NUDGE_DISABLED_OUTPUT=$(cd ts && GOTRY_NUDGE_ENABLED=false npx tsx scripts/nudge-digest.ts --state-root "$NUDGE_FIXTURE") || FAIL=1
grep -q "回访已关闭" <<<"$NUDGE_DISABLED_OUTPUT" || FAIL=1
NUDGE_NO_MATCH_OUTPUT=$(cd ts && npx tsx scripts/nudge-digest.ts --state-root "$NUDGE_FIXTURE" --days 1 --month 7) || FAIL=1
grep -q "不硬推" <<<"$NUDGE_NO_MATCH_OUTPUT" || FAIL=1
NUDGE_LARK_OUTPUT=$(cd ts && GOTRY_NUDGE_CHANNEL=lark npx tsx scripts/nudge-digest.ts --state-root "$NUDGE_FIXTURE" --days 6 --month 11) || FAIL=1
grep -q "降级" <<<"$NUDGE_LARK_OUTPUT" || FAIL=1
rm -rf "$NUDGE_FIXTURE"
echo "NUDGE SKELETON TESTS OK(0..1 匹配/muted 排除/可关闭/lark 缺 key 降级)"

echo
echo "=== 25. 会话数据面 P1-P2(ReadGuard/携程解析/节律闸 + #21 字段 fixture scorer/双源合同/waiting-attach no-spend + live FlyAI/会话;GOTRY_SESSION_LIVE=0 关闭全部 live 端点) ==="
(cd ts && npx tsx scripts/session-benchmark.ts) || FAIL=1
(cd ts && npx tsx scripts/ctrip-city-tests.ts) || FAIL=1
(cd ts && GOTRY_SESSION_LIVE="${GOTRY_SESSION_LIVE:-0}" npx tsx scripts/session-tests.ts) || FAIL=1

echo
echo "=== 25b. #279 机票 malformed 隔离扩展 fixture(纯离线,no-spend) ==="
(cd ts && GOTRY_SESSION_LIVE="${GOTRY_SESSION_LIVE:-0}" npx tsx scripts/flight-malformed-tests.ts) || FAIL=1

echo
echo "=== 26. action-cache 自愈层(会话数据面 P2:变量化key/指纹被动失效/miss回写/TTL/LRU/损坏容错,纯函数) ==="
(cd ts && npx tsx scripts/action-cache-tests.ts) || FAIL=1

echo
echo "=== 27. 会话面 P2-2 抽取层(a11y兜底抽取/提交件剔除/美团适配器骨架/金标准20 schema,纯函数) ==="
(cd ts && npx tsx scripts/session-extract-tests.ts) || FAIL=1

echo
echo "=== 28. 事务化状态账本(ADR-15:事务原子性/红线进事务/幂等物理化/fold 重建/rewind/one-shot 迁移/工单 exactly-once + 4/4/非4/4 机器终态/pending_writes saga) ==="
(cd ts && npx tsx scripts/ledger-tests.ts | tail -1) || FAIL=1

echo
echo "=== 29. 账本 CLI e2e(migrate 快照/stats/log/export 视图单向/forget 物理硬删带审计/pw-* saga 面) ==="
(cd ts && npx tsx scripts/state-cli-tests.ts | tail -1) || FAIL=1

echo
echo "=== 29b. 账本 tenant 修复计划(#254:只读 inventory/dry-run before-after/无证据零搬移/跨租户同 idem_key 同 wish_id 拒绝/重复 dry-run 幂等/正本零写) ==="
(cd ts && npx tsx scripts/ledger-repair-plan-tests.ts | tail -1) || FAIL=1

echo
echo "=== 29c. 账本 tenant 修复 apply(#254:授权门零写/CAS搬移/目标tenant可见不串读/幂等/注入失败回滚/backup rollback/隔离stateRoot) ==="
(cd ts && npx tsx scripts/ledger-repair-apply-tests.ts | tail -1) || FAIL=1

echo
echo "=== 30. Z3 WASM race 回归(engine/journey/unified 三形态同轮并发压测;修复验证面,run-all §1 止血移除的闸) ==="
(cd ts && npx tsx scripts/z3-race-tests.ts) || FAIL=1

echo
echo "=== 30b. Z3 生命周期局部守门(#227:冷初始化单 Context/低层 cleanup 队列/actual-native barrier/活对象保留/排队合同) ==="
(cd ts && npx tsx scripts/z3-lifecycle-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/z3-lifecycle-fault-tests.ts) || FAIL=1

echo
echo "=== 30c. Z3 race 独立进程重复(#227:多进程重复保存原始 stdout/stderr) ==="
(cd ts && npx tsx scripts/z3-race-repeat-tests.ts) || FAIL=1

echo
echo "=== 30d. 酒店日期输入闸(#283:founder 截图实证 gotry_hotel_search 空/缺/单侧/无法解析/倒序/同日日期仍发起 hbcli 按当前窗口价返回;闸失败 → input_required 不调 hbcli 不写 bridge-latency;通过 → 真实 apply→execute→临时 fixture hbcli 收到精确 argv;隔离 stateRoot + 临时 fixture hbcli,finally 中清理,无 HotelByte/凭证/共享用户数据写入;闸终消费层严格校验拦截 +N 算术溢出(NaN-NaN-NaN)与 JS 自动进位跨千年(10000-01-01)归 unresolved,不调 hbcli;断言数见脚本尾部自报) ==="
(cd ts && npx tsx scripts/hotel-date-gate-tests.ts) || FAIL=1

echo
echo "=== 31. 实时票价 overlay(flyai 实时桥 + 静态降级三值语义;纯离线注入,hit 覆写/error 降级/日期词表闸/求解集成) ==="
(cd ts && npx tsx scripts/realtime-pricing-tests.ts | tail -1) || FAIL=1

echo
echo "=== 32. i18n 目录(en 零缺键/默认 zh 金标准逐字节/en 切换数据不动/插值回退) ==="
(cd ts && npx tsx scripts/i18n-tests.ts | tail -1) || FAIL=1

echo
echo "=== 33. M3 cohort 指标合同(冻结阈值/脱敏 schema/真实与 fixture 分流) ==="
M3_FIXTURE_OUTPUT=$(cd ts && npx tsx scripts/product-metrics.ts --fixture data/product-metrics-fixture.json --format json) || FAIL=1
M3_FIXTURE_OUTPUT="$M3_FIXTURE_OUTPUT" node --input-type=module <<'NODE' || FAIL=1
import assert from 'node:assert/strict'
const summary = JSON.parse(process.env.M3_FIXTURE_OUTPUT ?? '{}')
assert.equal(summary.schema_version, 'gotry_m3_product_metrics_summary_v1')
assert.equal(summary.sample.participants, 5)
assert.equal(summary.sample.pass, false)
assert.deepEqual(summary.finalization, { numerator: 2, denominator: 5, rate: 0.4, pass: true })
assert.deepEqual(summary.nps, { promoters: 3, passives: 1, detractors: 1, denominator: 5, score: 40, pass: true })
assert.deepEqual(summary.poi_hallucination, { invalid_claims: 1, locked_claims: 200, rate: 0.005, pass: true })
assert.equal(summary.nightly.replayable_real_llm_runs, 1)
assert.equal(summary.nightly.cost_usd, 1.25)
assert.equal(summary.business_pass, false)
assert.match(summary.business_pass_reason, /synthetic_fixture/)
NODE
M3_TEST_ROOT=$(mktemp -d)
node --input-type=module - "$PWD/ts/data/product-metrics-fixture.json" "$M3_TEST_ROOT" <<'NODE' || FAIL=1
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const source = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const root = process.argv[3]
const positive = structuredClone(source)
positive.manifest.evidence_kind = 'real_seed_cohort'
positive.manifest.cohort_id = 'm3-real-contract-fixture'
positive.cohort = Array.from({ length: 50 }, (_, index) => ({
  ...structuredClone(source.cohort[index % 5]),
  participant_key: `hmac-sha256:${(index + 1).toString(16).padStart(64, '0')}`,
  plan_key: `hmac-sha256:${(index + 101).toString(16).padStart(64, '0')}`,
}))
writeFileSync(join(root, 'positive.json'), JSON.stringify(positive))
const pii = structuredClone(source)
pii.cohort[0].raw_email = 'must-not-enter-evidence@example.com'
writeFileSync(join(root, 'pii.json'), JSON.stringify(pii))
const relaxed = structuredClone(source)
relaxed.manifest.metrics.sample_size.minimum = 1
writeFileSync(join(root, 'relaxed.json'), JSON.stringify(relaxed))
const staleNightly = structuredClone(positive)
staleNightly.nightly_runs[0].executed_at = '2025-08-20T00:00:00Z'
writeFileSync(join(root, 'stale-nightly.json'), JSON.stringify(staleNightly))
NODE
M3_REAL_OUTPUT=$(cd ts && npx tsx scripts/product-metrics.ts --fixture "$M3_TEST_ROOT/positive.json" --format json) || FAIL=1
M3_REAL_OUTPUT="$M3_REAL_OUTPUT" node --input-type=module <<'NODE' || FAIL=1
import assert from 'node:assert/strict'
const summary = JSON.parse(process.env.M3_REAL_OUTPUT ?? '{}')
assert.equal(summary.evidence_kind, 'real_seed_cohort')
assert.deepEqual(summary.sample, { participants: 50, minimum: 50, maximum: 200, pass: true })
assert.equal(summary.finalization.rate, 0.4)
assert.equal(summary.nps.score, 40)
assert.equal(summary.poi_hallucination.rate, 0.005)
assert.equal(summary.business_pass, true)
NODE
if (cd ts && npx tsx scripts/product-metrics.ts --fixture "$M3_TEST_ROOT/pii.json" --format json >/dev/null 2>&1); then
  echo "FAIL: M3 evidence schema must reject undeclared/raw PII fields"
  FAIL=1
fi
if (cd ts && npx tsx scripts/product-metrics.ts --fixture "$M3_TEST_ROOT/relaxed.json" --format json >/dev/null 2>&1); then
  echo "FAIL: M3 acceptance thresholds must not be weakened by evidence input"
  FAIL=1
fi
M3_STALE_OUTPUT=$(cd ts && npx tsx scripts/product-metrics.ts --fixture "$M3_TEST_ROOT/stale-nightly.json" --format json) || FAIL=1
M3_STALE_OUTPUT="$M3_STALE_OUTPUT" node --input-type=module <<'NODE' || FAIL=1
import assert from 'node:assert/strict'
const summary = JSON.parse(process.env.M3_STALE_OUTPUT ?? '{}')
assert.equal(summary.nightly.replayable_real_llm_runs, 0)
assert.equal(summary.nightly.pass, false)
assert.equal(summary.business_pass, false)
NODE
rm -rf "$M3_TEST_ROOT"
echo "M3 PRODUCT METRICS TESTS OK(fixture fail-closed/50 人正向合同/PII 拒绝/阈值防篡改/nightly 窗口闸)"

echo
echo "=== 34. M4 memory value paired-cohort 合同(fixture:strict schema/source-review/active planning/reflux/溯源/P4 闸) ==="
(cd ts && npx tsx scripts/memory-value-tests.ts) || FAIL=1

echo "=== 35. M3 nightly evidence 生产器合同(封存价表保守换算/未知模型与usage缺失 fail-closed/run_key 确定性/无凭证 waiting 零写入/dry-run mock 全链零落盘;真跑花钱不进 CI) ==="
(cd ts && npx tsx scripts/nightly-evidence-tests.ts) || FAIL=1
NIGHTLY_DRY=$(cd ts && npx tsx scripts/nightly-evidence.ts --dry-run --format json) || FAIL=1
echo "$NIGHTLY_DRY" | grep -q '"state":"dry_run"' || { echo "FAIL: nightly dry-run must exercise the pipeline against mock"; FAIL=1; }
if [ -z "${LLM_API_KEY:-}" ] && [ -z "${DEEPSEEK_API_KEY:-}" ]; then
  NIGHTLY_WAIT=$(cd ts && npx tsx scripts/nightly-evidence.ts --no-env-file --format json) || FAIL=1
  echo "$NIGHTLY_WAIT" | grep -q '"state":"waiting_external_evidence"' || { echo "FAIL: missing credential must report waiting_external_evidence"; FAIL=1; }
  echo "nightly CLI: dry-run 演练 + 无凭证等待态已验证(执行环境无真实凭证)"
else
  echo "SKIP: 执行环境存在真实 LLM 凭证,CLI 等待态跳过(真凭证不进 CI,fail-closed)"
fi

echo
echo "=== 36. 预订 saga 状态机(booking_saga_fsm.v1,issue #17 采纳:字母表/边表封闭性 + 主路径/吸收态 + 审计链校验 + 与账本 saga 基座物理对账/多租户,纯函数) ==="
(cd ts && npx tsx scripts/booking-saga-tests.ts | tail -1) || FAIL=1

echo
echo "=== 37. 效应解译器(effect_interpreter.v1,issue #16 采纳:注册表封闭性/指数退避链/断路三态+熔断后零执行/Sentinel 不重试/mock 夹具回放/SESSION 永不重试不熔断/真实 handler 静态包降级,纯离线) ==="
(cd ts && npx tsx scripts/effect-tests.ts) || FAIL=1

echo
echo "=== 38. 会话扩展桥(#21 传输层方案 C:manifest 合同与 key→固定 ID 派生/Node↔扩展常量防漂移/origin 白名单/长轮询取活幂等/心跳判定/提交-回包闭环/needs-extension no-spend/waiting_extension 双源合同;全离线,唯一慢例~6s 为 no-spend 语义本身) ==="
(cd ts && npx tsx scripts/extension-tests.ts) || FAIL=1

echo
echo "=== 39. 可下单事实模型+产物事实闸(issue #46:gotry_bookable_fact.v1 hit/miss 落账/负事实 fail-closed/航司→机场映射 FD=DMK·VZ=BKK/联程仅 protected_connection/时刻矛盾/夜数·O&D·预算不变式/issues #301/#302 finite hotel/policy read-side claim coverage/locked golden 2027 E2E;rc.33 证据日期绑定:标 ✅/实证、带锚点或写明票价的航班行必须引用同一出发日的事实(QR1019 12/1·EK329 12/17 两例),真实 apply() 的 write/present 前置闸含截止模式与 md/html 两种产物,纯离线) ==="
(cd ts && npx tsx scripts/fact-gate-tests.ts | tail -1) || FAIL=1
(cd ts && npx tsx scripts/evidence-date-binding-tests.ts | tail -1) || FAIL=1

echo
echo "=== 41. LLM 价格漂移监测(issue #49 长效机制:offline baseline 比对/fetch 首次写 fixture/up·down·new·removed 四向/坏 baseline SKIP/PR 段落含纪律注脚;零网络,纯离线合同) ==="
(cd ts && npx tsx scripts/price-drift-tests.ts | tail -1) || FAIL=1

echo
echo "=== 42. CHANGELOG 生成器(2026-08-30 owner 拍板补 changelog 机制:Conventional Commits → Keep a Changelog 1.1.0/类型映射/节结构/PR&sha 后缀/prepend 不覆盖历史/空列表/breaking change marker;纯函数) ==="
(cd ts && npx tsx scripts/changelog-tests.ts | tail -1) || FAIL=1

echo
echo "=== 43. 扩展分发通道(ADR-21 分发 A:GitHub Releases 下载链——稳定资产名/URL 合同 + package-extension.mjs 防漂移 / dist-manifest fail-closed / 版本比较 / 回环 e2e installed·up-to-date·check-only·坏SHA·无网·key漂移 / CLI 单行 JSON 契约;全离线) ==="
(cd ts && npx tsx scripts/extension-distribution-tests.ts | tail -1) || FAIL=1

echo
echo "=== 44. sf-live static golden(issue #67:CLI vendor 闭集/OpenFlights 固定修订 provenance/8 条路由覆盖/手工时刻价格带/失败明示回退/跨 provider 软评分;全离线) ==="
(cd ts && npx tsx scripts/static-golden-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/sf-soft-score-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/sf-manifest-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/sf-live-cli-tests.ts) || FAIL=1

echo
echo "=== 44b. sf-summary offline evidence selection(issue #335/#272:canonical filename batch/chronology/source provenance/missing-corrupt fail-closed/legacy unknown;temporary evidence roots only) ==="
(cd ts && GOTRY_SESSION_LIVE=0 GOTRY_HBCLI_LIVE=0 GOTRY_HOTELBYTE_SKILLS_LIVE=0 npx tsx scripts/sf-summary-tests.ts) || FAIL=1

echo
echo "=== 44c. sf-live evidence isolation + challenge stop(issue #503/#411/RFC §3.5:首个 challenged/guard 即截断批次/challenged 语义不被改写/部分批次+attempted·not_attempted 清单/普通八条批次保留/请求计数断言;真实 CLI runner+确定性 session 模块 overlay,临时根零网络) ==="
(cd ts && GOTRY_SESSION_LIVE=0 GOTRY_HBCLI_LIVE=0 npx tsx scripts/sf-live-challenge-stop-tests.ts) || FAIL=1

echo "=== 44d. Dida live runner stop (#502/#504:真实 runner 入口 + 合成浏览器/session overlay；challenge/cooldown/login/extension/error/hit/throw 单次调用、assist cleanup、strict live gate；零供应商网络) ==="
(cd ts && npx tsx scripts/dida-runner-stop-tests.ts) || FAIL=1

package_e2e_bin="${GOTRY_BRIDGE_E2E_BIN:-${GOTRY_BUDGET_E2E_BIN:-}}"
package_e2e_dir=""
package_e2e_install_dir=""
cleanup_packaged_e2e_runtime() {
  if [ -n "$package_e2e_dir" ] && [ -n "$package_e2e_install_dir" ]; then
    rm -rf -- "$package_e2e_dir" "$package_e2e_install_dir"
  elif [ -n "$package_e2e_dir" ]; then
    rm -rf -- "$package_e2e_dir"
  fi
}
trap cleanup_packaged_e2e_runtime EXIT
if [ -n "${GOTRY_BRIDGE_E2E_BIN:-}" ] && [ -n "${GOTRY_BUDGET_E2E_BIN:-}" ] \
  && [ "$GOTRY_BRIDGE_E2E_BIN" != "$GOTRY_BUDGET_E2E_BIN" ]; then
  echo "FAIL: packaged E2E bins disagree"
  FAIL=1
fi
if [ -z "$package_e2e_bin" ]; then
  package_e2e_dir=$(mktemp -d)
  package_e2e_install_dir=$(mktemp -d)
  if npm pack --silent --pack-destination "$package_e2e_dir" >/dev/null; then
    package_e2e_tarballs=("$package_e2e_dir"/*.tgz)
    if [ "${#package_e2e_tarballs[@]}" -eq 1 ] \
      && [ -f "${package_e2e_tarballs[0]}" ] \
      && (cd "$package_e2e_install_dir" && npm init --yes >/dev/null) \
      && { npx --yes --package=pnpm@11.5.0 pnpm --dir "$package_e2e_install_dir" add --ignore-scripts "${package_e2e_tarballs[0]}" >/dev/null \
           || { echo "packaged E2E pnpm add retrying once after transient registry failure"; npx --yes --package=pnpm@11.5.0 pnpm --dir "$package_e2e_install_dir" add --ignore-scripts "${package_e2e_tarballs[0]}" >/dev/null; }; } \
      && npx tsx ts/scripts/pnpm-dsh-closure-proof.ts "$package_e2e_install_dir" \
      && [ -x "$package_e2e_install_dir/node_modules/.bin/gotry" ]; then
      package_e2e_bin="$package_e2e_install_dir/node_modules/.bin/gotry"
    else
      echo "FAIL: packaged E2E runtime preparation failed"
      FAIL=1
    fi
  else
    echo "FAIL: package creation failed"
    FAIL=1
  fi
fi

echo
echo "=== 45. Agent turn boundary(路由 quick/sync/deep→wall-clock 双出口 converge/handoff;handoff 落 gotry_turn_handoff.v1 工单;确定性路由表测 + Cordis integration + dsh headless E2E) ==="
(cd ts && npx tsx scripts/turn-policy-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/agent-planning-turn-deadline-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/turn-handoff-collect-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/turn-handoff-job-tests.ts) || FAIL=1
if [ -n "$package_e2e_bin" ] && [ -x "$package_e2e_bin" ]; then
  (cd ts && GOTRY_DEADLINE_E2E_BIN="$package_e2e_bin" npx tsx scripts/agent-planning-turn-deadline-e2e.ts) || FAIL=1
else
  echo "FAIL: turn-deadline packaged runtime unavailable"
  FAIL=1
fi

echo
echo "=== 46. Evaluation Phase 0 foundation(four v0 contracts/seven-source registry/diagnostic fixtures/test-only aggregate admission;no adapter,runner,Python,uplift claim) ==="
(cd ts && npx tsx scripts/evaluation-contract-tests.ts) || FAIL=1

echo
echo "=== 47. Evaluation cadence policy(PR/nightly/weekly/milestone admission/pass^k/budgets/calibration/stop signals;no scheduler,runner,spend,score,Agent round) ==="
(cd ts && npx tsx scripts/evaluation-cadence-tests.ts) || FAIL=1

echo
echo "=== 48. Benchmark environment bridge(default-off/allowlist/failure/env isolation/model-driven installed runtime;focused contract + packaged CLI E2E) ==="
(cd ts && npx tsx scripts/benchmark-environment-bridge-tests.ts) || FAIL=1
if [ -n "$package_e2e_bin" ] && [ -x "$package_e2e_bin" ]; then
  (cd ts && GOTRY_BRIDGE_E2E_BIN="$package_e2e_bin" npx tsx scripts/benchmark-environment-bridge-e2e.ts) || FAIL=1
else
  echo "FAIL: benchmark packaged runtime unavailable"
  FAIL=1
fi
echo
echo "=== 48b. 证据日期绑定闸·安装包真实运行(rc.33 行程实测:干净安装的二进制经 dsh headless + loopback relay 依次 write R1(两条红眼航班标 ✅ 写在从未查询的日期)被 EVIDENCE_DATE_BINDING 拒且不落盘、write R2 落盘、拖过硬阈后研究工具被截止闸拒、present shell 写出的 R1 仍被拒、present R2 交付成功;事实注册表种在隔离 cwd,不碰真实 gotry-state) ==="
if [ -n "$package_e2e_bin" ] && [ -x "$package_e2e_bin" ]; then
  (cd ts && GOTRY_EVIDENCE_E2E_BIN="$package_e2e_bin" npx tsx scripts/evidence-date-guard-e2e.ts) || FAIL=1
else
  echo "FAIL: evidence date guard packaged runtime unavailable"
  FAIL=1
fi
echo
echo "=== 49. Booking Copilot embedded contract(canonical schema/npm subpath/closed read registry/task-scoped ledger/real dsh core/BFF-only SSE/production bin;local model fixture) ==="
(node scripts/build-dist.mjs) || FAIL=1
("$TSX_BIN" scripts/booking-surface-package-proof.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-surface-contract-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-gap-code-contract-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-intent-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-runtime-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-availability-policy-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-availability-ledger-binding-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-receipt-ledger-concurrency-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-operation-ledger-concurrency-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-event-sequence-concurrency-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-server-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-dsh-plugin-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-dsh-planner-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-gateway-chat-adapter-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/managed-dsh-run-port-proof.ts) || FAIL=1
(cd ts && npx tsx scripts/managed-dsh-cleanup-diagnostic-proof.ts) || FAIL=1
(cd ts && npx tsx scripts/managed-dsh-terminal-proof.ts) || FAIL=1
(cd ts && npx tsx scripts/managed-dsh-close-failure-proof.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-startup-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-dsh-core-proof-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-dsh-readiness-proof.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-dsh-warmer-proof.ts) || FAIL=1
(cd ts && npx tsx scripts/booking-copilot-bin-proof-tests.ts) || FAIL=1

echo
echo "=== 49b. dsh-map-tools vendored package proof(issue #202:clean tarball install + MIT license/provenance + alpha.3 settings closure + exactly seven map_* tools + network-free inline coordinates) ==="
(GOTRY_MAP_TOOLS_E2E_BIN="$package_e2e_bin" "$TSX_BIN" ts/scripts/map-tools-vendor-package-proof.ts) || FAIL=1
echo "=== 49c. Doctor onboarding + FlyAI installed product E2E (isolated setup, all eight search kinds, error recovery; controlled upstream) ==="
(node scripts/doctor-onboarding-tests.mjs "$package_e2e_bin") || FAIL=1
if [ -n "$package_e2e_bin" ] && [ -x "$package_e2e_bin" ]; then
  flyai_e2e_parent=$(mktemp -d)
  node scripts/flyai-product-e2e.mjs "$package_e2e_bin" "$flyai_e2e_parent/evidence" || FAIL=1
  echo "FlyAI product evidence: $flyai_e2e_parent/evidence"
else
  echo "FAIL: FlyAI packaged runtime unavailable"
  FAIL=1
fi
cleanup_packaged_e2e_runtime
trap - EXIT

echo
echo "=== 50. 通道注册表与健康面(docs/design/tool-orchestration-design.md,#106/#107/#108 编排设计:注册表封闭性/意图顺位=证据级×效率/routingAdvice 健康态驱动/flyai 达限即改道·hit 即恢复/verdict 映射闭集/persona 路由卡确定性/JSONL 持久面+坏行容忍/doctor 配额可见+calendar 三态/持久面 down 投影与会话态并集(#436);全离线) ==="
(cd ts && npx tsx scripts/channel-registry-tests.ts) || FAIL=1

echo
echo "=== 51. 指标面板只读聚合面(#138 第一切片:事实闸 verdict 分布与 blocked 率/通道健康 30 天窗/事故面 7 天窗/桥延迟百分位与 >500ms 复审锚点/坏行容忍/空根成型/stateRoot 零写入;全离线) ==="
(cd ts && npx tsx scripts/metrics-report-tests.ts) || FAIL=1

echo
echo "=== 52. 通道探针 tick(外部事件接缝第 1 段:evaluate 纯函数/latest-wins 'ok' 恢复语义/doctor 口径兼容/metrics ok 超越/CLI 探测面/严格时间戳 opt-in(#436:坏行不得顶掉更早有效 down,默认口径不变);全离线) ==="
(cd ts && npx tsx scripts/channel-probe-tests.ts) || FAIL=1

echo
echo "=== 53. 愿望池通道否证(外部事件接缝第 2 段:conditions.channels/down 否证召回/健康不加分/旧调用零破坏/畸形忽略/0..1 集成;全离线) ==="
(cd ts && npx tsx scripts/wish-channel-gate-tests.ts) || FAIL=1

echo
echo "=== 53b. 外部事件 inert W2A 合同(#432/#82:默认关闭/exact tuple admission/核心 envelope 投影/opaque 字段剥离/fetch spy未调用+permission子进程拒绝文件写入/子进程;纯函数无IO,无消费者注册) ==="
(cd ts && npx tsx scripts/external-event-tests.ts) || FAIL=1

echo
echo "=== 54. persona 表层护栏(#192/#2/#194 回归锚:表层规则句存在/13 条契约编号完整(2026-09-11 瘦身改锚)/skill 失败行为指引/动态变量注入面;全离线) ==="
(cd ts && npx tsx scripts/persona-surface-guard-tests.ts) || FAIL=1

echo

echo "=== 55. M4 planning lifecycle collector(issue #228:显式 stateRoot+consent+HMAC key/首返配对/等待边界/reflux+preference/source_review candidate/子进程 scorer 链;全离线) ==="
(cd ts && npx tsx scripts/memory-lifecycle-tests.ts) || FAIL=1

echo "=== 56. tz-resolver + IANA planning offsets(issue #343:China 出境/回程/DST gap/overlap/未知 zone/v1+v2 解析/legacy 兼容/反向日界线/跨日真实 UTC instant;纯离线) ==="
(cd ts && npx tsx scripts/tz-resolver-tests.ts) || FAIL=1

echo "=== 57. issue #343 real-entry adapter precedence(parse→merge→solve→render;dsh fetch fixture + mock shared helper;纯离线) ==="
(cd ts && npx tsx scripts/issue343-real-entry-e2e.ts) || FAIL=1

echo
echo "=== 58. G5 内部差旅桥机械闸(issue #348:tracked 文件零未授权内部桥引用,授权台账 docs/g5-authorization-ledger.md 仅创始人侧维护;含红→绿+exit2 自测,临时 git fixture 走 --root,全离线) ==="
(cd ts && npx tsx scripts/g5-guard.ts) || FAIL=1
(cd ts && npx tsx scripts/g5-guard-tests.ts) || FAIL=1
echo
echo "=== 59. 春节锚点表生成漂移闸(issue #274:lunar-typescript 构建期生成 2026-2099,表/生成块漂移即红;全离线) ==="
(cd ts && npx tsx scripts/gen-lunar-anchors.ts --check) || FAIL=1

echo
echo "=== 60. HotelByte 交易 bridge unknown 查单对账契约(issue #232:book 执行分类 exit0≠成功/种子 fail-closed/窗口内 miss 保 unknown/窗口届满非无订单证明/冲突显式人工/权威负证据才允许新 intent;纯函数契约层,非运行时激活,零真实供应商调用;spawn 级完整链路 E2E 已落地见 §66) ==="
(cd ts && GOTRY_SESSION_LIVE=0 GOTRY_HBCLI_LIVE=0 GOTRY_HOTELBYTE_SKILLS_LIVE=0 npx tsx scripts/hotelbyte-reconcile-tests.ts) || FAIL=1
echo
echo "=== 61. WriteGate 机制层否证(issue #231:持久化可信审批+原子 outbox;PreparedChallenge/一次性消费/双进程领取竞争/崩溃注入三崩溃点/物理 CHECK+外键+触发器红线/L4 撤回;全离线,零真实供应商调用,非运行时激活,M5 Entry 前产品运行时不实例化) ==="
(cd ts && npx tsx scripts/write-gate-tests.ts) || FAIL=1
echo
echo "=== 62. #233 取消/退款独立结果与佣金披露契约层(M5-4 pre-entry:双对象独立终态无合并成功态/serviceFee≠退款金额/refunded 绑权威证据/披露 digest 入指纹且口径变化即拒/unknown 不默认 none/账本分词与文案分词一致 480 组合;纯契约零真实调用) ==="
(cd ts && npx tsx scripts/issue-233-cancel-refund-commission-tests.ts) || FAIL=1

echo
echo "=== 63. 内核清单冻结+运行模块证据闸(issue #234:gotry_kernel_manifest_v1 哈希零 diff(改核心/删文件/废弃层冒充即红)/真实运行 import trace 全加载(未加载/替换内核即红)/同引擎·账本·闸路径功能覆盖(缺路径即红)/证据快照 manifestHash+evidenceHash 哈希绑定(错 SHA 即红);含反证自测,import-only 零状态写入,全离线) ==="
(cd ts && npx tsx scripts/kernel-manifest-gate.ts) || FAIL=1
(cd ts && npx tsx scripts/kernel-manifest-tests.ts) || FAIL=1

echo
echo "=== 64. sponsor 插件与同内核端到端复用证明(issue #235:三主体分离 fail-closed/激活默认关/越权路由+缺 session 绑定拒绝/同内核零拷贝零重声明/佣金不伪造用户效用/B2B fixture E2E 披露入指纹/B2C 同 runner 零渗入+saga 边逐格同/A-B 同业务 id 不串;全离线 fixture,非运行时激活,零真实调用) ==="
(cd ts && GOTRY_SESSION_LIVE=0 GOTRY_HBCLI_LIVE=0 GOTRY_HOTELBYTE_SKILLS_LIVE=0 npx tsx scripts/sponsor-reuse-tests.ts) || FAIL=1
echo
echo "=== 65. Booking Copilot unavailable/changed 恢复链契约(issue #142 非门控切片:检测分类复用 receipt status 闭集/受控恢复三轮计入 planner 三次调用预算/静默换房换航结构性拒绝/降级必携显式披露/审计链 saga 形态可对账;纯函数契约层,非运行时激活,零真实供应商调用) ==="
(cd ts && GOTRY_SESSION_LIVE=0 npx tsx scripts/booking-recovery-chain-tests.ts) || FAIL=1

echo
echo "=== 66. HotelByte 假 CLI spawn 级完整链路 E2E(issue #232 §5:本地 fixture 二进制经真实 child_process spawn 跑通 quote→approval→book→unknown→query-orders 全链/裸调用红基线 6 证伪/timeout→miss→迟到成功与迟到自动取消/exit0 垃圾·无绑定·部分确认不假成功/进程被杀/同 ref 多单冲突显式/窗口届满转人工不重订/探针失败不证明订单不存在;全离线 fixture,零真实 hbcli·网络·凭据,所有 spawn 有界超时) ==="
(cd ts && GOTRY_SESSION_LIVE=0 GOTRY_HBCLI_LIVE=0 GOTRY_HOTELBYTE_SKILLS_LIVE=0 npx tsx scripts/hotelbyte-spawn-e2e-tests.ts) || FAIL=1

echo
echo "=== 67. issue #436 持久健康面→注册工具 routing 建议 E2E(跨进程 fixture 探针子进程走真实 evaluateProbeResults+recordChannelEvent 写 channel-health.jsonl→真实注册工具 gotry_flyai_search/gotry_session_search 结果 \`routing\` 字段断言:持久 down 排除(本进程该通道会话态为空)/非会话通道同样生效/会话 down 优先于持久 'ok' 恢复/会话 hit 清除后有效持久 ok 恢复/独立根不串根/过期·未来·缺·坏时间戳均不压制且坏行不得在 latest-wins 前顶掉更早有效 down/同根追加可重复;夹具按产品真实操作标签登记并记录实际请求标签防错位;隔离临时 stateRoot+有界子进程,全离线无网络无真实供应商) ==="
(cd ts && npx tsx scripts/issue436-persisted-routing-e2e.ts) || FAIL=1

echo
echo "=== 67b. Issue #443 本地 Lavish Editor 会话适配器(offline:trust/path 白名单/argv 形状/字节与超时上界/状态机/进程组 reap/生命周期规则;GOTRY_LAVISH_LIVE=0 强锁,合成 lavish-axi 包树,零网络零真浏览器,ambient opt-in 也不得安装/调用外部 CLI) ==="
(cd ts && GOTRY_LAVISH_LIVE=0 npx tsx scripts/lavish-local-tests.ts) || FAIL=1

echo
echo "=== 67c. Registered Lavish review tools (issue #443: host authority, serialized lifecycle, terminal races, owned process cleanup; isolated offline fixtures) ==="
(cd ts && GOTRY_LAVISH_LIVE=0 npx tsx scripts/lavish-product-tools-tests.ts) || FAIL=1

echo
echo "=== 68. state-ledger 数据修复控制面(issue #254:只读 inventory 零写入/显式映射 plan 逐项校验+跨 tenant idem_key 冲突暴露/from 守卫受限 execute+backup SHA-256+journal 幂等+retarget/rollback 校验和验证+损毁拒绝/CLI --execute 闸与 founder 数据守卫;隔离 stateRoot fixture,全离线) ==="
(cd ts && npx tsx scripts/state-repair-tests.ts) || FAIL=1

echo
echo "=== 69. 桥作业账本(批次 A「桥作业账本化」:bridge.db 三表与 state-ledger 分库/write-before-submit 先写后派发·账本写失败即提交失败/领取与善果回包落账/claimed 超时→unresolved+节律冷却·未被领取超时→void/未知回包 404 unknown-job+孤儿 result 落库对账/recoverOnBoot 重排复活结算/bridge_clients upsert+login_sites 名字级/挂载路径模块接线与账本节律读判定;隔离 stateRoot,全离线) ==="
(cd ts && npx tsx scripts/bridge-ledger-tests.ts) || FAIL=1

echo
echo "=== 70. 桥事件上行(批次 B:POST /v1/session/bridge/events——bearer+扩展 Origin 白名单双校验与 /jobs 同链/缺 key 503·错 Origin 403/形状守卫 400/混合批次逐条裁决 accepted·rejected/bridge_events seq·ts·idem_key 部分唯一索引幂等·NULL 不去重/payload_json 原样落账/body >256KB 超限 400 零落账/无账本形态 503 fail-closed;真实 createBackendServer HTTP 面+隔离 stateRoot,全离线) ==="
(cd ts && npx tsx scripts/bridge-events-tests.ts) || FAIL=1

echo
echo "=== 71. Money/FX fact 契约(issue #344 契约切片,创始人 2026-10-02 授权提前·默认关闭:金额+币种+汇率证据(来源/抓取时刻/估值时点)全字段必填,未知/缺失一律 fail-closed 不猜汇率/主源+降级仅接口与数据形状 seam,注册表冻结为空+触发闸 false,触发前零浮动汇率源被咨询(D-26 边界不变)/同估值时点比较,混时点显式拒绝带证据/交叉汇率·零负值·精度·午夜切换·旧 rate·供应商币种变化反例;纯函数零网络零活体源) ==="
(cd ts && npx tsx scripts/fx-contract-tests.ts) || FAIL=1
echo "=== 72. 离线行政区划 atlas 加载器(issue #342 机制就绪·默认关闭:只读加载器 ts/capabilities/geo-atlas.ts 零调用方,数据面零切换;manifest schema/SHA-256 校验/缺 manifest·坏 JSON·错 schema·缺件·篡改·损坏·形状漂移·重复 id 全部 fail-closed/同名地 ambiguous 带候选不代选·layer 过滤/未知地区三值 miss 携快照 provenance/中文名命中·大小写空白归一/两次加载确定性/fetch spy 全程零网络;合成小 fixture 驱动,不依赖构建产物与网络) ==="
(cd ts && npx tsx scripts/geo-atlas-tests.ts) || FAIL=1
echo "=== 73. 服务运行时观测补齐(#272/#511,2026-10-02 UAT 只读实查证实的证据留存缺口:session-search verdict 结构化日志——形状/脱敏哨兵/≤200 摘要/单行化/rates·evidence 不入日志;planner 子进程 boot 观测——HARNESS_BOOT_STAGE 成功行含 initializeMs·reused 不重复打/HARNESS_BOOT_TIMEOUT 分类行/PLANNER_BOOT_TIMEOUT 结算行;gotry-backend 启动阶段行——CORE_BOOT_STAGE module_mounted×3+listening/CORE_BOOT_FAILURE 形状;全离线,fake search/runPort 注入+临时 fixture worker 子进程+隔离 stateRoot) ==="
(cd ts && npx tsx scripts/observability-tests.ts) || FAIL=1

echo
echo "=== 74. 会话双区记忆分区契约纯核(P4-1,design/session-dual-zone-memory-design.md §5:闭集 hot_context·trip_notebook 未知拒收/写侧负面清单证件·手机号·URL·凭证零入区/owner 确认引用闸/rev CAS 同 rev 幂等 no-op·stale_rev fail-closed 类型化/注入时钟分层 TTL 30min resource·24h intent 只自写入起算读不续命/确定性 fold 重建==直读;纯函数零 IO·零定时器·零网络,不接账本(P4-2)与会话(P4-3),内核 manifest 零漂移;全离线;编号 71→74:§71 FX/#606、§72 atlas/#608、§73 观测/#607 先后占号) ==="
(cd ts && npx tsx scripts/session-zones-tests.ts) || FAIL=1

echo
echo "=== 75. M3 种子 cohort 采集(issue #22,scripts/product-metrics.ts 评分器此前零生产方:显式 opt-in(无 HMAC key/无 consent/未 init 一律零写入)/HMAC-SHA256 假名 participant·plan·cohort_id·cohort-key-verifier 四类键全部按 evidence_kind 域分离/append-only 幂等重放 unchanged/乱序与越界 fail-closed 类型化(同人第二条 NPS 被写时拒)/ts/dsh-runtime·~/.dsh·~/.gotry·.git 状态根拒收·0600 文件 0700 目录/writer lock:活写者与不可读 pid 一律 lock_busy 零写入、记录 pid 已死的残锁被回收且 lock-status/unlock CLI 只清死锁/导出四文件全有或全无(半占用证据根零残留,预检四个目标后才落第一个字节) + 严格 gotry_m3_cohort_record_v1 形状 + 真实 product-metrics.ts 子进程消费/合成标签反证:(a) 全项达标的合成 cohort 仍 business_pass=false、(b) 模拟记录既不得入 real_seed_cohort 存储也不得入已 attest 为 real 的证据根、(c) PII 哨兵零落盘、(d) 单字段改标 real 以及三个摘要全部重算的完整伪造都被 attestation 的密钥 MAC 抓住(verify 必须持 key,错 key/无 key 均拒);(a)(b)(d) 各带红基线:同样数字手写成 real 时评分器单独会给 business_pass=true、伪造后的无密钥摘要逐一自洽;隔离 mkdtemp 状态根,全离线) ==="
(cd ts && npx tsx scripts/m3-cohort-tests.ts) || FAIL=1

echo
echo "=== 76. LLM persona 模拟 harness(issue #22 采集面验证,SYNTHETIC ONLY 永不计入 M3/M4:≥6 张有依据的人格卡闭集校验(卡片字段/枚举/重复 id/继续无话/nps 越界全拒)/无凭证且非 --dry-run = waiting_external_evidence 零写入零花费零请求(与 nightly-evidence.ts 同停机纪律)/--dry-run 本地 fixture OpenAI 兼容端点同时服务产品模型与人格模型,跑通真实会话链:确定性访谈→真 LLM 翻译 seam→规划窗口闸→真 solveUnified/候选求解→真注册 gotry_fact_gate 读隔离 stateRoot 事实注册表→claim 裁决→m3-cohort 记录→真评分器;产品 prompt 未能分类即 500 硬失败(dsh-llm.ts prompt 漂移会炸测试)/同冻结时钟两次导出字节一致/永不计入的两道独立保证分别验证:记录级(模拟参与者全部 test_or_staff=true→评分器合格样本 0、排除计数=交付数)与 manifest 级(同样 50 条未排除记录仍 business_pass=false);漏斗数字由 harness 纯函数 summarizeFunnel 自算(空分母 null 不报 0%)/被审计分母只计可裁决 claim:空注册表→locked=0、poi unavailable 而非好看的 0%/每条合成记录带 persona_id + prompt_digest provenance 且 attestation 经密钥 MAC 校验/预算在轮次之间判定(越限会话中途 budget_exceeded、批次停批但已付费记录照常导出)、未封存价目模型在任何花费前 fail-closed、provider 缺 usage = 成本不可证 fail-closed 零导出/真实批次必须同时给 state-root 与 evidence-root、不安全状态根在建任何目录前即拒/轮次按卡片 patience 有界、PII 哨兵零落盘、自有临时根必清/全程 fetch spy 对非 127.0.0.1 直接抛错阻断,零真实网络零凭证外泄) ==="
(cd ts && npx tsx scripts/persona-sim-tests.ts) || FAIL=1

echo
echo "=== 77. 会话双区记忆账本落点(P4-2,issue #255:六 kind 以日志类事件落**既有** events 表(零新表/零 schema 迁移/state-ledger.ts 零改动)/单事务{fold 读 rev;守门闸;INSERT}——stale_rev·负面清单·闭集·缺 owner 引用在插入前拒绝且账本零新行/双道幂等(守门层同 rev 重放 appended:false + UNIQUE 索引物理 no-op)/幂等键带生代使 drop→重捕获不被吞/真实子进程 kill -9 提交前崩溃 = 全无·正常提交 = 全有/forget 物理硬删 + 恰一行审计(会话级多主体仍一行)/state-cli export 两派生视图逐字节 == fold 且导出零新事件/读上界 log_truncated 在写路径·会话级遗忘·导出视图三处全 fail-closed(readEvents 丢最老事件,残缺 fold 会漏删主体/冒充全量)/capture_or_touch 过期笔记续命复活与同形观察续 TTL(纯 capture 仍 stale_rev)/生代碰撞 idem_collision 显式失败不报假幂等/坏行与伪造文档确定性跳过/与既有投影及租户互不干扰/账本零过期事件;隔离 mkdtemp stateRoot,全离线,有界子进程超时) ==="
(cd ts && npx tsx scripts/session-zone-ledger-tests.ts) || FAIL=1

echo
echo "=== 78. 会话双区记忆会话接线(P4-3,issue #255:sessionZones 总闸默认关——缺省/未知值 fail-closed 关、分区工具不注册、读回变量**连名字都不注册**(注入面清单与 main 逐项一致;§48 对产品模式变量清单逐项断言)、白名单 execute 不被包裹、不建库、既有工具清单逐项不变;开闸后捕获缝只投影形状字段(verdict/条数/价格带)——零名称零 URL零自由文本、证据只走指针(摘要 session_ref + 观察序号)、分区内永不出现宿主 session id 原文/负面清单端到端(证件·手机·URL·凭证零入区)/读回首访空串与条数字符双上界/propose 零落账(模型永不自晋升)+ owner 原话引用闸(宿主 schema 闸与代码闭集双道)/§3 路由:preference→动机闸·trip_fact→时间线闸·点名同行人的约束→同行人闸,缺路由载荷 routing_required 拒收,既有闸拒绝即同事务整笔回滚/路由逃逸两道闸:换 kind 声明或抹掉 companion_label 都绕不过既有闸、路由载荷与分类不符即拒/动机闸未落地该断言即整笔回滚(saved 二义性不可信,核对结果而非信 flag)/读回按组装 scope 隔离:同进程两会话互不可见对方 resource 层笔记、取不到 scope 即不出该段/捕获缝续命:同一检索过 TTL 再跑一次续命回读视图/CAS stale_rev 与更正即弃/过期源不得晋升;真实 apply() 注册面 + 注入离线 effect 夹具(零真实供应商/零 homedir 依赖) + mkdtemp 隔离 stateRoot,对 ts/dsh-runtime/gotry-state 零写入(前后快照断言),全离线) ==="
(cd ts && npx tsx scripts/session-zone-wiring-tests.ts) || FAIL=1

echo
echo "=== 79. 会话双区记忆观测面与可否证指标(P4-4,issue #255:形状计数(分层捕获·修订·弃用/笔记本三计数/过期年龄分桶/活笔记)零 id·零载荷·零时间戳逐键断言、坏时钟不猜、两次投影一致;计数接收器显式 opt-in(GOTRY_SESSION_ZONE_OBSERVE=1),默认全 0 no-op,接线面 propose·deny·confirm·读命中真的入账(无否决面则确认率恒 1 = 假指标),计数去重口径与指标 proposal_ref 一致(同一提议重复只记一次,确认只在真落条目时记);三可否证指标阈值**见数据前冻结**——样本线 5 与收益线 0.5 同 #20 已冻结值、确认率下界 0.5、失效率上界 0.1,夹具声明改一个数即 contract_invalid、样本不足 insufficient_sample、样本形状非法 bad_sample;夹具只证契约不证价值(synthetic exit_evidence_eligible/value_claimed 恒 false,observed_private 只到 candidate 且永不生成 reviewer/attestation);候选导出只带计数与 HMAC 假名引用(键集闭集断言零内容字段)、摘要绑定、缺同意·缺/弱 HMAC key fail-closed;观测路径零定时器零网络(fetch/setTimeout/setInterval 真实 spy);#20 scorer 冻结 p4 闸未被触碰;只读 CLI 不建库、--out 不覆盖;隔离 stateRoot,全离线) ==="
(cd ts && npx tsx scripts/session-zone-observation-tests.ts) || FAIL=1

echo
echo "=== 81. 触发演练:#82 world2agent sensor(simulated_trigger_drill——模拟外部触发只证明激活机制,不满足 #82 触发条件、不裁决 D-31:独立 OS 进程夹具 sensor 经 stdin+文件两种投递把 w2a/0.1 envelope 送进既有惰性适配面;default-off 全拒/精确四元组 source·package·version·type 单字段变更即拒/敌意语料 伪造发信声明·重放·超限·两万层深嵌套·原型污染键·自然语言注入·未知事件类型·时间戳偏移 在进程内与跨进程逐条判定一致/副作用隔离 Node 权限模型 fs 写·child_process·网络全 ERR_ACCESS_DENIED + 隔离根零文件 + 零 fetch 零定时器/激活路径溯源 已批准本地探针真达持久健康面而 w2a 元数据无 channel 词位且产品零调用方=契约边界据实上报不接线/callback 方决策模板 15 项可执行清单逐项 satisfied_by_contract 或 needs_real_party;全离线无真实 sensor·无桥·无回调方) ==="
(cd ts && npx tsx scripts/drill-w2a-sensor-tests.ts) || FAIL=1

echo
echo "=== 82. 触发演练:#275 D-15 多写者/多用户(simulated_trigger_drill——mkdtemp 夹具不构成生产证据,不满足第二真实用户·多机部署·AaaS 触发:真实子进程并发 冷开竞争安全面钉死+追加面幂等键去重·无丢更新·租户隔离·integrity_check/崩溃演练 事务内具名崩点与产品写路径定时变化 SIGKILL 后重开 all-or-nothing 与 fold==直读/陈旧领取 N dispatcher 竞争恰一赢家·fencing·租约过期不回 queued·存储层 forward-only 触发器·跨租户影响行数 0/写负载下 SQLite 在线备份→恢复 校验和+事件序前缀+fold 自洽/Litestream 与 cr-sqlite 未装记为 needs real trigger + dependency decision;state-ledger.ts 只读不改) ==="
(cd ts && npx tsx scripts/drill-multiuser-ledger-tests.ts) || FAIL=1

echo
echo "=== 83. 触发演练:#422 dsh SDK 后代清理再基线(simulated_trigger_drill——夹具 dshBin 不是真实产品调用面,不构成 #422 触发或上游归属裁决;dsh 家族 2026-10-02 升 0.2.0-rc.2 故按实测钉死:SDK 静态证据 spawn 无 detached·永不按进程组发信/不响应且忽略 TERM 的 runtime 走真实 close() 梯级 shutdown→stdin EOF→SIGTERM→SIGKILL/协作式 runtime 干净退出/DeepSeekHarness 高层同路径/缺二进制语义/close 幂等终态与禁止静默重生/对照组 bin/gotry-process-liveness.js 进程组清理零残留;每个钉死断言带「若翻转则 #422 前提已变」,所有夹具 pid 无论成败 finally 强制收尸) ==="
(cd ts && npx tsx scripts/drill-sdk-descendant-cleanup-tests.ts) || FAIL=1

echo
echo "=== 84. Anything 路径只读测量探针(#276/#345 触发演练的证据探针:GOTRY_UAT_READONLY=1 才会起 hbcli,缺省零进程零测量·exit 0 waiting_external_evidence/百分位最近秩·失败按原因计数且保留耗时/字段存在率空串·空数组·空对象不计/凭据形状脱敏·≤160 字符/突发阶段并发不超 5/只输出聚合不落原始回包;真实 hbcli 路径从不被测试使用,全离线;测量真实路径但不满足任一 tracker 的触发条件) ==="
(cd ts && npx tsx scripts/anything-path-measure-tests.ts) || FAIL=1

echo
echo "=== 85. 成交结果↔规划估算投影契约(issue #340 模拟触发演练,证据标签 simulated_trigger_drill/fixture_contract——真实触发未发生,tracker 保持 open 且默认关闭:plan estimate↔immutable quote↔attempt↔账本 intent 四必填关联键+确定性派生/闭集 pending·confirmed·failed·cancelled·refunded·unknown,unknown 与超时永不记成交也永不记零偏差(结构化 not_comparable 不返回数值)/本地账本词 compensated 拒作供应商终态(compensated≠refunded)·serviceFee 拒作退款额·refunded 必绑权威退款记录/append-only 可撤销投影:同幂等键同载荷重放零新条目·异载荷冲突·撤销本身是条目不删不改·确定性 fold 重建==直读/终态不回退(terminal→open regression、终态冲突)且迟到终态被接纳并标记/负面清单:敏感订单字段按名拒+凭证·手机·证件·邮箱·URL 值形扫描拒,证据只走摘要与指针——数字身份模式两侧锚定且逐叶扫描(嵌在字母数字串里的 15+ 位数字不算证件号,合法 SHA 摘要不被误拒;独立成串的任意长度数字仍拒,纯十进制不给豁免)/偏差只校准未来估算与排序(有界 ppm 钉上下界·薄样本回中性·indeterminate 只计数不计值),反证falsification:校准额永不能翻转用户预算硬约束(hard_budget_guard)/真实订单摄取缝触发闸冻结 false+注册表冻结空+fetch spy 零调用;纯函数零网络零子进程零 CLI,夹具只读复用 hotelbyte 假 CLI 词表,真实订单 E2E 待 M5+真实授权记录,明确不在本节范围) ==="
(cd ts && npx tsx scripts/outcome-projection-tests.ts) || FAIL=1

echo
echo "=== 86. 城市×场景分级机制(issue #339 模拟触发演练,证据标签 simulated_trigger_drill/fixture_contract——真实样本未到,tracker 保持 open:只交机制不交内容,CITY_SCENARIO_TIER_REGISTRY 源码级冻结为空 + 触发闸冻结 false,admitTierEntry 在任何校验之前拒收(不凭 fixture 造画像),词表提案只在演练报告里标注为未验证假设/版本化 taxonomy schema:每档强制 provenance(RFC S2 证据等级闭集·real_usage_sample 唯一准入来源·≥3 条可审样本引用·问责评审人·冻结时刻)与 retirement(淘汰条件+复审期限须晚于冻结)/semantic×bounded_modifier 有界整数 ppm 钉上下界,0·负·越界·小数·非数一律拒(下界>0 即结构上无法抹掉候选)/中性退回:触发未开·空注册表·未知城市·未知场景·冲突证据 五因均回 ×1.0 且冲突不代选(只暴露冲突 tier_id)·坏键是调用方错误不静默中性/语义分必须非负(乘法契约下负分会把加权反转成降权,一条负分即拒整次排序;零与负零为边界可用)/反证 falsification:modifier 只能重排永不能移除候选(含下界×零语义分·11×3 组合电池·结果形状零 exclude/filter/drop 字段·机械 no-hard-filter 检查自身可证伪)/确定性与稳定并列序,缺陷注册表读时拒绝不静默夹取;纯函数零 IO·零网络·产品面零调用方,不接 unified.ts 排序(内核钉住)) ==="
(cd ts && npx tsx scripts/city-scenario-tier-tests.ts) || FAIL=1

echo
echo "=== 87. D-39 活体路线供应商合规闸(issue #429 模拟触发演练,证据标签 simulated_trigger_drill/fixture_contract——以「具名用例+候选供应商」在契约层模拟,不触达任何真实路线供应商,各路径仍保持 open 且默认关闭,#341 既有窄范围不动:触发闸 D39_LIVE_ROUTE_TRIGGER_FIRED 冻结 false+准入注册表冻结空,consultRouteProvider 在触碰 adapter 之前拒绝(fetch spy 零调用)/mock adapter 八故障模式(unavailable·stale·mismatched_direction·mode_relabel·estimate_as_live_traffic·challenge·rate_limited·partial_result)驱动九条合规条款:方向绑定按响应回显校验(非由请求假定)·模式隔离(driving↔transit/rail 任一方向改标即拒)·证据级隔离(估算冒充 live_traffic 即拒,弱级填强承诺同样拒)·新鲜度合同·来源身份+source_sha·故障 fail-closed 无静默降级·静态回退与原价标签逐字保全·路线商永不自任票价权威·故障详情脱敏(响应体/标记/cookie/token/URL 零外泄)/闸自身可证伪:静默接受故障即该条款红、未探测条款不得记 pass、零探测不可准入/对既有 ts/capabilities/ground-transfer.ts 实跑适用条款——七条通过(其中故障详情脱敏是本次修复后才通过:GAP-429-3 产品可达泄漏已修,safeErrorMessage 改走共享 provider-detail-sanitize,历史 400 字符上界与空值文案保留;回归走真实解析路径断言出程·回程·聚合原因与 exposeGroundTransferEvidence 输出均不带 token/cookie/标记,另有五条本来安全的消息逐字原样通过),两条休眠缺口继续钉住 GAP-429-1/2(模式改标被静默丢弃、响应侧 O/D 不校验)且断言消息自带 FLIP 指引;细节与最小复现见 docs/evaluation/trigger-drill-report-contracts.md/模块唯一 import 是纯脱敏器、零网络零缓存零时钟(now 由调用方注入),不耦合 evaluate/solve 内核,合规闸自身产品面零调用方) ==="
(cd ts && npx tsx scripts/route-provider-conformance-tests.ts) || FAIL=1

echo
echo "=== 88. dsh-llm 请求级超时与调用方取消(issue #618:chat() 此前既无超时也不收 signal,provider 连上后不应答会让 nightly-evidence/replay-real/persona-sim 无限挂起;现为 AbortSignal.timeout(默认 300000ms,GOTRY_LLM_TIMEOUT_MS 或调用方显式值可改,非正整数忽略,超大值夹到 2^31-1 防 Node 溢出成 1ms)+调用方 signal 经 AbortSignal.any 合并,整段请求含正文读取同受约束;截断落成类型化 LlmRequestError(timeout|aborted,name 取平台既有 TimeoutError|AbortError,message 沿用 llm <kind>: 约定,cause 保留)而非挂起/吞错,非 abort 失败(HTTP 非 2xx/连接被拒/缺 key)原样不改;usage 累计与缺 usage 即成本不可证的 fail-closed 语义不变,截断调用不动 tracker;127.0.0.1 假 provider 夹具(收下连接永不应答/响应头后正文卡死/错误正文卡死/正常应答)+bounded 包装,回退修复时卡死用例只会失败不会挂起;runTurn 与 nightly-evidence 对卡死 provider 抛类型化失败且 nightly 零写入;全离线) ==="
(cd ts && npx tsx scripts/dsh-llm-tests.ts) || FAIL=1

echo
echo "=== 89. AaaS 租户所有权核心(#674 A1.1,docs/rfc/aaas-rfc.md §4.2;位于内核之外,state-ledger.ts 不动,未接入任何运行时路径:租户 id=HMAC-SHA256(K_org,issuer‖NUL‖subject) 截 128 位定长十六进制(已知答案向量钉死算法),组织 id 与租户 id 的路径只由校验过的 id 构造——路径形·大小写·尾换行·非字符串·NUL·孤立代理项·超长·不足 32 字节密钥一律在任何文件系统调用之前拒绝,issuer 与 subject 间的分隔符防字段边界混淆/参考 SQLite 租约存储通过 LeaseStore 一致性检查(首次取得 epoch 1/未过期时拒绝他人与自身重取/续约保 epoch 并延长/他人·他 epoch·未知键的续约一律拒/过期后接管 epoch+1 且旧持有者续约·释放·遗忘全拒/过期后无人接管也不得续约复活/释放即过期并保 epoch/遗忘下限跨取得保留/ttl 越界拒),另钉租约过期的毫秒边界、存储层触发器(epoch 只进一·不退不跳,遗忘下限不降,租约行不删)与审计轨迹;一致性检查自身可证伪:三种故意写坏的存储(无 CAS·epoch 非栅栏令牌·续约不验身份)各使具名检查变红/持有者会话:本地栅栏在 sent-at+ttl−margin 一毫秒不差地触发(之前一毫秒仍持有)、续约从发送时刻重算窗口、租约存储宕机按期限 fail-closed 且续约成功可恢复、存储租约已过后的续约被拒并终结持有者、接管后旧持有者被拒、冻结时钟的局限(本地闸看不见接管,由存储拒绝兜底)、优雅释放先停确认再通知存储且幂等、释放时存储宕机仍已停确认并等租约自然过期、往返耗尽可用窗口即归还、同一持有者至多一个在途存储调用;六个真实子进程竞争同一租约文件恰一赢家(新鲜租约 epoch 1;真实过期后再竞争 epoch 2);另对源码逐点变异 16 处均使套件变红;全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-state-tests.ts) || FAIL=1

echo
echo "=== 90. AaaS 按 epoch 分区的持久副本(#674 A1.2,docs/rfc/aaas-rfc.md §4.2 第 3 条与 §4.3 D-a;位于内核之外,state-ledger.ts 不动,未接入任何运行时路径:DurableStore 契约(仅 create-if-absent·读·按前缀列举·按前缀删除)的参考目录实现通过一致性检查(16 路并发同键恰一创建·字节原样往返·逃出存储或碰暂存区的键一律拒),一致性检查自身可证伪:故意写坏的两种存储(put 覆盖·列举忽略前缀末段)各使具名检查变红/发布:持有者只往自己 epoch 前缀写已验证的自包含镜像(回滚日志头,不依赖 -wal/-shm),manifest 最后写、有 manifest 才算完整,序号跳过孤儿镜像,租约闸在开工与上传前各查一次(第二次由会自行跳变的时钟证明),拿别租户的租约一律拒,账本里混入他租户行则拒发布且零上传/镜像验证:integrity_check·只含本租户行·重放事件重建的投影与直读一致(投影被篡改而 SQLite 自认完好的镜像也被拒)·校验和与事件数同 manifest 一致/恢复:取最新谱系的最新已验证快照,谱系由各 epoch 的 base.json 钉死到确切快照——被取代的 owner 在新 epoch 钉基线之后迟到上传的快照永不被读到;最新快照损坏则退回上一份并如实报告,全部损坏则响亮失败且不写 base;他租户镜像即使校验和与 manifest 都合法也被拒;本机旧文件一律丢弃(同节点重取租约也只认持久副本);自己 epoch 里被人抢写 base 或槽位则 CopyConflict/接管场景:暂停的旧 owner 在接管后仍通过本地闸并上传,下一任仍只恢复接管者的谱系,未快照的尾部写入即声明的 RPO/忘记:先把下限写入租约记录,再删全部持久副本与本地文件并交还租约,迟到的旧 epoch 上传被下限遮蔽、可被清扫删除,被围栏的持有者不能忘记且零删除/故障:持久存储宕机时发布与恢复抛类型化错误、本地写入不丢、恢复后序号续接,镜像与 manifest 之间崩溃留下的孤儿被恢复忽略;另对源码逐点变异 17 处均使套件变红;全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-state-copies-tests.ts) || FAIL=1

echo
echo "=== 91. AaaS 租户路由器与租户绑定句柄(#674 A1.3,docs/rfc/aaas-rfc.md §4.2 第 5/6 条与 §4.4;位于内核之外,state-ledger.ts 不动,未接入任何运行时路径:打开:同一租户的并发打开共用一次租约取得与恢复且得同一句柄,别的副本拥有的租户以点名 owner 的 LeaseHeld 失败且本副本零文件零事件,固定格式之外的组织·租户 id 在触碰租约存储与文件系统之前即被拒,同一副本上的两个租户各有目录·epoch·行与租户列/守卫:租约不再可证明成立后,句柄账本上的每次调用都失败——含更早 prepare 的语句·更早创建的事务及其 immediate 变体·已开始的迭代器每一步·链式调用返回的语句·经语句取到的 database——且受围栏期间零写入,事务不外泄原始 database,续约成功即可恢复;run/runAsync 只有工作前后租约都成立才确认,超出租约的工作被拒绝且永不进入下一任恢复的谱系/交接:优雅交接排空在途工作·冲刷最后快照·释放租约,下一任立即以 epoch+1 开始并拿到全部写入;崩溃只丢最后快照之后的写入(声明的 RPO)而谱系完好;冲刷失败时继续服务并保留租约,存储恢复后完成且含期间写入;放弃立即释放且不冲刷;排空期间在途工作完成并被确认而新工作被拒(TenantDraining),随后交接含该写入;经句柄忘记删除全部副本与本地文件、句柄关闭、再打开为下一 epoch 的空账本;关闭路由器逐租户冲刷交接并拒绝新打开/生命周期:失去租约后句柄永久结束并离开登记、拒绝工作、他人持有期间无法重开,恢复失败则归还租约且不服务;真实定时器下后台续约可跨越两个以上租期而 epoch 不变,周期快照一次一个且序号连续,同时请求的快照串行执行;事件只含组织与 HMAC 租户 id·epoch·错误码,无个人数据;另对源码逐点变异 25 处均使套件变红(其中一处暴露了对 better-sqlite3 只读不可配置属性使用 Proxy 的缺陷并促成改用外观对象;交接排空期间再打开该租户报 TenantDraining 而非「被本副本持有」,消费者调用 ledger.close() 不得关掉路由器持有的账本);全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-state-router-tests.ts) || FAIL=1

echo
echo "=== 92. AaaS 租户状态层故障注入演练(#674 A1.4,docs/rfc/aaas-rfc.md §4.6 与 §7、#275 验收清单;模拟触发演练,工程证据,对 A3/A4 不算数;位于内核之外:四个真实子进程各用独立 state root,经同一份 SQLite 租约文件与同一个持久目录竞争两个租户并持续写入·每 120ms 快照;演练 SIGKILL 击杀 owner 两轮(各自被接管)·SIGSTOP 把一个 owner 冻结到租约之后再 SIGCONT(恢复时租约存储对它停顿之后的续约应答迟缓,于是只有本地闸挡在它与写入之间:恢复后其本地闸拒绝,下一任继续)·SIGTERM 优雅交接;校验者接管后逐租户对照各副本落盘日志:I1 租约 epoch 连续无重复/I2 每个 epoch 至多一个写者/I3 下一次授予之后没有任何确认(真实时钟下本地闸生效)/I4 恢复出的账本完好·只含本租户·恰等于持久副本所描述的谱系——谱系中每个被钉住的快照恰好含有其开始之前已确认的写入,且无任何其他 epoch·副本·租户的写入/I5 优雅交接的 epoch 一条不丢,崩溃的 epoch 只丢最后一次快照之后的尾部/I6 两个租户互不可见;优雅交接时还有一个消费者经它所持有的账本继续写入(在被排空的 runAsync 里写,括号结束后再试一次必须被带类型的 draining 错误拒绝),对象存储对镜像上传较慢、租约存储对停顿之后的续约应答较慢,冻结 owner 恢复后的拒绝与逐链接检查都被断言;另对源码逐点变异 5 处(本地闸·租约无 CAS·epoch 不前进·谱系取最旧·交接不冲刷)均使演练变红(tenant-state-drill-mutations.json,由 mutation-check.ts 在临时克隆里执行);;另有一个确定性子场景(tenant-state-drill-shared-owner-tests.ts):只起一个副本使它同时拥有两个租户,击杀后两条租约记录仍写着这个已死的副本(死的 owner 不释放租约,只在过期之后才被别的副本接管),随后三个副本接管两个租户且已确认写入不丢——它钉住「记录里的 owner 不一定是活的」这条产品事实,主演练据此在冻结前先等 b 由活着的副本服务、信号落地后复核租约仍是它) ==="
(cd ts && npx tsx scripts/tenant-state-drill-tests.ts) || FAIL=1
(cd ts && npx tsx scripts/tenant-state-drill-shared-owner-tests.ts) || FAIL=1

echo
echo "=== 93. AaaS 可信接缝与配额(#674 A2,docs/rfc/aaas-rfc.md §4.4,威胁 S-10 与 S-11;位于内核之外:租户只由 deriveSeamTenant 派生——输入是注入的认证器所担保的调用方与该组织的密钥,输出是由运行时登记簿背书的不透明 SeamTenant,字符串·解析自 JSON 的仿冒对象·强制转换·空值一律被所有配额 API 拒绝且不建账户;配额按租户·按组织并设全局并发上限:并发轮次(最窄作用域先拒绝,释放幂等,拒绝不预留任何额度)·轮次速率(滚动窗口,重试提示精确到毫秒,边界上最老条目恰好离开)·LLM token 与成本(按冻结的 ADR-20 价目表计价:新输入·缓存读·输出,别名按目标计价,无价目模型在构造时即失败,畸形计数拒收且不计费)·未上报用量的 planner 调用按配置的最坏情形计费(从不为零)·桥 job 速率(按租户与按组织,仅知组织的调用方记在组织上,非法组织 id 在建账户前被拒)·账本大小(按租户与按组织总和,forget 后移出);热点租户的 1000 次请求只放进上限内的 2 个,邻居与别的组织零影响;计数器以组织加 HMAC 租户 id 为键,不含 subject·issuer·scope;空闲账户被清扫,持有账本大小或在途轮次的不被清扫;对 23 处守卫逐一变异均使套件变红(tenant-seam-quota-mutations.json,由 mutation-check.ts 在临时克隆里执行);全离线,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-seam-quota-tests.ts) || FAIL=1

echo
echo "=== 94. AaaS 多租户 Booking Copilot 服务面对抗套件(#674 A2,docs/rfc/aaas-rfc.md §4.4 与 §7,威胁 S-1 至 S-4·S-9·S-10·S-13·S-14;位于内核之外,共享形态逐字不变;真实 HTTP·隔离 state root·凭证表充当 A3 认证器·脚本化 planner 充当模型:A 身份——请求体(顶层·request·workspace 里的 tenant·tenantId·ledgerTenant·organization·principal)被严格边界拒绝,十余个点名租户·组织·用户的 header 毫无作用,未认证与认证器抛错在任何租约·planner·配额账户之前即被拒(401 与 503),换凭证才换租户(issuer·组织密钥·subject 各自产生不同租户),路由返回的句柄与派生租户不符时拒绝服务且不写任何行/B 碰撞——task id·turn id·contextRef 全相同的三个租户各读各的行与各自的 workspace、各有一个 planner 会话,两个租户同一 task id 同一 turn 的并发请求各跑各的 flight 而不互相加入,心愿名(进而 wish id)碰撞的租户各读各的心愿池/C id——路径形·超长·含 NUL·孤立代理项·空·非字符串的 organization·issuer·subject·scope 一律 403 invalid_principal,且无目录·租约·持久对象·配额账户·planner,无密钥的组织得 403 organization_not_served,路径形 subject 只是普通租户且文件只在固定格式目录下/D 句柄——针对他人任务的回执得 TASK_NOT_FOUND 且两本账本不动,他人重放截获的请求得到自己账本里的新任务(planner 真的再跑),同租户重放逐字节返回原结果且零新行,request key 与 taskHandle 跨租户碰撞时各自绑定各自的 principal 且互不冲突(租户内同 key 异体仍冲突)/E 注入——工具参数与模型输出点名他人租户的内容什么也读不到(无租约·无行·事件里无 tenant 字段,他人账本里的标记既不在响应里也不在自己的行里,标记在对方账本里确实存在,作正对照)/F 可用性——别的副本拥有的租户得 typed 503 且不建目录,优雅交接等待在途轮次、送达,并由下一任从恢复出的账本重放,交接前丢失租约的轮次切断连接且不确认任何内容·不写任何行·释放槽位,准入与读账本之间丢失租约得 typed 503,配额在读请求体·取租约·启动 planner 之前回答 429 并带 Retry-After(并发·账本大小·token 预算),被拒租户不产生目录与租约,热点租户的 200 次洪峰全部在其自身上限被拒·planner 零开销,邻居在热点在途轮次仍被持有时即完成,顺序轮次不泄漏槽位/G 计量——未上报用量按最坏情形计,上报按冻结价目表计,未定价模型的上报按未上报计,借他人上下文上报的错置代理不向任何人计费/H 扫描与启动——任何 JSON schema 与租户账本表都没有 cookie 或凭证值字段,两种形态不能混用,探活返回租户形态的 ingress 模式且不打开租户,启动不建共享账本·运行时·planner 并先关服务器再关租户层,dsh planner 提供者把每个租户的 planner 根在该租户自己的目录;对 24 处守卫逐一变异均使套件变红(tenant-seam-mutations.json);全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-seam-adversarial-tests.ts) || FAIL=1

echo
echo "=== 95. AaaS 桥的组织维度(#674 A2,威胁 S-5 与 S-9 的桥部分;位于内核之外,发给扩展的 ExtensionJob 线上形状不变:账本——四张表都带 organization(缺省 local),客户端按(组织,client_id)·节律按(组织,站点)·事件幂等键按(组织,idem_key)为键,同一 job id 的更新与读取都限定组织,别的组织的孤儿写入被拒;两个组织永不共享节律·客户端行·事件幂等键·事件列表;每个存储方法在碰数据库之前先校验组织;旧版 bridge.db(任何地方都没有组织)就地迁移,行归入 local,键重建,重复打开幂等/队列——排队的 job 永远不会交给另一个组织的取活者,即使站点·origin·client id 全都一致;挂起的取活者不会被另一个组织的新 job 唤醒(双向),同组织的会;缺省车道只有 local;针对另一个组织 job 的回包(在飞·排队·或仅存于账本的已决 job)按未知 job 回答 404 且不写任何行,主人的 job 仍在飞并仍能被自己的回包结算;真正未知的 job id 保持原有对账,只记在调用方组织名下;心跳·统计·/status 按组织;调用方组织只来自挂载宿主,请求体与 header 里点名别的组织毫无作用;非法调用方组织(含显式 null 与缺字段)在任何状态·存储调用·心跳之前得 403;submit·forOrganization·stats·extensionConnected 拒绝坏组织;forOrganization 句柄无法被改向;recoverOnBoot 按行的组织列还原(不信负载),组织列损坏的行跳过而不是猜成 local;导航节律按组织与站点/session-search 钩子——callerOrganization 解析为 null·非法或抛错时每条路由得 403(在 bearer 校验之后而不是取代它),事件由宿主解出的组织拥有且同一幂等键每个组织各收一次,检索所用的桥被绑到调用方组织,账本冷却与单飞锁按组织,经模块端到端:一个组织的检索只被该组织的扩展领取,别的组织的回包得 404 且检索继续等待,admission 拒绝是 429 加 retry-after 且发生在任何桥工作之前,释放在 finally 里,抛错得 503,不带钩子时模块仍是原来的单车道;schema 扫描——任何桥表都放不下 cookie 值·凭证或会话密钥;对 30 处守卫逐一变异均使套件变红(tenant-bridge-org-mutations.json);全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-bridge-org-tests.ts) || FAIL=1

echo
echo "=== 96. AaaS planner 子进程的算力隔离与副本容量(#674 A2,docs/rfc/aaas-rfc.md §4.8,威胁 S-17;位于内核之外,不带 limits 构造的端口逐字不变:治理器——CPU 时间(Linux 的 HH:MM:SS 与 Darwin 的 M:SS.ss)·ps 进程表解析(KiB,畸形行丢弃不猜)·整树成员(根与后代,兄弟与陌生进程不计入)·pid 复用(根的父进程不符则不采样不击杀)·内存越界(恰在上限为界内)与 CPU 越界·同时越界先报内存·整棵树击杀且先告知所有者原因·一次越界只触发一次·各 watch 互不牵连·unwatch 幂等·采样失败不击杀且计数·tick 不重叠·处理器抛错仍击杀·非法上限拒绝·定时器自驱动·自检(读不到进程表·读取悬挂或表里没有本进程则失败;限制需要采样器时每个真实端口在启动子进程前都自检,盲的采样器让它大声失败且什么也没启动,不需要采样器的限制不检);采样器失明即关闭(被监视的根连续 N 次采样都看不到·表读取失败·表读取悬挂,都按 blind 一类越界上报且不猜着击杀,一次好的读取让计数清零,非法的失明上限与表超时被拒;谎报自己 pid 的 worker 被带类型地拆除);真实进程——堆外内存泄漏被整树 RSS 上限击杀并给出带类型原因·泄漏在孙进程里同样整树击杀·空转被 CPU 上限击杀·V8 堆上限经 NODE_OPTIONS 到达 worker(替换已有的上限而非并存,保留其它选项)且耗尽堆的 worker 是带类型的资源死亡·永不换行的单行在上限处被切断且本进程不随之增长·失控进程不拖累邻居(其间别的端口照常应答,击杀之后仍可用)·不带 limits 时环境无上限且共享治理器空闲·关闭端口时 watch 立即结束·一直没自报身份的 worker 会被报告(RESOURCE_GOVERNOR_UNATTACHED),自报了的则静默·非法上限在 spawn 前被拒·planner 把上限交给真实 worker(命令行带堆上限,其整树被监视直到端口关闭);planner——资源击杀结束轮次为不可重试的 PLANNER_FAILED 且带 resource_limit 指标,只跑一次不在新端口上重试,响应不点名上限与数字;真实 worker 树在真实 planner 轮次里泄漏被击杀·应答·回收;租户 planner 提供者交付默认上限且部署可自设;副本容量——maxOpenTenants 满时拒绝新租户而不取租约不建目录,已持有的租户照常服务,交接释放槽位,突发并发打开不会越过上限(正在打开的也计数),上限未生效(软上限声明为未知)时不变,非法上限在构造时拒绝,HTTP 边界是带类型的 503,不带重试提示也不点名上限;对 40 处守卫逐一变异均使套件变红(tenant-compute-isolation-mutations.json);全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-compute-isolation-tests.ts) || FAIL=1

echo
echo "=== 97. AaaS LLM 凭证 broker(#674 A2,docs/rfc/aaas-rfc.md §4.8,威胁 S-18;位于内核之外,不带 broker 的 planner 逐字不变:构造——相对或非 http 的 URL·URL 里带凭证·空密钥·非正数·不朴素的路径一律拒绝;ticket——只在 broker 运行时存在,每张是不同的随机 bearer,地址是回环;转发——带真实密钥,丢弃 ticket·cookie·其它 key·租户 header·查询串,上游路径按适配器的方式构造(各种 base),流式边到边转而不是攒到结束;无有效 ticket(缺·错·真实密钥·已撤销·已过期·超长)一律 401 且永不到达上游,有效 ticket 不受拒绝影响;只放行白名单内的 POST;每张 ticket 的请求数·并发数·请求体大小(声明的与未声明长度的)有界;重定向是失败,密钥绝不发往别处;上游失败按失败交给子进程(上游的错误体从不转发——回显了所收到凭证的上游也只换来映射后的错误码与类别,状态码与数字形式的 retry-after 保留,各状态到类别的映射逐一核对;成功响应里上游自己的 header(set-cookie 等)一概不到子进程;不可达 502,静默 504,中途被切断则子进程连接出错而非干净结束);子进程消失则上游请求随之取消;撤销 ticket 会切断它已打开的流并取消上游请求,上游尚未应答时子进程立刻得到 401 ticket_invalid;交给子进程的端口限制连接数,丢弃一直不发字节或始终发不完 header 的连接,而比这些定时器更慢的真实请求照常被服务;用量从流和普通响应里度量,缓存映射与适配器一致,畸形数字不计量;不该计量的一律不计(无 usage·上游错误·无 model·非 JSON,计量器抛错不影响响应);ticket 互相独立;stats 如实,关闭后一切停止;真实 GatewayChatAdapter 经 broker 不加改动即可工作;子进程托管——给定 broker 时交给子进程的环境既无密钥也无 base URL(即使环境提供了两者),环境里的 LLM_API_KEY 与 LLM_BASE_URL 被显式移除(在真实 worker 上验证,并有不移除就会泄漏的对照),用量在 [DONE] 帧处上报(上游不关流、子进程在 [DONE] 后取消也被计量,完整的流不算失败),签发时顺带清扫过期 ticket,建不起来的端口不留下 ticket,没有 broker 时仍要求密钥,broker 不承载的路线被拒;一次真实 dsh 运行经 broker 产出决策,上游只被 broker 以密钥调用,planner 关闭时 ticket 随之撤销;租户——实测用量记到发起调用的租户而不是最坏情形,两个租户同时各记各的,在调用之外签发的 ticket 不向任何人上报,提供者交给 planner 的是绑定租户的签发器而不是 broker 本身,租户形态的真实 dsh planner 没有 broker 就构造不出来;对 41 处守卫逐一变异均使套件变红(tenant-egress-credentials-mutations.json);全离线,本地 HTTP 服务充当上游,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-egress-credentials-tests.ts) || FAIL=1

echo
echo "=== 98. AaaS prompt 缓存分区(#674 A2,docs/rfc/aaas-rfc.md §4.8,威胁 S-16;位于内核之外,共享形态逐字节不变:标签——对同一租户与密钥确定,恰为 HMAC-SHA256(密钥,上下文,0x00,租户 id) 的前 128 位,形如 pc- 加 32 位十六进制,随租户与组织密钥而异,与账本租户 id 域隔离(彼此无法读出),短密钥与畸形租户 id 被拒,只有格式正确的标签能进入提示;布局——同一租户同一内容的提示逐字节相同(自己的缓存保持温热),两个租户相同内容共享的前缀很长(各租户共用的指令块)且不含任一标签、止于标签的数字之内、不含任何载荷字节,且与所发内容无关(包括内容模仿标签行),不同租户即使内容相同也在载荷之前分开而同一租户则整个指令块与标签都是自己的前缀,标签在时间锚与指令之后、载荷之前且只出现一次,去掉租户提示里的标签行恰好得到共享形态的提示,格式错误的标签在构造 planner 时就被拒绝(早于任何提示);接线——租户层按组织密钥为每个租户派生标签且每个租户只派生一次,请求体与 header 点名某个标签毫无作用(体被严格边界拒绝),dsh 提供者把租户自己的标签交给 planner 而部署级的标签替换不了它;对 13 处守卫逐一变异均使套件变红(tenant-prompt-partition-mutations.json);全离线,不触网,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-prompt-partition-tests.ts) || FAIL=1

echo
echo "=== 99. AaaS executor 宿主浏览器的组织绑定(#674 A2,docs/rfc/aaas-rfc.md §4.8,威胁 S-19;位于内核之外,不带钩子时行为不变:单组织形态下所有调用方都是 local 且使用宿主浏览器;宿主浏览器只为持有该登录态的组织服务,别的组织在碰浏览器之前就被拒绝;调用方无法自选组织——请求体·header·查询串点名别的组织毫无作用,点名另一个组织也不能挪动所有者;宿主解不出的调用方(null·路径形·大写·空串·抛错·未知)一律 403 organization-unresolved 且什么也没观察;bearer 先于一切检查,错或缺的 key 永不询问宿主,未配置 key 仍 fail-closed;服务多个组织的部署必须点名宿主浏览器属于谁(注入了组织感知观察器除外),非法组织 id 被拒;注入的观察器在多组织形态下每次请求都被告知调用方组织且不受宿主浏览器组织约束,单组织形态下收到的请求保持原来的形状(不含 organization);缺省所有者是 local,请求校验仍排在前面;是 JSON 但不是对象的请求体(null·数组·数字·字符串·布尔)对单组织与多组织形态都是 400,进程不退出;对 12 处守卫逐一变异均使套件变红(tenant-executor-binding-mutations.json);全离线,浏览器是个探针,不开任何真实会话) ==="
(cd ts && npx tsx scripts/tenant-executor-binding-tests.ts) || FAIL=1

echo
echo "=== 100. AaaS 容量探针 smoke(#674 A2,docs/rfc/aaas-rfc.md §3.4 触发条件 4;docs/ops/aaas-capacity-baseline.md 的数字由同一脚本的完整运行产出:smoke 形态只断言正确性——全部租户都打开,关闭后描述符归还,每个租户都已刷盘,恢复后的账本恰含所写的行;从不断言速度;临时 state root,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-capacity-probe.ts --smoke) || FAIL=1

echo
echo "=== 101. AaaS 交接正确性(#674 A1 后续,docs/rfc/aaas-rfc.md §4.2 第 6 条,威胁 S-6 与 S-12;一次独立审查指出 A1 的优雅交接会丢失已确认的写入:H 交接——在最终镜像取走之后经账本写入的内容被拒绝(带类型的 draining 错误),而不是被确认后丢失,后继 owner 的账本含有每一条已确认的写入;最终刷盘期间账本视图对读写都关闭,刷盘失败则重新开放并继续服务;租约失效之后才落地的刷盘按失败报告(FencedError、不发 flushed 的 released 事件,'snapshot_failed' 与成功区分),后继在上传期间接管时它保留自己钉住的基线;排空在途工作期间租约持续续期(真实计时器:工作长于租约时交接仍把它刷进最终镜像);交接失败后恢复服务不会产生第二条续期链;被 abandon 抢先的交接保持 abandon(不刷盘、不复活句柄);V 受守卫的数据库——exec 与 defaultSafeIntegers 等返回数据库本身的方法不再交出原始数据库,租约失效后链式调用仍被拦;F forget——正在进行的快照上传先完成再随其余副本一起被删(存储里不剩租户的镜像、清单或基线,本地文件也不剩),forget 开始后请求的快照被拒;O 观察者——抛错的 onEvent 不会让 openTenant 失败也不会占住租约;L 本地文件——刷完一切的交接删除本副本的本地账本文件,被放弃的租期保留文件,直到同一副本上的下一次 open 用持久副本替换它;D 排空——排空有截止时间(永不返回的在途调用让交接以带类型的 DrainTimeoutError 被拒、发 drain_timeout 事件、租户继续服务),close() 同时交接多个租户使一个卡住的租户不拖住后面的(drainTimeoutMs 与 closeConcurrency 的非法值被拒,并发为 1 时回到逐个交接),abandon·forget·租约丢失都会结束一个正在等待的交接,排空期间新来的调用被带类型的 draining 错误拒绝而在途工作照常完成并进入最终镜像,abandon 进行中的调用同样被拒;R 续期——交接失败后恢复服务,即使某次续期还没返回也不会再起第二条续期链;T run()——返回 promise 的回调被拒绝,它留下的 promise 不会变成未处理的 rejection;F 补充——forget 与正在刷盘的交接竞争时获胜(交接不释放租约、不报已刷写),forget 等待上传期间持续续期因而不会被围栏,等待期间的调用得到带类型的 draining 错误,期间的 abandon 不会把租约从它脚下释放、第二次 forget 被拒,abandon 进行中的 forget 同样被拒,forget 只删自己抬高的下限及以下的 epoch(期间接管的后继保住自己写的内容),关闭路由器时会等待正在进行的 forget;V 补充——视图上的 db.close() 不会关掉路由器自己的连接,原始数据库不会经属性描述符泄漏,视图只读且不能被冻结或改原型;S 作废 epoch——打开曾被 forget 的租户时在 open 旁边清扫被取代的 owner 在 forget 之后才上传的副本,而不碰别的租户,清扫失败不会让 open 失败、下次 open 再扫;P 路径——forgetTenant 拒绝不是该租户自己的目录且删除的就是检查过的那条路径(symlink 后的 .. 带不走它),丢弃本地账本同样受守卫,按前缀删除只接受完整分段(acme/ 带不走 acme2/),共用同一个 state root 的两个副本中后继的恢复换了文件、旧写者被围栏;对 48 处守卫逐一变异均使套件变红(tenant-state-handoff-mutations.json);全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-state-handoff-tests.ts) || FAIL=1

echo
echo "=== 102. AaaS 租户路由器的空闲释放(#674 A3,docs/rfc/aaas-rfc.md §4.8(g);位于内核之外,不带 idleReleaseMs 构造的路由器逐字不变:到点释放走的是现有 handoff 的平凡路径——排空·最终快照·释放租约,不发明第二条销毁路径;空闲=无在途 runAsync 工作且距最后一次经句柄的活动(run·runAsync·受守卫账本上的任何调用)超过阈值,由注入的单调时钟裁决,定时器只负责唤醒;满载副本在空闲租户到点释放后新租户即可打开,槽位未释放前仍抛 ReplicaAtCapacityError;在途工作绝不被打断,租户在工作结束后的下一个完整空闲周期才被释放;活动把空闲周期从头重计;空闲交接失败(存储断开)的租户继续服务,不早于又一个完整空闲周期才重试;idleReleaseMs 为 0 或缺省时行为不变,非法值在构造时拒绝;全离线,手摇时钟裁决·真实定时器只唤醒,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-router-idle-release-tests.ts) || FAIL=1

echo
echo "=== 103. AaaS 状态层可观测性骨架(#674 A3,docs/rfc/aaas-rfc.md §4.5;位于内核之外,纯新增,零第三方依赖:进程内 hub 的订阅面携带全部九种 RouterEvent·typed 的写门围栏拒绝·配额 429 拒绝(scope·dimension·limit·重试提示,不落明文主体)·open-slot gauge·持久副本发布的 lag 钩子(DurableStore 不带时间元数据,由调用侧在 publishSnapshot 前后测量,失败以 seq null 结清)·planner 启动闸门的 boot_admission 记录(排队深度·启动中树数·等待·录取与拒绝,副本级不带任何键),快照按事件类型·围栏原因·配额维度与启动闸门结果分桶计数;键一律是 HMAC 租户 id 与组织 id(启动闸门记录不带键),无 PII;单回调的 onEvent/onFence/onRefusal 槽位由组合器合并 hub 与部署自己的观察者而不改任何签名,抛错的观察者或订阅者绝不改变层的结论;配额拒绝点与路由器 onFence 通向租约的接线在不改既有行为与签名的前提下最小完成;全离线,手摇时钟,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/aaas-observability-tests.ts) || FAIL=1

echo
echo "=== 104. AaaS 签名断言鉴权器骨架(#674 A3.1,docs/adr-expansions.md §8.27,docs/design/aaas-security-design.md S-7·S-8·S-14;位于内核之外,零第三方依赖,只新增断言鉴权器与最小接线:CallerAuthenticator 的签名断言形态——按组织取验签密钥(注入的 AssertionVerificationKeyring,与派生租户的 OrganizationKeyring 分离,不是同一份密钥材料),格式参数化(注入 AssertionFormat 的 parse+verify,线上格式未定,测试里的 ref1 参考格式明确标注未决·仅供测试),时效(注入时钟,默认零时钟偏差,可选偏差有 MAX_CLOCK_SKEW_MS 上界,最长寿命默认 5 分钟并强制),请求摘要绑定(方法·路径·原始请求体字节的 SHA-256;server 以惰性 readBodyOnce 至多读一次请求体,把同一缓冲交给 turn handler 解析;header-only 鉴权器与共享 bearer 形态不读体,配额拒绝仍先于读体),常量时间比较;解析失败·缺字段·未知组织·验签失败·过期·摘要不符·读体失败一律返回 null 不抛出;S-8 用组织 A 的密钥签发声称组织 B 的断言被拒(正对照用 B 自己的密钥被接受);S-14 过期断言与换方法·换路径·换请求体被拒;篡改断言任一字符被拒;换一种格式实现骨架仍成立;原共享 bearer 形态与 A2 对抗套件不变;全离线,手摇时钟,真实 HTTP 跑在隔离 mkdtemp,不碰任何共享状态;mutation 清单 tenant-assertion-authenticator-mutations.json 的 21 处变异各自使其变红) ==="
(cd ts && npx tsx scripts/tenant-assertion-authenticator-tests.ts) || FAIL=1

echo
echo "=== 105. AaaS 恢复守卫与保留窗口(#674 A3.2,docs/rfc/aaas-rfc.md §4.3,docs/adr-expansions.md §8.27,威胁 S-12;位于内核之外,零第三方依赖,默认恢复路径逐字不变:保留窗口配置面 declareRetentionWindow({ retentionMs }) 只接受正整数毫秒并冻结,零·负·小数·NaN·Infinity·非对象一律 RangeError,且没有全局/环境变量形态的窗口;显式回退守卫 resolveRollbackPoint——未声明窗口一律拒绝(GOTRY_TENANT_RESTORE_WINDOW_UNDECLARED),目标 epoch <= forgottenAtEpoch 一律拒绝(GOTRY_TENANT_RESTORE_CROSSES_FORGET,即使仍在窗口内、即使被暂停的旧 owner 晚传的副本还物理存在于持久存储里——S-12 的守卫点),目标 epoch >= ownEpoch 或非正整数引用拒绝(GOTRY_TENANT_RESTORE_TARGET_INVALID),目标清单/镜像缺失或畸形拒绝,镜像经既有 parseManifest + verifyCandidate 校验(翻转字节即 GOTRY_TENANT_RESTORE_INVALID,不另写校验路径),目标是当前最新已验证快照拒绝(GOTRY_TENANT_RESTORE_TARGET_NOT_EARLIER),nowMs - createdAtMs > retentionMs 拒绝(GOTRY_TENANT_RESTORE_OUTSIDE_RETENTION,边界恰等于窗口放行、多 1ms 拒绝,未来时间戳为负龄放行);restoreTenantLedgerTo 经既有 applyRestoreResolution 落盘并钉 base.json(与 restoreTenantLedger 共用替换/打开路径),回退后账本等于目标快照、base.json 钉目标、epoch 递增,下一任沿钉住的基线走;被围栏的持有者在任何持久读取之前被拒;另对守卫逐点变异 12 处均使套件变红(tenant-restore-guard-mutations.json,由 mutation-check.ts 在临时克隆里执行);默认 restoreTenantLedger 与 §90 的 27 个断言逐字不变;全离线,手摇时钟,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-restore-guard-tests.ts) || FAIL=1

echo
echo "=== 106. AaaS MySQL 租约存储适配器(#674 决策 Q3,docs/rfc/aaas-rfc.md §4.2 与 §8.1;位于内核之外,state-ledger.ts 零 diff,hotel-be 真实库零触碰:MySqlLeaseStore 一行一租户,单事务 + SELECT ... FOR UPDATE 行锁,过期判定用 MySQL 服务端时间 UNIX_TIMESTAMP(NOW(3))*1000(行锁拿到之后才读时钟,不依赖调用方机器时钟),事务设为 READ COMMITTED 以免缺失行的间隙锁让两个副本在插入时死锁(输家拿 ER_DUP_ENTRY 重试,随后看见赢家的租约),acquire 仅当无记录或已过期才成功且 epoch n→n+1,持有中(含自己)抛 LeaseHeldError(带当前 record),renew 保持 epoch 且仅当前未过期持有者成功,release 立即过期且保留 epoch,markForgotten 仅当前持有者可抬高遗忘下限;存储级不变量由 MySQL 触发器承担(epoch 只能 +1、遗忘下限永不回退、租约行永不删除),schema 初始化为显式 ensureSchema()(F-4 已于 2026-12-22 由 owner 拍板:DBA/迁移脚本以特权角色建表与三个不变量触发器,应用角色只 SELECT/INSERT/UPDATE;print-mysql-lease-ddl.ts 不连库同源打印 DBA SQL,构造不建表);mysql2 3.27.0 精确钉版,池注入、零环境变量开关、类型级 import 使插件运行时不依赖 MySQL 驱动;离线契约断言始终可跑(schema 文本/保留字 key 处处加反引号/参数校验在任何 I/O 之前/错误映射纯函数/DDL 打印器输出与重定向到文件逐字节一致),真实 MySQL 半套由 GOTRY_MYSQL_TEST_URL 门控,未设置时打印结构化 SKIP 并 exit 0(CI 无 MySQL),可选 GOTRY_MYSQL_TEST_SCHEMA_URL 用特权连接跑 ensureSchema() 而应用连接只有 DML 授权(在 log_bin=1 且 log_bin_trust_function_creators=0 的前提下通过,应用自建触发器被 ER_BINLOG_CREATE_ROUTINE_NEED_SUPER 拒),设置时全量跑 runLeaseStoreConformance(真实 sleep)+ 两个独立池并发 acquire 争用(每轮恰一赢家、epoch 严格递增)+ release/renew/forget 跨连接语义 + 服务端触发器拒绝违规语句 + 断连映射 LeaseStoreUnavailableError + 三个故意破坏的 store 让具名检查变红) ==="
(cd ts && npx tsx scripts/mysql-lease-conformance-tests.ts) || FAIL=1

echo
echo "=== 107. AaaS 可观测 metrics sink(#674 A3,docs/rfc/aaas-rfc.md §4.5;位于内核之外,纯库、零第三方依赖、不改 observability.ts 既有语义:ObservabilityHub 的记录按租约键(HMAC 租户 id 与组织 id)与事件维度聚合,渲染为 Prometheus 文本导出 0.0.4——每个指标族都有 # HELP 与 # TYPE,样本行按标签值稳定排序,同输入逐字节相同;覆盖 router 事件按 type·围栏按 reason·配额拒绝按 scope 与 dimension·open-slot gauge·持久副本发布计数/失败计数/延迟 last 与 max·启动闸门的 admissions/refusals/queue_depth/trees/wait last 与 max 六族(全部无标签,副本级);maxTenants 在构造时校验为正整数,之外的租户折叠进 __overflow__ 桶,非法或不带租约键形状的 key(原始 owner·路径·邮箱·URL)同样进 overflow,渲染里不出现任何非 HMAC 标识;sink 内部抛错被吞掉,不影响 hub 计数与层结果,unsubscribe 幂等;不读环境变量、不建连接、不写文件;另对 20 处守卫逐一变异均使套件变红(tenant-metrics-sink-mutations.json,由 mutation-check.ts 在临时克隆里执行);全离线,手摇时钟,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-metrics-sink-tests.ts) || FAIL=1

echo
echo "=== 108. AaaS S3 兼容持久副本绑定(#674 决策 Q4,docs/rfc/aaas-rfc.md §4.3;位于内核之外,state-ledger.ts 零 diff,零新增第三方依赖:S3DurableStore 是 DurableStore 契约的对象存储形态,键与前缀校验复用目录实现的 assertDurableKey/assertDurablePrefix/assertDurableDeletePrefix;唯一的写是带 If-None-Match: "*" 的条件 PUT(200/201 创建·412 与 409 报告键已存在·其它状态码一律 DurableStoreUnavailableError,没有无条件覆盖写这种退路),读取 200 返回原字节·404 返回 null(写明 NoSuchBucket 的 404 是故障而不是缺键),列举沿 ListObjectsV2 的 ContinuationToken 翻页取全并排序,按前缀删除先校验整段前缀再列举、以每批至多 1000 个键调用 DeleteObjects 并在任何一批报错时整次失败;SigV4 由 node:crypto 自算(规范化请求·待签字符串·派生密钥·HMAC,体哈希进 x-amz-content-sha256,时间进 x-amz-date),HTTP 用平台自带 fetch;每个请求有注入的截止时间 timeoutMs(AbortController 一直生效到读完响应体,超时·连接失败·异常状态码均抛 DurableStoreUnavailableError 并带 cause,失败信息不泄漏凭据),不重试、不跟随重定向;endpoint·桶·region·凭据·寻址方式(path / virtual-host)·截止时间全部显式注入,产品代码零环境变量,不做桶的自动创建;离线契约断言始终可跑(公开 AWS SigV4 测试向量与五个由独立签名器 botocore 钉住字节的 S3 请求·请求形状·任何 I/O 之前的键校验·状态码映射纯函数·凭据不泄漏·截止时间·翻页·批量删除,对着回环 HTTP 服务器),真实半套由 GOTRY_S3_TEST_ENDPOINT 门控,未设置时打印结构化 SKIP 并 exit 0(CI 无对象存储),设置时跑完整 runDurableStoreConformance + 第二次 putIfAbsent 同一键返回 false 且字节仍是第一次的 + list 翻页(>1000 个对象)+ deletePrefix 只删整段前缀不碰 acme2/ + 不可达·静默·缺桶均在截止时间内报不可用且不建桶 + 一个忽略条件头的故意写坏的绑定让具名检查变红;GOTRY_S3_TEST_EXPECT_UNAVAILABLE=1 是「存储已停」的故障形态) ==="
(cd ts && npx tsx scripts/s3-durable-store-tests.ts) || FAIL=1

echo
echo "=== 109. AaaS planner 启动准入闸门(#674,docs/rfc/aaas-rfc.md §4.8,docs/ops/aaas-capacity-baseline.md;位于内核之外,零第三方依赖,不带 bootAdmission 构造的端口逐字不变:副本同一时刻至多 maxConcurrentBoots 棵 planner 树处于启动中,其余先到先得排队且队头不满不放行,等待不占树自己的 5s 启动预算——真正卡住起不来的树仍如实报 PLANNER_BOOT_TIMEOUT;启动预算默认 5 s、关闭时限默认 2 s、轮次时限默认 12 s、对不出声的 run 默认等 8 s 都被钉住,显式选项 bootBudgetMs 与 cleanupDeadlineMs 原样到达任务树与预热树两棵;等待超过 maxWaitMs 或调用方 signal 中止得带类型的可重试拒绝 PlannerBootAdmissionRefused(waitedMs·queueDepth·retryAfterMs=排队位次×槽位平均占用÷并发上限并封顶 maxWaitMs),拒绝发生在任何 scratch 目录·票据·进程·端口之前,零泄漏,重试即得;lease 按树计数(生产预热=两棵一起取,永不持一槽等另一槽),各自握手 settle 即还槽且幂等;闸门自身——突发 40 调用不越上界·严格先到先得·需要更多槽的队头阻塞整队·弃队(signal 中止)即清且不计槽·release/releaseTree 幂等不越零·构造参数与永不可采纳的树数在门口被拒·抛错的观察者不改结论;真实端口(真实进程,指向无人监听的地址,零模型调用)——不带闸门两端口同时起且同进程的闸门零感知·带闸门先到先得起且等待者无进程无目录·卡住的树用满全部预算后报 HARNESS_BOOT_TIMEOUT 并还槽·被拒者零进程零目录零票据且槽位释放后重试即得·生产预热按两棵计且各自 settle 即还·关未启动的端口还槽;planner 轮次——被拒轮次结算为可重试的 PLANNER_BOOT_ADMISSION_REFUSED(指标 boot_refused 带 bootWaitMs 与 retryAfterMs,服务进程落一行结构化日志)且零启动、原会话重试即得树、卡住的树仍 PLANNER_BOOT_TIMEOUT(指标 boot_timeout)、轮次自身 deadline 在排队中过期得拒绝而非 provider 超时、planner 关闭取消排队轮次(planner_closed);配额关系——并发轮次许可无 TTL,排队期间一直持有直到响应结束才释放(速率窗口条目会老化而许可不会),闸门拒绝不是 QuotaExceededError(无 Retry-After 的 429 语义),配额拒绝的轮次到不了闸门(429+Retry-After 时闸门 admitted 不变);可观测——闸门 onEvent 接 ObservabilityHub 新记录 boot_admission,MetricsSink 渲染 admissions/refusals/queue_depth/trees/wait last/max 六族(无标签),畸形数字不改渲染;32 端口两态对照的真实启动证明(生产预热开·无模型调用)是单独脚本 planner-boot-admission-proof.ts,手工运行不入全量回归;全离线,隔离 mkdtemp 与隔离 TMPDIR,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/planner-boot-admission-tests.ts) || FAIL=1

echo
echo "=== 110. AaaS 预热树每副本一次(#674,docs/ops/aaas-capacity-baseline.md §2.3;位于内核之外,零第三方依赖:预热树与任务树同时起,它买的是之后端口读到的页缓存,所以每副本进程至多一棵就保住收益而不必让每个端口付两棵树的冷启动 CPU 与常驻内存;三态——默认(环境变量未设)每副本一次、=0 关且逐字不变、=always 每端口一棵且逐字不变,其余任何已存在的值一律保持每端口一棵(今天的行为);显式选项 warmup 优先于环境变量,非法选项在构造前被拒;环境变量解析、令牌消耗、槽位数、off/always 逐字不变、端口生命周期与票据/临时目录不变逐项断言;令牌是进程级(一个服务进程就是一个副本),预热树被尝试即消耗——起失败后下一个端口不重试预热,否则坏掉的预热会让每个端口又起两棵树;没走到起预热树的端口(闸门拒绝·调用方中止·配置错误)把令牌还回去,副本仍预热一次;槽位按端口要起的树数在 acquire 之前一次取齐(起预热树取 2,只起任务树取 1),任何失败路径都归还;闸门过小(容不下两棵)在 planner 启动时即拒,且按模式而非按令牌状态判定;给套件留了可检视与可重置的口子;全离线,真实进程指向无人监听的地址,零模型调用,隔离 mkdtemp 与隔离 TMPDIR,不碰任何共享状态;32/64 端口的真实启动证明是单独脚本 planner-boot-warmup-proof.ts,手工运行不入全量回归) ==="
(cd ts && npx tsx scripts/planner-boot-warmup-tests.ts) || FAIL=1

echo
echo "=== 111. AaaS 生产组合根接线(#674,docs/rfc/aaas-rfc.md §4.8,docs/ops/aaas-capacity-baseline.md §3;位于内核之外,零第三方依赖,state-ledger.ts 零 diff:多租户组合入口 createDshTenantPlannerProvider 默认构造一个副本级 PlannerBootGate 放进每个租户 planner——一次调用=一个副本=一个闸门,配置来自环境变量 GOTRY_BOOKING_COPILOT_BOOT_ADMISSION(默认 on;off 则不构造,端口选项逐字不变)·MAX_CONCURRENT_BOOTS(默认 4)·MAX_WAIT_MS(默认 8000),留一个可注入的 env 形参;调用方已在 base.bootAdmission 给了闸门就用调用方的、不再构造;非法值(模式既非 on 也非 off、两个数字不是正整数)在构造 provider 时就抛带名字的错误,早于任何子进程;永远录取不了任何端口的配置(生效的预热模式不是 off 而 maxConcurrentBoots<2)同样在构造时失败,沿用 planner 自己的名字 booking_planner_boot_admission_too_small,预热模式按 planner 自己的解析口径判定,两处一致;maxWaitMs 不小于轮次时限不算错(短队仍能被服务),但启动时落一行结构化日志写明生效的 maxConcurrentBoots·maxWaitMs·轮次时限·maxWaitMs 是否不小于轮次时限;单租户共享形态不动;注入的 createPlanner 照常拿到闸门与 onMetric;可观测——闸门事件接到调用方可选给出的 ObservabilityHub 再进 MetricsSink(六族无标签),没有 hub 时闸门照常工作,provider 暴露 snapshot() 供 operator 只读;出厂配额对齐实测——globalConcurrentTurns 64→16、organization.concurrentTurns 16→8,其余数字逐项钉住不动,且两个上限按作用域如实生效(组织第 9 个轮次是组织级拒绝、节点第 17 个是全局拒绝);计费——闸门在启动任何东西之前就拒绝的轮次(轮次指标 outcome=boot_refused 且 harness 运行数与模型步数都为 0,按 planner 对这一轮给出的事实判定而不是按错误码猜)不计最坏情形,普通未上报轮次照旧计费,更早的未上报尝试之后才被拒(闸门拒绝的是重试的新端口)照旧计费,租户之外上报的指标不落到任何人头上;真实租户 planner 被传入 onMetric 后不再自己写 [booking-copilot] planner metric: 那一行,组合根替它写,逐字保留;全离线(仅 R 一项起真实进程指向无人监听的地址,零模型调用),隔离 mkdtemp 与隔离 TMPDIR,不碰任何共享状态;32 租户生产路径的真实启动证明是单独脚本 tenant-boot-admission-wiring-proof.ts,手工运行不入全量回归) ==="
(cd ts && npx tsx scripts/tenant-boot-admission-wiring-tests.ts) || FAIL=1

echo
echo "=== 112. AaaS 闸门拒绝的重试提示送达 HTTP 调用方(#674,docs/rfc/aaas-rfc.md §4.8,docs/ops/aaas-capacity-baseline.md §2.6,docs/adr-expansions.md §8.23;位于内核之外,零第三方依赖,state-ledger.ts 零 diff:surface 错误事件新增唯一可选字段 retryAfterSeconds——整秒、至少 1,取自 planner 这一轮类型化拒绝的 retryAfterMs,换算 Math.max(1, ceil(ms/1000)) 与 QuotaExceededError.retryAfterSeconds 给 Retry-After 头用的同口径——只有 PLANNER_BOOT_ADMISSION_REFUSED 带,schema 以错误对象上的 if/then 把这条写成机器规则;其它错误码的错误事件逐字节不变(带不带决策级提示都一样),retryable 仍是 runtime 一直写下的值,版本仍是 booking.surface、schema 哈希按 ADR-23 仍是诊断值并随工件重算;事实通道是决策级的 retryAfterMs(毫秒,闸门给的原值),runtime 消费它而它绝不成为事件字段,planner 自己写进 error 的提示不是这一轮的类型化拒绝而被丢弃,不是正整数毫秒的提示同样被丢弃;决策 error 的其余键原样保留,未知字段照旧被拒、调用方收到 INVALID_EVENT;持久批次逐字节重放、提示在内、零新行;流开始之前的 tenantRejection 不动,仍是 Retry-After 头;真实路径 E——进程内多租户 server + 真实 createDshTenantPlannerProvider + 真实 planner + 真实端口 + 真实 broker,第一个租户的两棵树用永不握手的假 dsh CLI 占满启动槽,第二个租户以 maxWaitMs=250 被拒,HTTP 错误事件的 code 与提示齐备且提示等于闸门自己给出的数字换算,零残留进程;全离线,零模型调用,隔离 mkdtemp 与隔离 TMPDIR,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-boot-refusal-retry-hint-tests.ts) || FAIL=1

echo
echo "=== 113. AaaS 持续负载与浸泡的回归形态(#674,docs/ops/aaas-capacity-baseline.md §2.8;完整形态是手工运行的 tenant-sustained-load-probe.ts,本节只跑它的 --smoke:进程内多租户 server + 真实 createDshTenantPlannerProvider(环境什么都不说,于是默认闸门 4 / 8000 ms、每副本一棵预热树)+ 真实 planner + 真实端口 + 真实 broker,上游是绑在回环上的本地假 provider——按仓库自己的 gateway-chat 适配器期望的协议回一个合法的 typed 只读动作工具调用 booking_run_search,零真实模型调用、零云调用、零外网请求、不读任何凭据文件;2 个租户各 2 轮,断言正确性与零残留(--smoke 把一棵树的启动、不出声的 run、一轮、关闭后树的消失与看一眼进程表的时限都放到 120 s,只用来结束挂起:出厂的 5 s、8 s、12 s、2 s 与 3 s 是给真实用户定的,在忙机器上会让快慢决定结果;事后再核每次启动没超过 5 s、每一轮没超过 12 s,机器忙时按它比空闲时慢的倍数放宽;完整形态量的仍是出厂时限):每轮都得到预期的 typed 决策(search.run)、真实端口确实经 broker 调了 stub 恰好一次、每个租户自己的账本里落下了决策行、闸门全部录取零拒绝、每轮都测到握手与 provider 与计费用量且四段分解(排队·握手·provider·其余)相加不小于总时长;开头与结尾两次采样之间进程数·端口树·描述符·租户句柄·临时目录条目不增长;关闭后零 planner 树、零票据、零 planner 临时目录、隔离 state root 已删除;全离线,隔离 mkdtemp 与隔离 TMPDIR,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-sustained-load-probe.ts --smoke) || FAIL=1

echo
echo "=== 114. AaaS 副本每轮保留的回归形态(#674,docs/ops/aaas-capacity-baseline.md §2.8;位于内核之外,零第三方依赖,state-ledger.ts 零 diff:持续负载探针量到副本进程每轮保留约 57 KB 堆与一个 exit 监听器,三处产品结构各留一条且都不修剪——planner 的 closingPorts 强引用每一个关闭过的端口、端口自己的 LocalSubprocessRuntime 把 exit 钩子挂在只有 dispose 才摘掉的 cordis Context 上而 close() 只终止进程树、server 的会话表为每个停在 waiting_receipt 的任务留一条;本节断言修后的性质而不是算术:planner 关闭过的端口在 planner 仍存活时即可被回收(WeakRef + 回收器),仍可达的已退役端口照旧被 isRetiredPort 认出(工厂把退役实例递回来仍结算为类型化的启动超时);真实端口(真实进程,夹具 worker,零模型调用)关闭后 process.listenerCount('exit') 回到基线且端口本身可被回收,从未 close 的端口仍留着监听器(进程异常退出时清理子进程树的保证不变),构造中同步抛错的端口同样不留监听器(没人会去 close 一个没构造出来的端口);会话表有界——回执在阈值内回来的任务仍复用原会话,空闲超过阈值或超出每租户上限的最久未用会话被释放,被淘汰的任务下一轮由新会话正常服务且无 task_terminal 之类的副作用,有轮次在飞的会话永不被淘汰,关闭时全部释放且每个会话恰好关闭一次,非法阈值在监听器存在之前按名字被拒;需 --expose-gc,全离线,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && NODE_OPTIONS=--expose-gc npx tsx scripts/aaas-port-retention-tests.ts) || FAIL=1

echo
echo "=== 115. AaaS 租户打开上限的默认值与描述符耗尽时的副本行为(#674,docs/ops/aaas-capacity-baseline.md §2.1 与 §3;位于内核之外,零第三方依赖,state-ledger.ts 零 diff:上限——调用方显式给的 maxOpenTenants 永远优先且不读任何东西;未设时按进程软描述符上限推导 floor((soft - 256) / 3),读不到上限或推导值低于 16 时保持今天的不限;读取在构造时同步完成,至多一个子进程(先读 /proc/self/limits,读不到才问一次 sh -c 'ulimit -n'),读失败不抛错只当作未知;构造时落一行结构化日志写明生效上限与来源;上限生效时新租户在取租约或建任何文件之前被既有的 ReplicaAtCapacityError 拒绝(HTTP 边界是带类型的 503 tenant_unavailable),已打开的租户照常读·写·续期并在关闭时全部刷盘;注入的软上限使这些断言不依赖运行机器的真实上限;描述符墙(子进程里由套件自己压低软上限,本地租约与持久目录,真实 TenantRouter)——打开需要 3 个空闲描述符,续期需要 1 个,刷盘需要 3 个;不足时打开以裸的 SqliteError(SQLITE_CANTOPEN,不是 TenantStateError)失败,HTTP 边界把它答成 500 tenant_seam_failure;零余量时已打开的租户仍能读写,但续期写不进去,ttl - margin 之后读与写都被 FencedError(lease_expired_locally)拒绝,HTTP 边界是带类型的 503 带 retry-after;租约在存储里到期后续期被拒,路由器丢弃该租户并归还它的描述符,而卸下不是单调的:被丢弃者还回的描述符会让租约仍有效的租户续上并留着(所以测卸下时墙必须被按住:丢弃回调里同步收走还回的描述符,等待时长从机制推出——最后一份存储租约到期+一个续期周期+显式余量,失败时逐租户打印仍打开者的租约与续期台账);close() 在墙上一个租户都刷不掉、也不归还描述符;abandon 立刻归还三个描述符;一个描述符都不剩时新连接得不到任何 HTTP 状态,已建立的连接仍被应答;进程全程存活;本节的每个路由器都以 wallShedding:false 运行——它是墙上机制的对照,主动卸下策略本身由 §116 钉住;全离线,零模型调用,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-router-open-cap-tests.ts) || FAIL=1

echo
echo "=== 116. AaaS 撞墙时主动卸下租约未到期的租户(#674,owner 2026-12-25 item 78 拍板,docs/ops/aaas-capacity-baseline.md §2.1 与 §3,docs/rfc/aaas-rfc.md §4.8 的 S-17 行;位于内核之外,零第三方依赖,state-ledger.ts 零 diff:撞墙的判定是两半——错误形态与进程真实余量——因为实测打开与续期在墙上都是裸的 SqliteError(SQLITE_CANTOPEN),刷盘有两种形态(SQLITE_CANTOPEN,以及 publishSnapshot 的 finally 里 rmSync 抛出的 code 为空串、errno 是 libuv 值、消息含 Too many open files 的 fs 错误),而实测描述符充裕(三个空闲)时一个路径是目录的租约库会抛出一模一样的 SQLITE_CANTOPEN:只看错误码会把磁盘配错的副本上的空闲租户逐个卸下并丢写入;余量由探针打开 /dev/null 至多「该操作需要的次数」(打开 3·续期 1·刷盘 3)再全部关闭读出,读不出(null)绝不卸,两半都可注入,套件不依赖运行机器;触发后先重试一次(墙自己消了就零卸下),再按最久空闲顺序逐个卸、每卸一个就重试,成功即停;最久空闲取每租户最后活动时刻(读·写·轮次算,后台续期与刷盘不算),平手按键全序;不可卸——有 runAsync 在飞、正在交接(排空·刷盘·遗忘)、正在取镜像、租约已不成立、正在打开(不在表里),以及触发这次撞墙的那个租户自己;一个都不可卸时不做任何事并落 wall_shed_none 事件;卸下走 abandon(立刻还三个描述符、立刻归还租约、放弃最后一次快照之后的写入——实测:快照后写的 6 个事件在重新打开后只剩快照里的 4 个,另一副本可立刻以 n+1 epoch 接管);冷却 60 秒内同一租户不再被卸(wallShedCooldownMs,0 即无滞回),最坏情形是所有可卸租户各卸一次后仍失败、调用方拿到墙的错误;关闭路径(handoff 与 close)不做主动卸下;默认开启,wallShedding:false 逐字回到今天的行为且从不询问探针;每个被卸租户落一行结构化事件与一行 stderr(租户键·epoch·原因·触发它的操作与租户·错误码·最后活动时刻·空闲时长·放弃的写入数);本节断言:W 五项(两种形态·因果链有界·两半判定·各操作所需与顺序·真实探针),S 十五项注入式策略(触发条件·最久空闲顺序·不可卸被跳过·每卸一个重试成功即停·冷却·开关关闭·事件与行的形状·损失边界·租约立刻可被另一副本接管·交接与关闭不卸·两个并发只卸一次·最坏情形),R 真实低软上限子进程(真墙上打开·续期·刷盘各被卸下的租户救活,全员忙碌时只报 none,开关关闭与实测误判都不卸),H 进程内多租户 server 的 HTTP 边界(开启时新租户的轮次由卸下最久空闲者换来 200、被卸租户下一轮重新打开;关闭时同一轮次是 500 tenant_seam_failure);另对新策略的关键处逐一变异 14 处(最久空闲顺序·两半判定·无 code 的刷盘形态·忙碌/取镜像/主体不可卸·冷却·开关·默认值·损失数·交接不缓解·事件归因·每卸一个就重试·none 的计数)均使套件变红(tenant-router-wall-shedding-mutations.json,由 mutation-check.ts 在临时克隆里执行);全离线,零模型调用,隔离 mkdtemp,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/tenant-router-wall-shedding-tests.ts) || FAIL=1

echo
echo "=== 117. AaaS UAT 演练工具的失败信息不打印凭据(#674,docs/ops/aaas-uat-drill.md;仅工具:宿主驱动拼出的每一条消息都先经 aaas-uat-redaction.ts——名字含 PASSWORD/SECRET/TOKEN/KEY/CREDENTIAL 的变量(不分大小写)按名字打印成 NAME=<redacted>,驱动自己持有的密钥值无论出现在命令、子进程输出还是异常里都替换,命令其余部分保持可读;本节在真实的 DockerHostDriver 上钉住:spawn 失败时驱动自己拼的命令、非零退出时子进程的 stdout/stderr 与异常消息、预检失败与日志行、驱动自己拼的容器名与镜像名,驱动解析而不报告的探针答案不受脱敏影响(密钥值恰为 true/healthy/linux/arm64 时 isRunning、镜像平台与健康判定仍按原样);readLog 返回的副本日志只改写 JSON 行的字符串字面量——不带凭据的日志逐字节不变(含转义·空格·整数形键·非 ASCII·CRLF·撕裂的末行),带凭据的日志每行仍是原来的 JSON 且结构与数字不被改写(恰为数字或结构的凭据按日志所写保留),日志里被转义的凭据形态同样脱敏;以及规则本身(名字判定·值兜底·最长优先·短值只替换整词·幂等);另断言 ssh driver 的既有值规则被共用函数完全覆盖且多了名字规则,以及真实的 ssh driver 文件(import 共用模块·无自己的脱敏实现·readLog 走 redactJsonLines)与它的行为(PATH 上的假 ssh:节点失败时消息不带凭据、驱动解析的答案不受脱敏影响、不带凭据的日志逐字节不变、裁决里的运行说明不带凭据);不需要 Docker 与 MySQL——PATH 上的临时目录里放一个只会失败的 docker 替身,无守护进程、无网络;全离线,不读任何凭据文件,不碰任何共享状态) ==="
(cd ts && npx tsx scripts/aaas-uat-credential-redaction-tests.ts) || FAIL=1

if [ "$FAIL" -ne 0 ]; then
  echo "REGRESSION FAILED"
  exit 1
fi
echo "ALL SUITES GREEN(明细见各节;真 LLM 巡检:replay-real.ts / time-eval-tests.ts --real,ADR-11 层)"
