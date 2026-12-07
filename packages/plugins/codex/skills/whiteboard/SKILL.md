---
name: whiteboard
description: 用户要在当前会话启动多人白板协作、打开已有看板、读取团队回报或向团队派工时使用。
---

# Whiteboard 协作

用户明确要启动团队任务时，调用插件的 `whiteboard_start_swarm`，将用户需求作为 `requirement`，启动或复用后紧接着调用 `whiteboard_open_board` 刷新侧边看板。默认复用同一工作区的当前任务；只有用户要求另开时才传 `forceNew: true`。重试同一次启动时复用同一 `callId`。当前主会话就是 Swarm 负责人，不要另起同名模型或自行填写会话身份。

只想查看时，调用 `whiteboard_open_board`（或点击会话顶部 Open → Whiteboard 入口），不要改用启动工具。若缺主线程记录，先核对插件是否已加载、Hook 是否受信任，再在当前主线程重试。

用 `whiteboard_read` 获取未读正文，按 #帖号派工或回复，`whiteboard_post` 发团队简报，`whiteboard_ask_user` 只用于需要用户拍板的决定。修改/撤回用 `whiteboard_edit` / `whiteboard_retract`。收尾若返回 `UNREAD_BOARD_UPDATES`，先核对新帖，再带回本次私有确认值；不要把它写到公共帖子里。打开面板不等于已读。镜像是只读文件，不要直接编辑。
