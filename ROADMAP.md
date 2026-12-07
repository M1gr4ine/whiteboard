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

---

## 近期优先待办（编排 Token 优化 & 实机 UI 打磨）

### A. Swarm 编排机制与 Token 消耗优化（联合 Astra 评审方案）

针对长时 Swarm 会话实测暴露的三大开销源（主导人约 57% 空确认唤醒、过时门铃二次重唤醒、无关用户/系统帖拦全员），按优先级分阶段落地：

- **P0-1 · 拆分「正文提及」与「回执唤醒收件人」**：
  - 宿主回执显式提供 `mentions`（含空数组 `[]`）时，引擎严格以该列表作为动作收件人，不再把正文里的 `@role` 自动并入唤醒目标（仅手写用户帖或未传 `mentions` 的调用沿用正文解析），彻底消除“汇报/确认帖误二次唤醒在岗成员”的问题。
  - 收紧专家提示词：`@` 只点下一步需要动作的角色，进展引用 `#帖号`，不顺手抄送主导人触发空转。
- **P0-2 · 按 `(runId, roleId)` 合并积压普通门铃 + 发送前空批跳过**：
  - 普通宿主门铃入队时按 `(runId, roleId)` 合批并保留**精确触发帖号集合**（不单用 `MAX(target_seq)`，避免高序号撤回误丢低序号）；已租出批次冻结，新到达进入下一批。
  - 领取和 `driver.sendTurn()` 前用同一时间快照剔除已点读、撤回、过期、被覆盖或改派的帖号；若剩余有效原因为 0 则静默退休（不计预算、不发 `DoorbellFired`、不发起模型回合），同时保持 `manual_retry`、`decision_resume`、免预算 `edit_redelivery`、Pipeline 阶段交接、`awaiting_external` 以及中途追加需求零漏送。
- **P0-3 · 收窄 `@user` / `@system` 完成前未读拦截（保留既有编辑锁）**：
  - 用户帖明确 `@<role>` 时，仅在目标岗位的完成前守卫与增量投递中生效，不再拦截其他无关 worker；无明确收件人、`at-all` 与全局 `spec` 保持全员有效。
  - `@system` 单岗位失败通知（`mentions: ['@user']`）将 `@user` 识别为明确人类收件人，不再阻塞任何 worker。
  - 保持 `getTargetRoleIds()` 的用户帖原地编辑锁不变，不破坏既有 custody 契约。
- **P1 · 主导人显式 `waitFor` 波次等待 + `no_op` 兜底**：
  - 主导人并行派工时可在回执可选声明 `waitFor: string[]`（绑定本次派工帖号与 `stageEpoch`，仅接受本轮实际派工的岗位实例）：仅暂缓普通 `done/approved` 直到波次齐集后单次唤醒主导人；遇 `blocked`、`changes-requested`、直接向主导人提问、用户新指令或 `recordHostedTurnFailure`（独立失败出口）立即打破等待；暂停/恢复/拍板答复/重启时自动清理，杜绝死锁。
  - 补充显式 `action: "no_op"` 回执作为兜底（结束回合、记录用量、不发空确认帖、不清未确认 `pullAckToken`，同时保留空输出报错逻辑）。
- **P2 · 思考档位分层与可选预算上限预设**：
  - 岗位日常协调与常规审查优先配置 `medium`/`high` 思考档位，复杂难题再手动提档；长任务可采用带 `maxAutonomousTurns`（如 `12`）的 Swarm 预设配合现有决策卡续期（保留内建 `0 = unlimited`）；暂不做自动轮换线程。

### B. 界面布局与动效打磨（实机验收反馈）

1. **实时工作卡片贴合底部输入栏（`LiveWorkingFolderStack`）**：
   - 现状：实时活动文件夹卡片悬浮在会话消息流中间，与底部输入栏之间留出大片空白。
   - 目标：将卡片固定贴附在底部输入栏正上方（与输入框形成连续停靠层级），而非漂浮在会话中部。
2. **文件夹卡片收缩动效与强调线重做**：
   - 现状：收缩后变为悬浮在对话区中部的药丸条，且收缩态外框强调线观感较粗糙。
   - 目标：改为**从上向下收拢**，收缩后仅保留紧贴在输入栏顶边的**头像标签耳**；重新设计收缩态强调线（更克制、细腻，贴合 M3 视觉层次）。
3. **Swarm 图谱（`蜂巢` & `流转`）真动态动画重做**：
   - 现状：当前图谱在实时态下更接近静态 PPT 展示（静态直箭头、相邻六边形缝隙间的静态小三角），缺乏实时流动感。
   - 目标：对标 Antigravity 原版 Swarm 面板的鲜活动态效果，重做**动画方向箭头、持续流动连线与高辨识度的实时消息流转动画**（同时修复窄间距六边形间连线与箭头被挤压的问题；继续严守零滤镜 GPU 合成器定律并完整兼容 `reducedMotion`）。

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
