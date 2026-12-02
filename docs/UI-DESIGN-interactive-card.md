# dsh-notice-helper 互动卡片 · 设计契约

- 范围：`assets/card/`（index.html / card.css / renderer.js）+ `lib/card.js`（单卡合并）+ 宿主应答链路。0.x 现有结构（#accent / #head / #content / #meta / #ttl，数据流 textContent + IPC stdout）保持，增量改造。
- 硬边界（取证自源码，逐条已核）：
  1. `focusable:false` 不可改——所有互动必须是纯鼠标路径（main.cjs 现有 click/close 已证明可行；按钮点击同理，无需键盘）。
  2. CSP `img-src 'none'`——图标一律内联 SVG（index.html:21-51 已有 6 枚 kind glyph 模式可续）。
  3. 渲染安全现状是 textContent-only——**本契约全程不引入 innerHTML**，问题摘要与详情同为纯文本。
  4. 应答能力：approval→`answer('allowed-once'|'rejected')`；plan-review→`ctx.remote.userQuestions.answer()`（approve/decline 逐字应答）；question→不可卡片应答，仅引导回 DSH；complete/failed→无应答通道。
- 应答权限模型（卡片侧，防注入的第一道闸）：宿主下发的 payload 增加显式字段 `interactive: { actions: ['allow','reject'] }`（approval）或 `['approve','decline']`（plan-review）。卡片**只**在 `actions` 与 kind 都合法时渲染按钮区；字段缺失 = 纯通知旧形态。卡片自身不产生语义，语义全部来自宿主白名单。

## 一、总体布局

尺寸：宽 380 → **420**，高 120 → 可应答 kind **152** / 纯通知 kind **132**（constants.cjs 增 `CARD_WIDTH:420, CARD_HEIGHT_ANSWER:152, CARD_HEIGHT_NOTIFY:132`；geometry.placeCard 已按 size 参数定位，无需改算法）。主进程按 payload.kind 选高度，一次 resize。

```
420 宽
┌──────────────────────────────────────────┐
│ ❶ 4px 竖条 (accent, top:14 bottom:14)     │ ← 现有体系不动
│ ┌─ head ────────────────────────────────┐ │
│ │ 16px kind图标  标题(600,13px)    [×]  │ │ ← 不变，× 仍 hover 显形
│ ├─ body区（纯通知=现有两行；可应答见 §二）─┤ │
│ ├─ meta行：badge + 距离提示      N项/8s  │ │
│ ├─ 按钮区（仅可应答 kind）               │ │
│ └───────────────────────────────────────┘ │
│ ▁▁▁ TTL 进度条 (2px, 现有)                │
└──────────────────────────────────────────┘
```

## 二、三种可应答 kind 的差异化

### approval（待授权，420×152）
- body 区（现有两行 12px 正文不变）下加一行「命令摘要」：mono 12px、`-webkit-line-clamp:1`、文字 `var(--text-secondary)`——把待授权的具体动作（如命令名）从 body 拆出来单行等宽展示；数据复用 body 字段，卡片端按 kind 拆行渲染（仍是 textContent）。
- 按钮区（head 下方 body 下，meta 行之下，高 34px）：
  - 主按钮「允许一次」：bg `var(--accent)`（approval 琥珀 #f59e0b 现有 token 续用）、文字 `#111827`（固定深色字压琥珀底，两主题皆清晰，非主题变量允许）、radius 8、padding `0 14px`、高 30px、13px/600。
  - 副按钮「拒绝」：透明底、`1px solid var(--card-border-hover)`、文字 `var(--text-secondary)`、同尺寸。
  - 按钮间距 8px，右对齐；左端放「点击回到 DSH 回答 →」11px `var(--text-muted)`（保留手动路径）。
- 按钮 hover：主按钮 `filter: brightness(1.06)`、副按钮 `background: var(--surface-hover)`，均 140ms ease——与整卡 hover 语言一致。
- **防误触（核心风险控制）**，三层：
  1. **热区隔离**：#content 的整卡 click 回 DIR 逻辑**只在事件目标不在按钮区内时触发**（renderer 现有 closest('#close') 判断法推广到 closest('#actions')，按钮区 stopPropagation + 自身处理）。
  2. **安全边距**：按钮区距卡片底边 ≥12px、距左右边 ≥14px（卡片常驻屏幕边缘，防止边缘吸附误点）；主按钮**不靠卡边**，副按钮「拒绝」放在主按钮**外侧**（右端）——手从边缘扫入先碰到的是「拒绝」。
  3. **延时生效**：卡片出现后 **700ms 内按钮 disabled**（opacity .5 + cursor default），防止弹出瞬间手正好在位置上误点；TTL 照常走。
- 应答成功反馈态（§四）。

### plan-review（计划确认，420×152）
- 复用 approval 骨架，按钮换「同意执行」（主，bg `var(--accent)` plan-review 紫 #a855f7、文字 `#111827` 同理）/「需要修改」（副，同款描边钮）。
- 副文案：approve/decline 是 label 逐字应答，按钮文字即应答内容，**不许在卡片端改写**（改写=答非所问）；「需要修改」对应 decline。
- 无命令摘要行，正文区保持两行 body（计划摘要）。
- 防误触三层与 approval 相同；额外一条：plan 按钮 700ms 延时同规则。

### question（待回答，420×132，纯引导）
- 不渲染按钮区。现有两行 body 下不加任何内容，meta 行距离提示改为「点击回到 DSH 回答 →」（11px，`var(--text-muted)`，右下）。
- 视觉差异化：kind 图标已区分（问号）；badge（§三）为蓝色系文字。卡片形状/高度与纯通知一致，即「引导卡」。
- 多问题/多选场景：body 第一行前缀由宿主给「3 个问题待回答」类摘要文案（宿主生成，卡片不拼装）。

### complete / failed（420×132，保持纯通知）
- 无应答通道，布局不动；仅享受 §三 badge 与 420 加宽红利。complete 的 TTL 进度条可改「静态满宽 40% 渐隐」（完成类无需倒计时压迫感）——列可选档。

## 三、6 色 accent 体系的延续与 badge

- 竖条 accent：6 色（approval #f59e0b / question #3b82f6 / plan-review #a855f7 / other #94a3b8 / complete #10b981 / failed #ef4444）**原样保留**，含义唯一映射不动。
- 新增语义层用「同色系降饱和」：meta 行 badge（`KIND_LABEL` 文字：待授权/待回答/待确认/提醒/已完成/失败中断）改为 11px pill——`color: var(--accent)`、bg `color-mix(in srgb, var(--accent) 14%, transparent)`、radius 999、padding 1px 8px。识别度来自「竖条=边缘信号，badge=文字标签」两级，不新增第七种颜色。
- 「点击回到 DSH」meta 提示与 badge 同行左右分布（现有 #meta 结构不变，badge 替换 #label）。

## 四、应答后的卡片反馈态

状态机：`idle → sending(≤800ms) → success|failure-feedback`，全部在卡片内完成，不改窗口生命周期时长上限（宿主总时长 ≤2.5s 后隐藏，见下）。

- sending：点按钮瞬间——按钮文字不变、整卡按钮区 opacity .6、TTL 动画暂停（对应宿主停表）、卡内按钮加 CSS spinner（12px 旋转圆环，`border-top-color: currentColor`，内联 CSS 无资源）；禁点（防双击重复应答）。
- success：按钮区整块替换为一行结果反馈——
  - 允许/同意成功：「✓ 已允许」（green：complete 色 #10b981 文字 + 14% 底 pill，同 §三语言）；
  - 拒绝成功：「已拒绝」（`var(--text-secondary)` 灰 pill）。
  - 出现动画：height 不变内淡入 160ms ease-out；同时 TTL 进度条从剩余值改为「满宽 green/灰 → 1.2s 内 scaleX(0)」快速流光收尾。
- failure-feedback（宿主回执失败/超时 800ms 内未回）：按钮区恢复可点 + 卡片顶部一行 11px「应答失败，请回 DSH 处理」（`var(--text-secondary)`）——**失败不劫持用户**，卡片退化为引导态。
- 卡片隐藏：success 后宿主 1.4s 隐藏（有收尾动画）；用户立即点 × 或点击空白仍即时收。failed 类错误反馈后按正常 TTL 收。

## 五、hover 展开详情（可行性：可以做，但砍成「停 400ms 才展开」版）

- 结论：**支持展开，但不做即时展开**。理由：卡片常驻右下角、鼠标路过频繁，即时展开 = 误触放大器；且展开改变可视高度，需窗口 resize，快速进出会抖动。
- 方案：hover 满足 **400ms** 才请求展开（renderer 计时，防抖动）；展开 = 卡片高度 132/152 → +64px（body 区 line-clamp 2→6，纯文本），主进程 `setSize` 一次动画 160ms（EaseOutQuad）；TTL 暂停逻辑复用现有 hoverIn。mouseleave 立即收起（120ms）。展开宽度不变、按钮区位置不动（展开的是 body 高度，不是新增浮层）。
- 边界：question 类展开展示完整问题列表摘要（宿主给足 body 长度）；展开状态下点击空白区仍回到 DSH。

## 六、多卡片堆叠

- 现状：`lib/card.js` 单卡模型（新事件合并/替换旧卡，`current` 单记录 + `update()` 复用）。**不建议做真堆叠窗口**（多 Electron 窗口 = 多进程内存 + 各自 anchor 计算 + 关闭时序复杂化，收益低）。
- 设计：保持单卡，做「堆叠指示器」：
  - 新事件到达且当前卡在显示时，走现有 `update()` 通道刷新内容；若 kind/会话不同，meta 行 badge 右侧追加计数「+2」徽标（11px，`var(--text-secondary)`）。
  - 点击 +2 徽标 = 回 DSH 并展开通知中心（回到 DSH 现有 focus 行为），不在卡片端展开列表——卡片是「门铃」，不是「收纳盒」。
  - 视觉暗示：有多事件时 badge 前加一枚 6px 双层小图标（两枚叠层矩形 SVG，内联，`var(--text-muted)`）。

## 七、状态与边界清单（实现时逐条自检）

| 状态 | 表现 |
|---|---|
| loading（卡片首帧） | 无（现有 180ms 入场动画足够，不引入骨架） |
| hover | 现有 brightness(1.03) 保留；展开见 §五 |
| 按钮禁用 | 出现后 700ms + sending 中 + 宿主标记不可应答 |
| 应答失败 | §四 failure-feedback，卡片退化引导态 |
| TTL 到期 | 现有自动收（悬浮暂停逻辑保留） |
| 主题 | data-theme 跟随机制不动；新元素只用现有 CSS 变量 + color-mix(accent) |
| 窄屏/小屏 | 卡片固定 420，placeCard clamp 逻辑已有；≤440 宽屏幕退回 380 宽（constants 按工作区宽降档） |
| reduced-motion | 入场/流光/展开动画全部砍成 opacity 直切（现有 prefers-reduced-motion 块扩展） |
| 双击/连点 | sending 态禁点 + 宿主幂等（同一 pending 重复 answer 需宿主兜底拒绝，鲁班侧实现） |
| 键盘焦点 | 无（focusable:false 硬约束，不做键盘可达，依赖 DSH 主窗完成精确应答） |

## 八、三档汇总

**必须改**：① interactive actions 白名单字段 + 按钮区双层热区隔离（closest('#actions')）；② 700ms 防误触延时 + 副按钮「拒绝」外侧布局；③ 应答三态（sending/success/failure-feedback）+ 失败不劫持文案；④ question 明确为引导卡（无按钮 +「点击回到 DSH 回答 →」）。

**建议改**：① 宽 380→420、可应答卡高 152；② hover 400ms 展开 body 2→6 行；③ 多事件 +2 徽标与双层小图标；④ approval 命令摘要 mono 单行。

**可选**：① complete 卡 TTL 静态满宽渐隐；② 展开动画从 setSize 改 CSS transform（若 resize 抖动实测明显）；③ badge 底色从 color-mix 14% 微调到 10%。

## 九、给鲁班的实现注意

1. 全程 textContent；新 SVG 一律静态写在 index.html（6 glyph 现有模式），CSS 控制 display。
2. 按钮 disabled 三来源（延时/sending/白名单缺失）在 renderer 汇成单一 `state.answerState`。
3. payload 契约：`interactive.actions` 由宿主在 buildOutbound 里按 kind 白名单注入，卡片不做第二推断。
4. 宿主需要新 stdout 事件 `answered choice=<allowed-once|rejected|approve|decline>`（仿现有 `click`/`close` 行），卡片端 IPC 仿 preload 现有 api.click。
5. 埋点：/status.card 增加 lastAnswer { choice, latencyMs, ok } 三字段，方便后续 finish-gate 取证。
