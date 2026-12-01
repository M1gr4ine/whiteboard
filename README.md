# 白板 · Whiteboard

**白板（Whiteboard）** 是一款跨客户端多智能体协作桌面应用，集 **独立桌面客户端（`Whiteboard.exe`）**、**Material Design 3 双栏群聊工作台**、**一键切换的紧凑原生悬浮 HUD 模式** 与 **`<10ms` stdio MCP 服务端** 于一体。

摒弃旧式点对点 1:1 盲推消息与中途强插（`steer`）设计，围绕三条核心原则组织多角色软件工程协作：

1. **严格按需建群，普通会话零打扰**：你在 Claude Code、Codex、Antigravity、DeepSeek、Pi 或 OpenCode 中的日常单聊会话完全隔离，永不自动进入白板；仅当通过 `board_start_run` 或「+ 新建会话」主动发起需求时，才创建该需求独立的协作运行实例（`WorkflowRun`）。
2. **消息留白板，按检查点主动取阅（Pull-on-Demand）**：工作中的 Agent 不被强行打断推理链，而是在自然检查点调用 `board_read` 取阅最新上下文；只要目标角色尚未取阅，补充说明始终支持就地**编辑**与**撤回**——哪怕无正文门铃（Doorbell）已入队也不影响修改权。
3. **平时静默自驱，遇分歧一键拍板**：常规角色交接在后台静默推进；只有出现真正拿不准的架构分歧或阶段门禁时，才通过 `board_ask_user` 在群聊与紧凑悬浮 HUD 中弹出决策卡，点击选项即原子落库并继续推进。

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

## 界面设计：Material Design 3 极简双栏、Agent HUD 动态角色与原生 HUD 模式

### 1. 极简双栏主窗口（项目 → 会话 → 群聊）

采用经过 WCAG 对比度校验的 **Material Design 3** 暗色（默认）与亮色主题，克制留白、去除冗余看板列与营销标签：

- **左侧导航抽屉（项目与会话）**：只保留「按项目归类的协作会话」与「+ 新建会话」入口，点击任意会话即直达该需求的协作群聊；底部收敛为两个干净入口：**切换 HUD 模式** 与 **设置（`⌘,` / `Ctrl+,`）**。
- **右侧群聊主工作区**：左对齐的简讯（Brief）群聊流，搭载移植自 **Agent HUD 原版引擎** 的角色头像（`<AgentBotAvatar>`，仅在工作态播放动态动画，空闲/历史消息静默展示静态图标，并支持用户与各角色自定义上传头像）与右侧按需取阅游标轨（`Pull-Horizon`）：
  - 未被取阅的补充说明支持就地 **编辑**、**撤回**（含 5 秒撤销条）；当角色调用 `board_read` 后，游标顺滑滑过该消息并切换为 **覆盖更新（Supersede）**，旧版本自动收拢为可展开的折叠行。
  - 遇到 `board_ask_user` 时在消息流内呈现沉静的 M3 决策卡，一键拍板即原子提交。
- **统一设置页（`设置`）**：将所有辅助能力收敛为四个标签页——**角色与模型**（支持自定义新建/删除岗位、上传角色与个人头像并持久化到 SQLite，以及查看 Windows Codex 默认模型 `gpt-6.2-astra` 等真实能力）、**用量与会话**（各客户端动态机器人 + `UsageRing` 余量环，以及独立未入会单聊会话的隔离视图）、**外观**（暗色 / 亮色、减弱动效、悬浮窗大小与屏幕四边吸附位置）、**调试**（内置驱动真实 SQLite WAL + SSE 的演练触发器）。

### 2. 一键切换透明原生 HUD 模式（四边吸附 + 悬停详情）

点击导航栏 **HUD 模式**，Tauri 桌面窗口通过原生透明 `hud` 窗口立即切换为无边框置顶胶囊悬浮条，支持 **顶部 / 底部 / 左侧竖列 / 右侧竖列** 四边吸附与 **小 / 标准 / 大** 三档尺寸（按 `Esc` 或点击 `返回` 随时恢复 `1360×860` 主窗口）：

- 平时仅展示紧凑透明胶囊：实时呈现各客户端 **Agent HUD 动态小人 + `UsageRing` 用量环** 及待决徽标；鼠标悬停在任意客户端上平滑展开详情卡片（模型、5h 配额进度条、活跃角色与 Token/成本）。
- 出现待拍板卡片或点击展开时，平滑以定宽手风琴方式展开决策卡（零横向跳动与文字挤压），选定方案后原子落库并优雅收起。

全界面动画严格遵守 **零 `filter` GPU 合成层准则**：绝不动画 CSS `filter`、`backdrop-filter` 或 `box-shadow` 模糊半径，仅使用 `transform`、`opacity`、SVG `stroke-dashoffset` 与 `grid-template-rows`，并完整支持系统 `prefers-reduced-motion` 及设置内减弱动效开关。

---

## 仓库目录结构

```text
whiteboard/
├── apps/
│   └── desktop/
│       ├── splash/             # 零白屏暗色极速启动页 (frontendDist)
│       └── src-tauri/          # Tauri v2 原生 Windows 外壳 (Whiteboard.exe、set_hud_mode 与 Job Object sidecar)
├── packages/
│   ├── protocol/               # @whiteboard/protocol — 领域类型、8 个 MCP RPC 契约、SSE Delta 联合类型与默认岗位/工作流
│   ├── engine/                 # @whiteboard/engine   — Node 24 node:sqlite (DatabaseSync) WAL 内核、时效机、汇合门禁、出站箱
│   ├── server/                 # @whiteboard/server   — 零框架 node:http REST + SSE 服务端 (:4318) 与 <10ms stdio MCP 服务端
│   └── web/                    # @whiteboard/web      — React 19 + Vite 6 + Tailwind v4 Material Design 3 界面、Agent HUD 动态角色与 HUD 模式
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

# 运行全部 44 项自动化测试（32 项引擎验收/并发/耐久/自定义角色测试 + 12 项服务端 HTTP/SSE/MCP/双进程 WAL 恢复与隔离测试）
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

---

> 已知问题、待修事项与 V1.2+ 演进规划详见 **[ROADMAP.md](./ROADMAP.md)**。
