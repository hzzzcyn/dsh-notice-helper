# 状态

## 当前（2026-12-02，v0.13.1）——十项真机实证修复（选屏/胶囊/主题/预热/TTL/设置页）

> **一句话**：真机验收暴露的十项一次修完——①副屏卡片弹到主屏（`geometry.cjs` 新增 `pickDisplayIndex`「相交面积最大」纯几何选屏替代 `getDisplayMatching` 中心判定，负坐标/DPI 混排均正确）；②approval 卡应答成功绿胶囊不显示（`renderer.js` success 分支补写 `data-result-text`，CSS `attr(data-result-text)` 终于有值）；③data-kind 全 kind 设置（repo 源码本就正确，card-sim 补断言锁定）；④深色系统出白卡（`main.cjs` system 分支用 `nativeTheme.shouldUseDarkColors` 解析 + `on('updated')` 对已显卡热推新 payload）；⑤prewarm 空闲 5 分钟退出后不再拉起（idle 拉长到 10 分钟 + `lastExitReason` 诊断 + 下次 show 前 warm 重试）；⑥/status.lastCard 补 kind/titlePreview/interactiveActions/answerState/ttlMs 诊断；⑦approvalTtlMs 独立 TTL（默认 300s，范围 5s–60min，0=不收起，approval/plan-review 专用分流，超时不产生 answered）；⑧卡片 hint 按 kind 定制（complete/failed/other 不再显示「点击回到 DSH 回答」）；⑨TTL 控件滑杆+刻度换数字输入框两行（秒），对齐问题根治；⑩声音行左列 200px 对齐 + electron 文案重写 + ready 态按钮文案。离线八套 **1178/1178**（presenter 132 + router 255 + real-node 43 + loader 50 + client 81 + card 287 + config 100 + settings 230，较 0.13.0 基线 1132 净增 46），辅助三套 60+45+41 仍全绿，逐套 exit=0；`node --check` 全部改动文件过、无 BOM、敏感串 0 命中；真机复验待主人。

| 项 | 状态 |
|---|---|
| 1 选屏错屏（P0） | ✅ `assets/card/geometry.cjs:57-91` 新增 `overlapArea(a,b)`/`pickDisplayIndex(anchorRect,displays)`/`pickDisplayWorkArea`（与 monitor bounds 相交面积最大者胜，无相交→-1 回落 primary）；`main.cjs:544,561` `placementFor`/`displayInfo` 改用 pickDisplayIndex 替代 `screen.getDisplayMatching`（该 API 用矩形中心判定，anchor 中心被 DPI 混排/负坐标偏移时判错屏）。card-sim 22b 七断言纯几何（任务书原例 primary 1280×800 + secondary 1920×1080@x1920、anchor {x:2174,y:240,w:1295,h:759}→index 1；straddle 大重叠者胜；负坐标；DPI 混排）+ 两个 main.cjs 集成断言（getDisplayMatching 故意毒化返回主屏，副屏 anchor 仍落 x≥1920——x≥1920 只能来自新 picker，证明力等价） |
| 2 绿胶囊不显示（P0） | ✅ `renderer.js:137` success 分支补 `actionsEl.dataset.resultText = RESULT_TEXT[state.choiceVerb]`（文案表 :55 本就有「✓ 已允许/✓ 已同意/已拒绝/已退回修改」），sending/failure 分支 :140 `delete actionsEl.dataset.resultText`；`card.css:441` `content:attr(data-result-text)` 不动。21c 断言：approve→'✓ 已同意'、decline→'已退回修改'、fresh payload 双属性清空 |
| 3 data-kind 全 kind | ✅ repo 源码 `renderer.js:224` 本就对所有 kind 无条件 `card.dataset.kind=kind`（真机现象疑似安装副本陈旧）。21b 补六 kind 断言锁定（approval/question/plan-review/other/complete/failed 全部有 data-kind） |
| 4 主题跟随失灵（P0） | ✅ `main.cjs:624-672` 新增 `systemDark()`（`nativeTheme.shouldUseDarkColors`，try/catch 回退记忆值）/`resolveTheme()`/`effectiveTheme()`（system→实时解析成 dark/light）/`watchSystemTheme()`（`nativeTheme.on('updated')` → currentTheme==='system' 且已显示 → 重解析 `webContents.send('card:payload', rendererPayload(...))` 热推，renderer onPayload→apply→applyThemeAttr 天然重刷，不加新 IPC 不动 preload）；冷路径 early-paint 与 query theme 同走 effectiveTheme。card-sim 集成断言：fakeElectron `shouldUseDarkColors:true` + theme='system' → renderer 收到 'dark' |
| 5 prewarm 掉 off | ✅ `prewarm.js:33` `PREWARM_IDLE_MS` 5min→**10min**；state 增 `lastExitReason`（exit handler 记录 kill 原因，status() 透传）——空闲退出（'idle'）后下次 show 前由宿主 warm 重试路径重新拉起；/status.card.prewarm 新增 lastExitReason 字段。card-sim：idle exit 后 `status().lastExitReason==='idle'`、重试后 resident 复活 |
| 6 /status 卡片诊断盲区 | ✅ `card.js` lastCard 增 `kind`（白名单内才记）、`titlePreview`（前 40 字符）、`interactiveActions`（数组或 null）、`answerState`（idle/sending/success/failed）、`ttlMs`；show/update/warm/冷路径统一写入。card-sim shape 断言 + 各路径值断言 |
| 7 approvalTtlMs | ✅ `config.js`：`APPROVAL_TTL_DEFAULT_MS=300_000`、clamp [5000,3_600_000]∪{0}（0=不自动收起）、validate/normalize 双落（card-sim/config-sim 断言默认值与边界）；`index.js` `handleAttention` cardFields.ttlMs 按 kind 分流（approval/plan-review→approvalTtlMs，其余→ttlMs），`handleCompletion` 走普通 ttlMs 不变；`card.js buildOutbound` 超时自动收卡走既有 close('ttl') 路径，无 answered 事件（超时≠拒绝语义不变）；approvalTtlMs 变更不触发 refreshCard（对齐 card.theme「只影响下一张」原则） |
| 8 hint 按 kind | ✅ `renderer.js:44` `HINT_KINDS=new Set(['approval','plan-review','question'])`；apply() :271-281 按kind 定制：白名单内→「点击回到 DSH 回答 →」，其余→ `hintEl.hidden=true` + 「已在 DSH 记录」；`state.hintForcedHidden` 单一来源（render 不再覆盖——初版 bug 被测试抓到后修）。21b/21c 断言：complete/failed/other 隐藏、approval/question 保留 |
| 9 TTL 数字输入 | ✅ `client.js` 滑杆（:2499-2515）与 tickRow（:1608-1615,:2480-2484）整体删除；新 `ttlNumberRow(key,label,field,min,max,defaultSec)` 组件：`<input type="number">` min/max/step 1 + 右侧「秒」后缀 + 「0 = 不自动收起」注记（value 0 时显示）；两行——「卡片停留时间」(ttlMs，3–1800s) 与「授权卡停留时间」(approvalTtlMs，5–3600s，默认 300)；防抖 400ms submit 沿用；样式走 `--dsw-alias-*` 令牌（buildSettingsStyleCss 注入 .nh-number 规则），spinner 默认样式不加花活。settings-sim：滑杆/tickRow 0 残留、数字框序列化（秒↔毫秒换算、0 透传、越界 clamp）断言 |
| 10 声音行布局+文案 | ✅ `UI.soundRowText` :1564 `width:72px`→`minWidth:200px, flex:'1 1 auto'`（左列 200px 对齐，四行控件列垂直成线，hint 正常换行不再三行窄条）；electron 文案 :2539 重写为「缺 electron.exe 时自动从 npmmirror 下载一份；没有它右下角卡片弹不出来，任务栏闪烁和提示音不受影响（走系统原生通道）」——**全包 dsh-pet 字样 0 命中**（package.json description 同步改写）；bootstrap 按钮三元 :2561 补 ready 态：`state==='ready'`→「立即下载」（重新获取），仅 busy 中→「后台进行中…」。settings-sim 断言布局与文案 |
| 冷路径 stdin 顺带修 | ✅ `main.cjs` `startStdinReader()`（新增）：冷路径 stdin 原本只读第一行、后续 JSON 行被静默丢弃，现 while 逐行 parsePayload→showWarm（测试写断言时抓到的暗坑，一并修） |
| 回归 | ✅ 八套 **1178/1178**（132+255+43+50+81+287+100+230，基线 1132→+46：card +30、config +8、settings +8），逐套 exit=0；辅助 bootstrap-sim 60 + bootstrap-wiring-sim 45 + trust-fence-router-sim 41 不变全绿；`node --check` 14 文件全过、UTF-8 无 BOM、敏感串全 0 命中 |
| 版本 | ✅ `package.json` 0.13.1（node -e 权威验证）；单 commit 全量提交，不 push |
| 边界遵守 | ✅ `cordis.patch.yml` 零改动；white-list 交互模型（KIND_ACTION_WHITELIST）/trust fence（request-trust.js 零 diff）/mono 命令行/防误触 700ms/ANSWER_HIDE_DELAY_MS=1400 全未动；textContent-only 未破、CSP img-src 'none' 未放宽、focusable:false 未动、令牌色未破 |
| 真机验收 | ⏳ 主人：①双屏（主 1280×800 + 副 1920×1080）副屏 DSH 窗口 → 卡片落副屏；②深色主题+跟随 → 卡片深色（含 system 推送热切换）；③approval 点「允许一次」→ 绿「✓ 已允许」胶囊可见 1.4s；④complete/failed 卡无「点击回到 DSH 回答」；⑤授权卡 5 分钟自动收起（/status.lastAnswer 不产生 answered）；⑥设置页两行数字输入框与声音四行对齐；⑦`/status.card.prewarm.lastExitReason` 与冷启动频次 |

## 追加轮（2026-12-03，v0.13.1 follow-up commit）——设置页三项真机回归

> **一句话**：0.13.1 真机验收追回三项设置页问题：①两个 TTL 输入框高亮串扰（共享防抖 timer）+ 顺带修掉同根因的「先编辑的改动被静默丢弃」；②TTL 行补「永久停留」开关（0=不自动收起不再靠手输 0）；③electron 按钮在 ready 态仍显示「立即下载」改为禁用占位。另修一个自查发现的既有 bug：approvalTtlMs 走普通 clamp（输 3600 被错钳 1800）。仅改 `lib/client.js` + `settings-sim.mjs`，版本号仍 0.13.1。八套 **1188/1188**（settings 230→240），逐套 exit=0。

| 项 | 状态 |
|---|---|
| 1 高亮串扰 | ✅ 根因 `ttlTimerRef` 单 timer 两行共享，`ttlNumberRow` 的 `dragging = ttlTimerRef.current !== null` 使编辑任一行两行同时橙框。修：`changeTtlField` 里 timer 按 field 分桶（`ttlTimerRef.current = {ttlMs: id, approvalTtlMs: id}`，`pending[field] = setTimeout(...)`），`dragging = !!(pending && pending[field])` 只看本行；unmount 清理适配对象结构。**同根丢改 bug 一并修**：旧代码进入 `changeTtlField` 先 `clearTimeout(ttlTimerRef.current)`，快速先后编辑两行时第一行未到期的 400ms 提交被取消——现在只清本 field 的槽。settings-sim 4 断言（分桶写入/每行高亮只读本槽/clearTimeout 按 field/反向断言旧共享形态已消失） |
| 2 永久停留开关 | ✅ `ttlNumberRow(key,label,hint,valueMs,onChange,field,defaultMs)` 每行加 Switch（UI.switchStyle 令牌色，label=「<行名>永久停留开关」aria 齐全）：ON→`onChange('0')` 存 0，数字框 `disabled` + `placeholder '—'`，值文本「永久」（带 aria-label）；OFF→`onChange(null)` 恢复默认（普通 TTL_DEFAULT=8000、授权 APPROVAL_TTL_DEFAULT=300_000），输入框恢复可编辑；hint 改为指向开关（「开『永久停留』则不自动收起」）。0 值全链路（config clamp/client clamp/main.cjs scheduleClose(0)）0.13.1 主轮已通，config-sim 往返断言仍在。settings-sim 3 断言（两行带 field/defaultMs 调用 + ON 写 0/OFF 恢复默认 + Switch/aria/disabled/永久文本） |
| 3 ready 态按钮 | ✅ `lib/client.js:2637-2655` Electron 下载行三分支：running → disabled 占位「后台进行中…」；**ready → 不渲染任何按钮**（状态行 hint 已显示「就绪」，下载类按钮无论可点与否都暗示「有事发生」）；failed/idle/disabled → 可用「立即下载」。二轮返工修正：首版把 ready 归进 disabled 占位（复现了主人 0.13.0 抱怨的「后台进行中…」），lead 复核打回后按任务书改 null。settings-sim 3 断言（ready 分支 null + 反向断言无下载类文案、busy 保留 disabled 占位、fetch 分支只剩「立即下载」） |
| 顺带修（自查） | ✅ `changeTtlField` 原 `clampTtlInput`（上限 1800s）对两个 field 通用——approvalTtlMs 输 3600 被错钳 1800；现 `field==='approvalTtlMs'` 走 `clampApprovalTtlInput`（域 [5000,3_600_000]∪{0}，常量 APPROVAL_TTL_MIN/MAX 落常量区）；`ttlNumberRow` 的 `max` 原按 `key==='ttlMs'` 判断（key 带 `-row` 后缀恒 false），改按 field 常量推导（1800/3600）。settings-sim 2 断言 |
| 回归 | ✅ 八套 **1189/1189**（132+255+43+50+81+287+100+241，主轮 1178→+11 全在 settings），逐套 exit=0；`node --check` client.js 过、无 BOM、敏感串 0 命中；仅动 `lib/client.js` + `docs/evidence/settings-sim.mjs` 两文件；版本保持 0.13.1 |

## 上一版（2026-12-02，v0.13.0）——设置页 UI 打磨（M1-M4+S1-S4）+ 桌面卡片互动应答（approval/plan-review 卡内按钮）

> **一句话**：按两份定稿设计文档实施——设置页 `docs/UI-REVIEW-settings.md` 的全部「必须改 M1-M4」+「建议改 S1-S4」（页头、注入式交互态样式、扫描锚点与密度、加载/错误态、通知胶囊、TTL 刻度、主题分段器、诊断面板）；卡片 `docs/UI-DESIGN-interactive-card.md` 的全部「必须改」+「建议改」（宽 420/高 152|132、按钮白名单注入、700ms 防误触、卡内三态应答 sending→success/failure、`answered choice=` stdout 事件、/status.card.lastAnswer、hover 400ms 展开、+2 叠加徽标、approval 命令摘要 mono 行）；「可选 O1-O3 / 可选档」未做。离线八套 **1123/1123**（presenter 132 + router 255 + router-real-node 43 + client-loader 50 + client 72 + card 257 + config 92 + settings 222），逐套 exit=0；真机验收待主人。

| 项 | 状态 |
|---|---|
| 设置页 M1 页头 | ✅ `lib/client.js` UI.root 头部：28px 圆角方（`color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)`）+ 16px 喇叭 SVG（stroke currentColor）+「通知助手」15px/600 + 副标题「任务栏闪烁 · 提示音 · 桌面卡片」12px label-secondary；底边 1px border-l2 |
| 设置页 M2 交互态 | ✅ 注入 `<style id="nh-settings-style">`（disposer 移除）：.nh-btn/.nh-select hover/focus-visible、Switch hover（on 态 color-mix 85% / off 态 interactive-bg-active + knob shadow）、`.nh-row:hover` 不加背景（不画假 affordance）；色值 guard 扩到注入样式（禁 #hex 字面量） |
| 设置页 M3 扫描锚点/密度 | ✅ 三组标题 16px 线性图标（on=state-business-primary/off=label-tertiary）；关闭组标题降级 label-secondary + 6px 圆点；UI.root gap 12→16、卡 padding `16px 16px 14px`；声音组 label 列 72px、我的音频 border-top 分隔 |
| 设置页 M4 加载/错误 | ✅ 骨架三卡（64/96/96，pulse 1.2s alternate；prefers-reduced-motion → 静态 70% 无动画，settings-sim 断言钉住）；错误行 16px 警告三角 SVG + 「重试」主色按钮 |
| 设置页 S1-S4 | ✅ S1 通知胶囊（成功 2.4s 自动淡出）；S2 TTL 滑条下方刻度 3s/8s(默认)/15s/30s；S3 主题三段选择器（28px，选中 bg-layer-2+border）；S4 诊断 ▸/▾ 换 12px SVG（rotate 160ms）+ 路径 mono 代码块 + 可写状态圆点 |
| 卡片尺寸 | ✅ `constants.cjs`：`CARD_WIDTH:420, CARD_HEIGHT_ANSWER:152, CARD_HEIGHT_NOTIFY:132, NARROW_WORKAREA_WIDTH:440, FALLBACK_WIDTH:380`；`main.cjs` `heightFor(kind)`（approval/plan-review→152 其余 132）+ showWarm setSize + ≤440 宽工作区降级 380×120（冷+暖两路） |
| 互动白名单（§9.3） | ✅ `lib/card.js` `buildInteractiveField(kind,sessionId)`：approval→`{actions:['allow','reject']}`、plan-review→`{actions:['approve','decline']}`、其余 undefined；`buildOutbound` 仅对白名单 kind 且形状合法时透传（含 120 字符 sessionId），card 端不做二次推断 |
| 防误触三层 | ✅ ①`closest('#actions')` 热区隔离（renderer 点击守卫 + actionsEl stopPropagation）；②按钮距底 ≥12px/侧 ≥14px、拒绝在右外缘；③700ms 延迟（opacity .5 + disabled），TTL 正常走 |
| 应答三态（§4） | ✅ renderer `state.answerState` 单一来源（§9.2）：sending（按钮区 opacity .6 + 12px CSS spinner + TTL 停）→ ack 800ms 超时/失败 → failure-feedback（按钮重新可用 + 「应答失败，请回 DSH 处理」顶线）；成功 → 「✓ 已允许」绿胶囊 /「已拒绝」灰胶囊 + TTL 变绿/灰 1.2s 收尾；preload 新增 `answer(choice)` + `onAnswerAck`（`card:answer`/`card:answer-ack` IPC） |
| `answered choice=` 事件（§9.4） | ✅ main.cjs `ipcMain.on('card:answer')` 白名单校验（allowed-once/rejected/approve/decline）→ stdout `answered choice=<v>` + ack 回执 + 1.4s 兜底自关；`lib/card.js` `parseAnsweredLine` 冷/暖双路 → `lastAnswer {choice,at,latencyMs,ok}`（latency=now-shownAt）→ 成功 1.4s 后 host 主动关卡（暖=pipe close，冷=kill） |
| /status.card.lastAnswer（§9.5） | ✅ `card.status()` 增加 `lastAnswer`（初始 null）→ GET /status 的 card 节点即 /status.card（0.12 起无独立 /status.card 路由，勘误见交付报告）；client.js 应答执行器按 1s 轮询 lastAnswer 匹配 pending（approval→`answer('allowed-once'\|'rejected')`、plan-review→`answer({answers:[{id,selected:[label]}]})` verbatim），去重按 at，全程 try/catch 不抛 |
| hover 展开（§5） | ✅ 400ms 停留（renderer 计时）→ `api.expand()` → main.cjs setSize(+64px, 160ms) body line-clamp 2→6；离开立即 collapse(120ms)；宽度不变 |
| 叠加徽标（§6） | ✅ index.js 会话计数 `stackCount`（同卡不同 session 递增）→ buildOutbound ≥2 才带 → renderer `+N` 徽标（11px text-secondary）+ 双层小图标；点击仍回 DSH |
| 命令摘要（§2） | ✅ approval 且 body 含换行 → 首行进 `#cmdSummary`（mono 12px line-clamp 1）其余留 #body；数据复用 body 字段、全程 textContent |
| 回归 | ✅ 八套 **1123/1123**（基线 1009 → +114 新断言：card +68、settings +37、router +9），逐套 exit=0；`node --check` 全部改动 js/cjs exit=0、无 BOM |
| 版本 | ✅ `package.json` 0.13.0、`FALLBACK_VERSION='0.13.0'`；README 无字面版本号无需改；单 commit 全量提交，不 push |
| 边界遵守 | ✅ 只动 `packages/dsh-notice-helper` 内文件 + `docs/STATUS.md`；`docs/install.ps1`、`.agents/`、两份设计文档零改动（`git diff --stat` 可验）；无新依赖（dependencies 键不存在）；focusable:false 不变；CSP img-src 'none' 不变 |
| 真机验收 | ⏳ 主人：①approval 卡点「允许一次/拒绝」→ DSH 内应答生效、卡片显示成功态 1.4s 后消失；②plan-review 同意/修改；③question 卡无按钮只有引导语；④hover 停 400ms 展开、离开收回；⑤连续两个不同会话事件出 +2 徽标；⑥设置页新样式/骨架屏/错误态 |

## 当前（2026-12-02，v0.12.0 第二件事）——桌面卡片 Electron 自举（no-electron 自动下载，与 dsh-pet 共享）

> **一句话**：朋友机器桌面卡片永不弹的根因（三个 electron.exe 候选全空 → `{spawned:false,reason:'no-electron'}`）已修：新 `lib/bootstrap.js`（~620 行，零运行时依赖）在缺 exe 时自动从 npmmirror 下载 electron v43.3.0（与 dsh-pet 同源同版本）、SHA256 对 `SHASUMS256.txt` 校验后原子落到 `~/.dsh/electron/electron.exe`（与 dsh-pet 共享同一路径），成功后下次 card.show() 正常弹卡；失败只进 `/status.card.bootstrap` 诊断，绝不影响闪窗/提示音主链路。设置页「桌面卡片」组新增自动下载开关（默认开）+ 状态行 + 「立即下载」按钮。离线十二套 **1222/1222**（存量十套 1117 不变 + 新增 bootstrap-sim 60 + bootstrap-wiring-sim 45），逐套 exit=0；真网络端到端实测通过（见下）。

| 项 | 状态 |
|---|---|
| 自举模块 `lib/bootstrap.js` | ✅ `createElectronBootstrap({log,env,homedirImpl,fsImpl,now,timer,fetchImpl,extractImpl,verifyImpl,landingDir,…})` 八态状态机 `idle/checking/downloading/extracting/verifying/ready/failed/disabled`；单飞：running 时再触发 `{started:false,reason:'already-running'}`；复用优先：exe 已存在非空→`ready`+`already-present` 零网络；管线 = SHASUMS256.txt → zip（各 3 次尝试、间隔 2s、stale 判定防串轮）→ SHA256 验 zip → 系统 `tar.exe` 解压 → `renameSync` 原子落盘（workDir=`<landing>/.bootstrap-tmp`，成败都清理）；10min 超时 AbortController；`dispose()` abort 在飞下载且孤儿管线落盘前终检不落地；`setEnabled(false)`→disabled（关=0.11 现状只记诊断） |
| 下载源与落点 | ✅ 固定 `https://npmmirror.com/mirrors/electron/` v43.3.0（与 dsh-pet 同源同版本，dsh-pet app.js:973 ensureElectronDownload 对照）；校验 `SHASUMS256.txt`（node:crypto sha256，行格式 `<hex> *<file>` 星号分隔已容错）；只落 `~/.dsh/electron/electron.exe`（`homedir()/.dsh/electron`，**故意不读 DSH_HOME**——必须与 card.js 候选 #2 完全一致，sim 有用例钉住）；解压用系统自带 `tar.exe`（本机 bsdtar 3.8.9 / libarchive 3.8.9，实测支持 zip：`tar -tf` 列成员 + `tar -xf` 解出；zip 整包 SHA256 先验，包内成员完整性由校验通过的 zip 保证，与 @electron/get 同语义） |
| 触发点 | ✅ ①安装尾部 auto（装完缺 exe 就开始备）②`/event` 得 `reason:'no-electron'` 时 auto（响应体不动）③设置页开关 `card.bootstrapDownload`（默认开，缺字段按 `!== false` 容错=开）④`POST /config {bootstrapRetry:true}` 手动重试（validate 顶层白名单、不落盘不进 changed）；并发/重复触发全部合并为单次执行 |
| 诊断字段 | ✅ `/status.card.bootstrap` = `{state,attempt,error,startedAt,finishedAt,source,progressPct,target,lastResult,running}` 10 键（`lastResult` 含 url/shasumsUrl/bytes/exeBytes/sha256/elapsedMs/version/mirror/finishedAt；`progressPct` 仅 downloading 态非 null）；`GET /config` 顶层 `bootstrap` 同快照（设置页数据源）；磁盘不足/网络失败/校验失败/解压失败全部落 `state:'failed'`+`error` 文案（如 `shasums-fetch-failed: timeout`、`verify-failed: sha-mismatch: got <hex>`、`extract-failed: tar-exit-1`、`land-failed: <code>`），不抛错不拖挂 |
| 设置页（lib/client.js） | ✅ 「桌面卡片」组新增：「自动下载 Electron」Switch（`toggleCardBootstrap`，`buildPatch` card 段 diff）+「Electron 下载」状态行（`bootstrapStatusText` 纯函数：空闲/准备中…/下载中 x%/就绪/下载失败：<原因> 红字）+「立即下载」按钮（busy 时「后台进行中…」禁用；`bootstrapIsBusy` 时每 2s 轮询刷新）；全部走既有 request()/POST /config 8s 超时失败回滚通道；`__test` 暴露三新纯函数 |
| 零依赖 | ✅ `package.json` **dependencies 键仍不存在**（`node:crypto` 算哈希、全局 fetch 下载、系统 tar.exe 解压——三项都有实测证据）；peerDependencies 未动 |
| 真网络验证 | ✅ `docs/evidence/probe-bootstrap-realnet.mjs`（landingDir 重定向到 `.tmp` 私有 scratch，**~/.dsh 未动**，跑完即清）：URL `https://npmmirror.com/mirrors/electron/v43.3.0/electron-v43.3.0-win32-x64.zip`，zip **144,396,349 B**，sha256 `18528bedc6a9b04bdc5efb7b803cbc3cb0e5ea6415d54046e23d464d89a00da9`（对 SHASUMS256.txt 验证通过），耗时 **41.7s**，解出 electron.exe **225,441,792 B——与 dsh-pet 当年下载的 `~/.dsh/electron/electron.exe` 字节数完全一致**（同源同版本交叉印证） |
| 离线自检 | ✅ 十二套 **1222/1222**（presenter 132 + router 246 + router-real-node 43 + loader 50 + client 72 + card 189 + config 92 + settings 185 + request-trust 67 + trust-fence 41 = 存量 1117；新增 bootstrap-sim 60（14 组：happy/reuse/single-flight/校验失败不落盘/解压失败/disabled+manual 绕过/config 校验/路径钉死/进度/零字节重下/dispose 孤儿不落地/stale 复用/timeout）+ bootstrap-wiring-sim 45（7 组：install 自动自举→/status、**下载中 POST /event 48ms 返回 `{spawned:false,reason:'no-electron'}` 与 0.11 行为一致不等待下载**、开闘→ready、双实例复用+开关 off/on 持久化、bootstrapRetry 手动重试+关开关绕过、响应形状、dispose 无错日志）），逐套 exit=0 |
| 版本/打包 | ✅ `package.json` 0.12.0、`FALLBACK_VERSION='0.12.0'` 不变；description 更新为「缺 electron.exe 时可自举下载（npmmirror 镜像 + SHASUMS256 校验，与 dsh-pet 共享 ~/.dsh/electron）；不开额外端口」；`node --check` 改动文件 exit=0、UTF-8 无 BOM；未 commit 未发布 |
| 边界遵守 | ✅ `lib/request-trust.js` **零改动**（`git diff -- …request-trust.js` = 0 行）；路由路径与 /event /status /config /preview /sound 既有响应结构未动（/status.card 加 bootstrap 字段、/config 加顶层 bootstrap 字段，纯增量）；`lib/client.js` 仅按任务要求 3 改设置页（观测/上报链路未动）；README「桌面卡片依赖 electron.exe…可自举下载，与 dsh-pet 共享」+ 故障表一行、`docs/ARCHITECTURE.md` 四层约束与 Electron 路径条目两处已同步 |
| 真机验收 | ⏳ 真机（无 dsh-pet 的机器）：①装 0.12.0 重启 DSH，`/status.card.bootstrap` 应从 downloading 走到 ready（首次 /event 或安装时触发）；②卡片正常弹出；③设置页状态行/按钮/开关可用；④关掉「自动下载」后回到 0.11 行为（只记 no-electron 诊断） |

**真网络探针坐实并修掉的三个坑**（都是 mock 撞不出来的）：①npmmirror 对 `SHASUMS256.txt` 回 `Content-Encoding: gzip` + `Content-Length` = 压缩字节数（3359），undici 自动解压后实收 7610 字节 → 流式计数按声明长度误判 `short-read`，已修（压缩传输时不信任 Content-Length 等式，完整性由 SHA256 兜底）；②SHASUMS 行格式是 `<hex> *<file>`（二进制模式星号标记，无空格）→ 解析容错剥离 `*`；③真实 electron win32-x64 zip 是**扁平结构**（75 个成员全在根目录，`electron.exe` 在根，无版本前缀文件夹）→ `zipMember='electron.exe'`。

## 同版第一件事（2026-12-02，v0.12.0）——HTTP 路由请求信任围栏（防 drive-by / DNS rebinding）

> **一句话**：漏洞（伪造 `Host: evil.example.com` / `Origin: https://evil.example.com` 打 /status 全 200，任意网页可 drive-by + DNS rebinding）已修复：新 `lib/request-trust.js`（零 import 纯函数）+ handler 入口围栏 + `/status.security` 诊断 + 版本 0.12.0。离线十套 **1117/1117**（新增 request-trust-sim 67 + trust-fence-router-sim 41，存量八套 1009 不变），逐套 exit=0，新增两套各连跑 20 遍零失败。语义对照内核 `@deepseek-ai/dsh-client-connection src/api-request-trust.ts`（只抄语义，零 import）。围栏是纯服务端逻辑，离线证据已端到端覆盖（真实 node:http + 原始 TCP）；真机 GUI 行为未验证（沙箱无 GUI，本轮不改任何视觉/客户端代码）。

| 项 | 状态 |
|---|---|
| 围栏三层 | ✅ `checkRequestTrust(req,{origin,extraHosts})`（request-trust.js:175-214）：① Host 每请求必查——缺失/空白/解析失败→拒；放行集合 = loopback（localhost / `[::1]` / 127.0.0.0/8 四段各≤255）∪ 声明 origin authority（`readOrigin(ctx)`→`new URL(origin).host`）∪ `DSH_NOTICE_TRUST_HOSTS`；② `sec-fetch-site` trim+小写 === 'cross-site'→拒（比内核裸比较加严）；③ Origin 头存在时：字面 'null'（大小写不敏感）→拒；否则必须与 Host 同 authority（`new URL(origin).host === host`，仅 http/https，ftp:/file: 一律拒）；无 Origin→过（curl / node / DSH 桌面 IPC 靠这条放行）。比内核另加严：origin 大小写归一、默认端口归一（`http://x:80` ≡ `x:80`） |
| 逃生门 | ✅ 仅环境变量 `DSH_NOTICE_TRUST_HOSTS`（index.js:76,538-544 读、request-trust.js:98-107 判）：逗号分隔 `host[:port]`；portless 匹配任意端口、带端口精确匹配、大小写不敏感、IPv6 方括号保真、`user@host`/路径/百分号编码等坏 entry 静默忽略；无任何总开关 |
| 拒绝路径 | ✅ handler try 块内、URL 解析之前（index.js:1517-1527）：不信任→`sendJson(res,403,{ok:false,reason:'untrusted-request',fence})` + return，响应无任何 CORS 头；拒绝记入 `trust={rejected,recent}`（index.js:527-536，环形 `MAX_TRUST_REJECTS=10`，重启清零）；`/status` 新增 `security:{rejected,recent:[≤10 条 {time,fence,host,origin}]}`（index.js:821-824），其余字段与键序未动 |
| 鲁棒性 | ✅ checkRequestTrust 内部全 try/catch、任何输入不 throw：null/undefined/数字/字符串 req、headers 为 null/数字/数组、header 值非字符串、`headers.get` 抛错、垃圾 options（null/'garbage'/42/{origin:42}/{extraHosts:42}/{extraHosts:{…}}）共 15 类输入全部 `{trusted:false}` 且**不放松**正常请求判定；外层兜底 `{trusted:false,fence:'host'}`（request-trust.js:210-213） |
| 版本/打包 | ✅ `package.json` 0.12.0（顶层键 name…license 共 15 个，**无 dependencies/devDependencies——零新增依赖**，peerDependencies 未动）；`FALLBACK_VERSION='0.12.0'`；`request-trust.js` 214 行零 import/require（URL 用全局）；`node --check` 两文件 exit=0；UTF-8 无 BOM；未改 cordis.patch.yml、未 git commit |
| 离线自检 | ✅ 十套 **1117/1117**（presenter 132 + router 246 + real-node 43 + loader 50 + client 72 + card 189 + config 92 + settings 185 + request-trust 67 + trust-fence-router 41），逐套 exit=0；新增 `request-trust-sim.mjs`（67 条：host 16/declared 5/fetch-metadata 5/origin 13/extra-hosts 11/malformed 9/junk-options 6/Headers 实例 2）与 `trust-fence-router-sim.mjs`（41 条：A1-A14 场景，原生 node:http `setHost:false` + 原始 TCP HTTP/1.0，覆盖任务要求的全部 8 条围栏用例 + 畸形头不炸 + 环形缓冲封顶 + 双实例状态隔离 + 围栏先于路由）；两套各连跑 20 遍 0 失败 |
| 边界遵守 | ✅ `lib/client.js` 一行未动；卡片 UI / 声音 / suppressWhenFocused / 预热逻辑未动；路由路径与 /event /status /config /preview /sound 既有响应结构未动（/status 仅新增 security 字段）；无 CHANGELOG 文件（仓库本无，不新建）；无 Electron 自举 |
| 真机验收 | ⏳ 真机（重启 DSH 后）：① 正常通知/卡片/声音不受影响（同源请求无 Origin 头→放行）；② 浏览器任意网页访问 `http://127.0.0.1:<port>/dsh-notice-helper/status` 应 403 `untrusted-request`（fence=host 或 origin），/status.security 计数增长；③ 确需反代/自定义域时设 `DSH_NOTICE_TRUST_HOSTS=host[:port]` 后伪造 Host 放行 |

## 上一版（2026-11-28，v0.11.0 修复）——注册幂等 / page-view 锚点 / 30 秒合并窗口 / 主题来源 / 诊断字段

> **一句话**：0.11.0 的六项修复代码已落地，本轮只补自检并把 0.10.0 的两条旧契约断言改成新契约。离线八套 **1009/1009**（presenter 132 + router 246 + real-node 43 + loader 50 + client 72 + card 189 + config 92 + settings 185，较 0.10.0 基线 966 新增 43 条），逐套 exit=0。**真机视觉/多屏/配色未验证**（沙箱起不了 GUI），由真机复验。

| 项 | 状态 |
|---|---|
| D1 koffi 注册幂等 | ✅ `presenter.js` 把 `DshNoticeFlashInfo`/`EnumWindowsProc` 缓存在 koffi 模块对象的 `Symbol.for('dsh-notice-helper.koffi.types')`（configurable）；同一进程第二次 `createPresenter()` 命中缓存（`typeSource:'reused'`），缓存丢失时按 `Duplicate type name` 错误 recover（`:recovered`），`nativeStatus()` 暴露 `typeSource/builds`；恢复失败只降级为 `native.available:false` + error，从不外抛。已用 stub 的进程级注册表模拟重复注册取证（presenter-sim +7） |
| D2 page-view 锚点 | ✅ 页面半 `viewInfo()` 只接受 `availLeft/availTop/availWidth/availHeight` 全部有限且宽高>0 的 screen；宿主 `parseView` 同一口径，`pageViewRect()` 转 anchor；`resolveAnchor()` 顺序为 native 窗口矩形 > page-view > none——page-view 非法（缺字段/宽高≤0）时 `anchorSource:'none'`、`anchorRect:null`，不编假矩形。`/status.events` 按 `cardPid` 从 `lastCard.placed` 回填 `display/displayIndex/displayCount/workArea/anchor` |
| D3 30 秒合并窗口 | ✅ `MERGE_WINDOW_MS=30_000`；只有真的出卡（`spawned||warm`）才把时间戳写进 `sessionCardAt`。窗口内同一 `sessionId` 的 attention 不闪不响（`flashSkipped/soundSkipped:'merged'`）、响应用 `merged:{windowMs,ageMs,reason}`；卡片仍显示时 `card.update()` 原地更新（`reason:'updated'`），已关闭则不重弹（`card-closed`）；`/status.merges` 暴露 `{windowMs,count,last}`。边界可取：`ageMs===30000` 视为窗口外、正常新弹 |
| D4 主题来源回退链 | ✅ `detectThemeInfo()` 返回 `{theme,source}`：读到 DOM 属性为 `attr`，成功读过后再读不到 DOM 按 `lastDetectedTheme` 返回 `cache`，从未成功读过则 `system`；`resetThemeCache()` 供页面重新探测；`themeSource` 经宿主白名单（`attr/cache/system`，其它→null）落到卡片 fields 与 attention 事件 |
| D5 诊断字段 | ✅ `/status` 新增 `merges`（见 D3）、`events`（`MAX_EVENTS=10` 环形：`{at,event,theme,themeSource,anchorSource,mode,merged,reason,sessionId,cardPid,display,displayIndex}`，最多 10 条、丢最旧）、`card.suppression`（`{available,enabled,reason,foregroundHwnd,targetHwnd}`，无法生效时给出具体原因而不是静默失败） |
| 本离线自检 | ✅ 八套 **1009/1009**，逐套 exit=0；新增 43 条：D1 +7（fresh/reused/recovered/不可恢复不抛/flash+sound 仍可用）、client 主题与视图 +11（首次 miss→system、有缓存→cache、`resetThemeCache()` 两态、view 白名单、payload `theme/themeSource/view`）、router +25（D2 四种锚点、D3 窗口内/关闭/窗口外 30s 边界、D4 主题源落到卡片、D5 merges/events 环形 10 条/suppression 四支）。`client-sim` 第 245/252 行两条 0.10.0 旧断言已按新契约改写 |
| 版本/打包 | ⚠️ `package.json` 仍 **0.10.0**、`lib/index.js` 的 `FALLBACK_VERSION='0.11.0'`——版本号未随本轮 bump（由发版步骤统一改，本轮不动产品代码）。改动脚本 `node --check` 全部 exit=0；改动文件 UTF-8 无 BOM；`lib/client.js` 仍是经典脚本（工厂 + 无顶层 import/export） |
| 真机验收 | ⏳ 真机：① 多屏/副屏时卡片贴 DSH 窗口所在屏（副屏拔掉时 `page-view` 生效、不出现假坐标）；② 同一会话 30 秒内连续两次授权/提问只更新一张卡、不重复闪窗响铃，卡片已关时不再弹；③ `/status.merges/events/card.suppression` 与 `/status.card.lastCard.placed` 的 `display/index` 对得上；④ 主题 `attr/cache/system` 三态与配色。**沙箱无 GUI，视觉与实际时序未验证。** |

## 上一版（2026-11-27 10:24，v0.10.0）——完成通知只针对主任务 + 成功提示音独立场景

> **一句话**：任务完成通知（`event:'complete'`）现在只针对**主任务**——宿主半在 `noteTurnEnd` 从 `session/event` 的完整 Session 上读身份（`session.header.origin==='subagent'` 为权威、`delegationDepth>0`/`session.origin` 佐证、`mnemon-(task|run)-v1-<uuid>` 前缀为**明确标注的辅助**判断），`handleCompletion` 命中子任务时**静默**（不闪窗、不响、不弹卡）、`lastCompletion={notified:false,skipReason:'subagent',isSubagent:true,identitySource,auxPrefix}`、/event 响应带同样标记；`/status.completion.last` 暴露判断字段供真机验收。A0 已取证：session/event 首参就是未包装的 Session（dsh-session index.ts:896-897,977-984,404-421；`readonly header` :574），无降级。授权/问题/方案审阅/other 的 attention 链路**一行未动**。B：新增独立 `success` 声音场景（默认 `windows-notify`＝原 complete 音，默认行为不变），`scenarioForKind('complete')→'success'`，旧 config.json 缺键自动补默认、不重置用户设置；失败仍用 `error`，未新增失败场景。设置页音组新增「任务成功」行（select + 试听，复用现有 UI/令牌）。离线八套 **965/965**（router 189→221、client 58→61、config 86→92、settings 179→185，其余不变），逐套 exit=0；新增断言覆盖子任务静默各来源、主任务照常通知、绿点边沿去重不退化、attention 隔离、success 映射与旧 config 兼容。`node --check` 全过、UTF-8 无 BOM、页面半顶层 import/export 0 命中、`exports.inject` 三项齐全。**A0 身份判据与源码行号已取证（见 DECISIONS D18）；视觉与真机交互未验证：沙箱起不了 GUI，真机上 header.origin 的实际取值、子任务静默观感、成功音试听待真机确认。**

| 项 | 状态 |
|---|---|
| A0 身份取证 | ✅ `session/event` 首参＝完整未包装 Session（dsh-session `index.ts:896-897,977-984,404-421`，`callback(...args)` 无包装）；`readonly header` 恒在（:574）；`SessionHeader.origin?:'subagent'`（权威，:122）/`delegationDepth?:number`（>0 佐证，:128）/`parentSession?`（单独存在**不算**，普通分叉也保留，:112）；dsh-acp 也用 `header.origin==='subagent'` 分类（:251,310）；mnemon 激活自有模式省略 origin（`dsh-mnemon/index.js:13786-13790`）→ 前缀仅作辅助。无降级 |
| A1 子任务静默 | ✅ `readSessionIdentity(session)` 纯函数挂 `__test`；`noteTurnEnd` 缓存 `{reason,turn,at,identity}`；`handleCompletion` 在未知 reason 分支**之前**命中 `isSubagent===true` → 不闪/不响/不弹卡，`lastTurnReasons` 命中即删，`lastCompletion={notified:false,skipReason:'subagent',isSubagent:true,identitySource,auxPrefix}`、/event 响应同标记；父 session 有子身份也照常拦 |
| A2 边界 | ✅ attention 链路（`handleAttention`）一行未动：approval→approval、question→question、plan-review→question、other→error；新增断言证实其响应**无 isSubagent 字段**；只针对 `event:'complete'` |
| A3 绿点去重 | ✅ 页面半 `completionIds()`/`installCompletion()` 逻辑未改；无→有发 1 次、清绿点只 re-arm、重复 emit 不重发；新增断言：第二个会话绿点边沿恰好 1 次、completion payload 不带身份字段（身份判断全在宿主半）、未变绿点不重发 |
| B 成功音独立 | ✅ `SCENARIOS` 加 `success`（默认 `windows-notify`＝原 approve 音）、`scenarioForKind('complete')='success'`、`failed` 仍 `'error'`；`config.js` normalize 缺 success 键补默认、用户其它声音/卡片设置不动；client 设置页音组生成「任务成功」行（select + 试听，复用令牌与 UI），纯函数 `SCENARIOS` 挂 `__test`；`/status.config.scenarios` 暴露 success |
| 离线自检 | ✅ 八套 **965/965**（presenter 124 + router 221 + real-node 43 + loader 50 + client 61 + card 189 + config 92 + settings 185），逐套 exit=0；`router-sim` 末尾权威汇总行 `221/221 checks passed`；各套 `# checks`/`N/N checks passed` 已逐套读取核数 |
| 版本/打包 | ✅ `package.json` 0.10.0、`FALLBACK_VERSION` 0.10.0；改动脚本 `node --check` exit=0；改动文件 UTF-8 无 BOM；`client.js` 顶层 import/export 0 命中、`exports.inject=['sessions','uiSession','slots']`；无新依赖、无新端口、无 exe、未改 `cordis.patch.yml` |
| 真机验收 | ⏳ 真机：① 子智能体（含 mnemon 后台任务）结束时**不闪/不响/不弹卡**，`/status.completion.last` 显示 `isSubagent:true/skipReason:'subagent'/identitySource`，标题对得上；② 主任务完成照旧闪窗+提示音+卡片（success 绿勾）；③ 授权/问题/方案审阅照旧全发、不静默；④ 设置页「任务成功」行试听/上传可用、旧配置自动补默认；⑤ 绿点去重与视觉。**沙箱未能渲染、未起 GUI，视觉与真机时序未验证，待真机验收。** |

## 上一版（2026-11-26 20:50，v0.9.0）——任务完成通知（绿点沿 + turn/end 判定成败）

> **一句话**：新增 `event:'complete'`，页面半 `installCompletion()` 独立订阅 `ctx.uiSession.sessionStatus`，`completionUnread` 无→有时 POST 一次 `{sessionId,title,theme,ts}`（不传 reason）；宿主用全局 `ctx.on('session/event', …, {global:true})` 先缓存 `turn/end.reason.kind`，收到 complete 沿后按 `completed→success`、其余五种 + `forked→failed` 触发闪窗 + 声音 + 卡片；缺 reason 则如实 `unknown`、不表现。成功复用 `approval`（`windows-notify`），失败复用 `error`（`windows-exclamation`），未新增声音场景；卡片加 `complete`/`failed` 两种 kind 与绿/红强调，中文只放渲染层。pendingInteraction 的 attention 链路一行未动。离线八套 **918/918**（router 159→189、client 44→58、card 178→189、config 82→86，其余不变），逐套 exit=0；新增断言覆盖六种 reason 映射、绿点边缘去重/重布防、与 pending 共存、声音选择、`/status.completion.last` 诊断、未拿到 reason 不误判。`node --check` 全过、UTF-8 无 BOM、页面半顶层 import/export 0 命中、`exports.inject` 三项齐全。**判定可达性已用源码行号取证（见 DECISIONS D17）；视觉与真机交互未验证：沙箱起不了 GUI，绿点时序、闪窗/声音/卡片实际观感与 `session/event` 在真机上的派发待真机确认。**

| 项 | 状态 |
|---|---|
| 数据源（D17） | ✅ 宿主 `ctx.on('session/event', noteTurnEnd, {global:true})` 只认 `turn/end`，缓存 `{session.id → reason.kind}`（上限 256、命中即删）；`api-session/status` 只有 running bool、`api-session/error` 只有 error，均不用作判定；`turn/end` 早于绿点由 `agent.ts:428`/`:274-287` 时序保证 |
| 判定口径 | ✅ `completed→success/complete/approval`；`aborted/blocked/error/max-tokens/interrupted/forked→failed/failed/error`；其它或缓存缺失→`unknown`，不闪不响不弹卡、绝不猜默认 |
| 触发与去重 | ✅ 页面半 `completionIds()` 纯函数 + 独立 `installCompletion()`；订阅时已有绿点只做基线不补发；无→有发 1 次，清绿点只重新布防，重复 emit 不重发；`apply()` 两链各自 try/catch，互不吞事件 |
| 声音与卡片 | ✅ `scenarioForKind('complete')='approval'`、`('failed')='error'`，`SCENARIOS` 仍三项；`renderer.js` 加 `KIND_BODY`/`KIND_LABEL`，`card.css` 加绿/红强调，`index.html` 六套 glyph；pending attention 文案与逻辑未变 |
| 诊断 | ✅ `/status.completion={last,reasonsTracked,watchingSessionEvents}`；`last={sessionId,reason,outcome,at,kind,scenario,notified,title}`，`outcome∈success\|failed\|unknown`，`at` 毫秒时间戳；unknown 时 `reason:null/notified:false` |
| 离线自检 | ✅ 八套 **918/918**（presenter 124 + router 189 + real-node 43 + loader 50 + client 58 + card 189 + config 86 + settings 179），逐套 exit=0；`router-real-node` 的权威汇总行在其脚本 `docs/evidence/router-real-node.mjs` 运行输出末尾 |
| 版本/打包 | ✅ `package.json` 0.9.0、`FALLBACK_VERSION` 0.9.0；改动脚本 `node --check` exit=0；改动文件 UTF-8 无 BOM；`client.js` 顶层 import/export 0 命中、`exports.inject=['sessions','uiSession','slots']`；无新依赖、无新端口、无 exe、未改 `cordis.patch.yml` |
| 真机验收 | ⏳ 真机：重启 DSH → 让后台会话跑完并停在别的视图，应闪窗 + 提示音 + 右下角卡片（成功绿勾 / 失败红感叹号）；`/status.completion.last` 的 `reason/outcome/notified` 应与实际一致；回主视图清绿点后不再重复通知；待确认提醒照旧。**沙箱未能渲染，视觉与真机时序未验证。** |

## 上一版（2026-11-26，v0.8.3）——卡片主题三选一（白色 / 黑色 / 跟随主题）

> **一句话**：设置页「卡片通知」分组新增「卡片主题」三选一（白色=light / 黑色=dark / 跟随主题=follow，默认 follow）。用户显式选白色/黑色时覆盖页面半探测值 `payload.theme`，新弹出的卡片按所选主题渲染；跟随主题保持现状（跟 DSH 当前主题）。`config.js` 的 `card.theme` 白名单 `['follow','dark','light']`（非法→follow + note，照 prewarm 写法）；`index.js` 的 `handleAttention` 用 `resolveCardTheme()` 统一给 card payload 与 /event 响应定主题，`/status.config.card.theme` 与 `/status.config.effective.cardTheme` 可查；`card.theme` 变化**不触发 refreshCard**（只影响下一张卡，重建会误关当前显示的常驻卡片）。页面半纯函数 `cardThemeValue`/`setCardTheme` 挂 `exports.__test`，UI 只用 `--dsw-alias-*` 令牌、不写死颜色。离线八套 **859/859**（router 150→159、config 68→82、settings 163→179，其余不变），逐套 exit=0；`node --check` 全过、JSON.parse OK、改动文件 UTF-8 无 BOM、`client.js` 顶层 import/export 0 命中。**视觉与真机交互未验证：沙箱起不了 GUI，主题切换的实际观感与「正在显示的卡片不被误关」由真机确认。**

| 项 | 状态 |
|---|---|
| 配置层（0.8.3） | ✅ `DEFAULTS.card.theme:'follow'`；validate 白名单 `['follow','dark','light']`（非法→invalid），normalize 非法值→follow + note |
| 宿主覆盖（0.8.3） | ✅ `resolveCardTheme(payloadTheme, configTheme)`：dark/light 覆盖探测值、follow 原样；`handleAttention` 的 card.show payload 与 /event 响应均用覆盖值；`card.theme` 变化不进 `touchedCard`，不 refreshCard |
| 可查字段（0.8.3） | ✅ `/status.config.card.theme` 与 `/status.config.effective.cardTheme={value,source:'config'}` |
| 设置页 UI（0.8.3） | ✅ 卡片组新增「卡片主题」select（白色/黑色/跟随主题），`onChange`→`changeCardTheme`→`buildPatch` 只发 `card.theme`；纯函数 `cardThemeValue`/`setCardTheme` 挂 `exports.__test` 供离线驱动；颜色只用 DSH 令牌 |
| 离线自检 | ✅ 八套 **859/859**（presenter 124 + router 159 + real-node 43 + loader 50 + client 44 + card 178 + config 82 + settings 179），逐套 exit=0；新增断言覆盖 follow/dark/light 覆盖逻辑、三选一 UI、白名单校验与 legacy 回退 |
| 版本/打包 | ✅ `package.json` 0.8.3、`FALLBACK_VERSION` 0.8.3；改动脚本 `node --check` exit=0；`package.json` JSON.parse OK；改动文件 UTF-8 无 BOM；`client.js` 顶层 import/export 0 命中 |
| 真机验收 | ⏳ 真机：重启 DSH → 设置页「卡片通知」组应见「卡片主题」下拉；选「黑色/白色」后新弹卡片按所选主题、选「跟随主题」跟 DSH 主题；切换卡片主题时当前显示的卡片不被关闭。**视觉与真机交互未验证（沙箱起不了 GUI）。** |

## 上一版（2026-11-26，v0.8.2）——设置栏导航图标换成小喇叭

> **一句话**：默认小齿轮换成小喇叭，走 DSH 0.2.2 起的官方槽位 `settings.section.icon`（注册 id 必须等于 section id `notice-helper`；没人注册时宿主保留默认齿轮，因此不做老宿主兜底）。图标是 outline SVG：主体 `M11 5 6 9H3v6h3l5 4V5z` + 右侧两条声波弧，描边只写 `currentColor`、不写任何颜色回退，active/normal 都直接吃宿主的 `--dsw-alias-*` 配色；尺寸取 `owner.size ?? 16`。inject 回调把 `slots.register()` 的取消函数原样返回，并把两次 inject 的清理链进 `apply()` 的 dispose，卸载不泄漏。离线八套 **820/820**（settings 139→163，其余不变）。**视觉未验证：沙箱起不了 GUI，深浅色下的图标观感与 active 态由真机确认。**

| 项 | 状态 |
|---|---|
| 官方槽位（0.8.2） | ✅ `ctx.slots.inject('settings.section.icon', …)` + `slots.register({ name:'settings.section.icon', id:'notice-helper' }, …)`；与 `settings.section` 同处 `registerSettingsPage()`，`exports.inject` 仍含 `slots`，页面半顶层无 `import`/`export` |
| 图形与配色（0.8.2） | ✅ `noticeIconSvg(owner)` 纯函数 + `makeNoticeIcon(React)` 组件工厂挂到 `exports.__test`；SVG `stroke:'currentColor'`、`fill:'none'`、无 `color`/hex/`var()` 回退，颜色完全跟随宿主主题 |
| 生命周期（0.8.2） | ✅ inject 回调返回 `register()` 的取消函数（非函数时返回 noop）；两处 inject 的返回清理链进 `apply()` dispose，自检断言 `plugin dispose runs both inject cleanups` |
| 离线自检 | ✅ 八套 **820/820**（presenter 124 + router 150 + real-node 43 + loader 50 + client 44 + card 178 + config 68 + settings 163），逐套 exit=0；settings 新增 24 项覆盖 inject/register 调用、id、owner.size 与缺省 16、路径与 currentColor、取消函数及链入 dispose |
| 版本/打包 | ✅ `package.json` 0.8.2、`FALLBACK_VERSION` 0.8.2；改动脚本 `node --check` exit=0；改动文件 UTF-8 无 BOM |
| 真机验收 | ⏳ 真机：重启 DSH → 设置栏「通知助手」旁应为小喇叭而非齿轮；切到该 section 时颜色应随 active 态变化、深浅主题都清楚。**沙箱未能渲染，视觉未验证。** |

## 上一版（2026-11-26，v0.8.1）——冷路径提前绘制（dom-ready + 双 rAF）

> **一句话**：0.8.1 只改「什么时候算可以显示」——冷路径不再等 `did-finish-load`（真机要等 1400–1500 ms），改成 `dom-ready`（`DOMContentLoaded`，此时 `renderer.js` 已跑完、本地 `card.css` 已应用、页面没有外部资源）→ `webContents.send` 刷新内容与 TTL → **双 `requestAnimationFrame`** → `showInactive()`。`did-finish-load` 仍会来，它只负责关闭计时行；`ready-to-show` 从来不是先到的那个，所以本来就没指望它。同时补了三个可直接读的差值 `domReadyGapMs` / `earlyPaintGapMs` / `revealLeadMs`，收益到底有没有一眼可判。给了一行回退：`DSH_NOTICE_CARD_EARLY_PAINT=0` 立刻回到旧触发点。离线八套 **796/796**（card 169→178，其余不变）。**真机耗时待本机实测：沙箱里 Electron 起不来，`dom-ready` 与 `did-finish-load` 的真实间隔测不出来，所以这条的收益目前是「假设 + 可测量」，不是结论。**

| 项 | 状态 |
|---|---|
| 触发链（B1） | ✅ `webContents.once('did-start-loading'/'dom-ready'/'did-finish-load')` 三点全 `mark`；`dom-ready` 触发的 reveal 记 `revealedBy:'dom-ready'`，`did-finish-load` 触发的记 `'did-finish-load'`，两条都在 `/status.card.lastCard.timing` 与 JSONL 里 |
| 提前绘制（B1） | ✅ `dom-ready` → `sendPayload(rendererPayload(payload, currentTheme))`（内容与 TTL 动画都刷新一遍，与 warm 路径同一个 `apply()`）→ `executeJavaScript('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')` → `reveal('dom-ready')`；`executeJavaScript` 失败只记 `timing.earlyPaintError`，`did-finish-load` 兜底 reveal |
| 计时行（B1） | ✅ 提前 reveal 时**不立刻**落盘（那时没有 `didFinishLoadMs`，写了就没法比较），改由 `did-finish-load` 写一行；卡片若在此之前退场，`quitCard()` 补写，保证每次运行恰好一行（新断言 `the row is written exactly once`） |
| 差值（B1） | ✅ `computeGaps()` 在每次 `mark` 后算：`domReadyGapMs = didFinishLoadMs - domReadyMs`（提前绘制能省的上限）、`earlyPaintGapMs = paintDoneMs - domReadyMs`（双 rAF 的代价）、`revealLeadMs = didFinishLoadMs - showInactiveCallMs`（正数才是真赚） |
| 回退（B1） | ✅ `DSH_NOTICE_CARD_EARLY_PAINT=0` 回到 0.7.1 的 `did-finish-load` 触发，不改代码；默认开（`!== '0'`，缺省即开） |
| 离线自检 | ✅ 八套 **796/796**（presenter 124 + router 150 + real-node 43 + loader 50 + client 44 + **card 178** + config 68 + settings 139）；`card-sim` 段 23 用假 electron 手动按顺序 emit `did-start-loading`/`dom-ready`/`did-finish-load`，断言：只发 `dom-ready` 就已经 `showInactive`、rAF 脚本出现两次 `requestAnimationFrame`、`ready timing` 行带 `revealedBy:'dom-ready'`、`card:payload` 在首帧前送达、`dom-ready` 之后 `did-finish-load` 之前**没有** JSONL 行、`did-finish-load` 之后行里有三个差值、全文恰好一行；`DSH_NOTICE_CARD_EARLY_PAINT=0` 时 `dom-ready` 不 reveal、`did-finish-load` 才 reveal 且 `revealedBy:'did-finish-load'` |
| 版本/打包 | ✅ `package.json` 0.8.1、`FALLBACK_VERSION` 0.8.1；改动脚本 `node --check` 全 exit=0；UTF-8 无 BOM |
| 真机验收 | ⏳ 关键看 `/status.card.lastCard.timing`：① `domReadyGapMs` 有多大 —— 只有几十毫秒说明这 1.4 秒不在 DOM 上，提前绘制**没收益**，应立即 `DSH_NOTICE_CARD_EARLY_PAINT=0` 并把结论写回本文件；② `revealLeadMs` 是否为正的一大截；③ `earlyPaintGapMs` 是否只有 1–2 帧；④ `revealedBy` 是否变成 `dom-ready`；⑤ 卡片首帧有没有「白框/空框」（`transparent:true` 下若有会出现暗色矩形） |

## 上一版（2026-11-26，v0.8.0）——预热常驻（隐藏卡片进程 + 命名管道复用）

> **一句话**：0.8.0 只做「把冷启动的固定开销挪到前面」——插件加载时若 `card.prewarm` 开着（默认开），先起一个**隐藏常驻**卡片进程（建窗、加载页面、不显示），页面加载完成后由卡片进程创建命名管道 `\\.\pipe\dsh-notice-helper-card-<hostPid>[-<seq>]` 并进入待命；事件到达时宿主经管道发一行 JSON（字段与 argv payload 完全一致），卡片更新内容、按新锚点重定位、确定性切主题、重置 TTL/hover、`showInactive()`。空闲 5 分钟自动退出，退出后**不立刻重起**（下一事件走冷路径，再之后才择机预热）。设置页新增「预热常驻（弹得更快）」开关，改它只增删常驻进程、不重建控制器。离线八套 **787/787**（card 99→169、config 61→68、client 38→44、settings 132→139、router 144→150）。**真机耗时待本机实测：沙箱里 Electron 起不来（`app.whenReady()` 不触发）、命名管道客户端 `net.connect` 被拒（EPERM），所以本条只报「代码已就位 + 离线断言通过」，不承诺真机变快。**

| 项 | 状态 |
|---|---|
| 常驻进程（A1） | ✅ 新增 `lib/prewarm.js`（宿主侧客户端 + 生命周期），`lib/card.js` 的 `createCard` 内建一个 `resident`；`install()` 与 `refreshCard()` 末尾 `warmCard()` 预热。spawn 参数 `electron.exe <main.cjs> --prewarm --pipe-name=<name>`，`stdio:['ignore','pipe','pipe']`、`windowsHide:true`、仍删 `ELECTRON_RUN_AS_NODE` |
| 卡片侧待命（A1） | ✅ `main.cjs` 加 `--prewarm` 模式：`ready-to-show` / `did-finish-load` 都**不 reveal**，`did-finish-load` 后 `startPipeServer()` 建 `net.createServer()` 并 `listen(pipeName)`，成功后写 `ready mode=prewarm pipe=… rssMb=… timing={…}` 并落一条 `outcome:"prewarm-standby"` 计时 |
| 管道协议（A1） | ✅ 宿主→卡片一行一个 JSON：`{"op":"show",…}`（payload 字段同 argv）/ `{"op":"close"}`（隐藏但常驻，语义同 `closed:clear`）/ `{"op":"shutdown"}`（退出）。卡片→宿主仍是 stdout 行协议，新增 `shown mode=warm shownMs=… sendMs=… pipeConnectMs=… rssMb=… sent=…`；`parseTokens()` 是花括号/引号感知的 k=v 扫描器，`timing={}` 里带空格的 Windows 路径不会切碎 |
| 唯一性与单实例（A1） | ✅ `pipeNameFor(hostPid, seq)` → `\\.\pipe\dsh-notice-helper-card-<pid>[-<seq>]`；`prewarm.js` 全局只有一份 `resident`；`dispose()`/关开关走 `kill(reason,{immediate:true})` 立刻清进程；卡片侧管道 `close` 时若自己没在关闭流程，直接 `quitCard('host-gone')`（宿主崩了也不留孤儿） |
| 降级（A1） | ✅ 全部只写 `lastError` + 回冷路径：spawn 失败、`no-electron`、`listen` 失败（`error:pipe` + `pipe-failed`）、宿主 `connect` 失败/超时（`CONNECT_TIMEOUT_MS=4000`，连不上就立即 `proc.kill()`，不等宽限期）、复用中卡片自崩、`ready` 行缺 `pipe`（沿用 spawn 时名字） |
| 空闲退出（A1） | ✅ `PREWARM_IDLE_MS=5min`，spawn/connect/show 各重置；到点能问先发 `shutdown`，`KILL_GRACE_MS=1500` 兜底 `proc.kill()`；退出后 `resident=null`，下一事件 `coldSpawns++` 走冷，之后才重新预热 —— 不每事件起进程 |
| 复用显示（A2） | ✅ `showWarm()`：`applyTheme` → `setPosition(placeCard(workAreaFor(anchorRect)))` → 重置 `ttlMs`/`hovering=false`/清 TTL 与 hover 定时器/清 `closing` → `webContents.send('card:payload')` → `showInactive()` → `scheduleClose(ttlMs)`；`showSeq` 守卫防「退场动画期间来了新事件被旧 hide 关掉」 |
| 渲染端（A2） | ✅ `preload.cjs` 增 `onPayload(cb)`（`contextBridge`，返回退订函数）；`renderer.js` 抽出 `apply(data)`，冷路径用 `loadFile` query、warm 路径用 IPC，**两条路径同一个函数**；不拼 `executeJavaScript` 字符串 |
| 确定性主题（A2） | ✅ 新增 `assets/card/theme.js`（经典脚本，`window.DshCardTheme`），给 `<html>` 打 `data-theme="dark\|light"`，`system` 删属性落回 `@media`；`card.css` 变三档：`:root[data-theme="dark"]` / `:root[data-theme="light"]` / `@media (prefers-color-scheme: light){ :root:not([data-theme]) }` |
| 计量（A2） | ✅ warm 显示额外追加 `<userData>\card-timing.jsonl` 的 `mode:"warm"` 行（不占冷路径那条单次 `outcome` 槽）；宿主 `/status.card.prewarm.{warmShows,shownCount,lastShownMs,lastSendMs,lastPipeConnectMs}` |
| 设置页开关（A3） | ✅ `card.prewarm` 默认 `true`（缺字段按开，`!== false`），`config.js` 的 patch 校验白名单 + `normalize` 宽容处理，`/config` 的 `changed` 能返回 `card.prewarm`；设置页「卡片通知」细节区第三行「预热常驻（弹得更快）」+ hint「常驻一个隐藏的小进程，约几十 MB 内存；关掉后卡片要等 3 秒左右才弹出」，沿用自绘胶囊与 `--dsw-alias-*`，未新造颜色 |
| 开关生效（A3） | ✅ `handleConfigPost` 里只有 `changed` 含 `card.prewarm` 且未触碰 `enabled.card`/`card.suppressWhenFocused` 时走 `card.setPrewarm(value)` + `warmCard()`，**不 refreshCard**（不重建控制器，正在显示的卡片不会被误关）；两个同时变才走原来的 `refreshCard()` |
| `/status.card.prewarm`（A3） | ✅ `{enabled, alive, pid, pipe, rssMb, startedAt, idleExitAt, warmShows, coldSpawns, lastError}` + `mode`/`shownCount`/`connectedAt`/`lastShownMs`/`lastSendMs`/`lastPipeConnectMs`/`seq`；`rssMb` 由卡片进程 `process.memoryUsage().rss` 自报（Windows 无 `/proc`，宿主读不到别人的内存），取不到写 `null` |
| 离线自检 | ✅ 八套 **787/787**（presenter 124 + router 150 + real-node 43 + loader 50 + client 44 + **card 169** + config 68 + settings 139），只增不减；新增断言覆盖 `card.prewarm` 默认 true/校验/落盘、预热开关的起停、管道名唯一性、`ready`/`shown` 行解析、warm payload 夹紧与回冷、`/status` 十键形状、`data-theme` 纯函数、空闲定时器；`card-sim` 段 22 用 `Module._load` 拦 `electron` 与 `node:net` 跑通了 `main.cjs` 的 prewarm 端到端（listen、ready 行、IPC send、`shown` 行、`close` 只 hide、`shutdown` 才退） |
| 版本/打包 | ✅ `package.json` 0.8.0、`FALLBACK_VERSION` 0.8.0；14 个改动脚本 `node --check` 全 exit=0；改动文件 UTF-8 无 BOM（逐文件读首三字节，全 False） |
| 真机验收 | ⏳ 待本机实测（沙箱做不到）：① 重启 DSH 后 `/status.card.prewarm` 是否 `mode:'warm'`、`rssMb` 有值；② 发一条事件，看 `/status.card.lastCard.mode` 是否 `warm`、`lastCard.warm.shownMs/sendMs/pipeConnectMs`、以及 `card-timing.jsonl` 里的 `mode:"warm"` 行；③ 对照冷路径 `lastCard.coldMs`，算「事件→可见」到底快了多少；④ 空闲 5 分钟后 `alive:false`、再发事件是否 `coldSpawns++` 且卡片照常弹出 |

## 上一版（2026-11-26，v0.7.1）——卡片冷启动插桩 + 独立 userData / 禁 GPU / 关拼写检查

> **一句话**：0.7.1 不承诺「真机已经变快」，只做两件事：① 在卡片进程里埋分段计时（t0 → whenReady → 建窗 → `loadFile` 前后 → `did-finish-load` / `ready-to-show` → `showInactive` 前后 → `ready`），追加写 `<userData>\card-timing.jsonl`，并让 `ready` 行带 `timing={...}`，宿主 `/status.card.lastCard.timing` 直接可读；② 三项启动期开关 —— 独立 `userData`（`%LOCALAPPDATA%\dsh-notice-helper\card-profile`，不可写退 tmpdir）、`app.disableHardwareAcceleration()`、关闭拼写检查（session + webPreferences 双保险）。离线八套 **691/691**（card 74→99）。**真机冷启动耗时待本机实测；沙箱里 Electron 起不来，只能报代码已就位 + 单测通过。**

| 项 | 状态 |
|---|---|
| 分段计时（A） | ✅ `main.cjs` 记录 `t0`、`atMs{}`（每个点的绝对 `Date.now()`）、`entryUptimeMs`（`process.uptime()`，补上 spawn 到本文执行前被 Electron/AV 吃掉的那段）、`whenReadyMs`、`payloadMs`、`themeMs`、`windowCreatedMs`、`loadFileCallMs`、`loadFileReturnMs`、`windowMs`、`didFinishLoadMs`、`readyToShowMs`、`showInactiveCallMs`、`showInactiveDoneMs`、`readyMs`（后 12 项都是相对 `t0` 的 delta），外加 `revealedBy`（`ready-to-show` / `did-finish-load` 谁先到）、`electron`、`outcome` |
| 落盘（A） | ✅ 追加写 `<userData>\card-timing.jsonl`，每行一个 JSON；单文件超 1 MiB 滚成 `card-timing.old.jsonl`（覆盖旧的）；`appendTiming()` 全 try/catch，失败只把原因写进 `timingSink`（`error:…`），**绝不影响卡片弹出**；每个进程只落一行 |
| ready 协议（A） | ✅ `ready timing=<JSON>`；`lib/card.js` 新增 `parseReadyLine()`，只认 `ready` 前缀，`timing` 坏 JSON / 数组 / 未知后缀一律当作无 timing 的 ready，**不判失败**；timing 进 `/status.card.lastCard.timing` |
| 独立 userData（B1） | ✅ 在 `app.whenReady()` **之前** `app.setPath('userData', …)`；优先 `%LOCALAPPDATA%\dsh-notice-helper\card-profile`，写探针失败退 `os.tmpdir()\dsh-notice-card-profile`，再失败保持 Electron 默认；实际落点与来源记 `timing.userData` / `timing.userDataSource` / `timing.userDataError` |
| 禁 GPU（B2） | ✅ `app.disableHardwareAcceleration()` 在 ready 前调用，`timing.gpuDisabled` 记真值；卡片是 380×120 纯 CSS 面，圆角/阴影由软件合成照样画。观感风险见下方回执，可单独删这一处回退 |
| 关拼写检查（B3） | ✅ `session.defaultSession.setSpellCheckerEnabled(false)`（ready 后第一件事）+ `webPreferences.spellcheck:false`；`timing.spellcheckDisabled` 记真值。卡片没有输入框，预期收益≈0，按需求保留且无害 |
| 离线自检 | ✅ 八套 **691/691**（presenter 124 + router 144 + real-node 43 + loader 50 + client 38 + **card 99** + config 61 + settings 132）；`card-sim` 新增 25 项：`parseReadyLine` 七种输入、timing 透传/坏 JSON 容忍、`readyish` 不算 ready、假 electron 下 `setPath`/`disableHardwareAcceleration` 在 `whenReady` 前与 spellcheck 在 ready 后建窗前、绝对时间戳与 delta 一致、JSONL 与 stdout timing 一致 |
| 版本/打包 | ✅ `package.json` 0.7.1、`FALLBACK_VERSION` 0.7.1；改动文件 `node --check` 全 exit=0、UTF-8 无 BOM（实测前三字节） |
| 真机验收 | ⏳ 待真机重启 DSH 后实测：`/status.card.lastCard.coldMs` 分布、`lastCard.timing.entryUptimeMs`（若它占大头，说明时间花在 Electron 进程启动/杀软扫描，不在卡片代码）、`timing.revealedBy`、`timing.userData`、`timing.timingSink`，以及 `%LOCALAPPDATA%\dsh-notice-helper\card-profile\card-timing.jsonl` 是否持续追加 |

## 上一版（2026-11-26，v0.7.0）——最小化仍落对屏、卡片能拉回 DSH、卡片跟随 DSH 主题

> **一句话**：0.7.0 修真机实测的三个问题（前两个是 bug，第三个是新功能）：① DSH 最小化后卡片跑到主屏 —— `GetWindowRect` 对最小化窗口只给哨兵坐标，改为 `IsIconic` 时读 `GetWindowPlacement().rcNormalPosition` + presenter 内按 hwnd 缓存最后有效矩形 + 卡片侧离屏校验兜底，锚点来源经 `anchorSource` 透到 `/status`；② 点卡片回不到 DSH —— `SetForegroundWindow` 撞前台锁必 false，改成「restore → setforeground → attach-thread-input → switch-to-this」四级降级链，`/status.card.lastClick.focus.via` 记真正生效的那一步；③ 卡片跟的是 Windows 深浅色而不是 DSH 主题 —— 页面半探测 `body[data-ds-dark-theme]` 塞进 payload，宿主白名单校验后由卡片进程在**建窗口之前**设 `nativeTheme.themeSource`，`card.css` 零改动。离线**八套 666/666**（presenter 93→124、router 133→144、card 64→74、client 29→38，其余不变）。**真机未验证：沙箱 GUI 起不来（`app.whenReady()` 不触发），只能报离线自检与代码事实。**

| 项 | 状态 |
|---|---|
| 锚点来源（A） | ✅ `windowBounds(hwnd)` → `{ok, rect, source, iconic, error}`，`source ∈ rect / normal-position / cached / none`；最小化走 `rcNormalPosition`（`WINDOWPLACEMENT` 44 字节、偏移 28），拿不到退 hwnd 缓存（非最小化 + 宽高>50 + 与虚拟屏有交集才入缓存，上限 16 条） |
| 离屏校验（A） | ✅ `geometry.cjs` 新增 `checkAnchor(rect, screens)` 纯函数；`main.cjs` 落位前判「宽高<50 / 坐标非有限 / 与所有显示器无交集」，命中即 `logError('anchor-offscreen', reason)` 并退主屏。**卡片侧也防一道**，不信任宿主 |
| 拉前台（B） | ✅ `focusWindow` 降级链 `restore+setforeground` / `setforeground` / `attach-input` / `switch-to-this` / `none`；`AttachThreadInput` 的解挂放 `finally`（异常路径也解挂）；每级都用 `IsIconic`/`GetForegroundWindow()` 验证，返回值只作诊断；全失败不弹 UI、不补声音 |
| 主题（C） | ✅ `client.js` 的 `detectTheme()`（`body[data-ds-dark-theme]`→dark、无该属性→light、无 document/body 或读异常→system）→ payload `theme` → `index.js` 白名单 → `card.show` → `main.cjs` `nativeTheme.themeSource`；`card.css` 未改（`prefers-color-scheme` 由 Chromium 下发） |
| 透传字段 | ✅ `/event` 响应 `card.{anchorSource,theme}`；`/status.card.lastCard.{theme,anchorSource,anchorRect}`、`/status.card.lastClick.focus.{ok,via,steps}` |
| 离线自检 | ✅ 八套 **666/666**（presenter 124 + router 144 + real-node 43 + loader 50 + client 38 + card 74 + config 61 + settings 132）；新增断言覆盖：最小化走 `rcNormalPosition`（断言 `length===44`）、缓存降级、哨兵/离屏两路、focus 四级链与全失败 `via:'none'`、attach 抛异常仍解挂、theme 七种输入的白名单、`detectTheme` 六个分支 |
| 版本/打包 | ✅ `package.json` 0.7.0、`FALLBACK_VERSION` 0.7.0；改动文件 `node --check` 全 exit=0；UTF-8 无 BOM（实测每个文件首三字节都不是 EF BB BF） |
| 真机验收 | ⏳ 未重启 DSH。真机要看：`/status.card.lastCard.anchorSource`（最小化后应为 `normal-position`）、`/status.card.lastClick.focus.via`（应为 `restore+setforeground` 或 `attach-input`）、`/status.card.lastCard.theme`（深色主题下应为 `dark`）、`/status.card.lastError`（focus 失败时的原文） |

## 上一版（2026-11-26，v0.6.0）——设置页按三类通知分组

> **一句话**：0.6.0 只重排设置页 —— 「通知方式」拆成 **闪任务栏 / 提示音 / 桌面卡片** 三组，每组 = 组标题 + 自绘总开关 + 细节区；**总开关关掉时细节整块不渲染**（不是置灰），只留一行灰字「已关闭：…」；判定逻辑抽成纯函数 `groupPlan()`，八种开关组合在离线自检里逐条验证。顺带把 0.5.1 就存在但没露面的 `card.suppressWhenFocused` 做成开关「DSH 在前台就不弹卡片」，并改写闪任务栏那句看不懂的说明。离线**八套 605/605**（`settings-sim` 96 → 132）。**沙箱渲染不了页面：界面观感仍待主人真机确认。**

| 项 | 状态 |
|---|---|
| 分组结构 | ✅ `NOTIFY_GROUPS` 三组（顺序固定 flash→sound→card，`key` 与 `config.enabled` 字段同名）；每组 `<section data-group=…>` = 组标题 + 自绘开关 + 细节区 / 一行 `offText` |
| 显隐规则 | ✅ `groupPlan(config)` → `{on, showDetails, offText}`，`showDetails === (enabled[key] === true)`；关掉时细节区整个不挂载，只剩「已关闭：…」灰字；缺字段/`null` 配置一律按关 |
| 闪任务栏 | ✅ 细节区只有说明文字，新文案：`DSH 窗口在任务栏时就闪图标；被收进托盘时闪不到，只记一笔`（原文案主人反馈看不懂） |
| 提示音 | ✅ 三行分场景下拉（optgroup 内置系统音/我的音频）+ 每行试听；下面「我的音频」列表（名称/大小/删除）与上传入口，逻辑照搬 0.5.1，未改协议 |
| 桌面卡片 | ✅ 停留时长滑杆 3000–30000 / 步进 500 / 400ms 去抖 + 「DSH 在前台就不弹卡片」开关，绑 `card.suppressWhenFocused`（默认开，缺字段按开算，第一次点击变关） |
| 数据流 | ✅ 组开关走 `toggleEnabled()`、前台开关走 `toggleCardSuppress()`，最终都过原来的 `buildPatch()`；单字段 patch 由自检断言（`{"enabled":{"card":false}}` / `{"card":{"suppressWhenFocused":false}}`） |
| 离线自检 | ✅ 八套 **605/605**（presenter 93 + router 133 + real-node 43 + loader 50 + client 29 + card 64 + config 61 + **settings 132**）；`settings-sim` 新增 36 项：八种开关组合的细节显隐、三个开关与前台开关的 patch、`groupPlan` 不改入参/容错、去掉注释的源码上断言渲染半真按 `group.showDetails` 分叉且旧的四段扁平分区已删；未删任何旧断言 |
| 版本/打包 | ✅ `package.json` 0.6.0、`FALLBACK_VERSION` 0.6.0；改动文件 `node --check` 全 exit=0、UTF-8 无 BOM（实测前三字节） |
| 真机视觉 | ⏳ 未重启 DSH；分组后的间距、自绘开关与 DSH 原生控件的观感、细节区收起/展开的视觉跳变，待主人真机确认 |

## 上一版（2026-11-26，v0.5.1）——设置页配色跟随 DSH 主题

> **一句话**：0.5.0 的设置页把颜色写成 `var(--dsh-*, 浅色回退)`，可 DSH 里**根本没有 `--dsh-*` 这组变量**，于是全部落到 `#1f2328`/`#6b7280` 这类只适合浅色的回退值 —— 主人在深色主题下打开就「文字看不清」。0.5.1 只改配色：全部换成 DSH 真实设计令牌 `--dsw-alias-*` / `--dsw-static-*`，不写回退值，主题切换由 CSS 自动跟随（零 JS、无闪烁）。离线**八套 569/569**（`settings-sim` 58 → 96 项）。

| 项 | 状态 |
|---|---|
| 别名层 | ✅ `UI_COLORS` 重写为「元素语义 → 令牌」11 项：`text→label-primary`、`muted→label-secondary`、`faint→label-tertiary`、`border→border-l2`、`surface→bg-layer-1`、`field→bg-layer-2`、`accent→state-business-primary`、`switchOff→interactive-bg-active`、`knob→static-neutral-00`、`error→state-error-primary`、`success→state-success-primary`；`var(--dsh-` 命中 **0** |
| 回退值 | ✅ 一个都不写（令牌由主题包在 `:root` / `body[data-ds-dark-theme]` 声明，全局继承）；唯一保留的非令牌颜色是滑块 `boxShadow: 0 1px 2px rgba(0,0,0,0.25)`（阴影深浅都成立，不是文字色） |
| 开关 | ✅ 关闭态轨道 `interactive-bg-active`（半透明，深浅都成立）、开启态 `state-business-primary`、滑块 `static-neutral-00`；`boxShadow` 保留。没换 `--dsw-alias-switch-thumb`：它的深色值是 bluish-400（灰蓝），装在 business-primary 轨道上不如纯白滑块清楚 |
| 原生控件 | ✅ `select` 的 color/background/border 全走令牌，另加 `colorScheme:'inherit'` —— DSH 在 `html` 上投了 `color-scheme`，下拉弹层因此跟随深色；`input[type=range]` 用 `accentColor`，`button` 走 text + border-l2。**没有注入 `<style>`**：`option` 无法内联，但 `colorScheme:'inherit'` 已让原生弹层跟随，不需要额外样式 |
| 离线自检 | ✅ 八套 **569/569**（presenter 93 + router 133 + real-node 43 + loader 50 + client 29 + card 64 + config 61 + **settings 96**）；`settings-sim` 新增 38 项配色断言（无 `--dsh-`、每个 `var()` 都是 `--dsw-`、11 个令牌逐项相等、无回退、无 hex 字面量、开关/滑块两态），未删任何旧断言 |
| 版本/打包 | ✅ `package.json` 0.5.1、`FALLBACK_VERSION` 0.5.1；改动文件 UTF-8 无 BOM |
| 真机视觉 | ⏳ 未重启 DSH；深色/浅色主题下实际观感（尤其 `label-secondary` 在深色卡片上的对比度、原生下拉弹层）待主人确认 |

## 上一版（2026-11-26，v0.5.0）——页面半设置页（设置 → 通知助手）

> **一句话**：0.5.0 只动页面半 —— `lib/client.js` 里新增设置页（总开关 / 卡片时长 / 分场景提示音 + 试听 / WAV 上传 / 我的音频 / 诊断信息），五个宿主路由原样复用，观测链路一字未改；离线**八套 531/531**（新增 `settings-sim` 58 项）。**沙箱渲染不了页面：只验证了代码、数据流与加载 ABI，界面观感/布局未验证。**

| 项 | 状态 |
|---|---|
| 设置页注册 | ✅ `exports.inject` 增 `slots`（现为 `['sessions','uiSession','slots']`）；`registerSettingsPage(ctx)` 在 `apply` 里 try/catch 调用，无 slots / 无 react / 注册抛错都只 `console.warn`，通知照常 |
| React 加载 | ✅ `apply()` 内懒加载 `require('react')`，工厂作用域仍零 `require`（`client-loader-sim` 的 ABI 断言继续成立）；只要 `createElement`+`useState`，不依赖 ui-primitives |
| 设置页 UI | ✅ 六个分区：三开关（乐观更新 + 失败回滚）、时长滑块 3000–30000/步进 500（400ms 去抖）、三场景下拉（optgroup 内置/我的音频，改选即保存并试听）、WAV 上传（读到 base64，成功只刷新列表不自动选中）、我的音频列表（confirm 后删除，回退提示）、诊断信息折叠（configPath/configDir/configError/probe）；全部内联 style + CSS 变量回退（⚠️ 当时用的 `--dsh-*` 在 DSH 里不存在，回退值只适合浅色 —— 深色主题下文字看不清，0.5.1 已换成 `--dsw-alias-*` 令牌），根节点 `data-plugin="dsh-notice-helper"` |
| 请求健壮性 | ✅ 统一 `request()`：`AbortController` 8s 超时、错误归一为 `{ok:false,reason}` 永不抛；挂载 `GET /config` 一次，加载中「加载中…」、失败错误 + 「重试」；`mountedRef` 挡住卸载后 setState |
| `__test` 出口 | ✅ `buildPatch` / `clampTtlInput` / `soundOptions` / `uploadErrorMessage` / `formatBytes`，供离线自检直接调 |
| 离线自检 | ✅ 八套 **531/531**（presenter 93 + router 133 + real-node 43 + loader 50 + client 29 + card 64 + config 61 + **settings 58**）；`node --check` 全部 exit=0；`client.js` 顶层 import/export 0 命中 |
| 版本/打包 | ✅ `package.json` 0.5.0、`FALLBACK_VERSION` 0.5.0；改动/新增文件 UTF-8 无 BOM（实测前三字节） |
| 真机视觉/交互 | ⏳ 未重启 DSH，0.5.0 尚未被宿主加载；设置页长什么样、开关手感、试听是否出声，全部待主人真机确认 |

## 上一版（2026-11-26，v0.4.0）——可持久化配置 + 分场景提示音 + 本地上传

> **一句话**：0.4.0 只动宿主侧 —— 新增 `lib/config.js`（用户目录持久化、逐字段容错、坏 JSON 备份、原子写）与 `lib/sounds.js`（15 个内置音 + WAV 自定义音上传），`presenter.playSound()` 走 `PlaySoundW` 并保留 `MessageBeep` 降级，路由扩到五个（`/config` GET/POST、`/preview`、`/sound` POST/DELETE），事件按配置生效。离线八套 **473/473**；**沙箱无声音设备、起不了 GUI，音频只能证明「调用发生了」，不能证明「响出来了」**。

| 项 | 状态 |
|---|---|
| 配置存储（0.4.0） | ✅ `%APPDATA%` → `$DSH_HOME` → `tmpdir` 逐条 `.write-probe` 实测，首个可写胜出，`probe[]` 全量上报；`config.json.tmp` + `renameSync` 原子写；坏 JSON/根非对象先备份 `config.bad-<ISO>.json` 再回默认，`configError` 带原因 |
| 配置 schema | ✅ `schemaVersion:1` + `enabled{flash,sound,card}` + `sounds{approval,question,error}` + `card{ttlMs,suppressWhenFocused}`；缺字段补默认、类型错回退、未知字段丢弃、`ttlMs` 夹 [3000,30000] |
| 提示音目录 | ✅ 15 个内置音（`%SystemRoot%\Media`，不写死盘符），不存在的不进可选列表但配置仍可引用（播放回退 `MessageBeep` 记 `fallback`）；自定义音 UUID 落盘 + `sounds\index.json` 原子写，只收 WAV（RIFF/WAVE 头、>44B、≤2 MiB） |
| 表现层 `playSound` | ✅ 懒加载 `winmm.dll`：`PlaySoundW(str16, intptr_t, uint32)`，`SND_FILENAME\|SND_ASYNC\|SND_NODEFAULT`；`str16` 在 koffi 3.1.1 实测可用；`playBeep()` 原签名未动；D6 照旧（BOOL 不可信，只有抛异常/文件缺失才算失败） |
| 路由层（0.4.0） | ✅ 五路由 + 405 `allow` + 404；上传单设 4 MiB 上限（`/event` 仍 1 MiB）；`handleAttention` 按 config 决定 flash/sound/card，场景 approval / question+plan-review / 其余→error；`/status.config` 带 `effective` 来源 `env\|config` |
| 离线自检 | ✅ 八套 **473/473**（presenter 93 + router 133 + real-node 43 + loader 50 + client 29 + card 64 + config 61）；`node --check` 全部 `.js/.mjs` exit=0 |
| 版本/打包 | ✅ `package.json` 0.4.0、`FALLBACK_VERSION` 0.4.0；全部改动/新增文件 UTF-8 无 BOM（逐个实测前三字节） |
| 真机音频/配置 | ⏳ 未重启 DSH，0.4.0 代码尚未被宿主加载；真实 `%APPDATA%` 写入已在普通 node 先验（见时间线），但**插件进程内**读到的 `probe` 与真实播放仍待主人重启后确认 |

| 项 | 状态 |
|---|---|
| 窗口识别（0.3.2） | ✅ `pickNativeWindow()` 重写：① `pid === process.pid` 的窗口（可见优先、否则仍取最大，**不因不可见而放弃**）→ ② 标题含 `deepseek harness`（同样可见优先、面积最大）→ ③ `no-window`；**删除 `Chrome_WidgetWin_1` 兜底**（2026-11-26 真机误闪 Chrome，见 D10）。`target` 增 `visible`；`/event` 与 `/status.lastFlash` 增 `flashSkipped:'target-hidden'` |
| 卡片启动器 `lib/card.js` | ✅ Electron 路径三级解析（env → `~/.dsh/electron/electron.exe` → resourcesPath）、**payload 走 argv `--payload-b64`（0.3.1，见 D9：Windows Electron 主进程收不到 piped stdin）**、单实例先 kill、ready/click/close 协议、stderr 尾 4 KB、dispose 杀子进程；无 electron 回 `{spawned:false,reason:'no-electron'}` 不抛 |
| 卡片窗口 `assets/card/` | ✅ `main.cjs`（**380×120**、`frame:false`/`transparent`/`alwaysOnTop(screen-saver)`/`focusable:false`/`skipTaskbar`/`showInactive`、退场先加 `.is-leaving` 再 120ms 拆窗且有 300ms 兜底）、`preload.cjs`（contextBridge 四信号）、`renderer.js` + `card.css`（深浅色变量、4px 渐变强调条、四套内联 SVG 图标、TTL 进度条、入场 180ms/退场 120ms）、`geometry.cjs` + `constants.cjs` |
| 表现层 | ✅ 新增 `foregroundWindow()` / `windowBounds(hwnd)` / `focusWindow(hwnd)`（koffi `GetForegroundWindow` / `GetWindowRect` / `SetForegroundWindow`）；原闪窗/提示音逻辑未改 |
| 路由层 | ✅ attention 响应加 `card:{spawned,reason}`；`/status.card` 六键；clear 与 effect cleanup 杀卡片；前台抑制 `dsh-focused`；配置 `DSH_NOTICE_CARD` / `..._TTL_MS` / `..._SUPPRESS_FOCUSED` |
| 离线自检 | ✅ 六套 **361/361**（presenter 93 + router 82 + real-node 43 + loader 50 + client 29 + card 64）；`node --check` 九个 `.js/.cjs` exit=0；`client.js` 顶层 import/export 0 命中 |
| 版本/打包 | ✅ `package.json` 0.3.2、`files` 含 `assets`；`FALLBACK_VERSION` 0.3.2；全部改动文件 UTF-8 无 BOM（逐个查前三字节） |
| 真机视觉 | ⏳ 沙箱起不了 Electron（GUI 子进程 exitCode -2147483645）→ 圆角/色条/不抢焦点/任务栏不出现，待主人看 |
| 真机交互 | ⏳ 悬停暂停、点击回前台（Windows 前台锁可能让 `SetForegroundWindow` 返回 false，见风险）、连续事件不堆叠，待主人实测 |

### 风险 / 待确认

- `SetForegroundWindow` 受 Windows 前台锁限制：点击卡片时宿主不是前台进程，可能返回 false（`/status.card.lastClick.focus.ok=false`）。若真机不生效，下一步考虑 `AttachThreadInput` 或让卡片进程转发激活，不在本次范围内。
- `GetWindowRect` 是物理像素，Electron `screen` 用 DIP；多屏不同缩放时 `anchorRect` 可能选错屏。单屏/100% 缩放无影响。
- 卡片子进程未做崩溃重启；崩了就是这次不弹，下次 attention 重新 spawn。

## 上一版（2026-11-25，v0.2.8）——阶段 1 已真机通过，诊断已瘦身

> **一句话**：真实「待我确认」弹窗会闪任务栏 + 响提示音，答完自动停。主人 2026-11-25 21:5x 肉眼确认「闪了，也响了」。

| 项 | 状态 |
|---|---|
| 观察层（0.2.7） | ✅ 真机已捕获真实 pending：`source=uiSession.sessionStatus`；`attention` → 主人看到闪 + 听到响；回答后 `clear` 停止 |
| 根因（0.2.5 暴露、0.2.6 修） | ✅ 页面半 `exports.inject` 只声明了 `sessions`，却去读 `ctx.uiSession` → cordis 直接抛 `cannot get property "uiSession" without inject`，`apply()` 第一步就死，**所有探测与订阅从未执行**（此前连一条 warning 都没有）。改为 `['sessions', 'uiSession']` 后立即恢复 |
| 真实数据形态（0.2.7 上报实测） | ✅ `ctx.uiSession.sessionStatus` = `Map<sessionId, {running, pendingInteraction, completionUnread}>`（409+ 条）；`ctx.uiSession.pendingInteractions` **不存在**；`ctx.sessions.list.getSnapshot()` = `{ids[], byId{}, phase:'ready', projectionsBySession{}}`，摘要字段 `id/displayTitle/running/retainedBy/blank/updatedAt/formatStatus/projectionValues/cwd`（部分还有 `title/parentId/origin`），**没有 `pendingInteraction`** → 4 级探测里第 1、3 级是空，唯一有效源是第 2 级 `uiSession.sessionStatus` |
| 诊断上报（0.2.7） | ⚠️ 安装期 `apply`/`installed`/`flush`/`tick` 都能到宿主；但**问题弹出/回答那两次 `flush` 没进 `pageLog`**，而 `clear` 确实发出（`lastEvent` 只可能由 flush 的 1→0 分支产生）→ 怀疑另有未刷新的旧页面半实例在跑（事件幂等，无功能影响），待下次重启后观察 |

### 旧版明细（保留）

| 项 | 状态 |
|---|---|
| 方案 | 插件内实现（exe 方案已废弃，见 `DECISIONS.md` D1） |
| 观察层 `lib/client.js` | ✅ 0.2.5：新增 `page-report` 自述诊断（`apply`/`no-source`/`installed`/`flush`/`error`，带 4 候选探测、`ctxFlags`、首个会话摘要样本），`try/catch` + `keepalive` + 不 `await`，失败静默；4 级探测 + 300ms 去抖 + 系统通知兜底不变；仍是 `window.__ModuleLoader__.load({id, factory})` 经典脚本，顶层 import/export 0 命中 |
| 路由层 `lib/index.js` | ✅ 0.2.5：`/event` 接受 `page-report`（`data` 必须是对象），存 `state.page` + 10 条环形 `pageLog`；`/status` 新增顶层 `page`/`pageLog`；诊断**不**闪窗、不响铃、不碰 `lastEvent`/`lastFlash`/`lastSound` |
| 表现层 `lib/presenter.js` | ✅ 0.2.2：降级链 `electron → native(koffi/user32) → none`；`FlashWindowEx`(FLASHW_ALL\|FLASHW_TIMER) + `MessageBeep(0x40)`；所有异常只进 `reason`/`lastError` |
| `cordis.patch.yml` | ✅ 已就绪（一条 insert 行） |
| 离线自检 | ✅ 268/268（presenter 73 + router 76 + 真 presenter 40 + loader+通知 50 + client 29），日志在 `docs/evidence/`；`node --check` 三个 lib exit=0 |
| 安装脚本 `docs/install.ps1` | ✅ 临时 profile 上装/卸 roundtrip 通过；真 profile 安装由真机执行，junction + patch 尾部 install 块已在位 |
| 真机 0.2.1 | ⚠️ 路由活（`GET /status` 200、`version=0.2.1`），但 `electron.available=false`、`windows=[]`、`POST /event` → `ok:false`；**等于没有降级，功能失效** → 0.2.2 就是补这一环 |
| 真机 0.2.2 | ✅ 2026-11-19 16:25 现场验收：`/status.native.available=true`（`koffiPath=<DSH 安装目录>\resources\app.asar.unpacked\dsh\node_modules\koffi\index.cjs`）、`/event.backend=native`、**主人肉眼看到任务栏闪 + 听到提示音**；`clear` 后停止 |
| 主人肉眼验闪烁 | ✅ 两个独立通道都实证：① 11-19 探针（PowerShell，非沙箱）`FlashWindowEx ok=true` + 主人看到闪；② 0.2.2 插件进程 `native` 后端同样看到闪 |
| 0.2.3 语义修正 | ✅ `FlashWindowEx` 在本机**闪成功但返回 FALSE**（errno 0）→ 不再把返回值当失败判据；`returned`/`warning` 仅作诊断，`ok` 以「调用到达有效窗口且未抛异常」为准；同时成功时清空 `lastError`、并把 hwnd 记进 `target` 以便 `clear` 精确 STOP |
| 0.2.4 诊断修正 | ✅ 真机 0.2.3 收尾验证暴露：`/status.windows` 只走 Electron，导致 `windows=[]` + 误导性 `windowsError`（明明 `target` 已经选中窗口）。改为 Electron 不可用时回退 native `EnumWindows` 快照，并新增 `windowsSource: 'electron' \| 'native'`；`windowsError` 只在真的空列表时出现 |
| 0.2.5 页面半自述 | ✅ 真机「待我确认」不触发事件且宿主看不到页面半内部状态 → 页面半把 `pickSource()` 的 4 个候选、`ctxFlags`、首个会话摘要、每次 `flush()` 的条目数与 key 用 `page-report` 发回；宿主只存 `/status.page` 与 `pageLog`（≤10），不参与表现层。离线 266/266；真机待安装后复核 |
| `package.json` 修复 | ✅ 原文件（含 HEAD）带 UTF-8 BOM 且 `description` 字符串未闭合（`…銆?,` 后直接换行），Node 22 ESM 加载直接 `Invalid package config` / `Bad control character`，三套 ESM 自检根本起不来；已去 BOM 并把 description 重写为合法中文（原样是双编码乱码）。两处 `node --check` 不覆盖此问题 |

## 结论性事实（不要重复验证）

- **插件页面半只能读声明过 inject 的服务**：`ctx.<service>` 未列进 `exports.inject` 时读取会抛 `cannot get property "X" without inject`，`apply()` 静默死掉（外层 catch 只 `console.warn`，用户侧表现为「完全没反应」）。改任何 `ctx.*` 读取前先看 `exports.inject`。
- **`uiSession.sessionStatus` 是唯一有效的待确认来源**（`Map<sessionId,{running,pendingInteraction,completionUnread}>`）；`sessions.list.byId` 的会话摘要里没有 `pendingInteraction` 字段（0.2.7 真机上报）。
- SEP 会把自编 exe 判 `Heur.AdvML.B` 并隔离；本机不要落地 exe。
- 跨进程 `FlashWindowEx` 在本机非沙箱环境下**正常**（探针实测 `ok=true`，主人看到闪烁）；沙箱内的 87 是假象。
- **DSH 桌面版宿主是 `ELECTRON_RUN_AS_NODE`**：`require('electron')` 必然 `Cannot find module 'electron'`，插件宿主拿不到 Electron 内置模块（源码证据：`dsh-pet\src\host\open-target.test.ts:71`、`dsh-pet\src\host\helper\child.ts:59-67`）。
- **koffi 可用**：`<DSH 安装目录>\resources\app.asar.unpacked\dsh\node_modules\koffi`（v3.1.1，Node-API）。`MessageBeep(0x40)` 返回 `true`；`EnumWindows` 能枚举到 DSH 主窗口（`class=Chrome_WidgetWin_1`，标题含 `DeepSeek Harness`）。
- **koffi 的 `str16` 能直接传 UTF-16 路径**（0.4.0 普通 node 实测）：`playSoundW.func('bool __stdcall PlaySoundW(str16,intptr_t,uint32)')` 调用成功；`koffi.alloc('char16_t')` 返回 BigInt 指针、不能 `buf[0]=…`（报 `Cannot create property '0' on bigint`），手工写缓冲区那条路不通。`PlaySoundW` 的 BOOL 同样不可信（传 `null` 也回 `true`），沿用 D6。
- **认窗口只认进程身份，不认 class**（0.3.2 真机实证）：2026-11-26 01:18 宿主进程（pid 5124）自己的 DSH 主窗口 `hwnd=132798` 当时 `IsWindowVisible=False`（收进托盘），旧代码「`pid===process.pid` 且可见」这一级落空后，被 `Chrome_WidgetWin_1` 兜底抓成「任务 - 效能平台 - Google Chrome」`hwnd=67630`（area 9243），用户侧表现就是「没有闪动」。所以现在的顺序是：本进程窗口（可见优先，都不可见也取面积最大）→ 标题含 `deepseek harness`（可见优先、面积最大）→ `no-window`；**class 兜底已删除**。目标隐藏时 `ok` 仍为 `true`（闪窗调用没抛），另用 `flashSkipped:'target-hidden'` 告知调用方。
- `ELECTRON_RUN_AS_NODE` 环境变量会被 node 子进程继承，**不能用它单独判断"是不是 Electron"**（要看 `process.versions.electron`）。
- **宿主→卡片的数据不能走 stdin**：Windows 上 Electron 主进程收不到 piped stdin（`dsh-pet/lib/index.js:3463` 作者注释的实测结论，它因此改用 stdout 带回调地址 + HTTP POST 回传）。子→宿主的 **stdout 可用**（dsh-pet 的 bridge 协议就靠 `child.stdout` 收行）。本包 payload 走 argv `--payload-b64`（D9）。
- **`FlashWindowEx` 的 bool 返回值在本机不可信**：0.2.2 真机实测 `returned=false, errno=0`，而任务栏确实在闪（主人肉眼确认）。判成功要用「拿到有效 hwnd + 调用没抛异常」，返回值只留作 `returned`/`warning` 诊断字段。沙箱里返回 87 也是假象，两者都不能当判据。
- 宿主插件可用 `ctx.webServer.register({ kind:'prefix', path, handler })` 挂同源路由（`dsh-pet` 实证）。
- 本包自带 `dsh.bundle.patch`（insert 行）。profile 侧只能走**一条**挂载通道：要么 `dsh.profile.bundles` 列名，要么 profile patch 追加手工块，两条一起写会双挂、整棵插件树报「duplicate prefix route」。`install.ps1` 走后者并已内置互斥检查。
- 本机只有 Windows PowerShell 5.1；profile 的 `cordis.patch.yml` 是纯 LF、UTF-8 无 BOM（改它必须 `[IO.File]` + `UTF8Encoding($false)`，且 `Get-Content` 读它出乱码）。
- **页面半颜色只用 `--dsw-alias-*` 令牌，禁止 `--dsh-*` 与单主题硬回退**（0.5.1 实证）：DSH 的设计令牌声明在 `:root`（浅色）与 `body[data-ds-dark-theme]`（深色）上且全局继承，任何元素里的 `var()` 都能解析，主题切换纯 CSS 跟随，不需要 `ctx.theme.getTheme()` 也不需要 JS 监听；`--dsh-*` 这组变量在 DSH 里**根本不存在**（app.asar 全量扫描 0 命中），写了只会落到回退值，而 `#1f2328`/`#6b7280`/`#ffffff` 这类回退在深色主题下就是「看不清」。
- **页面半不是 ESM**：`dsh.client` 指向的文件按经典脚本执行、自注册 `window.__ModuleLoader__.load({ id, factory })`，导出走 `module.exports.{name,inject,apply}`。写成 `export` 会让整个 web boot 失败（2026-11-19 事故，`crash-2026-11-19T06-26-27-512Z-web-boot.log` 第 19–22 行）。宿主半 `lib/index.js` 仍是常规 ESM。

## 证据索引（`docs/evidence/`）

| 文件 | 内容 |
|---|---|
| `presenter-sim.log` | 假 electron + 假 koffi，124 项：窗口选择、flashFrame、WebAudio 真返回值、native 闪窗/响铃、koffi 路径顺序、koffi 加载失败、`no-window`、MessageBeep 回退码、`runtimeStatus` 如实、`foregroundWindow`/`windowBounds`/`focusWindow`；0.3.2 新增「无 class 兜底」「隐藏的自有窗口仍选中 + `flashSkipped`」「可见优先于更大的隐藏窗口」「隐藏的标题匹配窗口」四组；**0.7.0 新增 31 项**：koffi stub 补齐 `IsIconic`/`GetWindowPlacement`/`ShowWindow`/`BringWindowToTop`/`AttachThreadInput`/`SwitchToThisWindow`/`GetSystemMetrics` 与独立 kernel32 分派，断言「最小化走 `rcNormalPosition`（`length===44`）」「`rcNormalPosition` 也不可用时用缓存」「哨兵矩形与完全离屏分别判 `rect-too-small`/`rect-offscreen`」「focus 四级链各自的 `via`」「attach 抛异常仍然解挂」「全失败 `via:'none'`」 |
| `router-sim.log` | 真实 `node:http` + 假 cordis ctx，144 项：`/status.native`、`/status.runtime`、`/status.card`、`backend`、attention/clear、`page-report` 不闪不响且落 `page`/`pageLog`（环形 10 条）、404/405、413、卸载注销、apply 不抛；0.4.0 新增 51 项覆盖五路由 happy path/非法 body/405/404/上传 413、`resetScenarios`、三开关关闭后的响应字段、`/status.config.effective` 来源；**0.7.0 新增 11 项**：`theme` 白名单（`dark/light/system` 透传、`purple`/`DARK` 退 `system`）、`card.anchorSource` 四档透传（`rect`/`normal-position`/`cached`/`none`，含「presenter 没给 source 时按 none」）。**跑测试用临时 APPDATA，不碰真实用户目录** |
| `config-sim.log` | 配置与提示音 61 项（临时目录 + 可注入 fs）：默认 schema、partial 合并、8 类非法、`ttlMs` 夹紧、坏 JSON/根非对象备份、原子写（tmp→rename）、WAV 校验四类、自定义音 add/list/remove 与 `resetScenarios`、场景映射、探测链首候选不可写落次选且 `probe` 如实 |
| `router-real-node.log` | 真实 presenter、纯 node 43 项：`electron.available=false`、`native.available` 如实、`card.available` 如实、`flash`/`reason`/`sound`/`card` 自洽；新鲜宿主收 `page-report` 后 `lastEvent` 仍 `null`；**只断言"如实"，不断言"一定闪得成"** |
| `client-loader-sim.log` | 页面半 ABI + 通知兜底 50 项：假 `__ModuleLoader__` 跑真 `client.js`；`ok:false` 弹一条、`ok:true` 不弹、`denied` 静默且只 warn 一次、`default` 只申请一次、fetch 抛错也弹、`clear` 不弹；页面自述含 `apply`/`installed`/`flush` 三种 stage、4 候选、`ctxFlags`、样本与 key |
| `client-sim.log` | 观察层 38 项：相对路径、JSON body、去重、去抖、只读不碰 DOM；诊断上报不改变事件流（按 `event` 过滤后断言）；**0.7.0 新增 9 项 `detectTheme`**（属性名 `data-ds-dark-theme`、无 document/无 body/读异常 → `system`、带属性 → `dark`、不带 → `light`、`getAttribute` 兜底、attention payload 里的 `theme` 必在白名单内） |
| `settings-sim.log` | 设置页（页面半纯逻辑）132 项：经典脚本加载 + 工厂 ABI、`__test` 纯函数（`buildPatch`/`clampTtlInput`/`soundOptions`/`uploadErrorMessage`/`formatBytes`）、`exports.inject`、`apply()` 四种 ctx、`settings.section` 注册元数据与 generator、**0.5.1 新增 38 项配色断言**（无 `var(--dsh-`、每个 `var()` 都是 `--dsw-`、`UI_COLORS` 11 项逐项相等、无回退、无 hex 字面量、`select.colorScheme`、开关两态、滑块两态）、**0.6.0 新增 36 项分组断言**（八种开关组合下 `groupPlan().showDetails` 必须与该组开关一致、关掉即不渲染细节；`toggleEnabled`/`toggleCardSuppress` 的单字段 patch；`groupPlan` 容错且不改入参；去掉注释的源码上断言渲染半真按 `group.showDetails` 分叉为 `GROUP_DETAILS[...]` 或 `groupClosed`，且 0.5.1 的扁平四分区已删）。**它不渲染 React，界面观感没有任何自动化覆盖。** |
| `card-sim.log` | 卡片启动器 74 项（假 spawn，不起 GUI）：路径顺序、**argv `--payload-b64` 且 stdin 一个字都不写**、spawn 选项与 `ELECTRON_RUN_AS_NODE` 剔除、`ready`/`coldMs`、单实例先 kill、no-electron 降级、dispose、前台抑制、TTL/几何多屏（0.3.2 尺寸改 380×120 后预期值同步为 1524/904、3444/904、-396/904）、click/close、stderr 尾 4 KB、退出清理、spawn 失败、输入钳制；**0.7.0 新增 10 项**：`theme` 七种输入的白名单（缺省 → `system`）、`theme` 与 `anchorSource` 同时进 payload 与 `lastCard`。**它不加载 `main.cjs` / `renderer.js` / CSS，卡片视觉没有任何自动化覆盖。** |
| `npm-pack.log` | `npm pack --dry-run` 清单：0.3.0 共 13 个文件、29.6 kB（`lib/*` 4 + `assets/card/*` 7 + `package.json` + `cordis.patch.yml`），确认 `assets` 进包 |

## 历史（exe 阶段，已作废，仅留结论）

- 11-06 阶段 1：exe 编译通过、单实例、监听 <本地端口>、ping/ping、事件 204、客户端模拟 18/18。
- 11-12 真机：闪窗 `err=87`、托盘 `visible=true` 但不可见、三个数据目录全 `UnauthorizedAccessException`。
- 11-19 探针实测：非沙箱闪窗成功，SEP 判毒截图确认，逐切插件方案。

## 时间线（插件阶段）

- 2026-11-19 12:49 三个 lib 文件 `node --check` 全过；`npm pack --dry-run` 产物 5 个文件（10.4 kB）。
- 2026-11-19 12:57 四个自检脚本全绿（37 / 54 / 18 / 20）。
- 2026-11-19 13:03 `install.ps1` 在 `.tmp/fp-1` 装→卸 roundtrip：`cordis.patch.yml` 12303 → 12303，`-eq` True。
- 2026-11-19 14:26 真机装 0.2.0 后 web boot 失败（`Unexpected token 'export'`），主人 `-Uninstall` + profile 字节级还原。
- 2026-11-19 14:5x 0.2.1：`lib/client.js` 改为 `__ModuleLoader__` 工厂；五套离线自检 157/157；未安装。
- 2026-11-19 15:0x 版本升 0.2.1 后 `router-sim` 的 `status.version` 断言改为读 `package.json`。
- 2026-11-19 15:2x **真机 0.2.1 结果**（本机实测）：重启后 `GET /status` 200、`version=0.2.1`，但 `electron.available=false`（`Cannot find module 'electron'`）、`windows=[]`、`POST /event` → `{ok:false,flash:false,sound:'silent',soundOk:false,reason:'electron unavailable: …'}`。根因 = 宿主 `ELECTRON_RUN_AS_NODE`。
- 2026-11-19 15:4x **0.2.2 改完**：`presenter.js` 加 native 后端（koffi→user32），`index.js` 报 `native`/`runtime`，`client.js` 加系统通知兜底；三个 lib `node --check` exit=0；`client.js` 顶层 import/export 命中 **0**；五套自检 229/229 全绿并落盘；`npm pack --dry-run` → `dsh-notice-helper-0.2.2.tgz`（5 文件、16.7 kB）。**未 commit、未改安装目录、未重启 DSH。**
- 2026-11-19 17:2x **0.2.5 改完**：`client.js` 加 `page-report` 自述（5 种 stage、4 候选探测、`ctxFlags`、首个摘要样本、flush items/keys，全程 try/catch + keepalive 不 await）；`index.js` 增加 `page`/`pageLog`（环形 10）；五套自检 **266/266**（73/76/40/49/28）；顶层 import/export 0 命中；`node --check` 三个 lib exit=0。**未安装、未重启 DSH。**
- 2026-11-19 17:2x **既有损坏修复**：`packages/dsh-notice-helper/package.json` 原本（含 HEAD）带 BOM 且 `description` 字符串未闭合，Node 22 ESM 报 `Invalid package config`，三套 ESM 自检无法启动；去 BOM + 重写 description 为合法中文后恢复。教训：自检全绿前先单独 `JSON.parse` 包清单。
- 2026-11-25 21:5x **0.2.6（根因修复）**：`exports.inject` 加 `uiSession`；`client-loader-sim` 断言同步改为 `["sessions","uiSession"]`；顺带去掉三份文件的 BOM（`package.json`/`lib/index.js`/`lib/client.js`，`set-content` 会重新加 BOM，必须 `[IO.File]::WriteAllText` + `UTF8Encoding($false)`）。commit `b86d2a5`。
- 2026-11-25 21:5x **0.2.7（取证增强）**：页面半上报 `stores`（两个 store 的真实形状：Map 的 size/头两个条目/字段名、摘要字段名）；安装后 60 秒内每秒采样一次 `tick`。commit `99f0b3b`；五套自检 266/266。
- 2026-11-25 21:5x **真机验收通过**：`/status` 报 `version=0.2.7`、`page.stage=installed`、`source=uiSession.sessionStatus`；真实 `ask_user_question` 弹窗 → 主人「闪了，也响了」；回答后 `lastEvent=clear`、`lastFlash.action=stop`。
- 2026-11-25 22:5x **0.2.8（诊断瘦身）**：删 `tick` 与 `stores`（连 `shapeOf`/`previewOf`/`storesOf` 一起，-80 行）；`report()` 分级（flush 轻量、首次真通知那次重量级）；自检同步改断言 → **268/268**（73/76/40/50/29）。
- 2026-11-25 23:3x **0.3.0（阶段 2 卡片）**：新增 `lib/card.js` + `assets/card/{main,preload,renderer}.js|cjs` + `card.css`/`index.html`/`geometry.cjs`/`constants.cjs`；`presenter.js` 加 `foregroundWindow`/`windowBounds`/`focusWindow`；`index.js` 接线 attention→card、`/status.card`、clear/dispose kill、前台抑制。六套自检 **345/345**（78/82/43/50/29/63）；`node --check` 六文件 exit=0；`client.js` 顶层 import/export 0 命中；所有新文件无 BOM。**沙箱未启动 Electron GUI，视觉待真机。**
- 2026-11-25 23:5x **0.3.1（payload 通道修正，真机复核发现）**：D8 原实现把 payload 写进卡片进程 **stdin**，但 Windows 上 Electron 主进程收不到 piped stdin（`dsh-pet/lib/index.js:3463` 注释实测结论；它因此改用 HTTP 回调），真实表现会是「卡片 5 秒后 `error:no-payload` 静默退出」。改为 `spawn(electron.exe, [mainPath, '--payload-b64', base64url(JSON)])`，`main.cjs` 加 `readPayloadArgv()` 并把 stdin 读法降为兜底；`card-sim` 增加 3 条 argv 断言、去掉 stdin 断言 → **64/64**，六套合计 **346/346**。见 `DECISIONS.md` D9。仍未安装/未重启，视觉未验证。

- 2026-11-26 01:4x **0.3.2（窗口识别修正 + 卡片视觉重做）**：① `presenter.js` 重写 `pickNativeWindow()`（`pickVisibleFirst` 助手：可见优先、否则整体取面积最大；删掉 `Chrome_WidgetWin_1` 兜底并留注释），`target` 增 `visible`，`nativeFlash` 在目标隐藏时回 `flashSkipped:'target-hidden'`，`index.js` 的 attention 响应透传（`clear` 不带）；② 卡片改 380×120（`constants.cjs`），`index.html` 重写为「强调条 + 四套内联 SVG + 标题/正文/元信息 + TTL 条」，`card.css` 全量重写（CSS 变量深浅色、14px 圆角、双层阴影、渐变强调条、TTL `scaleX` 动画、入场 180ms/退场 120ms、`prefers-reduced-motion` 降级），`renderer.js` 读 `kind/title/body/count/total/ttlMs` 并写 `--ttl-ms`（`total` 缺省回退 `count`），`main.cjs` 在 destroy 前加 `.is-leaving` 并传 `ttlMs`。六套自检 **361/361**（93/82/43/50/29/64，presenter +15 项）、九个 `.js/.cjs` `node --check` exit=0、改动文件全部无 BOM。**未安装、未重启 DSH、未 commit；沙箱起不了 GUI，卡片观感未验证。**

- 2026-11-26 02:0x **0.4.0（配置 + 分场景提示音 + 本地上传，宿主侧）**：新增 `lib/config.js` 与 `lib/sounds.js`，`presenter.js` 加 `playSound()`（懒加载 winmm，`str16` 实测可用；`koffi.alloc('char16_t')` 返回 BigInt 不可按下标写 —— 该写法已排除），`index.js` 扩到五路由并把 attention 改成按配置生效；`docs/evidence/config-sim.mjs` 新增 61 项，`router-sim` 82→133 项，`router-real-node` 的 `sound mode` 断言补 `'file'`。八套 **473/473** 全绿、`node --check` 全过、改动文件无 BOM。真实 `%APPDATA%` 用临时脚本在普通 node 实测写入成功（探针记录已贴进交付说明），测后删除测试配置。**未安装、未重启 DSH、未 commit；无声音设备，音频只验证了调用发生。**

- 2026-11-26 02:2x **0.5.0（页面半设置页）**：`lib/client.js` 新增设置页（六个分区 + 纯函数 + `exports.__test`），`exports.inject` 加 `slots`，`apply` 里 try/catch 注册；新增 `docs/evidence/settings-sim.mjs` 58 项（含「第二次加载 + react 桩」验证注册元数据、generator、只 require `react`）。八套 **531/531**（loader 的 inject 断言按新契约改一行，未删断言）；`node --check` exit=0；`client.js` 顶层 import/export 0 命中；`client.js` 与 `settings-sim.mjs` 无 BOM。**未安装、未重启 DSH、未 commit；沙箱渲染不了页面，视觉未验证。**

- 2026-11-26 09:5x **0.5.1（设置页跟随 DSH 主题）**：主人报「深色主题下设置页文字看不清」。取证：`client.js` 的颜色是 `var(--dsh-*, #1f2328)` 这类**不存在的变量 + 浅色回退**；在 `<DSH 安装目录>\resources\app.asar` 里逐个核对主题包 `design-platform.css`，令牌是 `--dsw-alias-label-primary/secondary/tertiary`、`--dsw-alias-bg-layer-1/2`、`--dsw-alias-border-l2`、`--dsw-alias-state-business/error/success-primary`、`--dsw-alias-interactive-bg-active`、`--dsw-static-neutral-00`，声明在 `:root` 与 `body[data-ds-dark-theme]` 上、全局继承。改法：`UI_COLORS` 重写成 11 项语义→令牌映射（无回退），`card` 用 bg-layer-1、输入/下拉用 bg-layer-2（卡片上再抬一层，浅色两者同为白靠边框区分）、`switchStyle()` 关态改 `interactive-bg-active`、`knobStyle()` 改 `static-neutral-00`、`select` 加 `colorScheme:'inherit'`；`exports.__test` 增出 `UI_COLORS`/`UI`/`switchStyle`/`knobStyle` 供自检直接断言；`settings-sim` 加 38 项配色断言（58→96），八套 **569/569**；`node --check` 三个改动文件 exit=0；另把两处历史遗留 BOM（`docs/evidence/flash-probe.log`、`.tmp/native-probe-3.mjs`）去掉，全树无 BOM。**未安装、未重启 DSH；深色/浅色实际观感仍未验证（沙箱渲染不了 DSH 页面）。**

- 2026-11-26 10:1x **0.6.0（设置页按三类通知分组）**：`lib/client.js` 把「通知方式」重排成 `flash/sound/card` 三组（组标题 + 自绘总开关 + 细节区），显隐判定抽成纯函数 `groupPlan()`（`showDetails === enabled[key] === true`，缺字段按关），关掉时细节整块不挂载、只留一行「已关闭：…」；闪任务栏细节只剩新文案 `DSH 窗口在任务栏时就闪图标；被收进托盘时闪不到，只记一笔`；提示音细节 = 三行场景下拉 + 试听 + 「我的音频」列表与上传（逻辑照搬）；桌面卡片细节 = 停留时长滑杆 + 新开关「DSH 在前台就不弹卡片」（`card.suppressWhenFocused`，缺字段按开，第一次点击变关，`toggleCardSuppress()`）；`settings-sim` 96→**132**（+36 项分组断言），八套 **605/605** 全绿、`node --check` 三个改动 .js exit=0、改动文件无 BOM、`package.json` 与 `FALLBACK_VERSION` 均 0.6.0。**未安装、未重启 DSH；沙箱渲染不了页面，分组后的观感未验证。**

- 2026-11-26 10:5x **0.7.0（最小化锚点 + 前台降级链 + 卡片主题）**：真机报三件事，根因各自定位到行：① `windowBounds` 用 `GetWindowRect`，最小化时得哨兵（文档 `-32000`，本机 150% DPI 实测 `-21333,-21333` / `158x26`），卡片进程 `getDisplayMatching` 于是落到主屏；② `focusWindow` 只调 `SetForegroundWindow`，前台锁下必 false（`/status.card.lastError` 原文 `focusWindow: SetForegroundWindow returned false (foreground lock)`）；③ 卡片 CSS 跟的是 `prefers-color-scheme`（Windows 深浅色），不是 DSH 主题。改法见 DECISIONS D14 与 ARCHITECTURE「锚点矩形」「拉前台」「卡片视觉」。普通 pwsh 进程实测：造一个 cmd 窗口 → 最小化 → `windowBounds` 回 `source:'normal-position'`（`992x517`，正是还原后的位置）→ `focusWindow` 回 `via:'restore+setforeground'`，随后 `IsIconic=false`、`source` 回到 `'rect'`；任务栏 48px 高窗口被判 `rect-too-small(1920x48)`。八套 **666/666**（presenter 124 / router 144 / real-node 43 / loader 50 / client 38 / card 74 / config 61 / settings 132）、`node --check` 十个改动文件 exit=0、改动文件无 BOM（含重排后的大文件）、`package.json` 与 `FALLBACK_VERSION` 均 0.7.0。**未安装、未重启 DSH；沙箱 GUI 起不来（`app.whenReady()` 永不触发），卡片视觉与真机三件事都待真机验收。**

## 0.14.0（2026-12-07）——点卡还原托盘/隐藏窗 + 点会话卡定位到对应会话

> **一句话**：两件事——①修复点卡片后 DSH 不还原：`focus()` 五步链此前只处理最小化（SW_RESTORE 对托盘隐藏窗无效），补 Step 1.5「隐藏即 SW_SHOW」并把 show 并进 via 词汇；②新增点会话卡定位：卡片点击链把当前卡 sessionId 记进 `lastClick`，页面桥轮询到后调 `uiWorkspace.openSession(sessionId)`。仅动 `lib/` 四文件 + package.json 版本号；离线八套 **1211/1211**（presenter 137 + router 255 + real-node 43 + loader 50 + client 92 + card 293 + config 100 + settings 241，较 0.13.1 基线净增 22），逐套 exit=0；`node --check` 过、无 BOM、敏感串 0 命中、git diff 无越界 hunk。未 commit（待复核）。

| 项 | 状态 |
|---|---|
| 修复 1 点卡不还原托盘窗 | ✅ `presenter.js`：新增 `SW_SHOW=5` 常量；`focus()` Step 1（restore）后新增 Step 1.5——`IsWindowVisible(hwnd)===false` 时 `ShowWindow(hwnd, SW_SHOW)` 并 `steps.push('show')`（异常记 `show-threw(...)` 不中断后续步骤）；`withShow(via)` 把 show 状态并进三个 succeeded 的 via（`show+setforeground` / `show+restore+setforeground` / `show+attach-input+setforeground` 等）；show 抛异常时不加 `show+` 前缀（窗口未实际显示不虚报）。五步其余逻辑与 D6 判据（GetForegroundWindow 验证）未动。presenter-sim +5：隐藏非 iconic 窗→`show+setforeground` 且 `ShowWindow(hwnd,5)` 调用与 steps 断言；ShowWindow 抛异常→ok 仍 true、via 无 show+ 前缀、steps 含 show-threw |
| 修复 2 点会话卡定位会话 | ✅ 三段：`card.js` 新增 `normalizeSessionId()`（非空 string、trim 判空、>120 截断），`show()`/`update()` 从入参 payload 顶层取 sessionId 存模块态，lastClick 全部赋值点（cold click/close + warm click/close 共 8 处，含 promise 回填）带 `sessionId` 字段（无则 null）；`index.js` handleAttention 的 cardFields 与 handleCompletion 的 card.show 入参补 `sessionId`（interactive 白名单不动，不从 outbound 扩散）；`client.js` 新增 `installClickBridge`（照 installAnswerBridge：1s 轮询 /status、按 `lastClick.at` 独立去重，新 at → `ctx.get('uiWorkspace')?.openSession(sessionId)`，无 uiWorkspace/openSession 非函数/抛异常→`lastClickError` 记录 + console.warn 一次 + report stage `card-click`，成功清 lastClickError），apply 挂载 try/catch（stage `click-bridge-error`）+ disposer 链清理；__test 导出 isClickPayload/openSessionForClick/getLastClickError。openSession 失败静默（不重试同一 at，新 at 再试） |
| 测试增量 | ✅ presenter-sim 132→137、card-sim 287→293（lastClick.sessionId 三路断言 + normalizeSessionId 纯函数）、client-sim 81→92（桥调用/去重/失败静默/恢复/isClickPayload/openSessionForClick 六分支）。client-sim 既有夹具缺口顺带修：hostile 探针 apply 未 dispose 的轮询链泄漏（0.14.0 双桥后暴露），case 3 补 disposer 调用 |
| 边界遵守 | ✅ assets/card/ 未动（stdout 点击协议不变）；sounds.js/prewarm.js 未动；信任围栏/路由未动；未 commit；junction 与 DSH 安装目录未动；无残留进程 |

## 0.14.0 诊断增强轮（2026-12-08，follow-up，未 commit）——click 三症状取证增强 + no-target-hwnd 防御 + graceful click-close

> **一句话**：真机三症状（focus bad-hwnd / anchorSource none / page.latest null）读码无法再收敛，本轮按任务书做四件事让下一次真机数据能定案：①诊断字段——lastCard.showSnapshot（发卡时快照：payloadHwnd 原值+类型、presenter target{hwnd,title,at}、resolveAnchor 每级 anchorTrace[]）、lastClick.hwnd 顶层回显（cold/warm/click/close 全路径）、cardEcho.hwnd（点击将实际使用的 post-normalize hwnd）、/status.pageLog 增 'click-bridge' 安装结果事件（installed/first-poll/install-failed）；②防御——outbound.hwnd 无效时 click 直接记 `no-target-hwnd`（含原值回显），不把坏参数喂 focusWindow；③graceful——冷卡 click 后先对卡片窗口 post WM_CLOSE（presenter.closeWindowGracefully→PostMessageW 0x0010），200ms 内卡自退则取消 kill，否则照旧 kill（行为不劣于 0.13.x）；**顺带发现并修复真根因之一：冷路径从不发 placed 行，卡 hwnd 无从得知**——main.cjs reveal() 补 writePlaced（含 hwnd token），warm 已有；④client-sim 桥装载四断言。三套 sim **654/654**（card 293→303、router 255、client 92→96）全绿 exit=0；`node --check` 六文件过。**真机数据回来前不下根因结论。**

| 项 | 状态 |
|---|---|
| 1a lastCard.showSnapshot | ✅ `card.js` 新增 `normalizeShowSnapshot(payload,hints)`（export，纯函数）→ lastCard 三路写入（cold show :1041、warm :965、update :1110）：`payloadHwnd`（normalize 前原值，string/负数/object 都保留）、`payloadHwndType`、`target:{hwnd,title,at}\|null`（index.js handleAttention/handleCompletion 传 hints.target=presenter.getState().target 快照）、`anchorTrace[]`（resolveAnchor 每级 {stage:'native-hwnd'\|'page-view',source,error}，index.js:628-660 双级都 push，不再只报最终 'none'） |
| 1b lastClick hwnd 回显 | ✅ `card.js` `runCardClick` 四个赋值点全部带顶层 `hwnd: rawHwnd`（含 no-target-hwnd 分支与 promise 回填两分支）；cold(:554)/warm(:653) 调用点传 `payload.hwnd ?? null` 原值 |
| 2 no-target-hwnd 防御 | ✅ `runCardClick` 入口 `normalizeHwnd(rawHwnd)===null` → lastClick={focus:{ok:false,error:'no-target-hwnd',hwnd:原值},hwnd:原值,sessionId}，**不调 onClick**；card-sim 断言：无 hwnd 卡 click → error==='no-target-hwnd' 且 onClick 零调用、卡照常关闭（closedReason='click'） |
| 3 graceful click-close | ✅ `card.js` `GRACEFUL_CLOSE_MS=200` + `closeGracefully(record,finish)`（onCloseGraceful 注入返回 {sent}→setTimeout(gracefulCloseMs) 兜底 kill，卡 exit 事件清 timer）+ `close('click')` 分流（其他 reason 照旧立即 kill）；`presenter.js` `closeWindowGracefully(hwnd)`（PostMessageW(hwnd,0x0010,0)，四分支错误显式）；`index.js` makeCard 注入 onCloseGraceful→presenter；**卡进程配合**：main.cjs `writePlaced` 带 hwnd token（getNativeWindowHandle 8 字节 LE，无效→'null'），WM_CLOSE→窗口默认 close→`window-all-closed`→app.quit()（main.cjs:1278 既有链，无需再改卡进程）；card-sim 断言：placed 行 hwnd→click→onCloseGraceful 收 {hwnd,pid}、kill 延迟、卡自退取消 kill、gracefulClose:true；拒绝路径（sent:false）→立即 kill |
| 3-根因（额外发现） | ✅ **冷路径（argv 启动→reveal）从不发 placed 行**（writePlaced 原只在 showWarm），host 永远学不到冷卡 hwnd，graceful 必空转——main.cjs reveal() 在 ready 行后补 `writePlaced(placementFor(normalizeRect(payload?.anchorRect)))`（try/catch）；card-sim §22 断言冷 reveal 必发 placed 行、§16-管道段断言 warm placed 行 hwnd token===6360742 |
| 4 click 桥装载诊断 | ✅ `client.js` installClickBridge：loop 启动即 report 'click-bridge' {event:'installed',pollMs}（一次性标志 installedReported）；首个 tick 后 report {event:'first-poll',ok,status}（一次性标志 firstPollReported，不依赖 openSession 成败）；loop 抛错 report {event:'install-failed',error}；页面半无 console 断言，全走既有 report 通道；client-sim 断言 installed/first-poll 各恰一次、pollMs===1000、first-poll ok+status 200 |
| 5 view 兜底确认 | ✅ `index.js:651-659` `payload.view`→pageViewRect 第二级兜底路径完好（native-hwnd 失败后仍尝试 page-view，anchorTrace 记 'page-view' 或 'no-view-rect'） |
| 回归 | ✅ 三套 **654/654**（card-sim 293→303、router-sim 255 不变、client-sim 92→96），逐套 exit=0；`node --check` card.js/client.js/index.js/presenter.js/main.cjs 过；git diff 落点：lib/ 四文件 + assets/card/main.cjs（graceful 确需卡进程配合，仅主进程非渲染文件，CSP/textContent 未动）+ docs/evidence/*.mjs + docs/STATUS.md；版本保持 0.14.0 未 commit |
| 真机验收 | ⏳ 主人复验三症状时读：①`/status.card.lastClick.hwnd`（点击实际看到的 hwnd 原值）+ `lastCard.hwnd`（卡上报的窗口句柄）+ `lastCard.showSnapshot`（发卡时 target/payloadHwnd/anchorTrace 每级判定）——bad-hwnd 之谜由此定案；②anchorSource=none 时看 `showSnapshot.anchorTrace` 哪级失败（native-hwnd 还是 page-view）；③`pageLog` 应出现 'click-bridge' installed/first-poll 事件——若仍无，桥未启动即安装抛错（install-failed 会留痕）；④点冷卡应看到窗口立即自行消失（WM_CLOSE graceful），kill 只作 200ms 兜底 |

## 0.14.1 target 快照时序修复（2026-12-08，未 commit）——发卡 payload 携带闪窗后 hwnd + 点击当下兜底

> **一句话**：真机取证定案「点卡片无反应」根因＝handleAttention 的 target 在闪窗**之前**快照（presenter.flash→pickNativeWindow 成功后才写 state.target，重启后首次事件 payload hwnd=null，点击全被 no-target-hwnd 防御拦下）。本轮主修：初始快照仅供合并早退 → flash → 重读 target → resolveAnchor 重算与 card.show 全用刷新值；宿主兜底：payload hwnd 无效时点击链回读当下 presenter target 再聚焦（focus.via='fallback-current-target'）；顺带修掉第二个根因——card.show hints 漏传 target/anchorTrace 导致 showSnapshot.target 恒 null、anchorTrace 恒 []（真机空 trace 之谜定案）。完成路径 :1318/:1352 本就先 flash 后快照，无同类问题，hints 同步统一口径。card-sim 303→306、router-sim 255→263、client-sim 96 不变，三套全绿 exit=0；`node --check` 六文件过、无 BOM。未 commit，版本保持 0.14.0。

| 项 | 状态 |
|---|---|
| 主修：flash 后刷新 | ✅ `index.js` handleAttention：:990 初始快照 `let target` 只供合并窗口早退分支（早退不闪窗不发声，语义不变）；:1115 `await presenter.flash(true)` 之后重读 `target = presenter.getState().target`；:1155 `card.show(cardFields, { targetHwnd: target?.hwnd ?? null, foregroundHwnd, target, anchorTrace })`——hwnd/anchorRect/anchorSource/showSnapshot 全按刷新后 target 重算。flashDisabled 分支 target 保持旧值不报错；merged 早退的 warm update showSnapshot 走 normalizeShowSnapshot 冻结，不受后续刷新影响 |
| 兜底：点击当下 target | ✅ `makeCard` 新增 `onNoTargetHwnd` 注入（index.js:477-492）：card.js `runCardClick` 命中 `normalizeHwnd(rawHwnd)===null` 时先调 `onNoTargetHwnd({pid})` → 宿主回读当下 `presenter.getState().target?.hwnd` 再 focusWindow；成功 → lastClick.focus={ok:true,via:'fallback-current-target'}；失败照实记 ok:false+steps。lastClick 顶层 hwnd 仍回显 payload 原值（口径不变）；未注入 onNoTargetHwnd 时保留原 no-target-hwnd 死端分支（向后兼容） |
| 诊断口径 | ✅ ①card.show hints 统一携带 `target`+`anchorTrace` → normalizeShowSnapshot 的 showSnapshot.target/anchorTrace 不再恒 null/[]（真机 anchorTrace=[] 第二根因，修在 hints 传递层，card.js 消费逻辑不动）；②showSnapshot.target 记录实际传给 card.show 的 targetHwnd（快照=实发）；③anchorTrace 定案：空数组＝「target.hwnd 存在且 windowBounds 成功」的预期形态；page-view 兜底命中时 trace 必有 native-hwnd(source:null,error:'no-target') + page-view 两行，router-sim 断言锁定 |
| 完成路径核对 | ✅ handleCompletion（index.js :1316 flash → :1318 快照）顺序本就正确，无同类问题；hints 同步补 target+anchorTrace，与 attention 路径字段口径一致 |
| 回归 | ✅ card-sim **306/306**（303→306，+3：onNoTargetHwnd 兜底成功/失败/未注入死端三态）、router-sim **263/263**（255→263，+8：payload hwnd 70132 非 null、anchorTrace native-hwnd 行、合并早退不加闪不发声、merged 冻结 showSnapshot、null-hwnd 点击走兜底、兜底如实报败、onClick/onNoTargetHwnd 注入、主路径原值直连）、client-sim **96/96** 不变；bootstrap 60/60、bootstrap-wiring 45/45、client-loader 50/50、request-trust 67/67、trust-fence 41/41 全绿 exit=0；`node --check` lib/index.js、lib/card.js + card-sim/router-sim/presenter-stub/card-stub 过，六文件无 BOM；git 改动仅上述六文件 |
| presenter-sim 环境缺口（承袭非本轮引入） | ⚠️ 67/137：0.14.0 WIP 给 presenter.js:278 加了 PostMessageW 注册（graceful 关窗），presenter-sim 假 user32 分派表（:258 unexpected user32 signature）不认该签名 → 70 项 native 用例连锁失败；presenter.js 本轮零改动。待下轮给 stub 分派表补 PostMessageW 恢复（0.14.0 graceful 债） |
| 真机验收 | ⏳ 主人复验读数：①点卡片 → `/status.card.lastClick.focus` 应 `ok:true`；若发卡 payload hwnd 仍无效且兜底接管，`focus.via==='fallback-current-target'`；②`lastCard.showSnapshot.target.hwnd` 应为实际下发的 targetHwnd（非 null；若仍 null 且兜底未救回，再看 anchorTrace 定位）；③anchorSource=none 场景 `showSnapshot.anchorTrace` 应有 native-hwnd/page-view 分级行，不再是空数组 |

## 0.14.2 常驻卡 idle 回收修复（2026-12-09，未 commit）——显示中的 ttlMs=0 卡不再被 prewarm 闲置回收带走

> **一句话**：真机（12-09 上午）ttlMs=0 常驻卡 11:02:56 弹出后约 10 分钟被 prewarm idle 定时器 kill('idle') 带走（prewarm.js bumpIdle 挂点 spawn/connect/show/control 全都无条件到点回收），违反 0.13.1「ttlMs=0=永不自动隐藏」契约；且 resident 死后 card.js lastCard 不回写，/status 永远谎报 alive/visible=true。本轮修复：prewarm idle 回调加 visible 豁免（显示中→重排不回收），handleLine 新增 `hidden` 行处理（visible=false + 重排 idle 时钟）；card.js 经新 onResidentExit 回调回写 lastCard（alive:false, visible:false, reason:'resident-exit', residentExitReason）；顺带兑现 0.11.0 D3 悬置契约——main.cjs hideCard 补发 `hidden reason=<x>` 协议行（宿主 parseHiddenLine 等了三个版本，发射方从未存在，真机 lastCard 无 hidden 记录的根因）。时间线之谜钉死：**假说 (b)「bump-on-show 未生效」证伪**——修复前探针显示 show+10min 整点照杀（P1 FAIL, kills=1），运行构建死于 11:12:56；主人 11:07:02 目击只能是窗口被盖（无 topmost，设计问题仅记录不实现）或晚报。版本 0.14.0→0.14.2。

| 项 | 状态 |
|---|---|
| 主修：idle 豁免显示中的卡 | ✅ `prewarm.js` bumpIdle 的 timers.set 回调：`if (record.visible === true) { bumpIdle(record); return; }`（0.14.2 注释引真机案例）；handleLine shown 行 `record.visible = true`，新增 hidden 行分支 `record.visible = false; if (resident === record) bumpIdle(record)`（hidden 后倒计时重新起算）；record 初始化 `visible: false`。ttlMs=0 与 idleMs「standby 10 分钟退役」两个语义都保留，只加「显示中不回收」 |
| 账实一致：resident 死亡回写 | ✅ `createPrewarm` 新增 `onResidentExit` 选项，proc 'exit' 与 'error' 两处触发 `emitResidentExit`（{pid,pipe,seq,wasReady,visible,reason}）；card.js 注入回调 → `noteResidentExit(info)`：pid 匹配 lastCard 时回写 `alive:false, visible:false, reason:'resident-exit', residentExitReason:<'idle'\|...>`（pid 守卫防误标冷卡） |
| 协议缺口：hidden 行兑现 | ✅ `main.cjs` hideCard 收尾处补发 `hidden reason=${reason}`（ttl 也发；非 ttl 保持原 `closed:<reason>` 双行）。card.js `parseHiddenLine`（0.11.0 D3）与 warm hidden 分支由悬置变为真实信号源；cold 路径 quitCard 不发 hidden（进程即退出，closed 行足够） |
| 探针红/绿钉时间线 | ✅ `docs/evidence/idle-reclaim-probe.mjs`（假时钟 5 断言）：修复前 stash 对照跑 2/5——P1 show 越过 idleMs 照杀（kills=1, reason=idle）= 假说 (b) 证伪；修复后 5/5——P4 shown 卡 3×idleMs 不死、P5 hidden 后再过 idleMs 正常回收 |
| 回归 | ✅ card-sim **308/308**（306→+2：idle 定时器豁免显示中的卡、hidden 行清 visible 并重排倒计时；§18 原五断言按新契约改：烧定时器前补 `hidden reason=ttl`，语义=真实 ttl 隐藏）；router-sim 263/263、client-sim 96/96、config-sim 100/100、settings-sim 241/241、bootstrap 60/60、bootstrap-wiring 45/45、client-loader 50/50、request-trust 67/67、trust-fence-router 41/41、router-real-node 43/43 全绿 exit=0；`node --check` prewarm.js/card.js/main.cjs/card-sim/idle-reclaim-probe 过、无 BOM |
| 版本与边界 | ✅ package.json 0.14.0→0.14.2（改坏了中文 UTF-8 一次，从备份恢复重写，见 LESSONS 2026-12-09）；未 commit；assets 渲染层（index.html/renderer.js/card.css）零改动——main.cjs 是协议层非视觉层；topmost 不足问题仅记录 |
| presenter-sim 环境缺口（承袭） | ⚠️ 仍 67/137（PostMessageW stub 债，本轮未触碰 presenter.js） |
| 真机复验 | ⏳ 主人读数：①ttlMs=0 常驻卡显示超过 10 分钟应仍在（`/status.card.prewarm.alive=true` 且无 lastExitReason='idle'）；②卡被关后（click/clear/ttl）10 分钟无新事件 → prewarm 正常 idle 退役（lastExitReason='idle'，lastCard.reason='resident-exit'、residentExitReason='idle'、visible:false——不再谎报）；③渲染层 hidden 行可在卡日志看到 `hidden reason=ttl|clear|user` |

### 0.14.2 真机读数（2026-12-09 晚，白鹰复核）

- **②resident 自然死亡回写：✅ 通过**。18:43 发 question 测试卡（cold spawn pid 37360，非 resident，不适用本修），卡于 18:44 被真实点击关闭（lastCard.closedReason='click'、signal=SIGTERM、placed.hwnd=68304）；resident 38332（rssMb=77、warmShows=0、connectedAt 18:44:30）idle 到点（idleExitAt 1796813746751）后自然退出，/status 实测 `prewarm mode='off'、alive=false、lastExitReason='idle'`，且 lastCard 未被污染（noteResidentExit pid 守卫按设计只回写匹配 pid）——「resident 死后不回写」修复成立。
- **①ttlMs=0 显示>10min 复测：未完成**（18:43 测试卡未走 resident 路径，见上；需再发一张 warm 路径卡挂屏>10 分钟读数）。
- **验证事故备注**：验收期间「Toolhelp 查无 pid 但卡还在屏上」一度疑似账本 bug，取证定案为**观测工具盲区**——DSH 沙箱 shell（Low IL+Job）下 Toolhelp/NtQuery/Get-Process/tasklist 全被过滤（只回 38 进程、树根全隐身），OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)+exit_code 259 才是死活仲裁（err=87=已死）；OpenProcess 证实 37360/40640/39240 真死、当时 38332 真活，EnumWindows 可见其窗口。账本清白。教训已录白鹰档案 lessons.md §22。

## 已知待办（阶段 1 之后）

- ~~拆掉临时诊断~~ ✅ 0.2.8 已拆：`tick`（每秒采样）与 `stores`（整棵形状）整段删除；`page`/`pageLog` 保留。`report()` 改为「按需重量级」——`apply`/`no-source`/`installed`/`error` 带完整探测，`flush` 只带条目数与 key，**仅首次真的触发通知的那次 flush** 才带完整快照（`heavy:true`，该字段不落进报文）。
- **查清「flush 上报丢失」**：问题弹出/回答两次 flush 没进 `pageLog`，但 `clear` 确实发出 → 疑似浏览器缓存了旧 `client.js` 使多个实例并存（`dsh-app://app/plugins/??dsh-notice-helper/client.js` 若不带 `rev` 就可能命中旧缓存）。影响仅为诊断不全，事件本身幂等。
- ~~阶段 2 卡片~~ ✅ 代码与离线自检完成（`card-sim` 64 项）；视觉/悬停/点击回前台仍待主人真机确认。
- ~~页面半的配置界面~~ ✅ 0.5.0 已做（设置 → 通知助手），见 `ARCHITECTURE.md`「设置页（页面半）」与 D12。
- **0.6.0 待真机确认**：重启 DSH 后打开「设置 → 通知助手」，逐组关掉总开关看细节区是否**整块消失**（只留一行「已关闭：…」，不是置灰）；「DSH 在前台就不弹卡片」连点两次是否都即时保存并回滚正常；卡片停留时长拖动后 400ms 才发一次 `POST /config`；关掉「提示音」后场景下拉与上传区应一起消失；分组间距/标题层级在深色、浅色下是否都清楚。**这些沙箱只能验证到逻辑层。**
- **0.5.1 待真机确认**：重启 DSH 后分别在深色/浅色主题下打开「设置 → 通知助手」，看主文字/说明/诊断按钮是否都清楚、卡片底与页面底有没有糊成一片、原生下拉弹层是否深色底；若某处仍偏淡，只调 `UI_COLORS` 那 11 项语义 → 令牌的映射，**不要**再写 `--dsh-*` 或单主题回退。
- **0.5.0 待真机确认**：重启 DSH 后打开「设置 → 通知助手」看是否出现、`GET /dsh-notice-helper/config` 的 `configPath`/`probe` 是否与页面诊断区一致；动开关是否即时保存并可回滚；改选场景音是否自动试听；上传一个 WAV 后列表是否出现、删除后是否提示回退；**界面观感/深浅色主题/滑块手感这些沙箱无法验证**。
- 若 DSH 升级导致 koffi 路径变化：`/status.native.error` 会带每个候选的失败原文；临时救火可用 `DSH_KOFFI_PATH` 环境变量，长期改 `presenter.js` 里的 `KOFFI_RELATIVE` 常量（`app.asar.unpacked/dsh/node_modules/koffi/index.cjs`，全文只此一处）。
- 页面半通知权限：DSH 内是 Chromium，权限可能默认 `default`；首次 `ok:false` 时会申请一次，主人拒绝后只 `console.warn` 一次，不反复打扰。
