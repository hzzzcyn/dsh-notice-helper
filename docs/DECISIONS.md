# 决策记录

## D1 · 2026-11-19 · 废弃「独立 exe + 127.0.0.1:<本地端口>」方案

**背景**：阶段 1 用 C# WinForms 写了常驻助手 `DshAlert.exe`（闪窗 + 提示音 + 托盘），页面插件通过本地 HTTP 把事件推给它。11-12 起在主人机器上实测：任务栏不闪、托盘无图标、日志与配置写不进去。

**取证**：
- 真机 `/status`：三个数据目录（Roaming / LocalAppData / Temp）全部 `UnauthorizedAccessException`，而 `icacls` 显示 ACL 干净、owner 就是本人、进程是 Medium 完整性非沙箱。
- 托盘：程序自报 `tray.visible=true`、`iconNull=false`，主人在托盘与溢出面板里都看不到。
- 闪窗：`FlashWindowEx` 对 DSH 窗口返回 `FALSE, err=87`。
- 11-19 用独立探针（PowerShell 脚本，不开 exe）非沙箱实测：**同一台机器跨进程闪窗 `ok=true`，主人肉眼看到闪烁**。→ 之前的 87 是 DSH 沙箱 + 陈旧句柄造成的假象，不是 API 不可用。
- 同一时段 SEP（Symantec Endpoint Protection）弹出「检测结果」：`Heur.AdvML.B`，哈希 `345A88D5…1026C3`，39 424 B，正是诊断版 `DshAlert.exe`，并已隔离。

**结论**：exe 路线不是"改改就好"，而是「在这台机器上落不了地」——落地即被判毒、写盘与托盘被行为拦截。继续投入不划算。

## D2 · 2026-11-19 · 改为 DSH 插件内实现（主人拍板）

**方案**：闪窗与声音改成插件内的 host 半，用 Electron `BrowserWindow.flashFrame()` 与 WebAudio 完成；页面半继续只做「观察 + 推事件」。

**代价（已向主人明示）**：
- `profiles\desktop\package.json` 加 dependency、`cordis.patch.yml` 加 insert 块（都可回滚）；
- 代码跑在 DSH 宿主进程内，未捕获异常可能带崩 DSH（用 try/catch 全包压风险）；
- 装完需重启一次 DSH；
- DSH 升级后 insert 块可能要重跑。

**不碰**：`app.asar`、安装目录、注册表、系统服务、开机自启、`%APPDATA%`、托盘。

## D3 · 2026-11-19 · 同源路由替代独立端口

页面半不再 `fetch('http://127.0.0.1:<本地端口>/event', { mode:'no-cors' })`，改为 `fetch('/dsh-notice-helper/event')`，由 host 半用 `ctx.webServer.register({ kind:'prefix' })` 承接。

**理由**：同源、无 `no-cors` 盲发、有响应可判断成败、不开额外监听端口、不需要单实例互斥。

## D4 · 2026-11-19 · 降级链

`flashFrame` 不可用 → 浏览器标题闪烁；WebAudio 不可用 → `shell.beep()` → 静音；阶段 2 卡片不可用 → 浏览器 `Notification`。

**理由**：主人真正要的是「有待我确认时能注意到」，任何单一通道都可能被环境吃掉；降级链保证至少有一条路能看见。

> 0.2.2 修订见 D5：宿主半的实际降级链是 `electron → native(koffi/user32) → none`，页面半再加一层系统 `Notification`。

## D5 · 2026-11-19 · 宿主拿不到 Electron 时用 koffi 打 user32，而不是 spawn 一个 electron 子进程

**背景**：0.2.1 装进 desktop profile 后真机实测：路由 200、`electron.available=false`（`Cannot find module 'electron'`）、`windows=[]`、`POST /event` 回 `ok:false`。根因是 DSH 桌面版以 `ELECTRON_RUN_AS_NODE` 跑插件宿主，Electron 内置模块不注册。0.2.1 的降级链等于「没有降级」，功能整体失效。

**备选**：

| 方案 | 做法 | 否决/采纳理由 |
|---|---|---|
| A. spawn `electron.exe` 子进程 | 抄 dsh-pet：另起 Electron 进程，走 CDP/`BrowserWindow` 闪窗 | 否决。多一个进程要管生命周期、崩溃回收、杀软误杀面（本机 SEP 已判过 exe 毒）、版本漂移；为「闪一下任务栏」不值 |
| B. koffi → `user32.dll` | 用 DSH 自带 koffi（v3.1.1，Node-API）进程内调 `FlashWindowEx` + `MessageBeep` | **采纳**。零新进程、零依赖安装、零网络；同机实测 `MessageBeep` 返回 true，`EnumWindows` 能枚举到 DSH 主窗口，独立进程实测 `FlashWindowEx ok=true` |
| C. 只用页面半 `Notification` | 宿主全废，全靠浏览器通知 | 备选保底（已实现），但它要权限、会被系统「专注助手」吞、不像闪任务栏那样抓眼，不能当主通道 |

**代价（已明示）**：
- 依赖 DSH 安装目录里的 koffi 路径（`resources\app.asar.unpacked\dsh\node_modules\koffi`）——**DSH 升级/换安装位置可能变**；已做四级路径解析 + `DSH_KOFFI_PATH` 环境变量 + 本机兜底常量，`/status.native.error` 会带每个候选的失败原文，坏了能一眼看出坏在哪；
- koffi 不进 `package.json` 依赖（它是宿主自带能力），换台没有 koffi 的机器就自动退 `none`；
- Win32 调用是「尽力而为」：`FlashWindowEx` 的 bool 可信，`MessageBeep` 只能证明请求发出去了。

**红线不变**：不落地 exe、不开端口、不装依赖、不碰托盘、不显示/聚焦/移动窗口。

> D5 的「`FlashWindowEx` 的 bool 可信」这句**在真机被推翻**，见 D6。

## D6 · 2026-11-19 · 闪窗成功与否不看 `FlashWindowEx` 返回值

**背景**：0.2.2 真机（插件进程内）第一次实测：`POST /event {attention}` → `{"ok":false,"backend":"native","flash":false,"reason":"FlashWindowEx returned false (errno 0)"}`，但主人**同一时刻看到任务栏在闪、也听到了提示音**；随后 `clear` 后闪烁停止。即 API 返回 `FALSE`、errno 0，实际却执行成功（Windows 11 上并不罕见：窗口已在前台/已在闪烁时返回值不可靠）。

**结论**：`ok` 的判据改为「拿到有效 hwnd + 调用未抛异常」；原始返回值只作诊断（`returned` / `warning`）。同时两处配套修改：
- 无论返回值如何都把 hwnd 记进 `target`，让 `clear` 能用同一个 hwnd 发 `FLASHW_STOP`，而不是重新猜窗口；
- 成功动作清空 `lastError`（`electron.unavailable` 仍然在 `/status.electron` 里可见，但不该被当成"这次失败"）。

**代价**：真的失败（句柄失效、被策略拦）也会报 `ok:true`。用 `returned=false` + `warning` 兜住可观测性；`/status.lastFlash.warning` 带原文，人和脚本都能看。

**红线**：不许为了让报告好看而伪造 `ok`；`returned` 必须如实透传。

## D7 · 2026-11-25 · 待确认的唯一来源是 `uiSession.sessionStatus`，且页面半必须声明 inject

**背景**：装上后「待我确认」从不触发，连一条 warning 都没有。0.2.5 的页面自述一开就报
`stage=error, error="cannot get property \"uiSession\" without inject"` —— 页面半 `exports.inject` 只写了 `['sessions']`，
却去读 `ctx.uiSession`。cordis 对未声明的服务读取**直接抛异常**，异常落在 `apply()` 第一句，被外层 `try/catch` 吞成一条
`console.warn`，于是探测与订阅从未执行。宿主侧一切正常（路由是宿主半的），所以 `/status` 看不出问题。

**决定**：
- `exports.inject = ['sessions', 'uiSession']`；
- 0.2.7 的自述实测确认数据形态：`ctx.uiSession.sessionStatus` = `Map<sessionId, {running, pendingInteraction, completionUnread}>`（本机 409+ 条），`ctx.uiSession.pendingInteractions` **不存在**，`ctx.sessions.list.byId.*` **没有 `pendingInteraction` 字段**（只有 `id/displayTitle/running/retainedBy/blank/updatedAt/formatStatus/projectionValues/cwd` 等）。因此 4 级探测里第 1、3 级恒空，第 2 级才是真正有效的源；保留 4 级是为了 DSH 改版时不必改代码。

**验收**：2026-11-25 21:5x 真实提问弹窗 → 主人「闪了，也响了」；回答后 `lastEvent=clear`、`lastFlash.action=stop`。

**红线**：以后再往 `client.js` 里加 `ctx.xxx` 读取，必须同步补 `inject`；页面半任何异常都不许冒泡，但也**不许只 warn 不报** —— 诊断阶段用 `page-report` 把 `stage`/`error` 发回宿主。

## D8 · 2026-11-25 · 卡片用「宿主 spawn 独立 Electron 子进程」，不自绘也不做页面浮层

**背景**：阶段 2 要一张右下角置顶、不抢焦点、不进任务栏、能点击回 DSH 的卡片。宿主是 `ELECTRON_RUN_AS_NODE`，`require('electron')` 必失败，拿不到 `BrowserWindow`；页面半的 DOM 只能活在 DSH 窗口内部。

**备选**：

| 方案 | 做法 | 结论 |
|---|---|---|
| A. 页面半 DOM 浮层 | 在 DSH 渲染进程里画一个固定定位的卡片 | 否决：出不了 DSH 窗口边界，最小化/托盘后完全不可见；z-index 与 DSH UI 打架 |
| B. 宿主 koffi 自绘窗口 | `CreateWindowEx` + 分层窗口 + GDI 画字 | 否决：等于手写一个窗口框架，圆角/DPI/字体/命中测试全自己扛；宿主是纯 Node，消息循环还要另起线程 |
| C. 独立 Electron 子进程 | 宿主 `spawn` 本机 `electron.exe` 跑 `assets/card/main.cjs`，HTML/CSS 渲染 | **采纳**：复用现成 Electron 与 CSS；`focusable:false`/`skipTaskbar`/`setAlwaysOnTop('screen-saver')` 都是一等参数；本机已有二进制（dsh-pet 先例），无需安装 |

**实现要点（代价）**：
- 多一个进程要管：单实例（先 kill 后起）、stdout 协议（`ready`/`click`/`close`）、stderr 4 KB 诊断、`ctx.effect` 卸载时 kill；
- 子进程环境**必须删掉 `ELECTRON_RUN_AS_NODE`**，否则 electron.exe 当 Node 跑，永远不出窗口；
- payload 走 **argv 的 base64url 参数**（`--payload-b64`），见 D9 —— 原定的 stdin 通道在 Windows 上根本到不了 Electron 主进程；
- 点击不自己抢前台：子进程只打印 `click`，宿主用 koffi `SetForegroundWindow(hwnd)` 拉 DSH，再把卡片 kill —— 焦点逻辑集中在已有 native 后端，子进程保持无权限；
- 卡片**只做通知**：不实现批准/拒绝/回答，点击只切回 DSH；
- 视觉（圆角、色条、悬停）只能真机确认，沙箱起不了 GUI。

**红线**：不复活 exe/端口方案；不引入 npm 依赖；不改页面半观测逻辑；`electron.exe` 缺失时只降级，不报错、不弹错。

## D9 · 2026-11-25 · 卡片 payload 改走 argv base64url（stdin 在 Windows Electron 上不可用）

**背景**：D8 的实现把 payload 写进子进程 stdin（一行 JSON）。复核时在 `dsh-pet/lib/index.js:3463` 读到其作者注释的实测结论：**「不走 stdin —— Electron 主进程收不到 piped stdin」**，dsh-pet 因此让 helper 在 stdout 行里带回调地址、结果用 HTTP POST 回宿主。对照它 `3436-3446` 行只 `child.stdout`/`child.stderr` 取数据，可确认：**stdout（子→宿主）可用，stdin（宿主→子）不可用**。

**后果**：按原实现，卡片进程会等 5 s 拿不到 payload，`error:no-payload` 静默退出——表现为「点了 attention 什么都不弹」，且宿主只看到 `spawned:true`，极难定位。

**决定**：payload 改为 `spawn(electron.exe, [mainPath, '--payload-b64', base64url(JSON)])`。
- base64url 字母表 `[A-Za-z0-9_-]`，无空格/引号/`&`/`^`，绕开 cmd 转义与中文代码页问题；正文上限 200 字符，编码后仍远低于命令行上限；
- 不落临时文件（免清理、免权限问题）；
- `assets/card/main.cjs` 保留 stdin 读法作兜底（无 `--payload-b64` 时才用），不影响手工调试。

**代价**：payload 出现在进程命令行里，其他本机进程理论上可读（只含会话标题与提示文案，无凭证，可接受）。

**红线**：宿主→子进程的任何数据都不许再依赖 stdin；子→宿主的 stdout 行协议保持（有 dsh-pet 先例背书）。

## D10 · 2026-11-26 · 按进程身份认窗口，删掉 `Chrome_WidgetWin_1` class 兜底

**背景（真机证据，2026-11-26 01:18，宿主进程内实测）**：

| 字段 | 值 |
|---|---|
| DSH 主窗口 | `hwnd=132798`，`pid=5124`（**就是宿主进程自己**） |
| class / 标题 | `Chrome_WidgetWin_1` / 「每日定时更新知识库任务 — DeepSeek Harness」 |
| 状态 | `IsWindowVisible=False`（DSH 收进托盘）、`IsIconic=False`、`IsZoomed=True` |
| 被误选窗口 | 「任务 - 效能平台 - Google Chrome」`hwnd=67630`，`area=9243` |

旧优先级是「① `pid===process.pid` 且可见 → ② 可见且标题含 `DeepSeek Harness` → ③ 可见且 `class==='Chrome_WidgetWin_1'`」。当时 DSH 窗口**恰好不可见**，①② 都因为写死 `visible` 而落空，③ 的 class 兜底是 Chromium 通用类名，于是抓到另一个 Chrome 窗口去闪 —— 用户侧的表现就是「没有闪动」（实际上是闪给了别家窗口，比不闪更糟：它把注意力引向无关应用）。

**决定**：

1. ① `pid === process.pid` 的顶层窗口里，**可见的优先，多个取面积最大**；若本进程窗口**全都不可见**，仍然取面积最大的那个，**不因为不可见就放弃**。
2. ② 标题（小写）包含 `deepseek harness` 的窗口，同样「可见优先、面积最大」。
3. ③ 都没有才 `{window:null, reason:'no-window'}`。
4. **彻底删除 `Chrome_WidgetWin_1` 的 class-match 分支**，原处留注释写明「这一条会抓到 Chrome/Edge 任意窗口，2026-11-26 真机已实证误闪」。

**为什么隐藏窗口也要选**：DSH 常驻托盘，宿主进程自己的窗口「不可见」是常态而不是异常；任务栏按钮仍在，闪它正是我们要的效果（用户恢复窗口时看得到）。反过来，放弃它等于把「闪谁」交给 class 猜测，必然掉到别家窗口。

**配套**：`target` 增 `visible`（该 hwnd 的 `IsWindowVisible` 真值）；目标隐藏时仍然调 `FlashWindowEx`，`ok` 判据不变（D6：只有抛异常才算失败），但在 `/event` 与 `/status.lastFlash` 里回 `flashSkipped:'target-hidden'`，让调用方能区分「闪了但看不见」与「闪成功且可见」。

**代价**：`reason` 里 `class-match` 退役；依赖 `/status.target.visible` 做判定的调用方要跟着读新字段。

**红线**：不许再用 class 名 / `area>0` / 枚举顺序之类的启发式兜底认窗口；不许为 `FLASHW_STOP` 重新推导可见性（复用上次记下的 hwnd 与 visible）；`ok`/`threw` 语义保持 D6。

## D11 · 2026-11-26 · 配置落用户目录、提示音只收 WAV、env 只作测试覆盖

**背景**：0.4.0 要给「闪窗 / 声音 / 卡片」三个开关与三个场景的提示音做持久化，并允许本地传自定义音。三件事各有一个容易选错的岔路。

**决定 1：配置落用户目录（按序探测第一个可写），不落包目录、不落仓库**

| 候选 | 结论 |
|---|---|
| `%APPDATA%\dsh-notice-helper\config.json` | 首选：Windows 漫游配置的标准位置，用户可备份、可迁移 |
| `$DSH_HOME\dsh-notice-helper\config.json` | 次选：`APPDATA` 被策略禁用时仍可用；`DSH_HOME` 缺省 `os.homedir()/.dsh` |
| `os.tmpdir()\dsh-notice-helper\config.json` | 兜底：至少不丢配置到崩溃；明确告知用户这是临时位置 |

- **不落包目录 / 仓库**：插件走 junction 装进 profile，包目录就是 git 仓库；写进去会污染工作区、被 `git clean` 删掉、升级时被覆盖，且只读安装（bundle 通道）会直接失败。
- **多实例共享**：同一用户下的 DSH 实例共用一份用户配置，行为一致。
- 探测用真实写入 + 删除（`.write-probe`），每一步的 `{path, ok, error}` 都上报，**不许假装成功**。
- 写入 `tmp` + `renameSync`；坏 JSON 先备份成 `config.bad-<时间戳>.json` 再回默认值。

**决定 2：自定义提示音只收 WAV**

- `PlaySoundW` 只吃 WAV（`SND_FILENAME` 直接按路径播），MP3/OGG 需要 MCI、DirectShow 或起 Electron 播放器 —— 为了一个提示音引入解码器/子进程/依赖，复杂度和失败面都不值。
- 校验硬指标：`RIFF`…`WAVE` 头、`> 44` 字节、`<= 2 MiB`；文件名只用于显示，落盘名一律 UUID。这样「路径穿越、超长名、伪造扩展名」三类问题一次解决。

**决定 3：`env > config` 只作测试覆盖，不是给用户的第二套配置**

- 既有 `DSH_NOTICE_CARD` / `DSH_NOTICE_CARD_TTL_MS` / `DSH_NOTICE_SUPPRESS_FOCUSED` 在离线自检里要能强制关闭真实副作用（例如 `router-sim` 必须确保不 spawn `electron.exe`），所以保留 env 覆盖。
- 普通用户应以配置文件为唯一入口；`/status.config.effective` 逐项标 `'env'|'config'`，调试时能看出「是配置没生效，还是被测试变量盖住了」。
- **红线**：不许再新增长期面向用户的 env 开关；新增开关必须进 schema，env 只在测试脚本里出现。

**代价**：配置文件与自定义音落在用户目录，卸载插件不会自动清理；`probe` 让 `/status` 多一段诊断输出；`ttlMs` 的 env 覆盖范围仍沿用旧的 1000–60000（配置文件本身夹 3000–30000）。

## D12 · 2026-11-26 · 设置页住在 `client.js` 里、开关走「乐观更新 + 失败回滚」

**背景**：0.5.0 要给 0.4.0 的配置加界面。两个岔路：页面代码放哪、开关按下之后怎么反馈。

**决定 1：设置页写在 `lib/client.js` 同一个文件里，不拆 `settings.js`**

- 页面半的入口契约只有一个：宿主按 `./client` 加载这一个文件并执行 `window.__ModuleLoader__.load({...})`。要拆成第二个文件，就得在加载器里再走一次动态加载 —— 需要宿主侧支持多入口（或 `package.json` 里多一条 client 导出 + 加载器认得），这不是本插件能单方面决定的 ABI，改坏了整个 web boot 会挂（2026-11-19 的 `export` 事故就是同类代价）。
- 拆分换来的收益只是「文件短一点」：设置页与观测逻辑没有共享状态，但共用一个工厂作用域不产生耦合；真正的边界靠代码分区（明显的分隔注释 + 纯函数在前、组件在后）而不是靠文件。
- 代价：`client.js` 从 672 行长到 1600+ 行。可接受，因为导航靠顶部注释与两侧分隔注释；若哪天页面再长一倍，再谈拆文件并同时改加载器契约。
- **红线**：不许在工厂作用域 `require('react')` —— 加载器 ABI 断言要求工厂零依赖；React 只在 `apply()`/注册函数里懒加载，失败就只丢设置页。

**决定 2：开关用「乐观更新 + 失败回滚」，不做「请求中禁用 + 等响应」**

- 落盘的配置写是本地文件（tmp + rename），正常耗时几毫秒；等响应再翻转会让开关有可感知的迟滞，用户会连点。
- 做法：按下立即改本地 `config`（视觉即时），`POST /config` 成功后用响应体覆盖（服务端是唯一真相），失败则回滚到 `persisted`（上一次确认值）并显示一行红字错误。`persisted` 只在成功/加载时更新，保证回滚目标是可信的。
- 时长滑块额外加 400ms 去抖，避免拖动时刷爆请求；去抖窗口内仍是乐观显示。
- 代价：极端情况下（两次点击并发、其中一次失败）回滚可能把另一次未完成的乐观值一起冲掉 —— 目前请求是串行的人类点击节奏，先接受；真出问题再加请求序号校验。

**代价**：`exports.inject` 从两项变三项（`slots`），`client-loader-sim` 的断言随之更新（未删断言）。

## D13 · 2026-11-26 · 配色用 DSH 设计令牌，不用 `ctx.theme.getTheme()` 取色

**背景**：0.5.0 的设置页写成 `var(--dsh-text-primary, #1f2328)` 这套「假变量 + 浅色回退」，而 DSH 里没有 `--dsh-*`；主人深色主题下打开就是黑字压深底，报「文字都看不清」。修的时候有两条路：读主题状态、用 JS 算颜色；或者直接用主题包已经声明好的 CSS 变量。

**决定：全部走 `--dsw-alias-*` / `--dsw-static-*` 设计令牌，零 JS、零回退值。**

- 令牌声明在 `:root`（浅色）与 `body[data-ds-dark-theme]`（深色）上，全局继承 —— 任何元素里的 `var()` 都能解析；**主题切换是 CSS 变量换值，浏览器自己重绘**，插件不需要监听、不需要重渲染，也就不存在「切换瞬间闪一下浅色」的问题。
- `ctx.theme.getTheme()` 那条路要拿当前主题 → 映射成一组色值 → 写进内联 style，等于把主题包里的颜色表复制一份到插件里：主题包改色、加第三套主题（高对比/护眼）时插件立刻过时；而且页面半是经典脚本，跨服务读取还要在 `exports.inject` 里多声明一项，多一个「没注入就整页死」的风险点（0.2.5 的坑）。
- 回退值一律不写：令牌必然存在（同一次发版的 `app.asar` 里声明），写了回退只会在变量缺失时把「看不见」变成「更难查的看不见」。唯一保留的非令牌颜色是滑块阴影 `rgba(0,0,0,0.25)` —— 阴影深浅色都成立，且不是文字色。
- 语义映射定死 11 项（`UI_COLORS`），组件只认语义不认具体颜色；`settings-sim` 逐项断言令牌名，改错名字会红。

**代价**：颜色完全交给主题包，插件不能再单独调「这里想更黑一点」；要调只能换语义（如 `label-secondary` → `label-primary`）。另外 `--dsw-*` 名字属于 DSH 主题包的内部约定，升级若改名，症状是「颜色全丢」而不是「颜色略偏」—— 所以 `settings-sim` 里加了「client.js 里每个 `var()` 都必须是 `--dsw-`」这条断言，最少在离线就能发现拼错。

## D14 · 2026-11-26 · 最小化窗口的 `GetWindowRect` 是哨兵值；拉前台不能只靠 `SetForegroundWindow`

**背景**：0.7.0 修三件真机问题（卡片选错屏、点卡片回不到 DSH、卡片主题跟错系统），其中前两件的根因都在 Win32 的「诚实的谎言」上，两条都是在真机上撞出来的，不是离线猜测。

**实证一：最小化窗口的 `GetWindowRect` 返回哨兵坐标。**
DSH 开在副屏（`1920,81 1920x1080`）时卡片落位正确；把 DSH 最小化到任务栏后卡片跳到主屏（`0,0 1280x800`）右下角。链路是：`lib/index.js` 取 `presenter.windowBounds(target.hwnd)` → `GetWindowRect` 对最小化窗口返回哨兵（文档写 `-32000,-32000`；**本机 150% DPI 实测拿到的是 `-21333,-21333`，尺寸 `158x26`** —— 即 `-32000` 已被 DPI 缩放）→ 卡片进程 `screen.getDisplayMatching()` 只能匹配「离这个坐标最近」的显示器，也就是主屏。
**决定**：`windowBounds(hwnd)` 在 `IsIconic(hwnd)` 为真时改读 `GetWindowPlacement()` 的 `rcNormalPosition`（还原后的正常位置，正是我们要的锚点），并在 presenter 内按 hwnd 缓存最后一次**有效**矩形（非最小化、宽高 > 50、与虚拟屏有交集）作为第二兜底；返回体带 `source: 'rect' | 'normal-position' | 'cached' | 'none'`。卡片进程再做一道离屏校验（`checkAnchor`），不合格就记 `anchor-offscreen` 并落主屏 —— 防御的是「宿主这条链上以后又冒出一个新哨兵值」，而不是信任上游。`source` 一路透到 `/status.card.lastCard.anchorSource` 与 `/event` 响应的 `card.anchorSource`，真机一眼能分清是哪种来源。
**不复用 `-32000` 字面量做判断**：DPI 缩放会改这个数，任何按字面值比较的代码在 125%/150%/200% 下都会失效。判据只用 `IsIconic` + 「尺寸太小 / 完全离屏」这类结构性条件。

**实证二：前台锁让 `SetForegroundWindow` 必然失败。**
点卡片主体没反应，`/status.card.lastError` 原文 `focusWindow: SetForegroundWindow returned false (foreground lock)`。Windows 只允许「当前拥有前台权的进程」或「刚收到用户输入的进程」把窗口拉到前台，宿主是后台进程，所以单步 `SetForegroundWindow` 在最小化场景下注定 false，而且原实现失败后没有任何后备动作，用户点了等于没点。
**决定**：改成分级降级链，每级都**验证**再决定是否继续：① `IsIconic` → `ShowWindow(hwnd, SW_RESTORE)`；② `SetForegroundWindow`；③ `AttachThreadInput`（前台线程 ↔ 本线程）后 `BringWindowToTop` + `SetForegroundWindow`，**解挂放 `finally`**（异常路径也必须解挂，否则本线程的前台输入队列永久挂到别人线程上）；④ `SwitchToThisWindow` 后用 `GetForegroundWindow()` 校验。返回 `via` 记录真正生效的一步，全部失败 `via:'none'`、不弹任何 UI、不再补声音 —— 失败静默，成功才收工。
**返回值的地位**：`ShowWindow`/`SetForegroundWindow` 的 BOOL 依旧只当诊断（D6），真正的判据是「这一步之后 `IsIconic` 变假 / `GetForegroundWindow()` 等于目标 hwnd」。这条链在离线 `presenter-sim` 里用 koffi stub 逐级覆盖（含 attach 抛异常仍需解挂、全失败落 `none`），真机 `via` 由真机验收。

## D15 · 2026-11-26 · 常驻卡片的运行期命令走 Windows 命名管道；默认开、代价是几十 MB

**背景**：真机冷启动 3045 / 3297 ms，`did-finish-load` 比 `loadFile` 返回晚 1400–1500 ms —— 这段是 Chromium 初始化 + 页面加载，纯代码优化压不下去，只能提前做。0.8.0 因此引入「预热常驻」：插件加载时先把隐藏卡片进程连窗带页加载完，事件到达时只需发 payload + 定位 + `showInactive()`。难点只有一个：**加载完之后怎么再给这个活着的进程发命令**。

**决定一：运行期通道用 Windows 命名管道 `\\.\pipe\<name>`，不用 stdin，也不用 TCP。**
- **stdin 不行**：Windows 上 Electron 主进程收不到 piped stdin（0.3.1 的既定教训，`dsh-pet` 也因此改用 HTTP 回调）。现有 argv payload 是一次性的，天然不适合「同一个进程收很多次事件」。
- **TCP 不行**：端口是全局资源，要挑端口、要防冲突、要处理防火墙提示，而且 `listen(0)` 拿临时端口也照样占着系统端口表 —— 主人明确划了「不占任何 TCP 端口」的红线。
- **命名管道**：`net.createServer().listen('\\\\.\\pipe\\name')` 是 Node 原生能力，无第三方依赖；名字在 `\\.\pipe\` 命名空间里，不是端口；同一用户下不需要管理员权限；连接语义与 socket 一样（`connect` / `data` / `close`），宿主侧 `net.connect(pipe)` 即可。
- **名字必须每宿主进程唯一**：`dsh-notice-helper-card-<hostPid>[-<seq>]`。带 pid 是为了多开 DSH 时不撞名；带 `seq` 是因为「上一个常驻刚被 kill、管道句柄还没释放」时同名 `listen` 会 `EADDRINUSE` —— 换个后缀立刻能起，比等系统回收快得多。

**决定二：卡片进程做服务端，宿主做客户端。**
反过来（宿主 listen、卡片 connect）也行，但那样「管道名」得由宿主先定好再通过 argv 传给卡片，卡片反而要多一次握手确认；而且卡片进程是短命的、可能随时崩，让它持有 listen 句柄，崩了管道自动消失，宿主下一次 `connect` 直接失败并回冷路径 —— 不需要额外的存活探测。

**决定三：默认开（`card.prewarm` 缺字段也算开，`!== false`）。**
- 主人的核心诉求是「弹得更快」，默认关等于大多数人享受不到。
- 常驻进程是**隐藏窗口**（`show:false`、`skipTaskbar:true`、`focusable:false`），不占任务栏、不抢焦点、不显示任何东西；出任何问题都只降级回冷路径（4 秒 connect 超时、listen 失败、spawn 失败都只写 `lastError`），DSH 不会因此崩或卡。
- 关掉的代价写进了设置页 hint，用户能自己权衡；开关变更**不重建控制器**，正在显示的卡片不会被误关。

**代价（如实记）**：① 常驻一个隐藏 Electron 进程，量级几十 MB（`/status.card.prewarm.rssMb` 是卡片自报的 `process.memoryUsage().rss`，Windows 上没有 `/proc`，宿主侧读不到别人的内存）；② 独立 userData 里那套 Chromium 初始化被提到插件加载时做，DSH 启动瞬间多一次磁盘/CPU 占用；③ 空闲 5 分钟自动退出，退出后下一个事件会走一次冷路径（这期间「弹得慢」是设计而不是 bug），再之后才重新预热 —— 不这么做的话，空闲期每条通知都要白起一次进程，比冷路径更浪费。

**降级红线**：预热链上任何一步失败都只允许两个动作 —— 写 `lastError`、让 `show()` 走原来的冷路径。这条是最高优先级，比「预热是否成功」重要得多。

## D16 · 2026-11-26 · 冷路径在 `dom-ready` + 双 rAF 就画，不等 `did-finish-load`

**背景**：真机冷启动分段里最大的一块是 `loadFile` 返回 → `did-finish-load` 的 1400–1500 ms，而 `ready-to-show` 从来不是先到的那个（`revealedBy` 恒为 `did-finish-load`），所以「等 ready-to-show」这条捷径实际上不存在。要压到 ~2 秒，只能把「可见」这件事提前到页面**画得出第一帧**的时刻，而不是**加载完**的时刻。

**为什么是 `dom-ready`**：`dom-ready` = `DOMContentLoaded`。此时：① `renderer.js`（经典脚本，不是 ESM）已经执行完，标题/正文/kind/label/TTL 都写好了；② `card.css` 是本地 `<link>`，经典脚本在未完成的样式表上会被阻塞，所以「脚本跑完」蕴含「样式已就绪」；③ 没有外部资源（字体/图片/网络）要等，`did-finish-load` 之后那 1.4 秒花的是 Chromium 自己的收尾，不是我们的内容。这三条合起来说明：`dom-ready` 时页面**已经是完整可看的**。

**为什么还要双 rAF**：`dom-ready` 只保证 DOM 与样式就绪，不保证已经合成出一帧。`requestAnimationFrame` 一次等于「下一帧回调」，两次等于「第一帧已经真的提交了」。只等一次就 `showInactive()`，窗口可能在内容还没画时先出现一个透明/空白帧 —— 那正是要避免的白框。双 rAF 用 `executeJavaScript` 拿 Promise，代价是 1–2 帧（约 16–33 ms），相对 1.4 秒可以忽略。

**为什么不用「先 showInactive 再补内容」**：那样必然出现「先一个空框、再内容跳进来」的视觉抖动，比慢 30 ms 更难接受。所以顺序写死：`sendPayload`（刷新内容与 TTL 动画）→ 双 rAF → `showInactive()`。

**为什么默认开、又给了环境变量回退**：主人的目标是把冷路径压到 ~2 秒，默认关等于没做。但**这条改动的收益只能在真机上判**（沙箱里 Electron 起不来，`dom-ready` 与 `did-finish-load` 的真实间隔测不出来），所以：① 默认开；② `DSH_NOTICE_CARD_EARLY_PAINT=0` 一行回到 0.7.1 的触发点；③ 埋了三个差值让它自己说话 —— `domReadyGapMs`（这段就是上限）、`earlyPaintGapMs`（双 rAF 的代价）、`revealLeadMs`（相对旧触发点提前了多少，正数才是赚）。

**判据**：真机发一条事件后看 `/status.card.lastCard.timing`。`domReadyGapMs` 若只有几十毫秒，说明这 1.4 秒根本不在 DOM 上，提前绘制**没有收益**，那就把开关关掉、把结论写进 STATUS，不要硬留；`domReadyGapMs` 若是 1 秒以上，`revealLeadMs` 会同步变成正的一大截，这条改动才算成立。**离线断言只能证明「提前绘制这条路是通的」，不能证明「真机变快了」。**

**代价**：① 首帧可能比「等加载完」粗糙一帧（样式已就绪，但合成刚开始）；② 计时行从 reveal 时刻推迟到 `did-finish-load` 才落盘（否则那一行会缺 `didFinishLoadMs`，没法比较），卡片若在这之前退场由 `quitCard()` 补写；③ 多一个环境变量要记住 —— 写在 ARCHITECTURE 里，不靠记忆。

## D17 · 2026-11-26 · 任务完成通知的触发沿与判定数据来源

**背景**：需求是「任务跑完且用户当时不在这个会话（绿点 `completionUnread` 亮）时提醒，并按结束原因分 success/failed；只有 `completed` 算成功，其余五种全算失败；成功用现有正向音，失败用现有 `error` 音，不新增声音场景」。主人特别要求先做可达性验证，不许把「观测不到」当「做不到」，也不许猜默认。

**先做取证，结论是完整可达，未走降级**：

1. 绿点数据源 `ctx.uiSession.sessionStatus` 是 `Map<sessionId,{running,pendingInteraction,completionUnread}>`，置位逻辑只在 `running true→false` 且非主视图时 add（`dsh-client-ui-session/src/client/index.ts:508-515`，`isMain` 定义 `:541-543`，回主视图清绿点 `:528-530`）。**它只有布尔，没有 reason**。
2. `api-session/status` 载荷只有 `(sessionId, running:boolean)`（类型声明 `session-types.ts:698`）；`api-session/error` 是 `(sessionId, message:string)`，注释明确 `One Agent failed outside a durable turn position`（`session-types.ts:707-712`），只覆盖 error 的一种失败，**不能**用于六种判定。
3. 完整 reason 在宿主全局 `session/event`：`@deepseek-ai/dsh-session/src/index.ts:79` 声明 `'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent)`；`:879-917` 与 `:972-992` 把 `[this,event]` 派发给已注册上下文；约 50 个官方插件用普通 `ctx.on('session/event',(session,event)=>…)` 接收（例 `@deepseek-ai/dsh-api-session-controller/src/index.ts:243`、`@deepseek-ai/dsh-session-telemetry/src/coordinator.ts:104`）。`TurnEndReasonMap` 在 `@deepseek-ai/dsh-session/src/types.ts:203-238`，含 `completed/aborted/blocked/error/max-tokens/interrupted/forked`。
4. 时序保证 reason 早于绿点：`@deepseek-ai/dsh-agent-loop/src/agent.ts:428` 在 `turn()` 的 `finally` 里 `append('turn/end',{turn,reason})`；`:274-287` 的 `kick()` 在 `turn()` 返回后才 `setPhase(idle)` → `agent/status` → `api-session/status(false)` → 客户端 `completionUnread`。所以宿主先缓存 reason，再收到 `complete` 沿。

**决定**：宿主半增 `ctx.on('session/event', noteTurnEnd, {global:true})` 缓存 `{session.id → reason.kind}`（有界 256、命中即删）；页面半只负责绿点边缘并 POST `{event:'complete',sessionId,title,theme,ts}`，**不传 reason、不判成败**。判定表：`completed→success`；`aborted/blocked/error/max-tokens/interrupted` 及 DSH 额外的 `forked→failed`；未知/缺 reason→`unknown`，不闪不响不弹卡，只在 `/status.completion.last` 留 `notified:false`。没有缓存到 reason 时绝不默认成 `completed` 或 `failed`。

**触发去重**：页面半对 `completionUnread` 做「无→有」边缘检测，订阅时已有的绿点只做基线（不补发）；回主视图清绿点只重新布防，不发 `clear`、不重复通知。独立的 `installCompletion()` 与原有 pending `install()` 并存，`apply()` 各自 try/catch，任何一边失败都不拖垮另一边。

**声音与文案**：success 复用 `approval` 场景（`windows-notify`），failed 复用 `error` 场景（`windows-exclamation`），`SCENARIOS` 仍只有三项；卡片 `kind=complete|failed`，中文文案放 `renderer.js KIND_BODY/KIND_LABEL` + CSS 绿/红强调，宿主不写中文。原有 pendingInteraction 的 attention 文案与逻辑一行未动。

**代价**：`session/event` 是全局监听，所有会话的每条事件都会进宿主的轻量过滤器（只认 `turn/end`，其余立即返回）；reason 缓存是内存态，插件加载晚于 turn/end 时这次通知只能 `unknown`，这是如实降级而不是猜。**真机未验证**：沙箱起不了 GUI，闪窗/声音/卡片实际观感与绿点时序待真机确认。

## D18 · 2026-11-27 · 完成通知只针对主任务 + 成功提示音独立场景（0.10.0）

**背景**：真机事故 —— 主人看到子智能体任务（Mnemon skill review，sessionId `mnemon-run-v1-f733eecf-…`）结束也弹了完成卡片。主人拍板两件都要做、单 commit：① 完成通知只针对主任务，子任务静默；② 成功提示音独立设置。**硬边界**：主人原话「如果有授权、问题之类的，所有的都发，我说的只是针对任务完成的场景，只针对主任务，不针对子智能体任务」—— attention 链路（approval/question/plan-review/other）一行不动。

**A0 取证（主人要求先验证、不许靠 sessionId 前缀硬猜）**：绿点数据源 `sessionStatus.value` 只有 `running/pendingInteraction/completionUnread`，没有主/子信息，页面半那层挡不了，必须从宿主取身份。验证 `ctx.on('session/event',(session,event)=>…)` 首参：
- `dsh-session/src/index.ts:896-897` 与 `:977-984` 构造 `const args=[this,event]` / `callbackArgs=[this,event]`；`:404-421` 的 `invokeContainedSessionObservers` 直接 `callback(...args)`，**不包装**。工具目录签名 `'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void`。→ 首参就是完整 Session。
- `Session` 类 `readonly header: SessionHeader`（`index.ts:574`，恒在）、`get id()` 读 `header.id`（:580-582）。`SessionHeader.parentSession?`（:112）、`origin?:'subagent'`（:122）、`delegationDepth?`（:128，抽出副本 `.tmp\dsrc\dsh-session-types.ts`）。dsh-acp 自己也用 `header.origin==='subagent'` 分类（`dsh-acp/src/index.ts:251,310`）。
- `SessionSummary`（`ctx.sessions.list`）也有 `origin`/`parentSessionId`（`.tmp\dsrc\session-types.ts:154-167`），但那不是 session/event 首参，仅作佐证。

**结论：完整身份可读，无降级。** 判据优先级：① `header.origin==='subagent'`（权威）；② `session.origin==='subagent'`；③ `delegationDepth>0`；④ id 前缀 `mnemon-(task|run)-v1-<uuid>`。**前缀明确标注为辅助**：mnemon 激活自有（activation-owned）模式下 `meta` 省略 `origin`（`dsh-mnemon/lib/index.js:13786-13790`，正则 :8548），前缀只补充 header 路径，不对任意会话单凭前缀下结论。`parentSession` 单独存在不判子任务（普通 fork 也保留）。每条判据的 `source` 写进 `/status.completion.last.identitySource` 供真机核对。

**A 实现**：宿主 `noteTurnEnd` 在缓存 reason 时一并 `readSessionIdentity(session)`；`handleCompletion` 在未知 reason 分支**之前**判 `isSubagent===true` → 静默（不闪/不响/不弹卡）、`lastTurnReasons` 命中即删、`lastCompletion={notified:false,skipReason:'subagent',isSubagent:true,identitySource,auxPrefix}`、/event 响应带同标记；`/status.completion.last` 暴露这些字段；主任务照旧通知。绿点边沿去重逻辑一行未改（页面半 completion payload 不带身份字段，身份判断全在宿主）。attention 链路完全不动。

**B 决定**：新增独立 `success` 场景，默认 `windows-notify`（＝原 complete 实际用的音，默认行为不变），`scenarioForKind('complete')→'success'`、`approval` 仍→`approval`（attention 不变）、`failed` 仍→`error`（主人已拍板不新增失败场景）。`config.js` normalize 遍历 SCENARIOS，旧 `config.json` 缺 `success` 键自动补默认、不重置用户其它设置。client 设置页音组由 SCENARIOS 生成第四行「任务成功」（select + 试听，复用既有 UI 与 DSH 令牌），纯函数 `SCENARIOS` 挂 `exports.__test`。

**代价/验证**：八套自检 965/965（≥918 基线），新增断言覆盖子任务静默各来源、主任务照常通知、绿点边沿不退化、attention 隔离、success 映射与旧 config 兼容。前缀兜底只在 header/origin/depth 都读不到时启用，真机若发现误判可看 `identitySource/auxPrefix` 定位。**真机未验证**：沙箱起不了 GUI，header.origin 实际取值、子任务静默观感、成功音试听待真机确认。

