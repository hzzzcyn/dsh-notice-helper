# 架构与协议

> 2026-11-19 改版：废弃「独立 exe + 本地 HTTP 端口」方案，全部收进 DSH 插件内部。
> 原因见 `docs/DECISIONS.md`（SEP 判毒、写盘被拦、托盘不显示、沙箱闪窗假象）。
> 2026-11-26 v0.9.0 追加「任务完成通知」：绿点沿触发 + 宿主 `session/event` 的 `turn/end.reason` 判成败。
> 2026-11-27 v0.10.0：完成通知**只针对主任务**（子任务/子智能体静默），成功提示音独立成 `success` 场景。框架不变，沿用 v0.9.0 的分层与数据流。

## 分层

| 层 | 文件 | 跑在哪 | 职责 | 失效影响 |
|---|---|---|---|---|
| 观察层 | `lib/client.js` | DSH 渲染进程（浏览器半） | 观察「待确认」集合与 `completionUnread` 绿点，判断新增/清零/边缘，`fetch` 同源事件 | 不提醒，DSH 正常 |
| 路由层 | `lib/index.js` | DSH 宿主进程（cordis 插件） | 注册同源 HTTP 路由，校验入参，转交表现层 | 不提醒，DSH 正常 |
| 表现层 | `lib/presenter.js` | 同上（懒加载 `electron`，再退 koffi → `user32.dll`） | 任务栏闪烁、提示音、前台窗口查询、点击回前台 | 退化为浏览器 `Notification` |
| 卡片层 | `lib/card.js` + `assets/card/*` | 宿主 spawn 出的独立 `electron.exe` 子进程 | 右下角置顶通知卡：8s 自动收、悬停暂停、点击回 DSH | 不弹卡片，闪窗 + 声音照常 |

四层都在插件包内，**不开监听端口、不写 `%APPDATA%`、不碰托盘**。卡片用的 `electron.exe` 本机没有时，`lib/bootstrap.js`（0.12.0）可自举下载一份到 `~/.dsh/electron/electron.exe`（npmmirror 镜像 + SHASUMS256 校验，已有现成 exe 则直接复用）；下载过程原子、单飞，失败只进 `/status.card.bootstrap` 诊断，绝不阻塞或拖挂通知主链路。

观察层的**加载形态**：`lib/client.js` 由宿主当经典脚本执行，自注册 `window.__ModuleLoader__.load({ id: 'dsh-notice-helper', factory })`，导出走 `module.exports.{name, inject, apply}` —— **不是 ESM**。上一版误写成 ESM，`export const inject` 一行就让整个 `web boot` 失败（`Uncaught SyntaxError: Unexpected token 'export'`，2026-11-19，详见 `docs/PLUGIN-DEV.md` 第 0 节）。宿主半 `lib/index.js` 仍是常规 ESM，两半机制不同，不要互相抄。ABI 由 `docs/evidence/client-loader-sim.mjs` 用假加载器执行真文件守住。

## 数据流

```
渲染进程                                    宿主进程
─────────                                  ─────────
待确认集合变化
  └ 300ms 去抖
    └ POST /dsh-notice-helper/event
       {event:'attention', count, kind, …}  →  路由层校验
                                              └ 表现层：electron flashFrame
                                                或 native FlashWindowEx + MessageBeep
                                                → 都不行则 {ok:false,reason}
  ← 200 {ok:false, reason}  ←──────────────  表现失败也回 200
    └ 渲染进程弹系统 Notification 兜底（silent，声音归宿主）
待确认归零
  └ POST {event:'clear'}                    →  flashFrame(false) / FlashWindowEx(STOP)
                                               └ card.close()：kill 还活着的卡片

阶段 2 追加的卡片链路（attention 时，顺序在 flash / sound 之后）：

宿主进程                                        electron.exe 子进程（assets/card/main.cjs）
─────────                                       ─────────────────────────────────────
card.show(payload)
  ├ GetForegroundWindow() == target.hwnd
  │   → 不弹，reason='dsh-focused'
  └ spawn(electron.exe, [main.cjs, '--payload-b64', <base64url JSON>])
      argv: title/body/kind/count/hwnd/anchorRect/ttlMs/theme（不走 stdin，见下）
              anchorRect 由 windowBounds(hwnd) 给，带 source；theme 由页面半探测
                                              → BrowserWindow(focusable:false, skipTaskbar)
                                              → showInactive() + stdout 'ready'
      stdout 'click'      → focusWindow(hwnd) → kill 卡片
      stdout 'close'      → kill 卡片
      stdout 'ready'      → lastCard.readyAt / coldMs
      8s 到点 / 悬停离开 3s → 子进程自行 destroy + quit

阶段 3 追加的任务完成链路（0.9.0 建立，0.10.0 加主/子过滤，与 attention 并存、互不吞）：

宿主进程                                         渲染进程
────────                                         ────────
session/event 'turn/end' {reason.kind} → 缓存按会话 id
  首参＝完整 Session（含 header）→ readSessionIdentity 记 {isSubagent,source}
  ↓ agent/status idle → api-session/status(false)
                                                   uiSession.sessionStatus
                                                     completionUnread false→true
                                                     └ POST {event:'complete',sessionId,title,theme,ts}
                                                        → handleCompletion 取缓存 {reason,identity}
                                                          ├ 子任务 identity.isSubagent → 静默：不闪/不响/不弹卡（lastCompletion.notified:false,skipReason:'subagent'）
                                                           ├ 无 reason → {outcome:'unknown',notified:false}，不表现
                                                          └ 主任务 complete=success / 其余=failed
                                                             → flash → sound → card
                                                                kind=complete|failed；success 用独立 success 场景（文案在卡片渲染层）
                                                             回主视图清绿点 → 只重新布防，不重复通知
```

## 协议

同源相对路径，前缀 `/dsh-notice-helper`（由 `ctx.webServer.register({ kind: "prefix", path: "/dsh-notice-helper" })` 注册）。

### `POST /dsh-notice-helper/event`

请求体 `application/json`：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `event` | `"attention"` \| `"clear"` \| `"page-report"` \| `"complete"` | 是 | 新增待确认 / 全部处理完 / 页面半自述诊断（0.2.5） / 绿点新亮（0.9.0） |
| `count` | number | 否 | 当前待确认总数（默认 1） |
| `kind` | `"approval"` \| `"question"` \| `"plan-review"` \| `"other"` | 否 | 后续卡片小标题用 |
| `title` | string | 否 | 会话标题 |
| `body` | string | 否 | 摘要，最多 200 字符（超过截断） |
| `ts` | number | 否 | 毫秒时间戳 |
| `theme` | `"dark"` \| `"light"` \| `"system"` | 否 | 0.7.0：页面半探测的 DSH 主题（`body[data-ds-dark-theme]` 在 → `dark`，不在 → `light`，没有 `document`/`body` → `system`）；非白名单值一律退 `system` |
| `sessionId` | string | `complete` 必填 | 0.9.0：绿点会话 id，宿主用它取缓存的 `turn/end.reason.kind` |
| `reason` | string | 否 | 0.9.0：正常链路**不传**——宿主从 `session/event` 缓存里取；仅作为显式覆盖入口，长度 ≤64 |

响应 `200 application/json`（实测形态）：

```json
{ "ok": true, "event": "attention", "backend": "native", "flash": true, "flashAction": "start",
  "sound": "webaudio", "soundOk": true, "target": { "id": 1, "title": "…" },
  "card": { "spawned": true, "reason": null, "anchorSource": "rect", "theme": "dark" },
  "at": 1760000000000 }
```

- `backend` 是本次真正干活的档：`electron` / `native` / `none`。失败时它写**尝试过的**那一档（native 优先，因为它在链尾），`none` 才表示两边都不可用。
- `flash` 是**布尔**（对应后端是否真的没抛/没返回 false），`flashAction` 才是 `start`/`stop`。
- `sound` 是降级链上真正落地的那一档：`webaudio` / `beep` / `native` / `silent`（`clear` 固定回 `silent`）。
- `flashSkipped`（0.3.2）只在 `attention` 里出现：目标窗口 `visible === false` 时是 `'target-hidden'`，其余 `null`。它**不改变 `ok`** —— 闪窗动作确实发出去了，只是用户看不到。
- `card` 只描述「这次有没有起卡片」：`spawned:boolean` + `reason:string|null`。`reason` ∈ `disabled` / `dsh-focused` / `no-electron` / `spawn-failed` / `disposed` / `card-error`；成功为 `null`。**它不代表 ready，ready 走 `/status.card.lastCard`。**
- `card.anchorSource`（0.7.0）是这次锚点的来源：`rect`（`GetWindowRect` 可用）/ `normal-position`（目标最小化，用 `GetWindowPlacement().rcNormalPosition`）/ `cached`（前一次的有效矩形）/ `none`（拿不到任何可用矩形，卡片按主屏落位）。
- `card.theme`（0.7.0）是这次真正送给卡片的主题，已过白名单；页面半没发就是 `system`。0.8.3 起，若用户设置了 `config.card.theme='dark'|'light'`，它**覆盖**页面半探测值（同一值写进 payload 与 /event 响应）；`follow`（默认）则保留探测值。覆盖只影响**下一张**卡片，改这个字段不触发 `refreshCard`，已在显示的常驻卡片不受影响。
- 表现失败也回 HTTP 200 的 `{ok:false, reason, …}`，`reason` ∈ `bad-request` / `electron-unavailable` / `no-window` / `flash-failed` / 异常文本。**页面侧只记日志，不弹错。**

| 情况 | HTTP | body |
|---|---|---|
| 未知路径 | 404 | `{ok:false, reason:'not-found', routes:[…]}` |
| 方法不符（如 `GET /event`） | 405 | `{ok:false, reason:'method-not-allowed', allow:'POST'}` |
| body 超过 1 MiB | 413 | `{ok:false, reason:'payload-too-large'}` + `connection: close`（**不能 `req.destroy()`**，否则客户端只见 socket reset） |
| body 非 JSON / `event` 不认识 | 200 | `{ok:false, reason:'bad-request'}` |

#### `event: "page-report"`（0.2.5，页面半自述）

页面半只把**看到的事实**发回宿主，宿主只存不表现；它**绝不**闪窗、响铃或改 `lastEvent` / `lastFlash` / `lastSound`。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `data` | object | 是 | 非 `null`、非数组；原样存进 `page` / `pageLog`，另加 `at`（宿主接收时间） |
| `data.stage` | `"apply"` \| `"no-source"` \| `"installed"` \| `"flush"` \| `"error"` | 是（约定） | 页面半生命周期阶段 |
| `data.source` | string \| null | 否 | `pickSource()` 最终选中的探测名 |
| `data.probe[]` | array | 是（约定） | 4 个候选的 `{name, exists, hasGetSnapshot, snapshotType, itemCount}`；读快照抛错时带 `error` |
| `data.ctxFlags` | object | 是（约定） | 五个布尔：`sessions` / `sessionsList` / `uiSession` / `uiSessionPendingInteractions` / `uiSessionSessionStatus` |
| `data.sample` | object \| null | 否 | `sessions.list` 首个会话摘要的 `keys`（≤20）与 `pendingInteraction` 的 `{type, preview}`（≤200 字符） |
| `data.items` / `data.keys` | number \| null / string[] | 否 | 仅 `flush`：本次条目数与 key（≤10） |
| `data.error` | string | 否 | 捕获到的异常 `message` |

响应：`200 {ok:true, event:'page-report'}`；`data` 缺失或非对象时 `200 {ok:false, reason:'bad-request'}`。

### `GET /dsh-notice-helper/status`（自检，只读）

全部来自内存快照，不读盘、不抛异常：

| 键 | 说明 |
|---|---|
| `ok` / `name` / `version` / `uptimeSeconds` | 插件名与版本、进程内已运行秒数 |
| `route` / `origin` | 本插件前缀、宿主 `getOrigin()`（端口每次重启都可能变，别写死 <端口>） |
| `electron` | `{ available: true\|false, error }` —— 宿主进程能否 `require('electron')`（**部署后第一件事就是看这个；不许 null/缺字段**） |
| `native` | `{ available, koffiPath, error }` —— koffi 是否在本进程里加载成功；`koffiPath` 只写真正 require 到的那个候选路径，加载失败就是 `null` 且 `error` 带每个候选的原文 |
| `runtime` | `{ electron, node, electronRunAsNode, execPath, resourcesPath, platform, arch }` —— 拿不到的一律 `null`。`electronRunAsNode` 只反映 `ELECTRON_RUN_AS_NODE` 环境变量，**别把它当成"是不是 Electron"的判据**（普通 node 子进程会继承这个变量） |
| `windows[]` | `{ id, title, visible, bounds }` —— 可见且未销毁的窗口；Electron 不可用时退回 native 枚举的窗口（`id` 就是 `hwnd`）；都拿不到就给空数组 |
| `windowsError` | 为什么列不到窗口（`electron` 不可用 / `getAllWindows` 抛错 / koffi 不可用 / 宿主没有窗口）；有窗口时缺省 |
| `target` | 最近一次选中的窗口 `{ id, hwnd, title, visible, reason, backend }`；`reason` ∈ `focused` / `largest-visible` / `title-match` / `self-process` / `none`（`class-match` 0.3.2 起退役，见 DECISIONS D10）；`visible` 是该 hwnd 当时的 `IsWindowVisible` 真值 |
| `page` | 最新一条页面半自述（原 `data` + `at`），没有就是 `null`；只读诊断，不参与表现层 |
| `pageLog` | 最近 10 条页面自述的环形缓冲（旧的先丢），最新一条在末尾 |
| `card` | `{ available, electronPath, electronError, lastCard, lastClick, lastError }`；`available` 只准是 `true/false`（electron.exe 文件存在）；`electronPath` / `electronError` 二选一；`lastCard = {spawnedAt, readyAt, coldMs, alive, pid, reason, stderr?, theme, anchorSource, anchorRect, timing?}`（`timing` 0.7.1：卡片进程自报的分段耗时，见「卡片层实现要点」）；`lastClick = {at, action:'click'\|'close', focus?}`，`focus` 是 `focusWindow()` 的返回体，含 `{ok, via, steps, returned, error}`；`via` ∈ `restore+setforeground` / `setforeground` / `attach-input` / `switch-to-this` / `none`（0.7.0） |
| `lastEvent` | 最近一次**真实**事件 `{ at, event, count, kind, title }`；`page-report` 不写这里 |
| `lastFlash` | `{ at, ok, action: "start"\|"stop", backend: "electron"\|"native"\|"none", error, returned, warning, flashSkipped }`；`returned`/`warning` 是 `FlashWindowEx` 原始返回值（D6：FALSE 不等于失败），`flashSkipped` 同上（`clear` 恒 `null`） |
| `lastSound` | `{ at, ok, mode: "file"\|"webaudio"\|"beep"\|"native"\|"silent", path?, fallback?, error, confirmed }`；`file` = 0.4.0 的 `PlaySoundW`，`fallback` 记录降级原因（`file-missing` / `play-sound-failed`）；`confirmed` 只有 WebAudio 真的回了 `'ok'` 才 `true`（native / file 无从确认，恒 `false`） |
| `config` | 0.4.0：`{ path, dir, error, probe[], enabled, card, scenarios, effective }`。`probe` 是配置目录探测链的 `{path, ok, error}` 原始记录；`card`（0.8.3）含 `{theme}`，`effective.cardTheme={value,source}` 报出用户覆盖值；`scenarios` 是四个场景（0.10.0 加 `success`）当前绑定的 `{type,id}`；`effective` 是每项生效值与来源 `'env'\|'config'`（env 仅作测试覆盖）。**不塞 catalog**，完整目录走 `GET /config` |
| `completion` | 0.9.0 建立、0.10.0 加身份判断字段：`{last, reasonsTracked, watchingSessionEvents}`。`last` = 最近一次完成通知的 `{sessionId, reason, outcome, at, kind, scenario, notified, title, isSubagent, skipReason?, identitySource?, auxPrefix?}`，未发生为 `null`；主任务 `isSubagent:false`；子任务静默时 `notified:false, isSubagent:true, skipReason:'subagent', kind:null, scenario:null, identitySource∈'header.origin'\|'session.origin'\|'delegationDepth'\|'id-prefix(aux)', auxPrefix:boolean`；`reason` 为 `null` 表示未拿到 `turn/end`，此时 `outcome:'unknown'`、`notified:false`；`outcome` ∈ `success|failed|unknown`；`at` 是毫秒时间戳。`reasonsTracked` = 当前缓存的会话 reason 数（上限 256）；`watchingSessionEvents` = 宿主是否成功挂上 `session/event` 监听 |
| `lastError` | 最近一次被 catch 住的异常文本（永不外抛） |

**这几个字段全部来自运行时真值，不许写死。** 自检的用途是「分清设置了 vs 生效了」，写死就废了。

## 表现层实现要点

1. **懒加载 electron**：`createRequire(import.meta.url)('electron')` 放进 try/catch，失败就记 `electron.available=false`，路由继续可用、只降级。
2. **选窗口**：`BrowserWindow.getAllWindows()` 过滤 `!isDestroyed() && isVisible()`，取面积最大者；若当前 focused 的窗口属于本应用则优先用它。
3. **闪烁**：`win.flashFrame(true)` / `win.flashFrame(false)`。Electron 内部走 `FlashWindowEx`，但**同进程调用**，不受跨进程限制。

### native 后端（koffi → user32，专治 `ELECTRON_RUN_AS_NODE`）

DSH 桌面版把宿主当纯 Node 跑（`ELECTRON_RUN_AS_NODE`），`require('electron')` 必然失败。这时改用 DSH 自带 koffi（v3.1.1，Node-API，ABI 稳定）直接调 `user32.dll`：

- **koffi 路径解析顺序**（逐个 try，第一个 require 成功即用，失败全部记进 `native.error`）：
  1. `process.env.DSH_KOFFI_PATH`（留给人肉救火）
  2. `path.join(process.resourcesPath ?? '', 'app.asar.unpacked','dsh','node_modules','koffi','index.cjs')`（DSH 宿主是 Electron，`process.resourcesPath` = 安装目录 `resources`，拼上 `KOFFI_RELATIVE` 即命中真实 koffi）
  3. `path.join(path.dirname(process.execPath),'resources','app.asar.unpacked','dsh','node_modules','koffi','index.cjs')`（随便 `node` 起的假宿主走这条）
- **必须用 `createRequire(import.meta.url)`** 去 require `.cjs`，`import()` 对它无效。
- **回调注册**（`EnumWindows`）：`const PROTO = koffi.proto('bool EnumWindowsProc(intptr_t hwnd, intptr_t lParam)')` → `const cb = koffi.register(fn, koffi.pointer(PROTO))` → `EnumWindows(cb, 0)` → `finally { koffi.unregister(cb) }`。写成 `PROTO.pointer` 会抛 `TypeError: Unexpected Undefined value as type specifier`；不 unregister 会泄漏回调。
- **句柄用 `intptr_t` 声明**：`GetWindowTextW`, `GetClassNameW`, `IsWindowVisible`, `GetWindowThreadProcessId`, `GetWindowRect`, `FlashWindowEx` 全部按 `intptr_t hwnd` 声明，koffi 才回**纯 JS number**（`void *` 会回外部指针对象，比较/取整都麻烦）。
- **`FLASHWINFO` 用 koffi 结构类型传**：`{ cbSize: 32, hwnd, dwFlags, uCount, dwTimeout }`，`FlashWindowEx(DshNoticeFlashInfo *pfwi)`；把普通对象塞给 `void *` 会抛 `TypeError: Unexpected Object value, expected void *`。结构名取 `DshNoticeFlashInfo` 这种唯一名字，避免 koffi 进程级类型表撞名。
- **闪窗参数**：`dwFlags = FLASHW_ALL | FLASHW_TIMER = 0x07`，`uCount = 3`，`dwTimeout = 0`；停止用 `dwFlags = FLASHW_STOP = 0`。**不要用 `FLASHW_TIMERNOFG`** —— 前台窗口用它会「本来就在前台所以不闪」，验收直接误判成失败。
- **选窗口优先级（0.3.2 起按进程身份认窗口）**：① `pid === process.pid` 的顶层窗口里，可见的优先、多个取面积最大；本进程窗口**全都不可见时仍取面积最大那个**（绝不因为不可见就放它走，否则必然掉到别家窗口）→ ② 标题（小写）含 `deepseek harness` 的窗口，同样可见优先、面积最大 → ③ `reason='no-window'`。**`class === 'Chrome_WidgetWin_1'` 的兜底已删除**：它会把 Chrome/Edge 任意窗口当成 DSH，2026-11-26 真机实证误闪（详见 DECISIONS D10）。停止闪窗优先复用上次记下的 `hwnd`（先 `IsWindow` 验活，避免 `err=87` 无效句柄）。
- **目标不可见时照样闪**：`FlashWindowEx` 对隐藏窗口不报错，所以 `ok` 判据不变（D6），只额外在 `/event` 与 `/status.lastFlash` 里回 `flashSkipped:'target-hidden'`，让调用方知道「闪了但用户看不见」。`target.visible=false` 时 `reason` 仍是 `self-process` / `title-match`。
- **提示音**（0.4.0 起分场景，见「配置与提示音」）：`playSound({type,id})` 先解析到 wav 再 `PlaySoundW`；`system-beep`、文件缺失、`PlaySoundW` 抛异常时才回退 `MessageBeep(0x40)` → `0xFFFFFFFF`，都失败记 `mode:'silent'`。`playBeep()` 保留原签名（WebAudio/`shell.beep`/`MessageBeep`）不动。任何音频后端都只是「调用发生了」，**听到没听到无从验证**，所以 `confirmed` 恒 `false`。
- **返回值不可信**（0.2.3 起）：真机实测 `FlashWindowEx` **闪成功却返回 FALSE、errno 0**。所以 `ok` 的判据是「拿到有效 hwnd + 调用未抛异常」，原始返回值只放进 `returned`（bool）与 `warning`（原文）两个诊断字段；`/event` 与 `/status.lastFlash` 都会透传。别为了报告好看把 `returned` 抹平。
- **停止要认句柄**：成功/落空都先记 `target.hwnd`，`clear` 时若 `IsWindow(hwnd)` 为真就用它发 `FLASHW_STOP`，不再重新猜窗口。
- **锚点矩形（0.7.0）**：`windowBounds(hwnd)` 返回 `{ok, rect, source, iconic, error}`。目标最小化（`IsIconic` 真）时 `GetWindowRect` 只会给哨兵坐标（本报实测 `-21333,-21333`，是 `-32000` 被 150% DPI 缩放后的值），所以改用 `GetWindowPlacement()` 的 `rcNormalPosition`（`WINDOWPLACEMENT` 44 字节，字段偏移 length@0 / flags@4 / showCmd@8 / ptMin@12 / ptMax@20 / rcNormalPosition@28，调用前 `length=44`）。每个 hwnd 的最后一次**有效**矩形（宽高 > 50、与虚拟屏有交集）进 `Map` 缓存（上限 16 条，最老的先淘汰），`rcNormalPosition` 也不可用时用它。`source` 因此有 `rect` / `normal-position` / `cached` 三档；都拿不到才 `ok:false, source:'none'`。判据用 `GetSystemMetrics(SM_XVIRTUALSCREEN/SM_YVIRTUALSCREEN/SM_CXVIRTUALSCREEN/SM_CYVIRTUALSCREEN)`，不用主屏尺寸。
- **拉前台（0.7.0）**：`focusWindow(hwnd)` 是降级链，逐级**确认**后再收工：① `IsIconic` → `ShowWindow(hwnd, SW_RESTORE=9)` ② `SetForegroundWindow` ③ `AttachThreadInput(GetWindowThreadProcessId(GetForegroundWindow()), GetCurrentThreadId(), true)` → `BringWindowToTop` + `SetForegroundWindow` → 解挂（`finally` 里执行，异常路径也解挂）④ `SwitchToThisWindow(hwnd, true)` 后用 `GetForegroundWindow()` 校验。`GetCurrentThreadId` 在 **kernel32**，其余在 user32。返回 `{ok, via, steps, returned, attach?, verified?, error}`，`via` 记录真正生效的那一步，全失败恒 `'none'` 且错误里保留 `foreground lock` 字样。前台锁下第 ② 步必然返回 false，这是 Windows 的设计而不是缺陷（D14）。
- **失败不许冒泡**：koffi 加载、枚举、闪窗、响铃各一个 try/catch，异常只进 `lastError` / `native.error` / `ctx.logger.warn`；一次动作真正成功时清空 `lastError`（`electron.unavailable` 仍在 `/status.electron` 里可见）。
4. **提示音**：`win.webContents.executeJavaScript()` 播放 60ms 的 WebAudio 短音（无外部音频文件、无 `shell.beep` 依赖）；脚本故意**返回结果字符串**（`'ok'` / `'suspended'` / `'no-audiocontext'` / `'error:…'`），只有 `'ok'` 才把 `lastSound.confirmed` 置 `true` 并停在这里，其余一律落 `shell.beep()`，再不行记 `mode:'silent'`。`executeJavaScript` 不 await（慢渲染进程不许阻塞 HTTP 响应）。
5. **异常硬约束**：`apply()`、路由 handler、每个表现动作各自 try/catch；任何异常只进 `lastError` 与 `ctx.logger.warn`，**绝不向 DSH 抛出**。
6. **清理**：全部注册包在 `ctx.effect(() => ...)` 里，DSH 卸载/退出时自动注销路由。

## 卡片层实现要点（0.3.0）

- **为什么是子进程**：宿主是 `ELECTRON_RUN_AS_NODE`，没有 `BrowserWindow`；页面半的 DOM 出不了 DSH 窗口。详见 `docs/DECISIONS.md` D8。
- **Electron 路径**：`DSH_NOTICE_ELECTRON` → `~/.dsh/electron/electron.exe` → `<resourcesPath>/electron.exe`，第一个存在的即用；都没有就 `{spawned:false, reason:'no-electron'}`，不抛异常。0.12.0 起 `no-electron` 会触发 `lib/bootstrap.js` 自举下载（设置页「桌面卡片」组可关，关闭后维持原行为只记诊断），成功后下一次 `show()` 即可用；下载进行中 `show()` 行为与 0.11 完全一致（不等待、不阻塞）。
- **payload 走 argv 的 base64url 参数**（0.3.1 定案）：`[main.cjs, '--payload-b64', <base64url(JSON)>]`，字段 `title/body/kind/count/hwnd/anchorRect/ttlMs/theme`。**不能走裸 JSON 命令行**：引号、中文、长度都会被 cmd 转义搞坏；base64url 只含 `[A-Za-z0-9_-]`，无转义风险。**stdin 兜底（0.13.1 修正）**：冷路径 argv 是唯一入口，但 stdin 读法保留为兜底——0.13.0 及以前只读第一行，后续 JSON 行被静默丢弃，0.13.1 `startStdinReader()` 改为逐行循环 parsePayload→showWarm。反方向 stdout 是可靠的行协议通道。
- **必须删掉子进程环境里的 `ELECTRON_RUN_AS_NODE`**：宿主带着这个变量，直接继承会让 `electron.exe` 当 Node 跑，窗口永远不出现。
- **单实例**：宿主只留一个 child；新的 attention 先 `kill()` 旧的再 spawn，连续事件不堆卡片。
- **ready / click / close 三条协议**：子进程 stdout 一行一条；`ready` 只更新 `lastCard`，`click` 让宿主走 `focusWindow(hwnd)` 的降级链把 DSH 拉回来（`via` 可在 `/status.card.lastClick.focus.via` 看到）再 kill，`close`（×）直接 kill。子进程的 stderr 只留最后 4 KB 进诊断。
- **不抢焦点**：`focusable:false` + `showInactive()`，绝不 `show()`/`focus()`；`skipTaskbar:true` 不进任务栏。
- **位置（0.13.1 改版）**：选屏用**相交面积最大**的显示器，不再用 `screen.getDisplayMatching`——后者按矩形中心判定，副屏 anchor 中心被 DPI 混排/负坐标偏移时会判到主屏（真机 0.13.0 实证：anchorRect 在副屏、卡片弹主屏）。`assets/card/geometry.cjs` 新增纯函数 `pickDisplayIndex(anchorRect, displays)`（与 monitor bounds 相交面积最大者胜，无相交→-1 回落 primary）与 `pickDisplayWorkArea`；`main.cjs` 的 `placementFor`/`displayInfo` 改用它。`anchorRect` 来自 `windowBounds(target.hwnd)`（见表现层「锚点矩形」；拿不到就用主屏），右下角距边 16 px。落位前仍先做**离屏校验**：`checkAnchor(rect, screens)` 判「宽或高 < 50」「坐标非有限值」「与所有 `screen.getAllDisplays().bounds` 都无交集」，任一命中就当没锚点 —— stderr 记 `anchor-offscreen: <reason>` 并退回 `getPrimaryDisplay()`。`placeCard` / `checkAnchor` / `pickDisplayIndex` 都是纯函数，离线可测多屏/DPI 混排。
- **计时**：默认 8000 ms 自动收；鼠标进入暂停，离开后 3000 ms 宽限（`HOVER_LEAVE_GRACE_MS`）。
- **配置开关**（无配置文件，环境变量即可）：`DSH_NOTICE_CARD=0` 关卡片、`DSH_NOTICE_CARD_TTL_MS` 改 TTL（1000–60000）、`DSH_NOTICE_SUPPRESS_FOCUSED=0` 关前台抑制。

### 卡片冷启动（0.7.1）

- **为什么插桩**：0.7.0 真机 `coldMs` 出现 4.9–17 s（0.6.0 基线 0.8–1.4 s），但宿主只能看到 spawn 与 ready 两点，无法区分「Electron 进程启动/杀软扫描」与「卡片代码/Chromium 初始化」。`main.cjs` 因此记录 `t0` 与 `entryUptimeMs`（本文件第一行执行时进程已运行的毫秒数）；`entryUptimeMs` 大 = 时间花在我们代码之外。
- **计时字段**：`whenReadyMs` / `payloadMs` / `themeMs` / `windowCreatedMs` / `loadFileCallMs` / `loadFileReturnMs` / `windowMs` / `didFinishLoadMs` / `readyToShowMs` / `showInactiveCallMs` / `showInactiveDoneMs` / `readyMs`，全部是相对 `t0` 的 delta；每个点的绝对 `Date.now()` 另存 `atMs{}`（`atMs[name] - t0 === <name>Ms`）。`revealedBy` ∈ `ready-to-show` / `did-finish-load`，两个事件的时间都记，只有先到的那个触发 reveal。
- **落盘**：`<userData>\card-timing.jsonl` 追加一行；超 1 MiB 先滚成 `card-timing.old.jsonl`（覆盖旧文件）。整段 try/catch，失败只写 `timingSink:'error:…'`，卡片照常弹出。`timingSink` 成功时就是文件绝对路径，用来确认到底写到了哪。
- **协议**：`ready` 行从裸 `ready` 扩展为 `ready timing=<JSON>`；宿主 `parseReadyLine()` 只认前缀，未知后缀/坏 JSON 一律忽略，**不得因此把 ready 判成失败**（老卡片发裸 `ready` 仍然兼容）。timing 经 `/status.card.lastCard.timing` 暴露。
- **独立 userData**：`app.setPath('userData', …)` 必须在 `app.whenReady()` 之前。默认 `%LOCALAPPDATA%\dsh-notice-helper\card-profile`；写探针（mkdir + 写/删 `.write-probe-<pid>`）失败退 `os.tmpdir()\dsh-notice-card-profile`，再失败就不设、保持 Electron 默认。实际落点写 `timing.userData` / `userDataSource`。
- **禁 GPU**：`app.disableHardwareAcceleration()` 在 ready 前调用。卡片无 WebGL/视频，只有一次 120 ms CSS 退场；省掉 GPU 子进程与 Dawn/GPUCache 初始化。代价是软件合成，圆角/阴影仍由 CSS 画，但动画平滑度与文字抗锯齿可能略变——若真机观感变差，只删这一处即可回退。
- **关拼写检查**：`session.defaultSession.setSpellCheckerEnabled(false)`（需要 session，所以只能放 ready 后、建窗前）加 `webPreferences.spellcheck:false`。卡片 `index.html` 没有 input/textarea，预期收益接近 0，保留是为了排除 Hunspell 这条变量。

### 预热常驻（0.8.0）

真机冷启动 `spawn → 卡片可见` 是 3045 / 3297 ms，其中 `loadFile` 返回到 `did-finish-load` 独占 1400–1500 ms。这段时间（Electron 进程起步、Chromium 初始化、页面加载）**无法在事件到达之后才做**，所以把「起进程 + 建窗 + 加载页面」提前到插件加载时做完，事件到达只做「发 payload → 定位 → `showInactive()`」。代码分两半：宿主侧 `lib/prewarm.js`（管道客户端 + 生命周期），卡片侧 `assets/card/main.cjs`（`--prewarm` 模式下的管道服务端）。

- **启动**：`config.card.prewarm !== false`（默认开）时，`lib/index.js` 的 `install()` 与 `refreshCard()` 末尾都调 `warmCard()` → `card.warm()` → `prewarm.warm()`，spawn `electron.exe <main.cjs> --prewarm --pipe-name=<name>`，`stdio:['ignore','pipe','pipe']`、`windowsHide:true`，环境里仍要删掉 `ELECTRON_RUN_AS_NODE`。卡片进程照旧 `show:false` 建窗、`loadFile`，**prewarm 模式下 `ready-to-show` 与 `did-finish-load` 都不 reveal**（第一次绘制归第一个事件）。
- **管道名**：`\\.\pipe\dsh-notice-helper-card-<hostPid>[-<seq>]`（`pipeNameFor()`）。带宿主 pid 保证多 DSH 实例不撞名，`seq` 保证同一宿主内重复预热也是新名字（旧管道还没来得及释放时不会 bind 失败）。由**卡片进程**创建服务端（`net.createServer().listen(pipeName)`），`ready` 行上报。
- **管道协议**（宿主 → 卡片，一行一个 JSON，`\n` 分隔，单条上限 64 KiB）：
  - `{"op":"show", title, body, kind, count, hwnd, anchorRect, ttlMs, theme}` —— 字段与 argv payload **完全一致**（同一个 `buildOutbound()` 产出，不是第二套结构）。卡片收到后：`applyTheme(theme)` → `setPosition(placeCard(workAreaFor(anchorRect)))` → 重置 `ttlMs`、`hovering=false`、清 TTL/hover 定时器、清 `closing` → `webContents.send('card:payload', …)` → `showInactive()` → 重新计时。
  - `{"op":"close"}` —— 隐藏但**保持常驻**（`clear` 事件与 TTL 到点都走这条），语义与冷路径的 `closed:clear` / `closed:ttl` 一致。
  - `{"op":"shutdown"}` —— 退出（空闲超时、开关关闭、插件卸载）。
- **反向仍是 stdout 行协议**（`ready | click | close | closed:<reason> | error:…`，只加字段不改形状）：`ready mode=prewarm pipe=<name> rssMb=<n> timing={…}`、新增 `shown mode=warm shownMs=… sendMs=… pipeConnectMs=… rssMb=… sent=<ISO>`。宿主的 `parseTokens()` 是花括号/引号/转义感知的 k=v 扫描器 —— `timing={…}` 里带空格的 Windows 路径不会把这一行切碎；`parseReadyLine()` 仍然只认 `ready` 前缀，坏 JSON 一律当无 timing。
- **渲染端更新不走 `executeJavaScript`**：`webContents.send('card:payload')` → `preload.cjs` 的 `onPayload(cb)`（`contextBridge` 暴露，返回退订函数）→ `renderer.js` 的 `apply(data)`。理由除了 CSP（`script-src 'self'` 不禁止 `executeJavaScript`，但它等于把 payload 拼进代码串）更重要的是**只有一条渲染路径**：冷路径启动时用 `loadFile` 的 query 调同一个 `apply()`，warm 路径用 IPC 调同一个 `apply()`。
- **确定性主题（0.13.1 改版）**：`theme==='system'` 时**不再依赖 `@media (prefers-color-scheme)`**——真机实证该 media query 在 Electron 透明无框窗口里不可靠（深色 Windows 出白卡）。`main.cjs` 现在用 `nativeTheme.shouldUseDarkColors` 把 system 实时解析成具体 `dark|light`（`effectiveTheme()`），冷路径 query、early-paint payload、warm payload 全部送解析后的具体值；渲染端 `applyThemeAttr` 仍然给 `<html>` 打 `data-theme`，三档 CSS 不变。**运行中跟随**：`watchSystemTheme()` 挂 `nativeTheme.on('updated')`，currentTheme 为 system 且卡片已显示时重解析并 `webContents.send('card:payload', …)` 热推（复用既有 payload 通道，不加新 IPC、不动 preload）。纯函数在 `assets/card/theme.js`（经典脚本，`window.DshCardTheme`），离线用 `node:vm` 测。
- **计量**：warm 显示写 `shown` 行（`shownMs` = 收到消息→`showInactive()` 返回，`sendMs` = 收到→发出前，`pipeConnectMs` = 连上→本次收到），并 `appendWarmTiming()` 追加一条 `mode:"warm"` 记录到 `<userData>\card-timing.jsonl`（**不占**冷路径那条单行 `outcome` 槽），宿主侧同时有 `/status.card.prewarm.{warmShows,lastShownMs,lastSendMs,lastPipeConnectMs}`。事件→可见的总时延 = 宿主 `warm.sentAt` 到卡片 `shown` 行，两侧都是 `Date.now()`。
- **空闲退出（0.13.1 调整）**：`PREWARM_IDLE_MS = 10 分钟`（0.8.0–0.13.0 是 5 分钟——真机实证 5 分钟空闲退出后若长时间无事件，用户感知就是「预热掉了、又是冷启动」，拉长一倍降低复发面），`spawn` / `connect` / 每次 `show` 各重置一次；到点 `kill('idle')`：能问就先发 `{"op":"shutdown"}`，再 `KILL_GRACE_MS = 1500` 兜底 `proc.kill()`。**退出原因记进 `status().lastExitReason`**（0.13.1 新诊断字段，/status.card.prewarm 透传——此前 idleExitAt 有值却看不出为什么退出）。**退出后不立刻重起**：下一个事件按冷路径走（`coldSpawns++`），再下一次事件之后才 `warmCard()` 重新预热 —— 否则空闲期每个事件都会白起一次进程。
- **单实例与清理**：`prewarm.js` 只有一份 `resident` record；插件卸载 `dispose()` → `kill('dispose', {immediate:true})`（不等宽限期，卸载必须立刻干净）。卡片侧 `socket.on('close')` 时若自己没在关闭流程里，直接 `quitCard('host-gone')` —— 宿主崩了也不留孤儿进程/孤儿窗。
- **降级链（最高优先级：绝不能让 DSH 因为卡片出事）**：spawn 失败 / `no-electron` / 管道 `listen` 失败 / 宿主 `connect` 失败或超时（`CONNECT_TIMEOUT_MS = 4000`）/ 复用中卡片自己崩 —— 每一种都只做两件事：写 `lastError`、`show()` 回落到原冷路径。`ready` 行缺 `pipe` 字段时沿用 spawn 时传进去的名字（进程是自己起的，名字已知，不必等它自报）。
- **开关**：设置页「卡片通知」细节区第三行「预热常驻（弹得更快）」，默认开（缺字段按开，`!== false`），hint 写明代价。改这个字段**不重建控制器**：`handleConfigPost` 里 `!touchedCard && changed.includes('card.prewarm')` 时只 `card.setPrewarm(value)` + `warmCard()`，避免 `refreshCard()` 把正在显示的卡片误关。
- **`/status.card.prewarm`**：`{enabled, alive, pid, pipe, rssMb, startedAt, idleExitAt, warmShows, coldSpawns, lastError}`，另附 `mode`（`off|starting|warm|exiting`）、`shownCount`、`connectedAt`、`lastShownMs`、`lastSendMs`、`lastPipeConnectMs`、`seq`。`rssMb` 由卡片进程 `process.memoryUsage().rss` 自报（Windows 上没有 `/proc`，宿主的 `process` 能力看不到别的进程），取不到就是 `null`。
- **代价**：常驻一个隐藏 Electron 进程（量级几十 MB，`rssMb` 有实测值）+ 独立 userData 里的一次 Chromium 初始化。关掉开关就回到 3 秒冷路径，功能不减。

### 冷路径提前绘制（0.8.1）

冷路径的账已经算得很清楚：`loadFile` 返回后还要等 1400–1500 ms 才 `did-finish-load`，而 `ready-to-show` **从来不是先到的那个**（真机 `revealedBy` 恒为 `did-finish-load`）。0.8.1 因此改触发点，不改渲染：

- **触发链**：`did-start-loading` → `dom-ready` → （双 rAF）→ `did-finish-load`，三个点都 `mark`。`dom-ready` 即 `DOMContentLoaded`，此时 `renderer.js`（经典脚本）已执行、`card.css`（本地 `<link>`，脚本会被未完成的样式表阻塞，所以脚本跑完样式必然已就绪）也已应用。
- **做法**：`dom-ready` 时先 `webContents.send('card:payload', …)` 把内容与 TTL 动画刷新一遍（与 warm 路径同一个 `apply()`），再 `executeJavaScript('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')`，等这两帧回来才 `reveal('dom-ready')`。双 rAF 是「至少有一帧真的画出来了」的证据；单 rAF 只能证明「即将画」。
- **取舍（写在代码注释里）**：`dom-ready` 就 `showInactive()`，样式已就绪但**首帧可能晚一帧**。换成「等 `did-finish-load`」是 1.4 秒的空等；这里接受「可能晚一帧」的风险。`executeJavaScript` 失败（渲染进程异常）只记 `timing.earlyPaintError`，`did-finish-load` 仍会 reveal，不会卡死。
- **计时行落在哪**：提前 reveal 之后**不立刻**写 `card-timing.jsonl`（那时还没有 `didFinishLoadMs`，写下去就没法比较了），改由 `did-finish-load` 落一行；若卡片在此之前就退场，`quitCard()` 补写一行，不会丢记录。
- **三个可直接读的差值**（`computeGaps()` 在每次 `mark` 后算，进 `/status.card.lastCard.timing` 与 JSONL）：`domReadyGapMs = didFinishLoadMs - domReadyMs`（这段就是提前绘制能省的上限）、`earlyPaintGapMs = paintDoneMs - domReadyMs`（双 rAF 的代价）、`revealLeadMs = didFinishLoadMs - showInactiveCallMs`（相对旧触发点提前了多少，正数才是赚）。
- **回退开关**：`DSH_NOTICE_CARD_EARLY_PAINT=0` 立刻回到 0.7.1 的 `did-finish-load` 触发，不用改代码 —— 因为这条改动的收益必须在真机上按上面三个数判，而不是在离线断言里判。

### 卡片视觉（0.3.2）

窗口是 `380×120`（`constants.cjs`，`geometry.cjs` 的 `placeCard` 只读这两个常量，改尺寸不必改几何逻辑）、圆角 14px、1px 内描边、双层阴影。`transparent:true` 的窗口没有系统边框，所以**阴影/描边只能由 CSS 画在卡片自身上**。

- **配色走变量**：`:root` 定义深色（背景 `rgba(30,32,38,0.97)`、主文字 `#EDEEF1`、次文字 `rgba(237,238,241,0.62)`），`@media (prefers-color-scheme: light)` 覆盖成浅色一套。接主题只改变量块。

**0.7.0 起卡片跟随 DSH 主题而不是 Windows 深浅色**：`main.cjs` 在 `new BrowserWindow()` **之前**设 `nativeTheme.themeSource = theme`（`dark`/`light`/`system`，非法值退 `system`）。0.13.1 起 system 不再交给 Chromium 的 `prefers-color-scheme`（真机失效），由主进程 `shouldUseDarkColors` 解析成具体值下发，并对已显示卡片监听 `nativeTheme 'updated'` 热推（见「确定性主题」）。这一步失败只 `logError`，卡片仍按上次解析值出现。
- **左侧强调**：4px 圆角渐变条，按 `data-kind` 换色 —— approval `#F59E0B→#FBBF24`、question `#3B82F6→#60A5FA`、plan-review `#A855F7→#C084FC`、other `#94A3B8→#CBD5E1`；0.9.0 增 complete `#10B981→#34D399`（绿）、failed `#EF4444→#F87171`（红）；图标 `currentColor` 取同一主色。
- **图标**：`index.html` 里预置六套 16×16 内联 SVG（盾牌感叹号/圆问号/三行清单/铃铛/圆勾/圆感叹号），CSS 按 `#card[data-kind]` 只显示一套。**渲染层不注入 HTML**，`innerHTML` 全仓禁用，标题与正文只走 `textContent`。
- **文字**：标题 13px/600/18px 单行省略；正文 12px/17px 两行截断（`-webkit-line-clamp:2`）；元信息 11px 左右分列 —— 左「共 N 项待确认」（`count>1` 且非完成卡）或 kind 标签（待授权/待回答/待确认/提醒/已完成/失败·中断），右固定「点击回到 DSH」。完成卡的正文与标签由 `renderer.js` 的 `KIND_BODY` / `KIND_LABEL` 填充，宿主不硬编码中文。
- **TTL 进度条**：底部 2px 贴边、下圆角随卡片，`transform: scaleX()` 从 1 缩到 0，时长来自渲染层写的 `--ttl-ms`（`main.cjs` 用 `loadFile` 的 query 把 `ttlMs` 传给页面）；悬停 `animation-play-state: paused`。
- **动效**：入场 180ms `cubic-bezier(0.16,1,0.3,1)` 从右侧 8px 滑入淡入；退场由 `main.cjs` 在 destroy 前 `executeJavaScript` 加 `.is-leaving`（120ms 淡出 + 右移 6px），再用 `LEAVE_ANIM_MS + LEAVE_CAP_MS` 兜底强拆，渲染进程没响应也不会留下僵尸窗口。`prefers-reduced-motion: reduce` 下全部动画关闭、TTL 条改静态细线。
- **悬停**：`filter: brightness(1.03)` + 描边增强，不位移（窗口本身不能抖）；关闭按钮默认 `opacity:.35`，`#card:hover` 升到 1。
- **零外部资源**：无字体/图片/依赖，CSP 保持 `default-src 'none'; style-src 'self'; script-src 'self'; img-src 'none'`。

## 配置与提示音（0.4.0）

### 存储位置探测链

按序试，第一个**真的能写**的目录胜出（`mkdirSync(recursive)` + 写 `.write-probe` + 删；每步都记进 `probe`，失败带原文）：

| 序 | 候选 | 说明 |
|---|---|---|
| 1 | `%APPDATA%\dsh-notice-helper\config.json` | 首选；`APPDATA` 未设置时记 `path:null` 并跳过 |
| 2 | `$DSH_HOME\dsh-notice-helper\config.json` | `DSH_HOME` 缺省 `os.homedir()/.dsh`，**不硬编码用户名** |
| 3 | `os.tmpdir()\dsh-notice-helper\config.json` | 前两条都不可写时的兜底 |

选中目录同时承载自定义音 `sounds\`。探测结果原样出现在 `GET /config.probe` 与 `/status.config.probe`，**不许只报最终路径**。

### schema（契约）

```json
{
  "schemaVersion": 1,
  "enabled": { "flash": true, "sound": true, "card": true },
  "sounds": {
    "approval": { "type": "builtin", "id": "windows-notify" },
    "question": { "type": "builtin", "id": "windows-notify-generic" },
    "error":    { "type": "builtin", "id": "windows-exclamation" },
    "success":  { "type": "builtin", "id": "windows-notify" }
  },
  "card": { "ttlMs": 8000, "approvalTtlMs": 300000, "suppressWhenFocused": true, "prewarm": true, "theme": "follow" }
}
```

- **读**：逐字段容错合并 —— 缺字段补默认（0.10.0：旧 `config.json` 无 `success` 键时自动补 `windows-notify`，不动用户其它设置；0.13.1：无 `approvalTtlMs` 键自动补 300000）、类型不对回退默认、未知字段丢弃、`ttlMs` 夹到 `[3000,1800000]`（0.13.1 从 [3000,30000] 放宽，0=不自动收起）；`approvalTtlMs`（0.13.1）夹到 `[5000,3600000]`∪`{0}`（0=不自动收起，授权卡语义：超时自动收走且不产生 answered 记录——超时≠拒绝）；`card.theme`（0.8.3）只收 `follow|dark|light`，非法值回退 `follow` 并在 note 记一笔；发现的偏差拼进 `lastError`。
- **坏文件**：JSON 解析失败或根不是对象 → 改名 `config.bad-<ISO时间戳>.json`（冒号/点换 `-`）→ 用默认值继续，原因进 `configError`。**绝不抛给路由。**
- **写**：`config.json.tmp` → `renameSync` 覆盖；失败清理 tmp 并回 `{ok:false, reason:'write-failed', error}`。
- **优先级**：`env > config`，但 env（`DSH_NOTICE_CARD` / `DSH_NOTICE_CARD_TTL_MS` / `DSH_NOTICE_SUPPRESS_FOCUSED`）**只作测试覆盖**，`/status.config.effective` 逐项标来源。

### 五个路由

| 方法 | 路径 | 请求 | 成功响应 |
|---|---|---|---|
| GET | `/dsh-notice-helper/config` | — | `{ok, config, catalog:[{id,label,exists}], custom:[{id,name,bytes,addedAt}], configPath, configDir, probe, configError}` |
| POST | `/dsh-notice-helper/config` | 部分 `{enabled?, sounds?, card?}` | `{ok:true, config, changed:['enabled.sound',…]}`；非法 `{ok:false, reason:'invalid', detail}` |
| POST | `/dsh-notice-helper/preview` | `{scenario}` 或 `{sound:{type,id}}` | `{ok, mode, scenario, path, fallback?, error?}`；只试听，不闪窗/不弹卡/不写 `last*` |
| POST | `/dsh-notice-helper/sound` | `{name, dataBase64}` | `{ok:true, sound:{id,name,bytes}}`；失败 `{ok:false, reason}` |
| DELETE | `/dsh-notice-helper/sound?id=…` | — | `{ok:true, removed:{id,name,bytes,addedAt}, resetScenarios:[…]}`；不存在 `404 {ok:false, reason:'not-found'}` |

上传路由单独放宽到 **4 MiB**（base64 膨胀后），超限 413；`/event` 的 1 MiB 上限不变。方法不匹配 405 + `allow`，未知子路径 404。

### 事件与场景映射

`POST /event`（attention）按 `kind` 选场景，再按配置决定三件事，顺序仍是 flash → sound → card：

| kind | 场景 |
|---|---|
| `approval` | `sounds.approval` |
| `question` / `plan-review` | `sounds.question` |
| 其余（含 `other`） | `sounds.error` |

- `enabled.flash === false` → 不调闪窗，响应 `flash:false, flashSkipped:'disabled'`，**不写 `reason`**（禁用不是失败）。
- `enabled.sound === false` → `sound:'silent', soundSkipped:'disabled'`。
- `enabled.card === false` → `card:{spawned:false, reason:'disabled'}`；卡片 controller 在构造时捕获开关，所以配置改动后必须重建（`refreshCard`）。
- 声音失败仍回 200：`ok` 只反映闪窗；`soundOk`/`fallback` 单独看。

`POST /event {event:'complete'}`（0.9.0 建立、0.10.0 加主/子过滤）沿用同一条 flash → sound → card 链，但场景选择走下面的完成映射，不写 `count`/`kind` 中文。0.10.0 起宿主半先判 `identity.isSubagent`（见下「主/子身份判据」）：命中子任务时**整条链不执行**，直接回 `{notified:false,isSubagent:true,skipReason:'subagent'}`；下表只对主任务生效：

| `turn/end.reason.kind` | `outcome` | card `kind` | 声音场景（绑定） | 文案来源 |
|---|---|---|---|---|
| `completed` | `success` | `complete` | `success`（`windows-notify`，0.10.0 从 `approval` 独立） | `renderer.js KIND_BODY.complete` |
| `aborted` | `failed` | `failed` | `error`（`windows-exclamation`） | `renderer.js KIND_BODY.failed` |
| `blocked` | `failed` | `failed` | `error` | 同上 |
| `error` | `failed` | `failed` | `error` | 同上 |
| `max-tokens` | `failed` | `failed` | `error` | 同上 |
| `interrupted` | `failed` | `failed` | `error` | 同上 |
| `forked`（DSH 额外值，分叉种子） | `failed` | `failed` | `error` | 同上 |
| 其它 / 未拿到 reason | `unknown` | — | 不响、不闪、不弹卡 | `/status.completion.last.notified=false` |

**为什么不从 `api-session/status` 或 `api-session/error` 判**：前者载荷只有 `(sessionId, running:boolean)`（asar `dsh-session/src/index.ts` → `api-session/status`，类型声明 `session-types.ts:698`），后者注释明确只覆盖 `failed outside a durable turn position` 且载荷是 `message:string`（`session-types.ts:707-712`），都不带 `turn/end.reason.kind`。完整 reason 只在宿主 `session/event` 的 `turn/end` 事件里：`@deepseek-ai/dsh-session/src/index.ts:79,879-917,972-992` 定义了 `(session,event)` 载荷并向插件上下文派发；`@deepseek-ai/dsh-session/src/types.ts:203-238` 定义 `TurnEndReasonMap`；`@deepseek-ai/dsh-agent-loop/src/agent.ts:428` 在 `finally` 里 `append('turn/end',{turn,reason})`，而 `:274-287` 的 `kick()` 在 `turn()` 返回后才 `setPhase(idle)` → `api-session/status(false)` → 客户端绿点。宿主因此**先拿到 reason、后看到通知沿**。宿主半用 `ctx.on('session/event', listener, {global:true})` 全局订阅（约 50 个官方插件这样用，例 `@deepseek-ai/dsh-api-session-controller/src/index.ts:243`），把 `{session.id → reason.kind}` 存进有界 Map（上限 256，命中即删）；未知 reason 一律 `unknown`，绝不猜 `completed`。

**触发与去重**：页面半 `installCompletion()` 独立订阅 `ctx.uiSession.sessionStatus`， `completionUnread` 从无到有时 POST 一次 `complete`；已存在的绿点在订阅时只做基线不补发；绿点被清（用户回主视图）只从 `known` 移除以便下次重新布防，不发送 `clear`、不重复通知。待确认 `install()` 的 300ms 去抖、文案、`attention`/`clear` 链路完全未改，两条链各订阅各的 store、互不吞事件。页面半只发 `sessionId/title/theme/ts`，**不发 reason、不判成败**；宿主如果没缓存到 reason（例如插件加载晚于 turn/end、或 reason 已被消费），如实回 `unknown`，留 `/status.completion.last` 供诊断，不做「默认成功/失败」。0.10.0 绿点边沿去重逻辑**一行未改**；身份判断全在宿主半，页面半 completion payload 不带任何身份字段（自检断言）。

**主/子身份判据（0.10.0，`readSessionIdentity(session)`）**：绿点的 `sessionStatus.value` 只有 `running/pendingInteraction/completionUnread`，没有主/子信息，所以身份只能从宿主 `session/event` 的首参取——该首参就是**未包装的完整 Session**（dsh-session `index.ts:896-897,977-984,404-421`，`callback(...args)` 不包装；`readonly header` 恒在 :574）。判据优先级：① `session.header.origin==='subagent'`（权威，DSH/dsh-acp 都用这条）；② `session.origin==='subagent'`（SessionSummary 形状佐证）；③ `delegationDepth>0`（子层级佐证）；④ `mnemon-(task|run)-v1-<uuid>` id 前缀——**明确标注为辅助**（`source:'id-prefix(aux)',auxPrefix:true`），因为 mnemon 在 activation-owned 模式下会省略 origin（`dsh-mnemon/index.js:8548,13786-13790`），仅补充 header 路径，不对任意会话单凭前缀下结论。`parentSession` 单独出现**不判子任务**（普通分叉也可能保留）。每条判据的 `source` 都写进 `/status.completion.last.identitySource` 供真机核对。attention 链路（`handleAttention`）完全不读身份字段。

### 提示音播放链

1. 解析 `{type:'builtin'|'custom', id}` → `%SystemRoot%\Media\<name>.wav` 或 `<configDir>\sounds\<uuid>.wav`（`SystemRoot` 缺失退回 `windir` / `C:\Windows`，不写死盘符）。
2. `winmm.dll` 的 `PlaySoundW(str16 pszSound, intptr_t hmod, uint32 fdwSound)`，`fdwSound = SND_FILENAME(0x20000) | SND_ASYNC(0x1) | SND_NODEFAULT(0x2)`。koffi 的 `str16` 在 3.1.1 上直接可用（`koffi.alloc('char16_t')` 返回 BigInt，不能按下标写，别走那条路）。
3. `system-beep` / 文件不存在 / 调用抛异常 → `MessageBeep`，记 `fallback`；再不行 `mode:'silent'`。
4. **D6 照旧**：`PlaySoundW` 的 BOOL 不可信，`returned:false` 不等于失败；只有抛异常或文件不可读才算失败。

### 自定义音

- 只收 WAV：前 12 字节必须 `RIFF`…`WAVE`，解码后 `> 44` 且 `<= 2 MiB`；否则 `not-wav` / `too-large` / `too-small` / `empty`。
- 落盘名用 `crypto.randomUUID()`，原名只消毒（去 `\ / : * ? " < > |` 与控制符、截 80 字符）后进 `sounds\index.json` 供显示。
- `index.json` 同样 tmp + rename 原子写；写索引失败回滚 wav。
- 删除时若某场景正引用它 → 该场景回退默认内置音，响应 `resetScenarios` 列出来。

## 设置页（页面半，0.6.0）

宿主侧只提供 HTTP；界面全部在 `lib/client.js` 里（为什么不拆文件见 `DECISIONS.md` D12）。

### 注册方式

```js
exports.inject = ['sessions', 'uiSession', 'slots'];   // slots 是设置页额外要的

function registerSettingsPage(ctx) {
  if (!ctx.slots || typeof ctx.slots.inject !== 'function') return;  // 无 slots：静默跳过
  const React = loadReact();                                        // 懒加载，工厂作用域不 require
  const SettingsSection = makeSettingsSection(React);
  ctx.slots.inject('settings.section', function* () {
    yield ctx.slots.register(
      { name: 'settings.section', id: 'notice-helper', order: 60,
        label: () => '通知助手', inject: () => ({}) },
      SettingsSection,
    );
  });
}
```

- `apply()` 里 `registerSettingsPage(ctx)` 整段 try/catch，失败只 `console.warn`，**观测链路照旧安装**。
- React 在 `apply()` 内才 `require('react')`，工厂作用域保持零 `require`（`client-loader-sim` 的 ABI 断言依赖这一点）。
- 拿不到 `react` 或 `react.createElement`/`useState` → 一条 warn，不注册，不影响通知。

### 导航图标（0.8.2）

`registerSettingsPage()` 同一个 try 块里还注册官方槽位 `settings.section.icon`（DSH 0.2.2+）：`ctx.slots.inject('settings.section.icon', () => { const off = ctx.slots.register({ name:'settings.section.icon', id:'notice-helper' }, makeNoticeIcon(React)); return typeof off === 'function' ? off : () => {}; })`。注册 id 必须等于 section id `notice-helper`；没人注册时宿主保留默认齿轮，所以不做老宿主 fallback。图标走 `noticeIconSvg(owner)` 纯函数：主体 `M11 5 6 9H3v6h3l5 4V5z` + 两条声波弧，尺寸 `owner.size ?? 16`，描边仅 `currentColor`、`fill:'none'`，**不写任何颜色值/回退**，active/normal 由宿主 `--dsw-alias-*` 配色直接生效。两次 `inject` 的返回清理链进 `apply()` 的 dispose，插件卸载不泄漏；沙箱渲染不了页面，图标视觉待真机确认。

### 组件结构

`makeSettingsSection(React)` 返回函数组件 `SettingsSection`，内部只从 React 取 `useState/useEffect/useRef/useCallback` 与 `createElement`（写成 `h`），**不写 JSX、不引外部 CSS、不用全局 class 名**，全部内联 style 对象，颜色只走 DSH 真实设计令牌 `var(--dsw-alias-*)` / `var(--dsw-static-*)`，**不写回退值**（0.5.0 的 `var(--dsh-*, 浅色回退)` 在深色主题下黑字黑底，0.5.1 已改）。根节点带 `data-plugin="dsh-notice-helper"`。

状态：`config`（当前展示值）、`persisted`（服务端确认值，回滚基准）、`catalog`、`custom`、`meta`（`configPath`/`configDir`/`probe`/`configError`）、`status`（`loading|ready|error`）、`error`、`notice`、`uploading`/`deletingId`/`previewing`、`diagOpen`；`mountedRef` 挡住卸载后的 setState，`ttlTimerRef` 管 400ms 去抖。

### 三个分组（0.6.0）

`groupPlan(config)` 是**唯一**决定「细节区渲不渲染」的地方：每组 `showDetails === on`，该组总开关关掉时细节整块不挂载（不是置灰），只留一行 `offText`（灰字「已关闭：…」）。组顺序固定 `flash → sound → card`，`key` 与 `config.enabled` 字段一一对应。

| 分组 | 总开关 | 细节区 |
|---|---|---|
| 闪任务栏 | `enabled.flash` | 只有一段说明文字：`DSH 窗口在任务栏时就闪图标；被收进托盘时闪不到，只记一笔` |
| 提示音 | `enabled.sound` | 四行分场景下拉（+ 每行「试听」；0.10.0 加「任务成功」），下面「我的音频」列表与上传入口 |
| 桌面卡片 | `enabled.card` | 停留时长**数字输入框**两行（0.13.1，普通卡 3–1800s / 授权卡 5–3600s，0=不自动收起，400ms 去抖）+「DSH 在前台就不弹卡片」（`card.suppressWhenFocused`，默认开，缺字段按开算）+「预热常驻」（`card.prewarm`，默认开）+「卡片主题」三选一（`card.theme`，白色=light / 黑色=dark / 跟随主题=follow，默认 follow，0.8.3） |

### 六个交互

| 交互 | 请求 | 约定 |
|---|---|---|
| 组总开关（闪任务栏/提示音/桌面卡片） | `POST /config {enabled:{<key>}}` | 乐观更新：先改 `config`，成功后以响应体为准，失败回滚到 `persisted` 并显示一行错误；关掉即隐藏该组细节 |
| DSH 在前台就不弹卡片 | `POST /config {card:{suppressWhenFocused}}` | 只翻这一个字段；`toggleCardSuppress()` 里「缺字段 = 开」，第一次点击变关 |
| 卡片停留时长（0.13.1 改数字输入） | `POST /config {card:{ttlMs}}` / `{card:{approvalTtlMs}}` | 本地即时改，400ms 去抖；两行 number input（秒）：「卡片停留时间」3–1800s（0=不自动收起）、「授权卡停留时间」5–3600s 默认 300s；0.13.0 及以前的滑杆+刻度已删除（对齐问题随之消失）；`buildPatch` 逐字段 diff，approvalTtlMs 变更不触发 refreshCard（只影响下一张） |
| 卡片主题（0.8.3） | `POST /config {card:{theme}}` | 三选一「白色 / 黑色 / 跟随主题」，值分别 `light`/`dark`/`follow`，默认 follow；`changeCardTheme()` 只翻这一字段，`buildPatch` 只发 `{"card":{"theme":…}}`；宿主不改 `touchedCard`、不重建控制器，下一张卡生效 |
| 分场景提示音 | `POST /config {sounds:{<scenario>:{type,id}}}` 然后 `POST /preview {scenario}` | 下拉分组「内置系统音 / 我的音频」（只列 `exists !== false` 的内置音 + 全部自定义音），值编码成 `builtin:<id>` / `custom:<id>`；改选即保存并自动试听一次 |
| 上传 WAV | `POST /sound {name, dataBase64}` | `FileReader.readAsDataURL` 后截掉 `data:...;base64,`；成功只刷新列表并提示「已添加，可在下拉里选择」，**不自动选中** |
| 我的音频列表 | `DELETE /sound?id=<uuid>` | 先 `window.confirm` 一次；响应 `resetScenarios` 非空 → 「已把 N 个场景回退到默认音」 |
| 诊断信息 | 无（读 `GET /config` 的字段） | 默认折叠；展开显示 `configPath`、`configDir`、`configError`（有才显示，红）与 `probe[]` 每条的 `ok/error`（失败红） |

请求层 `request(method, path, body)`：`AbortController` + 8s 超时，统一返回 `{ok:false, reason:'timeout'|'network'|'bad-json'|'http-NNN'|..., detail}`，**永不抛出到渲染**；`status==='loading'` 显示「加载中…」，首次失败显示错误 + 「重试」。

### 纯函数与 `__test` 出口

`exports.__test = { buildPatch, clampTtlInput, groupPlan, toggleEnabled, toggleCardSuppress, toggleCardPrewarm, cardThemeValue, setCardTheme, CARD_THEME_OPTIONS, CARD_THEME_DEFAULT, NOTIFY_GROUPS, soundOptions, uploadErrorMessage, formatBytes, completionIds, COMPLETION_SOUND_KIND, SCENARIOS }`（`completionIds`/`COMPLETION_SOUND_KIND` 为 0.9.0 绿点纯函数与卡片 kind 常量；`SCENARIOS` 0.10.0 加入供离线证明第四个声音行）：

| 函数 | 语义 |
|---|---|
| `buildPatch(next, prev)` | 只返回与 `prev` 不同的字段（`enabled`/`sounds`/`card` 三层分别比），无变化 `{}`，无 `prev` 时整份下发 |
| `groupPlan(config)` | `[{key,label,hint,on,showDetails,offText}]`，顺序 `flash/sound/card`；`showDetails === (enabled[key] === true)`，缺字段即关；不改入参 |
| `toggleEnabled(config, key)` | 复制后翻一个组开关；`enabled` 缺失时先补 `{flash:true,sound:true,card:true}` 再翻 |
| `toggleCardSuppress(config)` | 复制后翻 `card.suppressWhenFocused`；缺字段按「开」处理，第一次翻成 `false` |
| `toggleCardPrewarm(config)`（0.8.0） | 复制后翻 `card.prewarm`；缺字段按「开」处理（`!== false`） |
| `cardThemeValue(config)`（0.8.3） | 读 `config.card.theme`，白名单 `follow\|dark\|light`，缺/非法值回 `follow`；不改入参 |
| `setCardTheme(config, value)`（0.8.3） | 复制后设 `card.theme`，非法值回 `follow`；只动 `card.theme` 一个字段 |
| `clampTtlInput(value)` | 数字化失败回 8000；夹到 [3000,30000]；向下取整到 500 的倍数 |
| `soundOptions(catalog, custom)` | `[{group:'内置系统音', items:[{id,label}]}, {group:'我的音频', items:[{id,label}]}]`，内置音丢掉 `exists:false`，第二组仅自定义音非空时出现 |
| `uploadErrorMessage(reason, detail)` | 五个 reason 的中文文案，其它 reason 带服务端 `detail` |
| `formatBytes(n)` | `0 B` / `512 B` / `1 KB` / `1.5 MB`（保留一位小数，整数不带 `.0`） |
| `completionIds(snapshot)`（0.9.0） | 从 `Map`/对象快照返回 `completionUnread===true` 的会话 id 集合 |
| `COMPLETION_SOUND_KIND`（0.9.0） | `{success:'complete', failed:'failed'}`；只用于选卡片 kind，声音场景由宿主 `scenarioForKind` 决定 |
| `SCENARIOS`（0.10.0） | `[{id:'approval'\|'question'\|'error'\|'success',label,hint}]`；设置页声音组据此生成四行（select + 试听），`buildPatch`/`normalizeConfig` 也遍历它；新行复用既有 UI 与 DSH 令牌 |

`docs/evidence/settings-sim.mjs` 用假 `window.__ModuleLoader__` 加载真实 `client.js` 覆盖这些纯函数、`exports.inject`、以及「无 slots / 无 react / 敌意 ctx 下 apply 都不抛」。0.6.0 增补：八个开关组合下 `groupPlan` 的 `showDetails` 必须与该组开关一致（关掉即不渲染细节）、`toggleCardSuppress` 的 patch 只有 `{"card":{"suppressWhenFocused":…}}`，并在去掉注释的源码上断言渲染半确实按 `group.showDetails` 分叉（`GROUP_DETAILS[...]` vs `groupClosed`）。**沙箱渲染不了页面：以上都只验证代码与数据流，界面观感/布局未验证。**

## 观察层的接口探测顺序（沿用，已实测可用）

1. `ctx.uiSession.pendingInteractions`（`{ getSnapshot, subscribe }`）——首选
2. `ctx.uiSession.sessionStatus` 的逐会话 `pendingInteraction`
3. `ctx.sessions` 快照里的 `pending[]`
4. 都没有 → `console.warn` 一条，功能静默关闭（不抛错）

每次变化 300ms 去抖，**只在「新增 key」或「数量归零」时发事件**（避免重复打扰）。

0.9.0 的完成通知**不进上面这条探测链**：它固定读 `ctx.uiSession.sessionStatus` 的逐会话 `completionUnread`，与待确认探测共用同一个 store 对象但各自订阅；没有 store 就只记一条 `page-report stage:'completion-install'`，绝不影响待确认链路。绿点不带结束原因，原因只能从宿主 `session/event` 来。

## 安装通道（互斥，红线）

包自带 `dsh.bundle.patch`，里面就是那条 insert 行。所以 profile 侧**只能选一条**通道：

| 通道 | 做法 | 何时用 |
|---|---|---|
| A. profile patch 手工块 | `docs/install.ps1` 往 `cordis.patch.yml` 追加带标记的 `- insert:` 块 | 本机当前用法（junction + 手工块，改代码即生效，不用重装） |
| B. bundle 栈 | 把 `dsh-notice-helper` 写进 profile `package.json` 的 `dsh.profile.bundles` | 走 `dsh plugin add` 那套的官方安装形态 |

A + B 同时存在 = 两个 host 半各注册一次 `/dsh-notice-helper` → 插件树整棵启动失败（「duplicate prefix route」）。`install.ps1` 会先读 `dsh.profile.bundles`，命中就只建 junction、不再追加手工块。

## 降级链

宿主半是三级链：**`electron` → `native`（koffi/user32）→ `none`**；页面半在宿主回报 `ok:false` 时用系统通知兜底。

| 环节 | 首选 | 降级 | 最终兜底 |
|---|---|---|---|
| 闪窗（宿主） | `BrowserWindow.flashFrame` | `user32.FlashWindowEx`（koffi） | `none` + `reason`（不假装成功） |
| 声音（宿主，0.4.0） | `PlaySoundW` 播配置的 wav | `MessageBeep`（`system-beep` / 文件缺失 / 抛异常） | 静音 |
| 声音（宿主，旧 `playBeep`） | WebAudio 短音 | `shell.beep()` → `MessageBeep` | 静音 |
| 提醒（页面） | 宿主闪窗+出声 | 宿主 `ok:false` → `new Notification`（`silent:true`） | `console.warn` 一次，不弹错 |
| 卡片（阶段 2，宿主） | 独立 Electron 置顶窗口 | 不弹卡片（闪窗 + 声音仍生效） | 页面半 `Notification`（由 `/event.ok` 决定） |

降级判定统一走 `/status.electron`、`/status.native` 与每个动作的 `ok`/`backend` 字段，不猜。**页面半只在 `ok === false` 或 `fetch` 抛错时兜底；`ok:true` 一律不弹**，否则一次提醒两声两弹。
