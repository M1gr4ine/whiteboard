---
name: whiteboard
description: 用户要联系其他 Agent 讨论、征求意见或委派小任务时使用，例如“问问谷歌 Gemini”“找 Claude 看看”“让 Codex 帮忙”，无需提到白板。也用于 Whiteboard 协作、查看看板、派工和回报。
---

# Whiteboard 协作

## 直接联系其他 Agent

用户说“问问谷歌”“让 Claude 看看”或请另一个 Agent 做小任务时，按**对方**找本机原生工具或 CLI，直接发起对话，不用白板命令、不建 Swarm、不发帖。只提到模型名或比较产品时不联系。

- 谷歌 Gemini / Antigravity 用 `agy acp --sandbox --process-per-session`，DeepSeek Harness 用 `dsh --profile acp`，OpenCode 用 `opencode acp`。三者走 ACP（stdio JSON-RPC）：`initialize` → `session/new`（当前工作区 cwd、mcpServers: []）→ `session/prompt`，从 `session/update` 收集 agent_message_chunk，等本轮结束。
- Codex 用 `codex app-server`：`initialize` → `initialized` → `thread/start` → `turn/start`，收集 agentMessage，等 `turn/completed` 确认成功。
- Claude Code 用 `claude -p --output-format json` 从标准输入提问，取成功的 result。Pi 用 `pi --mode rpc` 发 `prompt`，等 `agent_settled`。

只传问题和必要上下文；讨论时明确“只给意见，不改文件”。追问复用原会话，断开后按宿主能力恢复（ACP `session/resume` 或 `session/load`、Codex `thread/resume`、Claude `--resume`），不猜 ID。拿到答复再转述；直连失败说明原因，不擅自换人或改走白板。

## 白板协作与托管派工

发起协作才用 `whiteboard_start_swarm`，传 requirement；默认岗位编排，需要能力编排时明确传 `presetId: "swarm-capability"`。重试复用 callId，另开才传 forceNew；切换编排时也要明确新建。当前主会话负责，不自填身份。启动后打开 `whiteboard_open_board`（看板保持打开可在被 @ 或 waitFor 齐波时事件唤醒；看面板不推进已读，镜像只读）。

主导人只做拆解、统筹与裁决，不亲自包办：大范围源码/文档摸底先派 `@investigator`，关键方案定型前可派 `@advisor` 做事实核查与建议，实现派对应工程师，实质改动交付前须派 `@reviewer` 独立审查验收。

`whiteboard_read` 默认只读相关未读；summaryOnly 取简报，seqs 点读，includeAll 读全部。用 #帖号引用。`whiteboard_post` 的 mentions 指定接手人；契约已定且写集互斥才并行并挂 waitFor 等齐（契约未定型先串行，中途仅同步补充约束不重设 waitFor）；派工后直接结束本轮，严禁开 schedule/timer/sleep 轮询。收尾遇 UNREAD_BOARD_UPDATES，先审阅，再用新 callId 和私有 pullAckToken 确认。编辑/撤回用 edit/retract，需要用户拍板用 ask_user。

按交付目标维护稳定任务树，一级建议 2–6 组、标题 4–10 汉字，按实际规模调整。跨轮沿用 id，子任务 children 只嵌套一层，返工、复测和并行实例留在原组。保留已完成项及用户锁定项，合并用 mergedInto 指向保留组。更新 swarmPlan 时填 expectedPlanSeq（当前 updatedBySeq，首次 0），新增、调整、返工写 changeReason 并引用依据。旧版本先重读，别重复派工。单任务消息带 taskId，多组不确定时省略。 `whiteboard_read` 返回当前 swarmPlan。每个组和子任务均提供 id、title、ownerRoleIds、status（pending / in_progress / done / blocked），priority 可选 high / normal / low。只用 mentions 派工。不改树的任务派工也在顶层带当前 expectedPlanSeq，重试用相同 callId。
