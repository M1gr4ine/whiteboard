# 白板（Whiteboard）演进路线与待修清单

本文档记录白板 V1 上线后发现的实机缺陷与后续迭代规划，便于按优先级快速跟进。

---

## 已完成重点修复与里程碑

### 1. [已修复] P0 · HUD 贴屏幕边缘后再拖走偶发卡死（`白板 · HUD (未响应)`）

- **根因复盘**（涉及 `apps/desktop/src-tauri/src/main.rs` 与 `packages/web/src/components/HudModeView.tsx`）
  1. **模态拖拽循环内重入 WebView2 / `SetWindowPos`**：旧实现调用 `window.start_dragging()` 进入 Win32 模态拖拽循环，拖拽途中鼠标短暂停顿超过 `180ms` 时，后台线程提前在模态循环内调用 `hud_window.eval(...)` 与 `SetWindowPos`，与 WebView2 STA 发生重入死锁。
  2. **拖拽期间悬停扩缩窗竞争**：悬停卡片收起延迟定时器（`275ms`）未在起手拖拽时清理，导致拖拽途中触发 `set_hud_mode` 争抢窗口几何状态。
- **落地方案**
  1. **Windows 宿主非模态光标跟踪**：移除 Windows 端模态 `start_dragging()` 与 `WindowEvent::Moved + 180ms` 猜测逻辑，改为 `GetCursorPos` + `GetAsyncKeyState(VK_LBUTTON)` 非模态跟踪，所有 `SetWindowPos` 与松手贴边统一经 `run_on_main_thread` 在 UI 主线程串行执行。
  2. **前后端严格拖拽互斥**：维护 `is_dragging` 原子门控与 `whiteboard-hud-drag-ended` 事件，拖拽期间完全屏蔽 `set_hud_mode`、`HudAgentHoverCard` 悬停展开及收起定时器。

### 2. [已落地] 宿主原生 `AgentDriver` + 彻底零全局 MCP 架构（`packages/server/src/drivers`）

- **可插拔原生宿主驱动**：生产服务默认接入 `HostAgentTransport`，内置 `CodexAppServerDriver`（`codex app-server` stdio JSON-RPC，支持 Windows MSIX/PATH 自动寻址、动态模型枚举、`gpt-6.2-astra` 读写与 `gpt-6.2-sol` 只读沙箱并发/冷恢复）、通用 `AcpDriver`（`agy acp` / `dsh --profile acp`）与 `ClaudeStreamDriver`（`claude -p --input-format stream-json`）。
- **零全局 MCP 闭环**：回合末通过宿主解析协议流与尾部 `whiteboard-receipt` 结构化回执代写发帖/拍板（含 `UNREAD_BOARD_UPDATES` 诚实续轮审阅）；回合中途自动同步工作区只读看板镜像 `.whiteboard/run-<runId>.md` 并幂等写入 `.git/info/exclude`。

### 3. [已落地] 主流智能体插件/侧边看板、默认角色精简与 Swarm 审查裁决门禁

- **主流智能体集成与一键装卸**：新增 `packages/plugins/`（Antigravity + Codex 统一单文件内嵌侧边看板、DeepSeek `skill_only` 技能）与设置页本地客户端探测及一键安装/更新/卸载。
- **默认角色精简与设置页对齐**：内置角色由 8 个合并为 5 个（`tech-lead` 合并架构师、`reviewer` 合并事实审查与测试验收），附旧库一次性幂等迁移；设置页下拉框统一列宽防撑宽并取整配额百分比。
- **实时工作活动卡片 & Swarm 审查强制回流主导人**：新增托管驱动实时步骤/思考流推送；Swarm 模式下审查/测试岗位及所有非主导人 `changes-requested` 强制仅路由至主导人裁决（防过度防御与无限返工拉锯），并修复复核中途新帖到达触发二次 `UNREAD_BOARD_UPDATES` 误杀回合的问题。

### 4. [已落地] 实时文件夹底部停靠、向下收拢耳条与 Swarm 图谱真动态流转（`packages/web`）

- **实时工作卡片底部连续停靠（`LiveWorkingFolderStack` + `ChatComposer`）**：将 `LiveWorkingFolderStack` 从滚动消息流内部移出，经 `ChatComposer` 顶边停靠槽（`px-6` 精确对齐 `24px` 圆角切点）零缝贴附在底部输入栏正上方，并结合 `ResizeObserver` 在贴底阅读时自动保持最新消息可见；`@` 自动补全菜单改为输入栏上方独立浮层，不打断停靠层级。
- **从上向下收拢动效与 M3 细腻强调线**：采用底部锚定的 `grid-template-rows: 1fr -> 0fr` + `translateY` 向下收拢，收缩后移除悬浮展开药丸条，仅保留紧贴输入栏顶边的可横向滚动平底头像标签耳；将原先撑满圆角的粗色条改为平直顶边内缩 `1.75px` 的 M3 `color-mix` 柔和指示细线，严格遵守零滤镜 GPU 属性白名单并确保双主题对比度达标。
- **Swarm 图谱（`蜂巢` & `流转`）真动态动画重做**：扩大蜂巢单元步距（`HEX_STEP_R = HEX_R + 24`，相邻六边形可视连线通道由 `5.2` 扩展至 `35+` SVG 单位，彻底解决窄缝连线与箭头挤压）并支持双向并发弧线分道；统一 `userSpaceOnUse` 锐利方向箭头，新增持续流动虚线流（`stroke-dashoffset`）、活跃六边形/节点周界巡航光轨、常态巡航方向箭头及实时/回放双脉冲方向穿梭信标 + 到达波纹环，严守零 `filter` / `backdrop-filter` GPU 合成器定律并完整兼容 `reducedMotion`。

### 5. [已落地] Swarm 编排机制与 Token 消耗优化（P0-1 ~ P2）

- **P0-1 · 正文提及与回执唤醒解耦**：显式 `mentions`（含 `[]`）严格覆盖正文 `@role` 解析，仅手写用户帖或未传 `mentions` 时回退正文解析；同步收紧宿主专家系统提示词。
- **P0-2 · 门铃合批、发送前空批跳过与 `stage_handoff` 独立保护**：普通宿主门铃按 `(runId, roleId)` 合批保存精确触发帖号并冻结已租出批次；领取与 `driver.sendTurn()` 前同快照过滤失效帖号，空批静默退休（不计预算、不发 `DoorbellFired`、不启回合）；Pipeline 阶段推进/返工使用独立 `stage_handoff` 门铃避免被 `expireAfterCurrentStage` 误吞。
- **P0-3 · 收窄用户/系统帖完成前未读拦截**：定向用户帖仅作用于目标岗位，系统单岗位失败通知（`mentions: ['@user']`）不再阻塞任何 worker，同时完整保留 `getTargetRoleIds()` 原地编辑锁。
- **P1 · 主导人显式 `waitFor` 波次等待 + `no_op` 兜底**：`waitFor` 绑定派工帖号、`stageEpoch`、本轮派工岗位实例与拉取记录，波次齐集或异常打破时一次归集全部有效完成帖并精确点读；支持显式 `action: "no_op"` 兜底记录用量且不发空确认帖、不清未确认 `pullAckToken`。
- **P2 · 可选预算上限预设与档位建议**：保留内建 `0 = unlimited`，新增幂等迁移的可选预算预设 `swarm-budget-12` 及思考档位分层建议。

---

## 近期优先待办

- **外部主协调会话事件驱动静默待机/唤醒**：对齐原版 Swarm 主协调待机体验，由插件通过 Whiteboard SSE / 侧边看板在命中 `awaiting_external` 或有人呼唤主导人时再事件驱动唤醒主会话，彻底告别 timer 轮询与等待期 Token 浪费。
- **`AcpDriver` 暂停/取消强中止保障**：修复运行暂停发出 `session/cancel` 后 `agy acp --process-per-session` 子进程未及时中断导致后台继续执行回合的问题。

---

## 后续里程碑（V1.2+）

- **Claude Code 原生侧栏**：Fons 已有打开原生 Pane 的入口；尚未证实该 Pane 能完整复用 Whiteboard 的 React 侧边看板。暂缓完整原生集成，后续分别评估宿主原生组件精简视图和独立浏览器 Web 面板。
- **DeepSeek Harness 原生侧栏**：首期仅提供 Whiteboard 技能（`skill_only`），通过只读镜像和已有宿主回执协作，不将技能安装标记为已接入原生侧栏。原生 UI 扩展槽及其在实际分发版本中的表现待实机验证。

- **实时配额遥测增强**
  - 接入各客户端实时配额余量与重置倒计时动态刷新（含 Antigravity 5h 窗口余量自动同步至 HUD 圆环）。
- **`autoloop` 自动任务发现与配额感知退避**
  - 支持监听仓库 `TODO.autoloop.md`、GitHub Issue / PR 检查失败及定时健康巡检，内置指纹去重与配额感知退避（主窗口配额低于阈值自动暂停后台抢活），支持「推入待确认卡片」与「静默自驱开跑」两种策略。
- **飞书（`lark-ws` 无公网长连接）交互式卡片双向同步**
  - 基于飞书官方出站 WebSocket 长连接协议（无需公网 IP 与内网穿透）：后台角色交接零打扰，仅在 `board_ask_user` 拍板、交付完成或暂停时推送交互式卡片 2.0；手机端点击拍板与桌面 HUD 原子单赢同步，话题回复自动追加非打断的白板补充说明。
