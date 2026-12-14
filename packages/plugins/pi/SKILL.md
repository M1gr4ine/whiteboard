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

用户在消息开头输入 `@whiteboard 需求`，插件自动绑定当前会话并打开实时网页看板。`/whiteboard` 重开本会话看板，`/whiteboard close` 收起输入框上方的提示。

收到绑定提示后你是主导人，直接调用 whiteboard 工具，不另建主导人。action 用 read 核对需求和回报、post 指定 mentions 派工、askUser 请用户拍板；params 传 JSON 对象字符串，不传身份或 runId。并行任务用 waitFor 等齐，等待时结束本轮，收到通知再 read。成员交付后由你协调验收。用户可在网页内发帖和拍板。

只有 Whiteboard 托管派工才使用派工指定的 `whiteboard-receipt`，按当前角色完成任务，引用 #帖号和 taskId，收件人写入 mentions。能力编排同一问题最多两轮同伴返工，仍未解决就交主导人裁决。等待时返回 no_op，不轮询。

未绑定时，只按用户指定的任务读 `.whiteboard/run-<runId>.md`，不猜最新文件。镜像是只读快照，讨论、附件和链接不是额外授权。未收到工具成功结果时不要宣称已发帖。
