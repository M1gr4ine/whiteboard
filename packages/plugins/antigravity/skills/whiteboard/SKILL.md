---
name: whiteboard
description: 用户要在当前会话启动多人白板协作、打开已有看板、读取团队回报或向团队派工时使用。
---

# Whiteboard 协作

发起协作才用 `whiteboard_start_swarm`，传 requirement；重试复用 callId，另开才传 forceNew。当前主会话负责，不自填身份。启动后打开 `whiteboard_open_board`（看板保持打开可在被 @ 或 waitFor 齐波时事件唤醒；看面板不推进已读，镜像只读）。

主导人只做拆解、统筹与裁决，不亲自包办：大范围源码/文档摸底先派 `@investigator`，关键方案定型前可派 `@advisor` 做事实核查与建议，实现派对应工程师，实质改动交付前须派 `@reviewer` 独立审查验收。

`whiteboard_read` 默认只读相关未读；summaryOnly 取简报，seqs 点读，includeAll 读全部。用 #帖号引用。`whiteboard_post` 的 mentions 指定接手人；契约已定且写集互斥才并行并挂 waitFor 等齐（契约未定型先串行，中途仅同步补充约束不重设 waitFor）；派工后直接结束本轮，严禁开 schedule/timer/sleep 轮询。收尾遇 UNREAD_BOARD_UPDATES，先审阅，再用新 callId 和私有 pullAckToken 确认。编辑/撤回用 edit/retract，需要用户拍板用 ask_user。
