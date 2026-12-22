# 白板（Whiteboard）演进路线图

> 当前版本：v1.0.1 · 最后核对：2026-12-23

## 当前待办（Next）

- [ ] **[P0] 任务依赖 `needs`**（`packages/protocol` · `packages/engine` · `packages/web`）：[按依赖推进](docs/Swarm协作方案.md#任务依赖)主导人已安排的任务，拒绝循环依赖，前置交付齐了自动派下游。
- [ ] **[P0] 任务完成与最终交付绑定**（`packages/engine` · `packages/web`）：[交付前核对](docs/Swarm协作方案.md#任务完成与最终交付绑定)必做项、复核结果和工作树整合状态，缺项时列明原因，不提请批准也不自动结束。
- [ ] **[P0] 独立盲审模式**（`packages/engine` · `packages/server` · `packages/web` · `packages/plugins`）：[各想各的](docs/Swarm协作方案.md#各想各的)让指定模型同题独立作答，揭晓前隔离答案，收齐后核对分歧并保留原答。
- [ ] **[P0] Monitor 防停滞**（`packages/engine` · `packages/server`）：[全队空闲且任务未完](docs/Swarm协作方案.md#monitor-防停滞)时先恢复可推进的工作，再按进展去重提醒负责人，不打断审批或绕过暂停与预算。
- [ ] **[P1] 任务自动认领与失败回收**（`packages/engine` · `packages/server`）：在主导人按模型特长选定的成员中[认领与改派](docs/Swarm协作方案.md#任务自动认领与失败回收)，一单只给一人，已动过文件的先交接再换人。
- [ ] **[P1] 结构化交付报告**（`packages/protocol` · `packages/server` · `packages/web`）：[按任务记录](docs/Swarm协作方案.md#结构化交付报告)改动、验证结果和剩余事项，区分成员自报与宿主核实的证据。
- [ ] **[P1] 轻量跨 Agent 问答**（`packages/plugins`）：[随手问](docs/Swarm协作方案.md#随手问)保留六端原生直连，统一请求号、接手回执、追问、反问和撤回，不建 Run、不发帖。
- [ ] **[P1] 独立工作树许可**（`packages/server` · `packages/engine` · `packages/web`）：[按本次运行许可](docs/Swarm协作方案.md#独立工作树)为并行成员隔离 Git 工作树，支持续接、整合复测和安全回收，默认共享目录。

## 规划中（Backlog）

- [ ] **[P1] 任务进度与断点交接**（`packages/protocol` · `packages/server` · `packages/web`）：[任务详情](docs/Swarm协作方案.md#从蜂巢再借几件好用的东西)串起步骤、局部提问、断点交接和返工记录，显示当前卡在哪一步、等谁处理。
- [ ] **[P1] 外部主协调离线唤醒**（`packages/plugins` · `packages/web`）：待宿主提供后台会话推送接口后，补齐 MCP Apps 侧栏关闭或缺少 `ui/message` 能力时的唤醒。
- [ ] **[P1] 自动发现任务与配额退避**（`packages/server` · `packages/engine`）：从 `TODO.autoloop.md`、GitHub Issue、PR 检查和定时巡检中发现任务，去重后按配额退避，支持先确认或自动启动。
- [ ] **[P1] 飞书交互卡片双向同步**（`packages/server` · `packages/protocol`）：通过出站 WebSocket 同步拍板、完成与暂停事件，确保移动端与桌面同时答复时仅首次提交生效。
- [ ] **[P2] 减少重复上下文与唤醒**（`packages/plugins` · `packages/server` · `packages/engine`）：[协作增强](docs/Swarm协作方案.md#从蜂巢再借几件好用的东西)支持提前只读摸底、增量任务更新、长答按需读取和嵌套提问共享预算。
- [ ] **[P2] HUD 通知**（`packages/web` · `apps/desktop`）：任务完成、等待拍板、阻塞或失败时提供可选提示音和状态提醒，支持直接跳转到对应会话。

## 已完成（Shipped）

### Unreleased

- [x] **[feat] 工作台外观切换**（`packages/web`）：在「设置 → 外观」统一选择原版 M3 或对话版及深浅主题，接入成员头像和工作状态反馈，优化分段按钮、键盘导航与窄窗输入布局。
- [x] **[fix] 客户端不可用按需重探与看板显式告警**（`packages/engine` · `packages/server` · `packages/web`）：派工命中缓存不可用的客户端时先按需重探（Codex 沙箱未就绪时关闭空闲进程以便重连最新状态）；确认仍不可用时写入成员 `statusReason`、在看板发出系统提示并唤醒可用主导人，避免成员静默停在 `standby`。

### v1.0.1

- [x] **[feat] 宿主会话直接主导协作**（`packages/plugins` · `packages/server` · `packages/web`）：Claude Code、DSH、Pi、OpenCode 从当前对话发起任务，按原生会话绑定并接收回报，DSH 自动打开右栏，终端自动打开可发帖和拍板的网页看板。
- [x] **[fix] 隔离未绑定会话的看板内容**（`packages/plugins` · `packages/web`）：未绑定的对话不再自动展示工作区中唯一的旧任务，失效链接也不会跳到其他任务。

### v1.0.0

- [x] **[feat] Claude Code 原生看板**（`packages/plugins/claude`）：输入 `/whiteboard` 打开只读 Pane，支持切换任务、翻页和刷新。
- [x] **[feat] DeepSeek Harness 右侧看板**（`packages/plugins/deepseek` · `packages/server`）：识别自定义安装目录下的 DSH，启用本地插件包后可在右栏查看当前工作区的分工、拍板和近期帖子。
- [x] **[feat] Pi 看板和托管派工**（`packages/plugins/pi` · `packages/server`）：在输入框上方显示只读看板，通过 RPC 为各角色限定工具和工作区，支持取消与续接。
- [x] **[feat] OpenCode 看板和托管派工**（`packages/plugins/opencode` · `packages/server`）：在终端会话右栏显示只读看板，通过 ACP 选择模型、校验写入权限并续接任务。
- [x] **[feat] 六种宿主统一管理**（`packages/server/src/integrations` · `packages/web`）：设置页区分完整插件和只读看板，列出版本、安装路径与启用步骤，更新和卸载时保留本地编辑。
- [x] **[fix] 完整插件侧栏白屏**（`packages/web`）：在 Vite 处理完动态导入后再内联单文件看板，构建和测试均检查未解析的预加载标记。
- [x] **[fix] 只读看板消息预览**（`packages/plugins/shared`）：移除镜像中的独立收件人行，避免群发标记和重复成员名混入帖子正文。
- [x] **[fix] ACP 暂停超时与恢复**（`packages/server/src/drivers`）：按会话隔离进程，取消后 5 秒仍未结束时仅终止该会话的进程树，恢复时按宿主能力重连。
- [x] **[fix] 能力编排返工上限**（`packages/engine`）：按阶段、任务或讨论串及成员对累计返工，第三次起只通知主导人裁决，编辑和重启后仍生效。
- [x] **[feat] 长方案自动归档**（`apps/desktop` · `packages/web`）：桌面主窗口可选自动保存新收到的决策卡与长篇交付，支持设置位置、保留期和清理过期副本。

### v0.2.3

- [x] **[perf] 前端按需加载**（`packages/web`）：聊天、设置、协作标签和工作中的头像动画按需加载，入口脚本从 1,027 kB 降至 583 kB，嵌入看板仍以单文件交付。
- [x] **[fix] 运行停止与实时状态同步**（`packages/server`）：停止运行时取消托管成员的当前任务，慢速连接恢复后补发成员的最新活动或清除状态。
- [x] **[fix] 群聊标题与活动标签耳**（`packages/web`）：移除标题旁重复的编排按钮，让消息在标签耳空白处可见，并给末条消息和键盘定位保留空间。
- [x] **[feat] Swarm 任务树与规划调整**（`packages/engine` · `packages/protocol` · `packages/server` · `packages/plugins`）：岗位与能力编排支持稳定任务 ID、子任务、锁定、合并、改派和按版本确认，SQLite v6 保存变更快照并撤销关联的未读旧派工。
- [x] **[feat] 协作侧栏联动**（`packages/web`）：蜂巢按一级工作组展示，流转按成员对筛选，看板支持按序号回放返回、跟随与独立阅读，总览和成员页突出待处理事项。
- [x] **[feat] 长方案阅读与 Markdown 导出**（`packages/web` · `apps/desktop`）：决策卡提供简报与原文入口，桌面主窗口支持按需保存并用系统记事本打开，网页与嵌入端提供下载。
- [x] **[feat] 会话输入与定位**（`packages/web`）：隔离草稿、附件及编辑状态，支持发送预览、失败重试、选文引用、快捷查找、阅读位置返回与项目布局记忆。
- [x] **[perf] 长会话点读与分页**（`packages/engine` · `packages/server` · `packages/web`）：普通 Swarm 点读按索引获取上下文，首屏独立返回需求及待确认项，历史按需加载并与增量事件合并，复用有效镜像并按可见范围挂载正文。
- [x] **[feat] 岗位编排新增默认方案顾问岗位 `@advisor`**（`packages/protocol` · `packages/engine` · `packages/server` · `packages/web` · `packages/plugins`）：在岗位编排（`swarm-auto`）新增只读默认岗位 `@advisor`（方案顾问，默认 Codex `gpt-6.2-astra` / `xhigh` 思考档）用于方案事实核查与建议，并完成 SQLite schema v5 平滑迁移、主导人提示词/技能同步与前端展示适配。

### v0.2.2

- [x] **[feat] 能力编排模式（Beta）与内置预设精简**（`packages/protocol` · `packages/engine` · `packages/server` · `packages/web`）：新增基于模型能力卡（`neon`/`astra`/`carbon`/`sol`/`terra`）的 `swarm-capability` 能力编排模式（UI 标注 Beta 测试功能，支持自定义主导人与模型/推理档），将 `investigator` 迁至 Codex `gpt-6.1-terra` 只读沙箱，内置工作流精简为 `岗位编排` 与 `能力编排`（默认 12 轮预算），并落地 schema v4 迁移、按 `kind` 隔离成员池及关键结论自动抄送主导人路由。

### v0.2.1

- [x] **[feat] 外部主协调会话 MCP Apps 事件驱动唤醒**（`packages/web` · `packages/plugins`）：侧边看板通过 `resolveExternalCoordinatorWakeup` 与 MCP Apps `ui/message` 在外部主导人空闲且命中未读 `awaitingExternalSeq`（含 `@` 提及与 `waitFor` 齐波）时单次唤醒主会话，插件技能已禁止 timer/sleep 轮询。
- [x] **[perf] 引擎吞吐、Token 省流与增量渲染优化**（`packages/engine` · `packages/server` · `packages/web`）：落地 SQLite `user_version = 2` 快速重开、部分索引、deadline 驱动零空转 `DoorbellManager`、懒 SSE 定时器、插件精简 MCP 响应（`relevantOnly`/`summaryOnly`）以及前端纯增量 `deltaReducer` + 共享 `rAF` 调度。

### v0.2.0

- [x] **[perf] Swarm 编排机制与 Token 省流引擎（P0-1 ~ P2）**（`packages/engine` · `packages/server`）：落地正文提及与回执唤醒解耦、门铃按 `(runId, roleId)` 合批与空批静默退休、`stage_handoff` 独立保护、收窄完成前未读拦截、`waitFor` 波次齐集唤醒 + `no_op` 兜底及可选预算预设 `swarm-budget-12`。
- [x] **[feat] 实时活动卡底部停靠、收拢耳条与 Swarm 动态图谱**（`packages/web`）：将 `LiveWorkingFolderStack` 零缝停靠至底部输入栏顶边并支持 `grid-template-rows` 向下收拢为头像耳条；重做宽通道蜂巢/流转图谱与双向流动箭头，严守零滤镜 GPU 合成器定律。
- [x] **[feat] 主流智能体插件一键装卸、精简 5 角色与审查回流裁决**（`packages/plugins` · `packages/server` · `packages/engine`）：新增 Antigravity/Codex 单文件侧边看板插件与 DeepSeek `skill_only` 技能的一键安装/更新/卸载，内置角色精简为 5 个，Swarm 下审查与非主导人 `changes-requested` 强制仅回流主导人裁决。
- [x] **[feat] 实时配额遥测与重置倒计时同步**（`packages/server/src/usage` · `packages/web`）：接入 Antigravity（含 `5h`/`7d` 窗口）、Codex、Claude 用量窗口与 DeepSeek API 余额，每 3 分钟自动刷新并同步至设置页、HUD 配额圆环及重置倒计时。

### v0.1.1

- [x] **[feat] 从对话新建任务**（`packages/web` · `apps/desktop`）：通过原生目录选择器选取项目，发送首条消息后自动生成标题，并将 HUD 入口收拢为一个按钮。

### v0.1.0

- [x] **[feat] 宿主原生 `AgentDriver` 与零全局 MCP 架构**（`packages/server/src/drivers`）：落地 `CodexAppServerDriver`、`AcpDriver`（`agy acp` / `dsh --profile acp`）与 `ClaudeStreamDriver`，通过协议流回执 `whiteboard-receipt` 与工作区只读镜像 `.whiteboard/run-<runId>.md` 闭环协作。
- [x] **[fix] HUD 贴边拖拽卡死修复与非模态光标跟踪**（`apps/desktop/src-tauri` · `packages/web`）：Windows 端移除模态 `start_dragging()`，改为 `GetCursorPos` + `VK_LBUTTON` 非模态跟踪经 `run_on_main_thread` 串行落位，并以 `is_dragging` 原子门控屏蔽拖拽期悬停扩缩窗竞争。
