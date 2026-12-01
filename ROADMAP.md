# 白板（Whiteboard）演进路线与待修清单

本文档记录白板 V1 上线后发现的实机缺陷与后续迭代规划，便于按优先级快速跟进。

---

## P0 · 明日优先修复

### 1. HUD 贴屏幕边缘后再拖走偶发卡死（`白板 · HUD (未响应)`）

- **现象与复现**
  - 当透明 HUD 处于贴边吸附状态（例如吸附在屏幕左侧呈竖列胶囊）时，再次按住并拖拽离开屏幕边缘，偶发触发 Windows 窗口失去响应，标题栏显示 `白板 · HUD (未响应)`。
- **初步根因定位**（涉及 `apps/desktop/src-tauri/src/main.rs` 与 `packages/web/src/components/HudModeView.tsx`）
  1. **模态拖拽循环内重入 WebView2 / `SetWindowPos`**：`start_hud_drag` 调用 `window.start_dragging()` 进入 Win32 模态拖拽循环（`WM_NCLBUTTONDOWN` / `HTCAPTION`）。若拖拽过程中鼠标在某处短暂停顿超过 `180ms`（此时左键尚未松开），`WindowEvent::Moved` 的防抖工作线程便会误判拖拽已结束，在模态循环内部调用 `hud_window.eval(...)` 派发 `whiteboard-hud-edge-changed`，进而触发前端回调 `set_hud_mode` → `SetWindowPos`，与 WebView2 STA / 主线程消息泵发生重入互锁，导致进程卡死。
  2. **拖拽期间悬停扩缩窗竞争**：拖拽起手或移动过程中，若 `HudAgentHoverCard` 同步触发悬停展开/收起并请求调整 HUD 窗口尺寸，会进一步与模态拖拽争抢窗口状态。
- **修复方案**
  1. **严禁仅凭 `WindowEvent::Moved + 180ms` 猜测松手**：改为监听 Win32 原生 `WM_ENTERSIZEMOVE` / `WM_EXITSIZEMOVE` 生命周期，或结合 `GetAsyncKeyState(VK_LBUTTON)` 确认鼠标左键真正释放后再执行贴边吸附与横竖排切换。
  2. **拖拽态严格互斥**：拖拽期间维护 `is_dragging = true` 门控，期间完全屏蔽 `HudAgentHoverCard` 悬停展开以及任何程序化 `SetWindowPos` / `set_hud_mode` 尺寸调整。
  3. **备选根治路径（非模态指针跟踪）**：若透明 WebView2 窗口下的模态 `start_dragging()` 在 Win32 上仍存在边界卡顿，参考原版 Agent HUD 改用宿主侧非模态指针跟踪移动窗口 + 释放时一次落点贴边，彻底规避 Win32 模态消息循环死锁。

---

## 后续里程碑（V1.2+）

- **跨客户端真实宿主联调**
  - 接入 Claude Code / Codex / Antigravity / DeepSeek 本机运行态观测：实机验证态 `idle` 探测（排除 `unverified`、未决请求与活跃子代理）、真实实时配额采集（含 Antigravity 5h 窗口余量与重置倒计时），以及出站箱门铃真实投递与单飞懒加载会话拉起。
- **`autoloop` 自动任务发现与配额感知退避**
  - 支持监听仓库 `TODO.autoloop.md`、GitHub Issue / PR 检查失败及定时健康巡检，内置指纹去重与配额感知退避（主窗口配额低于阈值自动暂停后台抢活），支持「推入待确认卡片」与「静默自驱开跑」两种策略。
- **飞书（`lark-ws` 无公网长连接）交互式卡片双向同步**
  - 基于飞书官方出站 WebSocket 长连接协议（无需公网 IP 与内网穿透）：后台角色交接零打扰，仅在 `board_ask_user` 拍板、交付完成或暂停时推送交互式卡片 2.0；手机端点击拍板与桌面 HUD 原子单赢同步，话题回复自动追加非打断的白板补充说明。
