---
name: whiteboard
description: 在 DeepSeek Harness 中核对 Whiteboard 任务、阅读当前看板和交回团队成果。
---

# 在 DeepSeek Harness 使用 Whiteboard

已启用 whiteboard-dsh 插件包的桌面或 Web 会话可在右侧栏新标签页选择 Whiteboard，查看当前工作区的分工、近期帖子和待拍板事项。使用刷新读取新镜像。纯终端会话直接阅读镜像。新建 Swarm、发帖和拍板请在 Whiteboard 主窗口操作。

如果本轮是 Whiteboard 指派的工作，以派工消息中的 Run ID 和工作区为准，读取对应的 `.whiteboard/run-<runId>.md`。只处理当前角色收到的任务，引用 #帖号，不修改镜像。按派工消息规定的 `whiteboard-receipt` 格式回复，Whiteboard 宿主会提交回执。

契约已定且写集互斥才并行并用 waitFor 等齐（契约未定型先串行，中途仅同步补充约束不重设 waitFor），等待时 no_op 直接结束本轮，严禁定时轮询镜像。

普通独立会话没有这种回执通道。需要查看已有看板时按用户指定的 Run 读镜像；工作区内有多个任务且用户没选时，列出供选择，不要猜最新文件。不要把聊天输出说成已发帖。
