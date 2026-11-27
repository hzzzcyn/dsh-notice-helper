# 交接（HANDOFF）

## 一句话状态

方案已从「独立 exe」切到「DSH 插件内实现」，文档已改完，代码待写（`lib/index.js` + `lib/presenter.js` + `cordis.patch.yml`）。

## 接手先读

1. `docs/DECISIONS.md` —— 为什么废弃 exe（别回头再写 exe）
2. `docs/ARCHITECTURE.md` —— 三层结构与协议
3. `docs/PLUGIN-DEV.md` —— 怎么装、怎么写 host 半、怎么验收
4. `docs/PLAN.md` —— 当前阶段与验收标准

## 恢复步骤

```powershell
# 1) 确认没装旧版（应该什么都没有）
Get-Item "C:\Users\<你的用户名>\.dsh\profiles\desktop\node_modules\dsh-notice-helper" -ErrorAction SilentlyContinue
Select-String "dsh-notice-helper" "C:\Users\<你的用户名>\.dsh\profiles\desktop\cordis.patch.yml"

# 2) 装 junction + patch + dependency，然后重启 DSH 桌面程序
#    详细命令见 docs/PLUGIN-DEV.md 第 6 节

# 3) 自检
curl.exe http://127.0.0.1:<端口>/dsh-notice-helper/status

# 4) 触发
curl.exe -X POST http://127.0.0.1:<端口>/dsh-notice-helper/event -H "content-type: application/json" -d "{\"event\":\"attention\"}"
```

## 已知待办

- `lib/index.js`：路由层（校验 + 转发 + `/status`）
- `lib/presenter.js`：`flashFrame` / 声音 / 降级链
- `lib/client.js`：`ENDPOINT` 从 `http://127.0.0.1:<本地端口>/event` 改为 `/dsh-notice-helper/event`，`mode:'no-cors'` 去掉，失败时打一条 `console.warn`
- `cordis.patch.yml`：三行
- 装进 profile 并端到端验收

## 环境备忘

- 仓库：`<工作区>\projects\dsh-notice-helper`；`<本地目录>\dsh-notice-helper` 是它的**目录联接**，别当成两个仓库。
- 不要改 `<DSH 安装目录>\` 下任何文件（安装目录，`app.asar` 是单文件 213 MB，改了就毁）。
- DSH 桌面版窗口：Electron，类名 `Chrome_WidgetWin_1`，主进程名 `DeepSeek Harness`；重启后 hwnd 全变，别缓存句柄。
- 沙箱内写不了 `%APPDATA%`/`%TEMP%`（除会话自己的 temp），跨进程闪窗一律 87 —— 都是沙箱假象。
- SEP 在跑，读不到策略；自编 exe 会被判毒。
- 当前 GUI 端口 `<端口>`（重启可能变，用 `ctx.webServer.getOrigin()` 取）。
