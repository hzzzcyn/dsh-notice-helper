# 分期计划与验收标准

> 2026-11-19 起按插件内实现重排（原 exe 方案已废弃，见 `DECISIONS.md` D1/D2）。

## 阶段 1：插件内闪窗 + 提示音（当前）

交付：
- `packages/dsh-notice-helper/lib/client.js`：观察层（沿用，投递改为同源 `fetch`）
- `packages/dsh-notice-helper/lib/index.js`：路由层（`ctx.webServer.register`）
- `packages/dsh-notice-helper/lib/presenter.js`：表现层（`flashFrame` + WebAudio）
- `packages/dsh-notice-helper/cordis.patch.yml` + `package.json`：可安装形态

验收（全部要证据，不接受"应该可以"）：
1. 装进 desktop profile 后 DSH 正常启动，宿主日志无 `[dsh-notice-helper]` 报错。
2. `GET /dsh-notice-helper/status` → 200 + JSON，`electron.available` 有明确值（true/false 都算通过，false 记进状态）。
3. 手动 `POST /dsh-notice-helper/event {"event":"attention","count":1,"title":"测试"}` → 响应 `{ok:true, flash:true}`，**主人肉眼看到任务栏按钮闪烁**。
4. 手动 `POST {"event":"clear"}` → 响应 `{ok:true, flash:false}`，闪烁立即停止。
5. 提示音：attention 时听到短音；响应与 `lastSound` 里的 `mode` ∈ `webaudio`/`beep`/`silent` 且如实（听不听得见由主人判定，不许自报成功）。
6. 真实审批一次：不手动发事件，靠页面半自动触发，闪 + 响都对。
7. 卸载（删 patch 块 + 重启）后 DSH 正常启动，仅提醒消失。
8. 全程 DSH 不崩、无未捕获异常、无端口/进程残留。

## 阶段 2：置顶卡片（0.3.0 代码完成，视觉待真机）

交付：
- `packages/dsh-notice-helper/lib/card.js`：解析 electron.exe、spawn 子进程、argv `--payload-b64`（base64url JSON，不走 stdin）、单实例、ready/click/close、stderr 4 KB、dispose。
- `packages/dsh-notice-helper/assets/card/`：`main.cjs`（窗口/计时/IPC）、`preload.cjs`（contextBridge 四个信号）、`renderer.js`、`index.html`、`card.css`、`geometry.cjs`、`constants.cjs`。
- `lib/presenter.js`：`foregroundWindow()` / `windowBounds(hwnd)` / `focusWindow(hwnd)`（native 后端）。
- `lib/index.js`：attention 顺序 flash → sound → card；前台抑制；`/status.card`；attention 响应 `card:{spawned,reason}`；clear 与 dispose 杀卡片。
- 配置：`DSH_NOTICE_CARD` / `DSH_NOTICE_CARD_TTL_MS` / `DSH_NOTICE_SUPPRESS_FOCUSED`（默认 true / 8000 / true）。

验收清单（代码侧已过，视觉项待主人真机）：
1. ✅ Electron 窗口参数：`frame:false`、`transparent:true`、`alwaysOnTop:true`、`focusable:false`、`skipTaskbar:true`、`showInactive()`。
2. ✅ 右下角定位：`screen.getDisplayMatching(anchorRect)` + 16 px 边距；多屏偏移由 `geometry.cjs` 单测覆盖。
3. ✅ 8 秒自动收、悬停暂停、离开 3 秒宽限（常量 8000 / 3000）。
4. ✅ 连续 attention 只保留最新（旧 child 先 kill）。
5. ✅ 点卡片：stdout `click` → 宿主 `SetForegroundWindow(hwnd)` → kill；点 ×：stdout `close` → kill。
6. ✅ 降级：无 electron.exe → `spawned:false, reason:'no-electron'`，闪窗/声音不受影响；页面半 `Notification` 兜底不变。
7. ⏳ 真机视觉：圆角、3 px 左侧色条、两行省略、深色背景、不抢焦点、不进任务栏（沙箱无法启动 Electron GUI）。
8. ⏳ 真机交互：悬停 8 秒不消失、移开 3 秒消失、点击后 DSH 到前台（含 Windows 前台锁的实际表现）。

证据：`docs/evidence/card-sim.log`（63 项，假 spawn，纯 Node）；`node --check` 六个文件 exit=0。

## 阶段 1 补充（0.5.1）：设置页配色跟随 DSH 主题

交付：
- `lib/client.js`：`UI_COLORS` 改为「语义 → `--dsw-alias-*` / `--dsw-static-*` 令牌」11 项，删掉全部 `--dsh-*` 与单主题回退；开关两态、滑块、`select`（含 `colorScheme:'inherit'`）全部走令牌。
- `docs/evidence/settings-sim.mjs`：新增 38 项配色断言（令牌名逐项相等、无回退、无 hex 字面量）。

验收：
1. ✅ `client.js` 里 `var(--dsh-` 命中 0，且每个 `var()` 都是 `--dsw-`。
2. ✅ 八套自检 569/569；`node --check` 改动文件 exit=0；全树无 BOM。
3. ⏳ 真机：深色/浅色主题各看一次设置页，主文字、说明文字、诊断按钮、下拉弹层都清楚（沙箱渲染不了页面，此项只能主人确认）。

## 阶段 2 补充（0.7.0）：最小化锚点、拉前台降级链、卡片跟随 DSH 主题

> 三条都来自真机实测（不是推测），根因与实证见 `DECISIONS.md` D14。

交付：
- `lib/presenter.js`：`windowBounds(hwnd)` → `{ok, rect, source, iconic, error}`（`IsIconic` 时读 `GetWindowPlacement().rcNormalPosition`，再退 hwnd 缓存）；`focusWindow(hwnd)` 四级降级链（restore → setforeground → attach-input → switch-to-this），返回 `via`。
- `assets/card/geometry.cjs`：新增纯函数 `checkAnchor(rect, screens)`（宽高 < 50 / 非有限值 / 与所有显示器无交集）。
- `assets/card/main.cjs`：落位前过 `checkAnchor`，不合格记 `anchor-offscreen` 并退主屏；建窗口前设 `nativeTheme.themeSource`。
- `lib/client.js`：`detectTheme()` → payload `theme`；`lib/index.js` 白名单校验并透传；`/event`、`/status` 回显。

验收：
1. ✅ 离线八套 **666/666**，新增断言覆盖最小化锚点、离屏退回、focus 四级链与 `via`、theme 白名单与 `detectTheme` 六分支。
2. ✅ `node --check` 十个改动文件 exit=0；改动文件 UTF-8 无 BOM；`package.json` 与 `FALLBACK_VERSION` 均 0.7.0。
3. ✅ 普通进程实测（非沙箱、已清理临时脚本）：最小化窗口 `windowBounds` 回 `source:'normal-position'`、`focusWindow` 回 `via:'restore+setforeground'`，任务栏 48px 窗口判 `rect-too-small`。
4. ⏳ 真机三件事待真机验收：DSH 最小化时卡片落在**同一块副屏**；点卡片把 DSH 拉回前台；深色主题下卡片是深色。看 `/status.card.lastCard.anchorSource`、`/status.card.lastClick.focus.via`、`/status.card.lastCard.theme`。

## 阶段 2 补充（0.8.0）：预热常驻 + 命名管道复用

> 目标不是「省代码」，是把冷启动里动手改不掉的那 1.4 秒（Chromium 初始化 + 页面加载）提前做完。设计细节见 `ARCHITECTURE.md`「预热常驻（0.8.0）」、取舍见 `DECISIONS.md` D15。

交付：
- `lib/prewarm.js`（新）：宿主侧管道客户端 + 常驻进程生命周期（`warm/show/control/kill/setEnabled/noteColdSpawn/status/dispose`）、`pipeNameFor()`、`parseTokens()`、空闲定时器。
- `lib/card.js`：`createCard` 内建 `resident`；`show()` 先试 warm、失败自动回冷；`status().prewarm`、`warm()`、`setPrewarm()`、`dispose()` 连坐清理；`parseReadyLine()` 兼容 `ready mode=… pipe=… rssMb=… timing=…`。
- `assets/card/main.cjs`：`--prewarm` 模式（不 reveal、`did-finish-load` 后 `startPipeServer()`）、`showWarm()`、`hideCard/quitCard` 分叉、`shown` 行、`appendWarmTiming()`。
- `assets/card/theme.js`（新）+ `card.css` 三档选择器 + `renderer.js` 的 `apply()` + `preload.cjs` 的 `onPayload()`。
- `lib/config.js` / `lib/index.js` / `lib/client.js`：`card.prewarm`（默认 `true`）、设置页开关、`/config` 的 `changed`、`/status.card.prewarm`。

验收：
1. ✅ 离线八套 **787/787**（card 169 / config 68 / client 44 / settings 139 / router 150，其余不变），只增不减。
2. ✅ `node --check` 14 个改动脚本 exit=0；改动文件 UTF-8 无 BOM；`package.json` 与 `FALLBACK_VERSION` 均 0.8.0。
3. ⏳ 真机：`/status.card.prewarm` 为 `mode:'warm'` 且有 `rssMb`；发一条事件后 `lastCard.mode==='warm'`、`lastCard.warm.shownMs` 有值，与冷路径 `coldMs` 对照；空闲 5 分钟后 `alive:false`、再发事件 `coldSpawns` 加一且卡片照常弹出。

## 阶段 2 补充（0.8.1）：冷路径提前绘制

> 目标的另一半：0.8.0 让「预热命中」快，0.8.1 让「冷路径兜底」也快。设计见 `ARCHITECTURE.md`「冷路径提前绘制（0.8.1）」、取舍见 `DECISIONS.md` D16。

交付：
- `assets/card/main.cjs`：`did-start-loading` / `dom-ready` / `did-finish-load` 三点打点；`dom-ready` → `sendPayload` → 双 rAF → `reveal('dom-ready')`；提前 reveal 时计时行推迟到 `did-finish-load`（或 `quitCard` 补写）；`computeGaps()` 产出 `domReadyGapMs` / `earlyPaintGapMs` / `revealLeadMs`；`DSH_NOTICE_CARD_EARLY_PAINT=0` 回退。

验收：
1. ✅ 离线八套 **796/796**（card 178，其余不变），只增不减。
2. ✅ `node --check` 改动脚本 exit=0；改动文件 UTF-8 无 BOM；`package.json` 与 `FALLBACK_VERSION` 均 0.8.1。
3. ⏳ 真机：`timing.domReadyGapMs` 与 `timing.revealLeadMs` 决定这条改动留不留；`revealedBy` 应变 `dom-ready`；首帧不得出现空框。

## 阶段 3 补充（0.9.0）：任务完成通知（绿点沿 + turn/end 判定）

> 目标：任务跑完且用户不在该会话（绿点亮）时提醒；只有 `completed` 算成功，其余五种（及 DSH 的 `forked`）算失败。先取证可达性再动手，结论见 `DECISIONS.md` D17 —— **完整 reason 可达**，未走降级。

交付：
- `lib/index.js`：`EVENTS` 加 `complete`；`ctx.on('session/event', noteTurnEnd, {global:true})` 缓存 `turn/end.reason.kind`（有界、命中即删）；`handleCompletion` 按 reason 分 success/failed/unknown 走 flash → sound → card；unknown 不表现；`/status.completion.last` 诊断；`FALLBACK_VERSION=0.9.0`。
- `lib/client.js`：`completionIds()` 纯函数 + 独立 `installCompletion()` 订阅 `ctx.uiSession.sessionStatus`，只发绿点无→有沿（基线不补发、清绿点只重布防）；不改 pending `install()`。
- `lib/config.js`：`scenarioForKind('complete')='approval'`、`('failed')='error'`，`SCENARIOS` 仍三项。
- `assets/card/`：`complete/failed` 两种 kind 的 label/body/绿红强调/图标 glyph；中文只在渲染层。
- `docs/evidence/{router,client,config,card}-sim.mjs`：新增映射、去重、共存、声音、诊断断言。

验收：
1. ✅ 离线八套 **918/918**（presenter 124 + router 189 + real-node 43 + loader 50 + client 58 + card 189 + config 86 + settings 179），逐套 exit=0，只增不减；`router-real-node` 的权威汇总行在其脚本 `docs/evidence/router-real-node.mjs` 的运行输出末尾。
2. ✅ 判定口径：`completed→success/complete/approval`；`aborted/blocked/error/max-tokens/interrupted/forked→failed/failed/error`；缺 reason→`unknown/notified:false`、不闪不响不弹卡。
3. ✅ 可达性证据：宿主 `session/event` 派发 `turn/end` 见 asar `dsh-session/src/index.ts:79,879-917,972-992`；`TurnEndReasonMap` 见 `dsh-session/src/types.ts:203-238`；reason 早于绿点见 `dsh-agent-loop/src/agent.ts:428` 与 `:274-287`。
4. ✅ `node --check` 改动脚本 exit=0；UTF-8 无 BOM；页面半顶层 import/export 0 命中、`exports.inject` 三项齐全；无新依赖/端口/exe、未改 `cordis.patch.yml`、未新增声音场景。
5. ⏳ 待真机验收：后台会话跑完且不在该视图 → 闪窗 + 正向/错误音 + 绿勾/红感叹号卡片；`/status.completion.last` 与实况一致；回主视图清绿点不重复通知；pending 提醒照旧。**沙箱起不了 GUI，视觉/真机时序未验证。**

## 阶段 3 补充（0.10.0）：完成通知只针对主任务 + 成功提示音独立

> 目标：主人拍板两件都做、单 commit —— ① 完成通知只针对主任务，子智能体任务静默；② 成功提示音独立设置。硬边界：授权/问题/方案审阅/other 的 attention 链路一行不动。A0 先取证身份可达性，结论见 `DECISIONS.md` D18 —— **完整身份可读，无降级**。

交付：
- `lib/index.js`：`readSessionIdentity(session)` 纯函数（挂 `__test`），`noteTurnEnd` 缓存 `{reason,identity}`；`handleCompletion` 先判 `isSubagent` → 静默 + `lastCompletion={notified:false,skipReason:'subagent',isSubagent:true,identitySource,auxPrefix}` + /event 同标记；主任务照旧；`/status.completion.last` 暴露判断字段；`FALLBACK_VERSION=0.10.0`；`/status.config.scenarios` 加 success。
- `lib/config.js`：`SCENARIOS` 加 `success`（默认 `windows-notify`）、`scenarioForKind('complete')='success'`；`approval`→`approval`、`failed`→`error` 不变；旧 config 缺 success 键自动补默认。
- `lib/client.js`：设置页音组由 SCENARIOS 生成第四行「任务成功」（select + 试听），纯函数 `SCENARIOS` 挂 `exports.__test`；绿点去重逻辑不动。
- `docs/evidence/{router,client,config,settings}-sim.mjs`：新增子任务静默各来源、主任务通知、绿点边沿不退化、attention 隔离、success 映射与旧 config 兼容断言。

验收：
1. ✅ 离线八套 **965/965**（presenter 124 + router 221 + real-node 43 + loader 50 + client 61 + card 189 + config 92 + settings 185），逐套 exit=0，≥918 基线、只增不减；各套末尾/日志汇总行已逐套读取核数。
2. ✅ 三件事各有断言：子任务完成 0 通知（header.origin / session.origin / delegationDepth / id 前缀 / 组合来源）、主任务照常通知、attention 链路不变（审批→approval、问题→question、方案审阅→question、other→error，且响应无 isSubagent 字段）。
3. ✅ success 音默认 `windows-notify`，旧 `config.json` 缺 success 键安全补齐、用户其它设置不动；失败仍 `error`，未新增失败场景。
4. ✅ A0 取证：session/event 首参＝完整未包装 Session（`dsh-session/src/index.ts:896-897,977-984,404-421`；`readonly header` :574；`origin?:'subagent'` :122）；前缀仅作明确标注的辅助。
5. ✅ `node --check` 改动脚本 exit=0；UTF-8 无 BOM；页面半顶层 import/export 0 命中、`exports.inject` 三项齐全；`package.json` 与 `FALLBACK_VERSION` 均 0.10.0；无新依赖/端口/exe、未改 `cordis.patch.yml`。
6. ⏳ 待真机验收：子任务（含 mnemon 后台任务）结束不闪/不响/不弹卡、`/status.completion.last` 显示 `isSubagent:true/skipReason:'subagent'`；主任务完成照旧闪+响+绿勾卡片；授权/问题照旧全发；设置页「任务成功」行试听/上传可用；绿点去重与视觉。**沙箱起不了 GUI，视觉/真机时序未验证，待真机验收。**

## 阶段 3：端到端与容错

- 真实审批链路走通（approval / question / plan-review 三种 kind 文案正确）。
- 故障注入：把观察层探测全改坏，DSH 仍能正常启动，只有提醒失效。
- 卸载验证：删 patch 块 + 删 junction，DSH 启动无残留报错。

## 阶段 4：可分发形态

- `package.json` 完整（`files`、`os:["win32"]`、`engines`、`peerDependencies`）。
- 中文 README + 安装说明 + 排错表。
- 配置项（开关闪窗/声音、静音时段）落到 profile 侧的 JSON，热加载。
