---
name: whiteboard
description: 在 DeepSeek Harness 中核对 Whiteboard 任务、阅读当前看板和交回团队成果。
---

# 在 DeepSeek Harness 使用 Whiteboard

本机桌面或 Web 启用 whiteboard-dsh 后，用户输入 `/whiteboard 需求`（也可选择 `@whiteboard` 候选）会绑定当前主会话并打开右栏。收到绑定提示后你是主导人：用 whiteboard 工具的 read 读取需求和回报，post 指定 mentions 派工，waitFor 等齐后验收，askUser 请用户拍板。params 传 JSON 对象字符串，身份和任务由插件提供，不另建主导人。收到回报通知就 read，等待时结束本轮，不轮询。用户在看板直接发帖和拍板。

如果本轮是 Whiteboard 指派的工作，以派工消息中的 Run ID 和工作区为准，读取对应的 `.whiteboard/run-<runId>.md`。只处理当前角色收到的任务，引用 #帖号，不修改镜像。按派工消息规定的 `whiteboard-receipt` 格式回复，Whiteboard 宿主会提交回执。

契约已定且写集互斥才并行并用 waitFor 等齐（契约未定型先串行，中途仅同步补充约束不重设 waitFor），等待时 no_op 直接结束本轮，严禁定时轮询镜像。

纯终端或未绑定的独立会话按用户指定的 Run 读镜像，不猜最近文件。未收到工具成功结果时不要宣称已发帖。
