# dsh-notice-helper 设置页 · UI 评审与优化方案

- 评审对象：`packages/dsh-notice-helper/lib/client.js:1238-2022`（UI_COLORS / UI 内联样式体系 + 设置页组件），导航图标 `client.js:1366-1403`。
- 评审方式：源码级 finish-gate（未运行、未截图）；每条给改动点、token、预期效果。
- 硬约束（沿用 0.5.0 教训，client.js:1238-1244 注释载明）：颜色只走 `--dsw-alias-*` / `--dsw-static-*`，禁止硬编码色值与回退值；不重写架构，仍为 React + 内联样式，只动视觉层与信息层级。

## 总评：HOLD（视觉层内可修复，无需动架构）

「太普通」的三个根因，对应必须改 M1–M4：

1. **无页头**：页面以三张同构白卡开场，与 DSH 原生设置页零差异；「通知助手」只活在左侧导航一行小字里，页面自身没有身份。
2. **无悬停/焦点态**：整页 100% 内联样式，伪类无法表达——按钮、下拉、滑杆、开关 hover 全部无反馈，这是「普通感」的最大单一来源，也违反状态齐全底线。
3. **无扫读锚点**：三组只有文字标题，开/关状态要读到 hint 才知道；提示音组 6 类信息（说明、4 行场景、我的音频、上传）平铺无子分区。

## 必须改

### M1 加页头识别区（新增 1 个节点，不动分组）
- 改动：`UI.root` 首部插入 header：左侧 28px 圆角方块（背景 `color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)`）内放现有喇叭波形 SVG（`NOTICE_ICON_BODY`/`NOTICE_ICON_WAVES`，16px，stroke currentColor 用 `var(--dsw-alias-state-business-primary)`）；右侧「通知助手」15px/600 + 副标「任务栏闪烁 · 提示音 · 桌面卡片」12px `var(--dsw-alias-label-secondary)`；header 下缘 `border-bottom: 1px solid var(--dsw-alias-border-l2)`，padding `12px 4px`，与下方间距 16px。
- 预期：3 秒内知道这是谁的页面、管哪三件事；副标即目录，替 hint 预告结构。

### M2 补齐交互状态（hover / active / focus-visible / disabled）
- 根因：内联样式写不了伪类。改法：`useEffect` 往 `document.head` 注入一次 `<style id="nh-settings-style">`（disposer 里移除），规则全部挂在现有根节点属性下：`[data-plugin="dsh-notice-helper"] …`，组件只需补 `className`。
- 规则（全部用已验证存在的 token）：
  - `.nh-btn:hover` → `background: var(--dsw-alias-bg-layer-2)`；`.nh-btn:active` → `background: var(--dsw-alias-interactive-bg-active)`；`.nh-btn:focus-visible` → `outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px`；disabled 保持现有 opacity .55。
  - `.nh-select:hover` → `background: var(--dsw-alias-bg-layer-2)`；`.nh-select:focus-visible` → 同上 outline。
  - 开关（button 元素）`:hover` 轨道加深：开启态 `background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 85%, transparent)`，关闭态 `var(--dsw-alias-interactive-bg-active)` 叠加 knob 阴影 `0 1px 3px rgba(0,0,0,0.3)`（阴影非主题色，允许）；`:focus-visible` 同上 outline。
  - 行 hover（`.nh-row:hover`）不加背景——设置页行不需要整行可点感，避免假 affordance。
- 预期：指针走到哪都有回应；Tab 键盘导航可见焦点。落地即从「原生页复制品」变成「有手感的插件页」。
- 防回归：settings-sim 的 UI_COLORS 色值断言扩展到注入的 style 块（正则禁止 `#hex`，仅 color-mix 包 token 例外）。

### M3 建立扫读锚点（组图标 + 关闭态降级 + 密度 + 对齐）
- 组图标：三组标题行左侧加 16px 线性 SVG（stroke currentColor，1.6，风格对齐导航图标）——闪任务栏=显示器、提示音=音符、桌面卡片=叠层浮窗；开启态 `var(--dsw-alias-state-business-primary)`，关闭态 `var(--dsw-alias-label-tertiary)`。
- 关闭态降级：组关闭时 groupTitle 颜色从 primary 降为 `var(--dsw-alias-label-secondary)`，「已关闭…」行前加 6px 圆点（`var(--dsw-alias-label-tertiary)`）——扫一眼三张卡，颜色深浅即知哪些渠道在岗。
- 密度：`UI.root` gap 12→16px，card padding 14→`16px 16px 14px`，groupTitle 行高保持 32px；呼吸感来自间距而非圆角阴影（不加阴影，贴原生）。
- 提示音组对齐：4 个场景行 label 列固定宽 72px（均为 3 字），hint 12px 挂 label 下，右侧下拉列垂直对齐成一条线（select min-width 180 保持）；「我的音频」子分区前加 `border-top: 1px solid var(--dsw-alias-border-l2)` + 12px 上边距，与场景行断开。
- 预期：扫读路径从「逐行读字」变「看图标与深浅 → 再下潜」。

### M4 加载/错误态具体化
- loading：现在的「加载中…」一行字换成骨架——三张骨架卡（高 64/96/96，`background: var(--dsw-alias-bg-layer-2)`，radius 10）+ pulse（opacity .55→1，1.2s ease-in-out infinite alternate）；`prefers-reduced-motion` 时静态 70% 不透明度。
- error：现有文案前加 16px 警示三角 SVG（`var(--dsw-alias-state-error-primary)`），「重试」按钮套 M2 的 hover 态并提为主按钮观感（文字 `var(--dsw-alias-state-business-primary)`）。
- 预期：加载 <300ms 也有结构感不闪变；失败态第一眼读出「出错了、能重试」。

## 建议改

- S1 反馈条 pill 化 + 自动消失：notice（role=status 已有）加 16px ✓/! 图标、背景 `color-mix(…state-success-primary 10%, transparent)`（error 同理）、radius 8、padding 6px 10px；成功 2.4s 后淡出（opacity 200ms，React 定时置 null），失败常驻。预期：保存结果不再是一行裸字，且不会永驻占位。
- S2 TTL 滑杆刻度：滑杆下方 11px `label-tertiary` 刻度 3s / 8s(默认) / 15s / 30s 四档；拖动中数值（现有 value）改 `var(--dsw-alias-state-business-primary)`。预期：滑杆从「裸条」变成有参照的控件。
- S3 卡片主题三选一改分段控件：高 28px 三格并排（白色/黑色/跟随），选中格 `background: var(--dsw-alias-bg-layer-2)` + `border: 1px solid var(--dsw-alias-border-l2)`，未选中文字 `label-secondary`；格内纯文字不放色样（黑白色样无法只用 token 表达，不放）。预期：三态一望即知，比下拉少一次点击。
- S4 诊断区精修：▸/▾ 文本箭头改 12px SVG `rotate(90deg)` transition 160ms；configPath/configDir 的 mono 值加 `background: var(--dsw-alias-bg-layer-2)`、radius 8、padding 8px 10px 成代码块底；「可写/不可写」前加 6px 状态点（success/error token）。预期：诊断更像「可折叠的工程面板」而不是散字。

## 可选

- O1 自定义音频行「删除」按钮常态 opacity .35、hover 1（危险操作退后一步）。
- O2 组图标 hover `transform: scale(1.06)` 120ms（纯点缀，不加也别拦）。
- O3 上传入口改虚线框 drop-zone 样式并支持拖拽 WAV——涉及宿主 drag-drop 事件，先不做。

## 给鲁班的实现注意

1. 伪类规则只允许走 M2 的注入 `<style>`，不要逐个 addEventListener 模拟 hover（会把逻辑搞复杂且难测）。
2. color-mix 仅用于「token 上叠透明度」，Chromium（Electron）已支持；若担心极旧内核，退路是只用 `bg-layer-2` 一档背景，不允许出现字面色值。
3. settings-sim 需同步断言：注入 style 的 id、色值 guard、骨架卡在 reduced-motion 下无 animation。
