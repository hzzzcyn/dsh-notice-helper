# 插件开发与部署手册

本文件写给「要在本机 DSH 桌面版里加一个页面插件」的人（含未来的我）。内容全部来自本机已装插件的实测取证，不是推测。

## 0. 红线：页面半不是 ESM，是 `window.__ModuleLoader__` 工厂（2026-11-19 事故）

页面半 `lib/client.js` 被宿主当**经典脚本**加载，不是 `import` 进来的模块。上一版按「纯 ESM、无构建步骤」写，装进 profile 一重启，**整个 web boot 失败**：

```
web boot: 1 entry did not activate
dsh-notice-helper: import failed (see console for the import error)
Uncaught SyntaxError: Unexpected token 'export'
  at dsh-app://app/plugins/??dsh-notice-helper/client.js&rev=58cd4adcbe68:36
```

崩溃日志：`C:\Users\<你的用户名>\AppData\Roaming\@deepseek-ai\dsh-desktop\logs\crash-2026-11-19T06-26-27-512Z-web-boot.log`（第 19–22 行）。

**正确样板（本机实测，照抄头部即可）**：`C:\Users\<你的用户名>\.dsh\profiles\desktop\node_modules\dsh-agent-desk\lib\client.js`。
同类样本还有 `dsh-context\lib\client.js`、`billion-context\dist\agent\dsh-native-client.js`、`dsh-pet\lib\client.js` —— 全部满足「文件内零顶层 `import` / `export`，末尾 `return module.exports`」。

```js
window.__ModuleLoader__.load({
  id: 'dsh-notice-helper',          // 必须等于包名
  factory: (require) => {
    'use strict';                   // 原来 ESM 隐含的严格模式，这里要自己写
    var module = { exports: {} };
    var exports = module.exports;

    // …业务代码…

    exports.name = 'dsh-notice-helper';
    exports.inject = ['sessions'];  // 页面半用到的服务名
    exports.apply = apply;
    return module.exports;
  },
});
```

- `require` 由宿主的加载器注入（`react` 之类从它拿）；不画 UI 的插件可以整个不用，参数留着不碍事。
- 导出只能走 `module.exports`：`name` / `inject` / `apply`。**任何 `export` 关键字都会让整棵插件树挂掉**。
- `inject` 填页面半服务名，实测合法值包括 `sessions`、`uiSession`、`slots`、`layout`、`uiWorkspace`（见 `dsh-agent-desk` / `dsh-mnemon` 的 `exports.inject`）。
- **`inject` 是硬约束，不是声明性注释**（2026-11-25 事故）：读取没有列进 `inject` 的服务会直接抛
  `cannot get property "uiSession" without inject`。这行异常发生在 `apply()` 第一句，外层 `try/catch` 只 `console.warn`，
  用户侧看到的就是「插件完全没反应」——连探测和订阅都没跑。**改任何 `ctx.xxx` 读取前，先回头补 `exports.inject`。**
- 改完必须三条都绿：`node --check lib\client.js` exit=0；`grep -nE '^\s*(import|export) ' lib\client.js` 零命中；`node docs\evidence\client-loader-sim.mjs` 全过（假加载器执行真文件，断言 id/factory/exports/一次 fetch）。
- 宿主半 `lib/index.js` 仍然是**正常的 ESM**（`export const name/inject/apply`），这两半的加载机制不一样，别互相抄。

## 1. 目录结构

```
packages/dsh-notice-helper/
├─ package.json          # 包清单：main=host 半，exports["./client"]=页面半，dsh.* 声明
├─ cordis.patch.yml      # 声明本包作为 bundle 插入 DSH 插件栈
├─ lib/
│  ├─ index.js           # host 半：ESM，export { name, inject, apply }
│  ├─ presenter.js       # 表现层：懒加载 electron，闪窗/声音（被 index.js import）
│  └─ client.js          # 页面半：window.__ModuleLoader__ 工厂（**非 ESM**，见第 0 节），观察待确认集合
└─ docs/                 # 设计、计划、状态、决策（本目录）
```

## 2. package.json 关键字段

```json
{
  "name": "dsh-notice-helper",
  "version": "0.2.1",
  "type": "module",
  "main": "lib/index.js",
  "exports": { ".": "./lib/index.js", "./client": "./lib/client.js" },
  "files": ["lib"],
  "os": ["win32"],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "inject": ["@deepseek-ai/dsh-client-connection"], "platform": "web" }
  },
  "peerDependencies": {
    "@deepseek-ai/dsh-client-connection": "^0.2.0-rc.1",
    "@deepseek-ai/dsh-host-webserver": "^0.2.0-rc.1"
  }
}
```

- `dsh.bundle.patch` —— 声明本包是 bundle，安装后自动进插件栈（`dsh-pet`、`dsh-context`、`billion-context` 都这么写）。
- `dsh.client` —— 声明页面半的注入依赖与平台；浏览器侧会按 `exports["./client"]` 取到文件，但**按经典脚本执行**（`window.__ModuleLoader__.load`，见第 0 节），不是把它当 ESM `import`。
- `peerDependencies` 里列的是**运行时由宿主提供**的包，不要写进 `dependencies`（否则会装一份自己的副本，`ctx` 服务对不上）。

## 3. cordis.patch.yml

```yaml
# 把本包作为插件插入 DSH 插件栈；id/name 都用包名。
- insert:
    - id: dsh-notice-helper
      name: dsh-notice-helper
```

删掉这个块就等于卸载（`dsh-context` 的 patch 文件只有这三行，可作为最小样例）。

## 4. host 半写法（实测范式）

```js
export const name = 'dsh-notice-helper';
export const inject = [];          // 需要别的服务时写名字，如 ['sessions']

export function apply(ctx) {
  try {
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/dsh-notice-helper',
      handler: async (req, res) => {
        // 这里就是 Node 的 http req/res，自己读写；异常必须自己吞掉
      },
    }));
  } catch (e) {
    ctx.logger?.warn?.(`[dsh-notice-helper] apply failed: ${e?.message ?? e}`);
  }
}
```

要点（全部来自 `dsh-pet/lib/index.js:5437` 的实测实现）：

- `ctx.webServer.register({ kind: 'prefix', path, handler })` 用 `ctx.effect(...)` 包住，卸载时自动注销。
- `handler` 拿到的是原生 `(req, res)`，需要自己 `readBody` / 写响应头；`dsh-pet` 的做法可照抄：`readBody` 累积 chunk、上限 1 MiB、超限返回 413。
- 响应统一 `{ ok: true, value }` / `{ ok: false, reason }`，`content-type: application/json; charset=utf-8`，`content-length` 用 `Buffer.byteLength`。
- 路由前缀建议带一段随机后缀（`dsh-pet` 用 `/dsh-pet-7340`），避免与其他插件撞路径。
- `ctx.logger.info/warn` 是唯一该用的日志出口。

## 5. 表现层：怎么拿到 Electron 窗口

```js
import { createRequire } from 'node:module';

let electron;                      // 懒加载，失败也不影响路由
function getElectron() {
  if (electron !== undefined) return electron;
  try {
    electron = createRequire(import.meta.url)('electron');
  } catch {
    electron = null;
  }
  return electron;
}

function pickWindow(win) {
  const { BrowserWindow } = getElectron() ?? {};
  if (!BrowserWindow) return null;
  const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible());
  if (all.length === 0) return null;
  const area = (w) => { const b = w.getBounds(); return b.width * b.height; };
  return all.sort((a, b) => area(b) - area(a))[0];
}
```

- **是否能 `require('electron')` 取决于 host 半跑在哪个进程**。部署后第一件事：`GET /dsh-notice-helper/status` 看 `electron.available`；为 `false` 就按降级链走（见 `ARCHITECTURE.md`）。
- `win.flashFrame(true)` 是 Electron 内建能力，同进程调用，不需要传 HWND、不受跨进程限制、不会触发 UIPI。
- 已确认：本机所有已装插件都没有做过任务栏闪烁（`node_modules` 全量 grep `flashFrame|setOverlayIcon` 无命中），所以没有现成范例可抄，只能自己写。

## 5.1 宿主半拿不到 `electron` 怎么办（2026-11-19 真机结论）

**事实**：DSH 桌面版（`<DSH 安装目录>\DeepSeek Harness.exe`）把插件宿主当**纯 Node** 跑 —— 宿主进程带 `ELECTRON_RUN_AS_NODE`，`require('electron')` 直接 `Cannot find module 'electron'`，`/status.electron.available=false`，`windows=[]`。这不是装错，也别指望重启能好。

证据（本机源码级）：
- `dsh-pet\src\host\open-target.test.ts:71` 注释写明「宿主必须用 `process.versions.electron` 判定形态（桌面应用以 `ELECTRON_RUN_AS_NODE` 跑）」；
- `dsh-pet\src\host\helper\child.ts:59-67` 有 `delete env.ELECTRON_RUN_AS_NODE;`，注释「宿主自己可能就是个 Electron 应用」。

**不要抄 dsh-pet 的做法**：它为这事另 spawn 一个 `electron.exe` 子进程再走 CDP。代价是进程管理、崩溃回收、杀软误杀、版本漂移，为一个「闪一下任务栏」不值。

**改用 DSH 自带的 koffi 直接打 `user32.dll`**（koffi v3.1.1 在 `resources\app.asar.unpacked\dsh\node_modules\koffi`，Node-API 实现，ABI 稳定，**不要往自己 `dependencies` 里加**）：

```js
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const koffi = require('<DSH 安装目录>/resources/app.asar.unpacked/dsh/node_modules/koffi/index.cjs');
const user32 = koffi.load('user32.dll');

// 枚举窗口：回调必须 proto -> koffi.pointer(proto) -> register -> 用完整 -> unregister
const EnumProc = koffi.proto('bool EnumWindowsProc(intptr_t hwnd, intptr_t lParam)');
const EnumWindows = user32.func('bool __stdcall EnumWindows(intptr_t lpEnumFunc, intptr_t lParam)');
const cb = koffi.register((hwnd) => { /* 收 hwnd（纯 number），返回 true 继续 */ return true; }, koffi.pointer(EnumProc));
try { EnumWindows(cb, 0); } finally { koffi.unregister(cb); }

// 闪窗：结构必须按类型传给 FlashWindowEx，dwFlags=0x07 是 FLASHW_ALL|FLASHW_TIMER
const FlashInfo = koffi.struct('DshNoticeFlashInfo', { cbSize: 'uint32', hwnd: 'intptr_t', dwFlags: 'uint32', uCount: 'uint32', dwTimeout: 'uint32' });
const FlashWindowEx = user32.func('bool __stdcall FlashWindowEx(DshNoticeFlashInfo *pfwi)');
FlashWindowEx({ cbSize: koffi.sizeof(FlashInfo), hwnd, dwFlags: 0x07, uCount: 3, dwTimeout: 0 }); // 停止：dwFlags=0

user32.func('bool __stdcall MessageBeep(uint32 uType)')(0x40); // MB_ICONASTERISK
```

四条硬要求（都是踩过的）：

1. **`FLASHW_TIMER`（0x07），不是 `FLASHW_TIMERNOFG`**。前台窗口用 TIMERNOFG 等于「本来就在前台，不用闪」，你会把「能用」误判成「不能用」。
2. **句柄一律声明 `intptr_t`**，koffi 才回纯 JS number；用 `void *` 会得到外部指针对象，`pid === process.pid` 这类比较全废。
3. **结构传 `FlashInfo *`**，把普通对象塞给 `void *` 抛 `TypeError: Unexpected Object value, expected void *`。结构名取唯一名字（本包用 `DshNoticeFlashInfo`），koffi 的类型表是进程级的，撞名会互相污染。
4. **`koffi.unregister(cb)` 必须写在 finally 里**，漏了就是回调泄漏。

koffi 路径按「环境变量 → `process.resourcesPath` → `dirname(process.execPath)\resources` → 本机安装兜底常量」四级解析，逐个 try 并把失败原文拼进 `/status.native.error`（**加载失败只能说"本进程加载不到"，不能断言 koffi 不存在**）。

**别拿沙箱结果当结论**：在 DSH 的 shell 里调 `FlashWindowEx` 会 `return false` / `errno 87`，这是沙箱假象；普通进程实测同机 `ok=true`、肉眼可见闪。用例里断言「`ok` 与 `reason` 自洽」，不要断言「一定闪得成」。

## 6. 安装到 desktop profile

**用脚本，别手敲**（手敲过一次 patch 编码、一次三参数 `Join-Path` 都踩了）：

```powershell
# 预演（只读，不动任何文件）
powershell -NoProfile -ExecutionPolicy Bypass -Command "& '<repo>\docs\install.ps1' -DryRun"
# 安装（junction + 两份备份 + patch 追加一个带标记的 insert 块）
powershell -NoProfile -ExecutionPolicy Bypass -Command "& '<repo>\docs\install.ps1'"
# 卸载（删 insert 块 + 删 junction，同样先备份）
powershell -NoProfile -ExecutionPolicy Bypass -Command "& '<repo>\docs\install.ps1' -Uninstall"
# 然后重启 DSH 桌面程序（当前会话会断，历史保留）
```

脚本做四件事，多一件都不做：① 校验 profile / patch / `node_modules` / 包清单存在；② `mklink /J node_modules\dsh-notice-helper` → 仓库包目录（已存在且指向别处就报错退出）；③ 把 `cordis.patch.yml`、`package.json` 备份成 `*.bak-yyyyMMdd-HHmmss`；④ 往 `cordis.patch.yml` 追加标记块：

```yaml
# >>> dsh-notice-helper (installed by docs/install.ps1) - delete this block to uninstall
- insert:
    - id: dsh-notice-helper
      name: dsh-notice-helper
# <<< dsh-notice-helper
```

安装/卸载在临时 profile 上做过 roundtrip：`cordis.patch.yml` 装完再卸 **字节完全一致**（12303 → 12303，`-eq` 判定 True），junction 已消失。

**只走一条挂载通道 —— 这是红线。** 本包的 `cordis.patch.yml` 里本来就有一条同样的 insert 行（`dsh.bundle.patch` 层）。如果 profile 的 `package.json` 又把 `dsh-notice-helper` 写进 `dsh.profile.bundles`，两层的 insert 会各挂一次 → 启动时两个 host 半都注册 `/dsh-notice-helper` 前缀 → 插件树整棵失败（「duplicate prefix route」）。`install.ps1` 已内置互斥检查：只要 `dsh.profile.bundles` 里有这个名字，就不再追加手工块。**不要**同时手工往 `dependencies` + `bundles` + patch 里都写。

**注意**：本机 `<本地目录>\dsh-notice-helper` 是仓库的目录联接，别按那个路径去改 profile。

## 7. 自检与验收（每次改完都跑）

| 检查 | 命令 / 动作 | 期望 |
|---|---|---|
| 路由活着 | `(Invoke-RestMethod 'http://127.0.0.1:<port>/dsh-notice-helper/status') \| ConvertTo-Json -Depth 6` | 200 + JSON；`electron.available`、`native.available` 各是 `True`/`False`，`runtime` 七字段齐全（不许 null/缺字段） |
| 闪窗 | `Invoke-RestMethod -Method Post -ContentType 'application/json' -Body '{"event":"attention","count":1,"title":"测试"}' 'http://127.0.0.1:<port>/dsh-notice-helper/event'` | `ok:True flash:True`，`backend` 是 `electron`/`native`，`flashAction:'start'`；**肉眼看到任务栏按钮闪烁** |
| 清除 | 同上，body `{"event":"clear"}` | `flash:True`（停得掉），`flashAction:'stop'`；闪烁停止 |
| 提示音 | 看 attention 响应的 `sound` 与 status 的 `lastSound` | `sound` ∈ `webaudio`/`beep`/`native`/`silent`，如实；`lastSound.confirmed` 仅 WebAudio 真返回 `ok` 时才 True |
| 降级链（离线） | `node docs\evidence\presenter-sim.mjs` | 73 项全过，落 `docs\evidence\presenter-sim.log`（含 native 成功 / koffi 加载失败 / `no-window` 三条路） |
| 路由+status 字段（离线） | `node docs\evidence\router-sim.mjs` | 68 项全过，落 `docs\evidence\router-sim.log`（含 `/status.native`、`/status.runtime` 断言） |
| 真 presenter（纯 node） | `node docs\evidence\router-real-node.mjs` | 25 项全过，落 `docs\evidence\router-real-node.log`；只断言「如实」，不断言「一定闪得成」 |
| 页面兜底通知 | `node docs\evidence\client-loader-sim.mjs` | 43 项全过，落 `docs\evidence\client-loader-sim.log`（`ok:false` 弹、`ok:true` 不弹、`denied` 静默一次、`default` 只申请一次） |
| 出错时 | body `{"event":"nope"}` / 空 body / 非 JSON | 仍回 **200** + `{ok:false,reason:'bad-request'}`，DSH 日志无堆栈 |
| 页面半 ABI | `node --check lib\client.js`；`Select-String -Pattern '^\s*(import\|export)\s' lib\client.js`；`node docs\evidence\client-loader-sim.mjs` | 前两条 exit=0 / 零命中；sim 43 项全过并落 `docs\evidence\client-loader-sim.log` |
| 不干扰 | 手动跑一轮真实审批 | DSH 不崩、无控制台报错、无端口残留 |
| 可卸载 | `install.ps1 -Uninstall` + 重启 | DSH 正常启动，只是不再提醒 |

端口 `<端口>` 是当前 GUI 的端口，DSH 重启后可能变；用 `ctx.webServer.getOrigin()` 或 `ctx.webServer.port` 取真实值。

## 8. 已知坑（本机实测）

1. **杀软**：Symantec Endpoint Protection 会把自编 exe 判 `Heur.AdvML.B` 并隔离，且静默拦截写 `%APPDATA%`/`%TEMP%`、拦截托盘图标显示。→ **不要落地 exe**；插件方案天然绕开。
2. **DSH 沙箱**：在 DSH 的 shell 里写工作区外路径会被拒（只允许会话自己的 temp）；跨进程 `FlashWindowEx` 在沙箱内一律 `err=87`，**这是沙箱假象，不能据此判断 API 能力**（非沙箱实测同机器 `ok=true`）。
3. **陈旧句柄**：DSH 重启后窗口句柄全变，拿旧 HWND 调 Win32 必 `err=87`（`IsWindow=false`）。用 Electron 的 `BrowserWindow` 对象就没有这个问题。
4. **DSH 升级**：升级后 `cordis.patch.yml` 的 insert 块可能要重跑（`capability-menu` 有先例）。
5. **包清单陷阱**：`files` 里必须包含 `lib`，否则 npm pack 后 `./client` 解析不到；`type: "module"` 下 host 半用 ESM，不要写 `require`（用 `createRequire`）。
6. **`app.asar` 不可读**：`<DSH 安装目录>\resources\app.asar` 是单个 213 MB 文件，`Get-Content`/grep 都打不开；要找 DSH 内部行为只能从 `node_modules` 里已装插件的实现反查，或从 asar 里解包（会动安装目录，本机禁止）。
7. **只有 Windows PowerShell 5.1，没有 pwsh 7**：`$PSVersionTable` = 5.1.22621.7649，`C:\Program Files\PowerShell\7\pwsh.exe` 不存在（DSH 的 `pwsh` 工具实际调 `powershell.exe`）。所以脚本一律按 5.1 写：`Join-Path` 只接受 **2 个**位置参数（`Join-Path $a 'b' $c` 报 `A positional parameter cannot be found that accepts argument '<c>'`，要写成 `Join-Path (Join-Path $a 'b') $c`）；`$PSScriptRoot` 在 `param()` 默认值里为**空**，要在 param 之后用 `if (-not $x) { ... }` 补。
8. **profile 的 `cordis.patch.yml` 是纯 LF、UTF-8 无 BOM**：`AppendAllText` 一定要用 `New-Object System.Text.UTF8Encoding($false)` 并只写 `` "`n" ``，否则装完再卸不回去（实测残留 1 个 `\r\n`，长度 12303→12305）；`Set-Content -Encoding utf8` 会加 BOM，别用。**也别用 `Get-Content` 读改写它**——PowerShell 5.1 会按 GBK 解码出乱码；要读用 `[System.IO.File]::ReadAllText`。
9. **413 不要 `req.destroy()`**：超限时直接 `destroy` 会让客户端只看到 socket reset，拿不到 413 响应体。正确做法是 `req.pause()` + reject，然后回 `413` 并带 `connection: close`（本轮实测 1 MiB+32 字节 → `413 payload-too-large`）。
10. **自检必须能区分「设置了」和「生效了」**：`flashFrame(true)` 返回 `undefined`，只说明调用没抛；`executeJavaScript` 是异步的，必须 `.then` 拿到真返回值（`'ok'` / `'suspended'` / `'no-audiocontext'`）才敢在 status 里写 `confirmed: true`。上一次就是「自检报成功但其实没生效」白折腾半天。
11. **离线自检怎么接进路由层**：给 `createPresenter` 留 `electronLoader` 注入口；路由层自检用 `module.register()` 的 `resolve` 钩子把 `lib/presenter.js` 重定向到 stub。stub 必须在调用时**动态**读 `globalThis.__presenterStub` 配置（在 `createPresenter` 里把对象拍成快照会让后续改配置全部失效）。
12. **npm 缓存目录在工作区外**：`npm pack`/`install` 会因 `C:\Users\<你的用户名>\AppData\Local\npm-cache\_logs` 不可写而失败（`npm error Log files were not written ...`）。沙箱内跑 npm 一律加 `--cache "<工作区内路径>"`。
13. **页面半写成 ESM 会拖垮整个 web boot（2026-11-19 事故）**：`export const inject = [...]` 一行就让 `web boot: 1 entry did not activate` + `Uncaught SyntaxError: Unexpected token 'export'`，DSH 界面整体打不开。根因见第 0 节：页面半是 `window.__ModuleLoader__.load({id, factory})` 工厂，不是模块。**写任何插件 client 代码前，先抄一个已装插件的头部**（`dsh-agent-desk\lib\client.js`），别凭印象写。`type: "module"` 只对宿主半 `lib/index.js` 生效。
14. **`ELECTRON_RUN_AS_NODE` 会污染"形态判定"**：普通 node 子进程从 DSH 宿主继承同一个环境变量，所以 `Boolean(process.env.ELECTRON_RUN_AS_NODE)` 在纯 node 里也可能是 `true`。判电子形态要同时看 `process.versions.electron`（为 `undefined` 就不是 Electron 主进程）。`/status.runtime.electronRunAsNode` 只如实报环境变量。
15. **koffi 的类型/回调三件套别简写**：`koffi.proto` → `koffi.register(fn, koffi.pointer(proto))` → `finally koffi.unregister(cb)`；`proto.pointer` 是 `undefined`（抛 `TypeError: Unexpected Undefined value as type specifier`）。结构体要按 `Struct *` 声明函数参数，塞普通对象给 `void *` 会抛 `TypeError: Unexpected Object value, expected void *`。
16. **闪窗/响铃的"成功"只能是"没报错"**：`FlashWindowEx` 返回 bool 可判；`MessageBeep` 只把请求交给系统，听不听得见无从验证 —— 所以 `lastSound.confirmed` 对 native 恒 `false`，别在文档里写成"已响"。
17. **读未声明的 inject 服务会让 `apply()` 静默死掉（2026-11-25 事故，比 ESM 那条更隐蔽）**：`exports.inject = ['sessions']` 却读 `ctx.uiSession` → `cannot get property "uiSession" without inject`，异常发生在 `apply()` 第一步，被外层 `try/catch` 吞成一句 `console.warn`；用户侧表现为「插件完全没反应」，宿主 `/status` 也一切正常（路由是宿主半的，跟页面半死活无关）。**判据：插件装上但功能全哑 → 先确认页面半 `apply()` 有没有真的跑完，别从表现层往下查。**
18. **PowerShell `Set-Content -Encoding UTF8` 在 5.1 会写 BOM**：`package.json` 带 BOM 会让 Node 22 ESM 直接 `Invalid package config`，所有 ESM 自检起不来。改 JSON/JS 一律 `[IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($false)))`。
19. **浏览器可能缓存不带 `rev` 的页面半 URL**：`dsh-app://app/plugins/??dsh-notice-helper/client.js`（无 `&rev=`）与带 rev 的是两条 URL，缓存命中会造成新旧实例并存 —— 表现为事件照发但诊断上报丢。怀疑时看 `/status.pageLog` 与 `lastEvent` 是否对得上。
