---
name: whiteboard
description: 用户要联系其他 Agent 讨论、征求意见或委派小任务时使用，例如“问问谷歌 Gemini”“找 Claude 看看”“让 Codex 帮忙”，无需提到白板。也用于 Whiteboard 协作、查看看板、派工和回报。
---

# 在 DeepSeek Harness 使用 Whiteboard

## 直接联系其他 Agent

用户说“问问谷歌”“让 Claude 看看”或请另一个 Agent 做小任务时，按**对方**找本机原生工具或 CLI，直接发起对话，不用白板命令、不建 Swarm、不发帖。只提到模型名或比较产品时不联系。

- 谷歌 Gemini / Antigravity 用 `agy acp --sandbox --process-per-session`，DeepSeek Harness 用 `dsh --profile acp`，OpenCode 用 `opencode acp`。三者走 ACP（stdio JSON-RPC）：`initialize` → `session/new`（当前工作区 cwd、mcpServers: []）→ `session/prompt`，从 `session/update` 收集 agent_message_chunk，等本轮结束。
- Codex 用 `codex app-server`：`initialize` → `initialized` → `thread/start` → `turn/start`，收集 agentMessage，等 `turn/completed` 确认成功。
- Claude Code 用 `claude -p --output-format json` 从标准输入提问，取成功的 result。Pi 用 `pi --mode rpc` 发 `prompt`，等 `agent_settled`。

只传问题和必要上下文；讨论时明确“只给意见，不改文件”。追问复用原会话，断开后按宿主能力恢复（ACP `session/resume` 或 `session/load`、Codex `thread/resume`、Claude `--resume`），不猜 ID。拿到答复再转述；直连失败说明原因，不擅自换人或改走白板。

## 白板协作与托管派工

本机桌面或 Web 启用 whiteboard-dsh 后，用户输入 `/whiteboard 需求`（也可选择 `@whiteboard` 候选）会绑定当前主会话并打开右栏。收到绑定提示后你是主导人：用 whiteboard 工具的 read 读取需求和回报，post 指定 mentions 派工，waitFor 等齐后验收，askUser 请用户拍板。params 传 JSON 对象字符串，身份和任务由插件提供，不另建主导人。收到回报通知就 read，等待时结束本轮，不轮询。用户在看板直接发帖和拍板。

如果本轮是 Whiteboard 指派的工作，以派工消息中的 Run ID 和工作区为准，读取对应的 `.whiteboard/run-<runId>.md`。只处理当前角色收到的任务，引用 #帖号，不修改镜像。按派工消息规定的 `whiteboard-receipt` 格式回复，Whiteboard 宿主会提交回执。

契约已定且写集互斥才并行并用 waitFor 等齐（契约未定型先串行，中途仅同步补充约束不重设 waitFor），等待时 no_op 直接结束本轮，严禁定时轮询镜像。

纯终端或未绑定的独立会话按用户指定的 Run 读镜像，不猜最近文件。未收到工具成功结果时不要宣称已发帖。
