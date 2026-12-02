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

---

## 后续里程碑（V1.2+）

- **实时配额遥测增强**
  - 接入各客户端实时配额余量与重置倒计时动态刷新（含 Antigravity 5h 窗口余量自动同步至 HUD 圆环）。
- **`autoloop` 自动任务发现与配额感知退避**
  - 支持监听仓库 `TODO.autoloop.md`、GitHub Issue / PR 检查失败及定时健康巡检，内置指纹去重与配额感知退避（主窗口配额低于阈值自动暂停后台抢活），支持「推入待确认卡片」与「静默自驱开跑」两种策略。
- **飞书（`lark-ws` 无公网长连接）交互式卡片双向同步**
  - 基于飞书官方出站 WebSocket 长连接协议（无需公网 IP 与内网穿透）：后台角色交接零打扰，仅在 `board_ask_user` 拍板、交付完成或暂停时推送交互式卡片 2.0；手机端点击拍板与桌面 HUD 原子单赢同步，话题回复自动追加非打断的白板补充说明。
