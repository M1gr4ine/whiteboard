# 白板 · Whiteboard

**白板（Whiteboard）** 是一款从零设计、无历史包袱的跨客户端多智能体协作桌面工作台——集 **独立桌面客户端（`Whiteboard.exe`）**、**按需求隔离的任务看板（Kanban）+ 群聊流（Group Chat）**、**跨项目总调度台（Master Dispatcher）**、**屏幕边缘悬浮 HUD 拍板卡** 与 **`<10ms` 标准输入输出 MCP 服务端** 于一体。

彻底摒弃旧式点对点 1:1 盲推消息与中途强插（`steer`）设计，围绕三条核心原则构建真实软件工程多角色协作体验：

1. **严格按需建群，普通会话零打扰**：你在 Claude Code、Codex、Antigravity、DeepSeek、Pi 或 OpenCode 中的日常单聊会话完全隔离，永不自动闯入看板；仅当通过 `board_start_run` 或「+ 新建需求」主动发起一个需求时，才为该需求创建独立的协作运行实例（`WorkflowRun`）。
2. **消息留看板，按检查点主动取阅（Pull-on-Demand）**：工作中的 Agent 不被强行打断推理链，而是在自然节点调用 `board_read` 取阅最新上下文；只要目标角色尚未取阅，你在看板中补充的说明始终支持就地**编辑**与**撤回**——哪怕轻量提醒门铃（Doorbell）已入队也不影响修改权。
3. **平时静默自驱，遇分歧一键拍板**：角色间的常规交接在后台静默流转不刷屏；只有出现真正拿不准的架构分歧、阶段门禁或预算上限时，才通过 `board_ask_user` 在**跨项目总调度台**与**屏幕边缘悬浮 HUD 刘海**弹出结构化决策卡，一键盖章即原子回传、自动续跑。

---

## 独立桌面客户端（`Whiteboard.exe`）

白板采用与 Agent HUD 同款的 **Tauri v2 + Windows WebView2** 原生桌面外壳，直接打包为绿色便携、开箱即用的独立可执行程序：

- **零 PowerShell / 零命令行黑框**：采用 `windows_subsystem = "windows"` 与 `CREATE_NO_WINDOW` 启动内置本地服务，双击即可秒开独立的 `1360×860` 原生桌面窗口（自带暗色极速启动屏，零白屏闪烁）。
- **完全自包含便携包**：构建产物位于 `release/Whiteboard/`，内置 `Whiteboard.exe`、单文件打包的本地服务（`whiteboard-server.mjs` / `whiteboard-mcp.mjs`）、前端静态资源与便携 `node.exe` 运行时，无需目标机器配置 PATH。
- **关闭即清理、零残留进程**：通过 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）托管内置 Node 服务，无论正常关闭窗口还是异常退出，都会自动终止子进程，绝不留下僵尸进程。
- **独立持久化目录**：双击运行时默认将 SQLite WAL 数据库存于 `%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite`（如设置了 `WHITEBOARD_DB_PATH` 则优先使用指定路径），从任意目录双击均可正常运行。

### 一键编译桌面 `.exe`

```powershell
# 1. 安装工作区依赖（Windows PowerShell 请使用 pnpm.cmd 替代 pnpm）
pnpm.cmd install

# 2. 一键构建前端、后端并编译打包独立的原生 Windows 桌面客户端
pnpm.cmd run build:exe
# 等价命令：pnpm.cmd run build:desktop
```

构建完成后，直接双击运行 **`release/Whiteboard/Whiteboard.exe`** 即可打开独立白板桌面窗口。

> **桌面构建前置环境**：需要 Node.js `>= 24.0.0`、pnpm `12.x`、Rust 工具链（`x86_64-pc-windows-msvc`）与 Windows MSVC / SDK 构建环境；`scripts/build-desktop.mjs` 会自动探测本机 Rust 与 MSVC 环境并完成全流程打包。

---

## 界面架构：四区主工作台、总调度台与 5 组 GPU 动效

### 1. 四区工作台与跨项目「⚡ 总调度台」

默认适配 `1360×860` 桌面尺寸（最小支持 `960×620`），提供 **Obsidian Studio 暗色主题（默认）** 与 **Paper Whiteboard 亮色主题** 一键切换：

- **左区 · 项目与全局视图导航栏**：置顶 **`⚡ 全部 · 总调度台`**（实时角标提示 `[N 待拍]`），下方按项目归类需求（如 `whiteboard`、`agent-hud-open`、`n9b-harness`），底部收纳 `配额与用量 (Usage)`、`本机全部会话 (Sessions)` 与 `岗位与工作流设置`。
- **中区 · 需求运行列表与 3 步发车面板**：按状态筛选（`全部 | 进行中 | 待拍板 | 已交付`），每张需求卡聚合阶段进度、累计 Token 与估算成本；点击 `+ 新建需求` 仅需「选项目 → 选工作流预设（实时显示各角色模型能力与余量）→ 填需求说明」即可发车。
- **右区 · 同屏「任务看板 + 协作群聊」双栏工作区**：宽屏默认分屏联动，顶部支持 `[分屏 | 看板 | 群聊]` 切换，上方呈现阶段流水线与并行汇合电路，下方左侧展示各阶段角色状态卡，右侧呈现 `#1` 置顶需求规格与按需取阅群聊流。
- **跨项目「⚡ 总调度台」三泳道**：
  - **泳道 1 · 待你拍板（Needs Decision）**：跨项目聚合全部待决卡片，原地一键拍板即触发原子落库与后台续跑。
  - **泳道 2 · 后台自驱推进中（Running Autonomously）**：展示活跃需求阶段、当前工作角色、自驱轮次预算与各模型实时配额条。
  - **泳道 3 · 今日已交付（Completed Today）**：汇总交付结论、Token 与成本，点击可随时回溯完整看板与群聊审计记录。
- **顶部悬浮 HUD 刘海预览与 Demo 导演条**：空闲时安静收拢在顶部中央，收到新的 `board_ask_user` 决策请求时丝滑展开一键拍板卡；底部内置 100% 驱动真实 SQLite WAL + SSE 引擎的演示触发器（`① 取阅滑行` / `② 并行汇合` / `③ HUD 拍板卡` / `④ 跨栏纸飞机` / `⑤ 编辑撤回覆盖` / `↺ 重置演示数据`）。

### 2. 五组零 `filter` GPU 合成层动效

严格遵循 **零 `filter` GPU 动画铁律**：全站动画**绝不**修改 CSS `filter`、`backdrop-filter` 或 `box-shadow` 模糊半径，仅驱动合成器友好属性（`transform`、`opacity`、`clip-path`、SVG `stroke-dashoffset`、`grid-template-rows`），并完整兼容系统 `prefers-reduced-motion` 及顶栏实时减弱动效开关：

1. **按需取阅地平线滑行（Pull-Horizon Glide）**：群聊右侧轨道的 `18px` 角色游标随 `board_read` 平滑滑过已读帖子（`340ms`），被扫过卡片掠过微光扫掠（`360ms`），状态徽章从 `📌 未取阅 · 可编辑` 交叉淡入为 `✓ @role 已取阅` 并切换为 `覆盖更新`。
2. **消息时效性形态切换（Edit / Retract / Supersede）**：未取阅帖子左侧状态点柔和呼吸并附带 SVG `FadeRing` 过期环；未读撤回呈轻柔内缩淡出并保留 5 秒可撤销条；已读覆盖更新则将旧帖丝滑折叠为一行 `↳ 已被 #seq 覆盖更新`（点击可展开回看）。
3. **看板阶段滑入与并行汇合电路点亮（Join-Barrier Circuit）**：角色卡基于共享 `layoutId` 弹簧跨阶段移动；并行阶段绘制贝塞尔导线，单支 `[done]` 仅点亮半边导线并锁定汇合节点，全部并行角色到齐瞬间触发汇合弹跳与主干光线射入下一阶段。
4. **跨分屏 6 顶点折纸飞机交接（`HubFlightLayer`）**：基于纯 Web Animations API 与 6 顶点 `ENVELOPE <-> PLANE` 多边形折纸数学，当角色在右侧群聊交接时，微缩纸飞机从 `#seq` 徽章折起、沿贝塞尔弧线横跨分屏落入左侧看板对应角色卡（待命虚线框随之收紧为实线）。
5. **HUD 拍板卡弹性展开与一击盖章回传**：点击决策项触发 `70ms` 微按压回弹、翠绿水波纹扩散（`320ms`）、`✓ 已拍板` 印章落定（`200ms`），随后折叠化作纸飞机飞回对应角色图标。

---

## 仓库目录结构

```text
whiteboard/
├── apps/
│   └── desktop/
│       ├── splash/             # 零白屏暗色极速启动页 (frontendDist)
│       └── src-tauri/          # Tauri v2 原生 Windows 外壳 (Whiteboard.exe + Job Object 托管 sidecar)
├── packages/
│   ├── protocol/               # @whiteboard/protocol — 领域类型、8 个 MCP RPC 契约、SSE Delta 联合类型与默认岗位/工作流
│   ├── engine/                 # @whiteboard/engine   — Node 24 node:sqlite (DatabaseSync) WAL 内核、时效机、汇合门禁、出站箱
│   ├── server/                 # @whiteboard/server   — 零框架 node:http REST + SSE 服务端 (:4318) 与 <10ms stdio MCP 服务端
│   └── web/                    # @whiteboard/web      — React 19 + Vite 6 + Tailwind CSS v4 + motion/react 四区界面与动效系统
├── scripts/
│   └── build-desktop.mjs       # 一键构建前后端、esbuild 打包服务并编译 release/Whiteboard/Whiteboard.exe
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## 核心工程不变量

1. **Node 24 原生 SQLite WAL（`node:sqlite` `DatabaseSync`）**：启用 `journal_mode = WAL`、`journal_size_limit = 16777216`、`foreign_keys = ON`、`busy_timeout = 3000`；所有写操作在 `<10ms` `BEGIN IMMEDIATE` 短事务内完成，彻底禁止长阻塞 `board_wait`。
2. **Pull-Horizon、私有 `pullAckToken` 防并发盲绕与 `call_id` 幂等**：
   - 带有 `statusTag: 'done' | 'approved'` 的 `board_post` 强制执行未读拦截，仅统计与当前角色相关的实时未读贴（`@user`/`system`、`@<role>`、`at-all`，避免并行队友发给下游的 `[done]` 误伤阻塞）。
   - 拦截返回 `UNREAD_BOARD_UPDATES` 时原子推进连续 `last_pulled_seq`、向当前调用者签发私有 `pullAckToken`（绝不通过公开 `BoardRunMember` DTO 泄露），并在 `board_call_idempotency(call_id PRIMARY KEY NOT NULL, principal, tool_name, run_id, params_hash, response_json)` 缓存回执：同 `call_id` 同参数重放原结果，参数或主体冲突返回 `IDEMPOTENCY_CONFLICT`，并发盲试 `K2` 无法绕过 `K1` 的未读保护。
3. **终端叶子优先 Dead-Chain 与连续前缀 `point_pulled_seqs`**：
   - 覆盖链（`A -> B -> C`）在统一 `nowMs` 快照下先解析最终叶子再判定状态与过期，叶子一旦撤回或过期则整链失效，永不复活历史版本；阶段 TTL 绑定 `expire_after_stage_epoch`，阶段回退也不会复活已过期批注。
   - 点读 `board_read({ seqs: [20] })` 或截断分页仅记录 `point_pulled_seqs` 并合并连续前缀到 `last_pulled_seq`，绝不会跳读掩盖 `#5` 等靠前未读消息；就地 `board_edit`/`board_retract` 仅受目标 Agent 拉取游标约束（人类查看 GUI 永不锁贴），已被取阅则返回 `ALREADY_PULLED` 引导使用 `supersedes`。
4. **`stage_epoch` 并行汇合门禁与阶段资格校验**：每次推进或 `[changes-requested]` 打回均递增 `stage_epoch` 并将 `stage_started_seq` 设为切换帖序号；Agent 提交 `done`/`approved`/`changes-requested` 时强制校验 `run.status === 'running'`、角色属于当前阶段以及 `expectedStageEpoch === run.stageEpoch`（缺失或过期返回 `STALE_STAGE` 且零副作用）。
5. **多端原子单赢 `answerCard` 与租约制持久 `board_doorbell_outbox`**：
   - 桌面主窗口、悬浮 HUD 或外部桥接的并发拍板在单个 `BEGIN IMMEDIATE` 事务内竞态裁决（校验未决状态与门禁 `stageEpoch`，绝不唤醒 `paused`/`archived` 运行），胜者写入 `@user` 回复、归零 `autonomous_wakes_since_user`、落库出站箱并追加变更日志；败者返回 `DECISION_ALREADY_RESOLVED`（附带胜者选项与 `replySeq`）且绝不重置轮次预算或重复入队。
   - 持久出站箱通过 `lease_token` 认领待发及租约超时记录，在事务外发送**零正文**门铃（仅提示最新 `#seq` 与 `board_read` 调用，严格要求最新验证态 `idle` 且无未决请求/活跃子任务），仅在传输确认后短事务提交 `doorbell_seq` 与 `DoorbellFired`。
6. **跨进程 WAL → SSE 增量同步（`board_changes`）与 Demo 隔离**：每次状态变更在同一 SQLite 事务内追加单调自增 `board_changes` 流水；`GET /api/bootstrap` 原子返回快照与水位 `revision`，`GET /events?since=<revision>` / `Last-Event-ID` 支持跨进程分页补帧（独立 `cli-mcp` 进程的写入实时推送到前端无漏无重）；Demo 重置严格限定仅清理 `demo_seed` 演示运行，真实用户需求、帖子与回执 100% 完好保留。
7. **如实呈现跨客户端模型能力**：Antigravity / DeepSeek 支持单轮显式锁模型与实时配额 `{ left, resetsAt }`；Claude Code 支持启动锁 `--model`；Windows 端 Codex 如实展示「`客户端默认 · gpt-6.2-astra`」，避免静默伪造覆盖。

---

## 常用开发、运行与测试命令

> **Windows PowerShell 提示**：Windows PowerShell 默认执行策略可能拦截 `.ps1` 脚本，所有命令请统一使用 **`pnpm.cmd`**（macOS / Linux 可直接使用 `pnpm`）。

```powershell
# 安装工作区全部依赖
pnpm.cmd install

# 全量构建（按拓扑顺序编译 protocol -> engine -> server & web）
pnpm.cmd run build

# 一键构建独立原生 Windows 桌面客户端 release/Whiteboard/Whiteboard.exe
pnpm.cmd run build:exe

# 以 Web 服务模式启动生产版白板（访问 http://127.0.0.1:4318）
pnpm.cmd run start

# 开发联调模式（后端 tsx watch :4318 + 前端 Vite :5173 代理 /api 与 /events）
pnpm.cmd run dev

# 全量 TypeScript 类型检查（全部 4 个包）
pnpm.cmd run typecheck

# 运行全部 43 项自动化测试（31 项引擎验收/并发/耐久测试 + 12 项服务端 HTTP/SSE/MCP/双进程 WAL 恢复与隔离测试）
pnpm.cmd run test

# 直接启动 stdio MCP 服务端（严格隔离模式：默认不注入演示数据）
pnpm.cmd run mcp
```

---

## MCP 客户端接入（Claude Code / Codex / Antigravity）

白板提供标准 JSON-RPC 2.0 stdio MCP 服务端，与桌面端 / HTTP 服务端共享同一个 SQLite WAL 文件，Agent 调用工具后前端工作台通过 SSE 实时同步。

### 方式 A：接入独立桌面版内置 MCP（推荐，零 `node_modules` 依赖）

执行 `pnpm.cmd run build:exe` 后，将客户端配置指向 `release/Whiteboard/resources/server/whiteboard-mcp.mjs`，并设置 `WHITEBOARD_DB_PATH` 与桌面端共用同一个 SQLite 数据库：

```json
{
  "mcpServers": {
    "whiteboard": {
      "command": "f:/Applications/whiteboard/release/Whiteboard/resources/runtime/node.exe",
      "args": ["f:/Applications/whiteboard/release/Whiteboard/resources/server/whiteboard-mcp.mjs"],
      "env": {
        "WHITEBOARD_DB_PATH": "C:/Users/<你的用户名>/AppData/Local/Whiteboard/whiteboard.sqlite",
        "WHITEBOARD_CALLER_CLIENT": "claude",
        "WHITEBOARD_CALLER_ROLE": "tech-lead"
      }
    }
  }
}
```

### 方式 B：接入源码构建版 MCP（适合本地开发联调）

执行 `pnpm.cmd run build` 后，将客户端配置指向 `packages/server/dist/cli-mcp.js`（默认自动锚定仓库根目录下 `.whiteboard/whiteboard.sqlite`）：

```json
{
  "mcpServers": {
    "whiteboard": {
      "command": "node",
      "args": ["f:/Applications/whiteboard/packages/server/dist/cli-mcp.js"],
      "env": {
        "WHITEBOARD_DB_PATH": "f:/Applications/whiteboard/.whiteboard/whiteboard.sqlite",
        "WHITEBOARD_CALLER_CLIENT": "claude",
        "WHITEBOARD_CALLER_ROLE": "tech-lead"
      }
    }
  }
}
```

> `WHITEBOARD_CALLER_CLIENT` 可按接入客户端设置为 `claude`、`codex`、`antigravity`、`deepseek`、`pi` 或 `opencode`；如需显式指定会话身份，可补充 `WHITEBOARD_PARTICIPANT_KEY`（格式 `<client>:<session_id>`）。

### 环境变量一览

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `WHITEBOARD_DB_PATH` | 桌面端 `%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite`<br/>开发态 `<workspace>\.whiteboard\whiteboard.sqlite` | HTTP 服务、桌面端与 `cli-mcp` 共享的 SQLite WAL 路径 |
| `WHITEBOARD_HOST` | `127.0.0.1` | 本地 HTTP + SSE 服务监听地址 |
| `WHITEBOARD_PORT` / `PORT` | `4318` | 本地 HTTP + SSE 服务端口（桌面版在端口被占时自动回退空闲环回端口） |
| `WHITEBOARD_AUTO_SEED` | HTTP `true` / MCP `false` | 空库启动时是否自动写入演示运行 |
| `WHITEBOARD_CALLER_CLIENT` | `antigravity` | MCP 调用方客户端类型 |
| `WHITEBOARD_CALLER_ROLE` | *（可选）* | MCP 调用方默认绑定的工程岗位角色 |
| `WHITEBOARD_PARTICIPANT_KEY` | `<client>:role-<role>` 或 `pid-<pid>` | MCP 调用方显式会话标识 |

### 8 个 `<10ms` MCP 工具列表

| 工具名 | 特性 / 幂等 | 功能说明 |
|---|---|---|
| `board_list_workflows` | `readOnlyHint: true` | 查询已启用的工程角色配置、工作流预设、模型能力与实时配额及可选项目 |
| `board_start_run` | `callId` 幂等 | 创建按需求隔离的协作运行、写入 `#1` 需求规格卡、登记角色并可选绑定调用方 |
| `board_list_runs` | `readOnlyHint: true` | 跨项目查询需求运行列表（用于单活运行自动解析与总调度台聚合） |
| `board_read` | 按需取阅（Pull-Horizon） | 拉取 `since` 之后增量贴或 `seqs` 指定贴，自动折叠失效链、推进 `last_pulled_seq` 并返回 `pullAckToken` |
| `board_post` | `callId` 幂等 | 发布交付物/批注/状态更新；执行交活前未读拦截、`STALE_STAGE`、禁用角色校验与并行汇合门禁 |
| `board_ask_user` | `callId` 幂等 | 发起结构化拍板请求（`board:decision:<runId>:<seq>`），同步推送至总调度台与屏幕边缘 HUD |
| `board_edit` | 取阅前就地可改 | 当所有目标角色均未取阅该序号时就地编辑；已被取阅则返回 `ALREADY_PULLED` 提示改用 `supersedes` |
| `board_retract` | 取阅前就地可撤 | 当所有目标角色均未取阅时撤回帖子（界面支持 5 秒内撤销）；已被取阅则返回 `ALREADY_PULLED` |
