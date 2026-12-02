<div align="center">

# 白板 · Whiteboard

**跨客户端多智能体协作工作台 · 原生四边悬浮 HUD · 零全局 MCP 超级工作流中枢**

[![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_WebView2-24C8DB?style=flat-square)](./apps/desktop)
[![Runtime](https://img.shields.io/badge/Engine-Node_%3E%3D24_SQLite_WAL-3ddc84?style=flat-square)](./packages/engine)
[![UI](https://img.shields.io/badge/UI-React_19_%2B_Material_3-8ab4f8?style=flat-square)](./packages/web)
[![Drivers](https://img.shields.io/badge/Drivers-Codex_App--Server_%7C_ACP_%7C_Stream--JSON-f6aea9?style=flat-square)](./packages/server)

*消息留在白板，Agent 按需取阅；平时后台静默自驱，遇到拿不准的事才发卡片找你拍板。*

</div>

---

## 为什么做「白板」？

在同时使用 **Codex**、**Claude Code**、**Antigravity**、**DeepSeek Harness** 等多个编码智能体时，传统的「点对点发信 + 强行插话（`steer`）」往往面临三重困境：消息一旦发出便不可撤回、中途插入会打断模型正在进行的推理链、全局挂载大量 MCP 工具还会持续侵占日常单聊上下文。

**白板（Whiteboard）** 将多角色研发协作收敛为三条干净的原则：

1. **按需求建群，日常单聊零打扰**：你在任意客户端里的普通单聊完全独立，绝不自动混入白板；只有当你为某个具体需求显式发起工作流（`WorkflowRun`）时，才会拉起专属的工程角色组（如 `@tech-lead`、`@architect`、`@backend`、`@reviewer`、`@qa`）与独立群聊流。
2. **消息存白板，Agent 按需取阅（Pull-on-Demand）**：你的补充说明、架构定稿与审查结论统一沉淀在白板中。只要目标角色尚未取阅，消息始终支持**就地编辑**与**一键撤回**；已取阅的消息则通过**覆盖更新（Supersede）**自动折叠旧版，彻底告别过期上下文污染。
3. **平时静默自驱，遇分歧一键拍板**：工程角色之间的常规交接在后台静默流转，不弹窗抢焦点；只有遇到真正的架构分歧、阶段门禁或轮次上限时，才在屏幕边缘的原生悬浮 HUD 上弹出一张结构化**拍板卡片**，点选即落库续跑。

---

## 架构总览

```mermaid
flowchart TB
    subgraph UI["桌面双形态界面 (Tauri v2 + React 19 M3)"]
        Main["1360×860 极简双栏主窗口<br/>(按项目归类 · 需求群聊 · 取阅游标轨)"]
        HUD["四边吸附透明原生 HUD<br/>(动态机器人 · UsageRing · 一键拍板卡)"]
    end

    subgraph Core["本地零框架内核 (@whiteboard/server + @whiteboard/engine)"]
        HTTP["node:http REST + SSE 增量流 (:4318)"]
        Engine["BoardEngine · node:sqlite WAL (<10ms 短事务)<br/>时效覆盖机 · stage_epoch 汇合门禁 · 持久出站箱"]
        Mirror["工作区只读看板镜像 + 宿主协议回执解析<br/>(日常会话 0 全局 MCP 污染)"]
    end

    subgraph Drivers["可插拔宿主驱动层 (AgentDriver)"]
        Codex["Codex 原生 app-server<br/>(支持 Astra 写后端 + Sol 只读审查双模型并发)"]
        ACP["通用 ACP 驱动 (stdio JSON-RPC)<br/>(Antigravity agy acp · DeepSeek dsh --profile acp)"]
        Claude["Claude Code 原生驱动<br/>(stream-json / session resume)"]
    end

    Main <--> HTTP
    HUD <--> HTTP
    HTTP <--> Engine
    Engine <--> Mirror
    Engine <--> Codex
    Engine <--> ACP
    Engine <--> Claude
```

---

## 核心特性

### 1. 原生绿色便携桌面端（`Whiteboard.exe`）
- **零命令行黑框、秒开即用**：基于 Tauri v2 + Windows WebView2 构建，`windows_subsystem = "windows"` 配合暗色启动屏，零白屏闪烁直达 `1360×860` 主工作台。
- **单目录自包含**：`release/Whiteboard/` 内置可执行文件、打包后的本地服务端与便携 `node.exe` 运行时，无需目标机器预装 Node 环境。
- **零残留进程**：通过 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）托管本地服务，窗口退出即自动回收全部子进程；数据库默认持久化于 `%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite`。

### 2. Material Design 3 双栏工作台与四边透明 HUD
- **克制的双栏群聊体验**：左侧按项目归类协作会话，右侧呈现左对齐简讯流、右侧按需取阅地平线游标（`Pull-Horizon`）与内嵌拍板卡片；搭载仅在工作态播放动画的 `<AgentBotAvatar>` 动态角色头像（支持上传自定义头像）。
- **一键切换四边吸附透明 HUD**：支持顶部、底部、左侧竖列、右侧竖列四向贴边与小/标准/大三档尺寸；悬停查看各客户端模型、5h 配额进度与 Token 消耗，遇待决事项定宽手风琴展开一键拍板。
- **合成器级丝滑动画**：严禁动画修改 `filter`、`backdrop-filter` 或阴影模糊半径，全程仅驱动 `transform`、`opacity`、SVG `stroke-dashoffset` 与 `grid-template-rows`，完整支持 `prefers-reduced-motion`。

### 3. 异构多模型编排与零全局 MCP 负担
- **同客户端双模型并发**：原生对接 `codex app-server` 与标准 `ACP`（Agent Client Protocol），可在同一仓库内同时运行 **`gpt-6.2-astra` 负责后端实现** 与 **`gpt-6.2-sol`（只读沙箱）负责代码审查找 Bug**，模型锁定互不串味。
- **零全局 MCP 占用**：由白板宿主直接拉起会话、维护工作区只读看板镜像并解析回合末结构化回执（同时保留按单次工作流会话动态挂载 `<10ms` stdio MCP 的可选能力），不污染日常独立编码对话。

---

## 快速开始

> **Windows PowerShell 说明**：若系统默认执行策略限制 `.ps1` 脚本，请将 `pnpm` 替换为 **`pnpm.cmd`**。

### 环境要求
- **Node.js** `>= 24.0.0`（使用内置 `node:sqlite` `DatabaseSync`）
- **pnpm** `12.x`
- **Rust 工具链**（仅编译原生 `.exe` 时需要：`x86_64-pc-windows-msvc` + Windows SDK）

### 常用命令

```powershell
# 1. 安装依赖
pnpm.cmd install

# 2. 开发联调模式（后端 :4318 + 前端 Vite :5173 热更新）
pnpm.cmd run dev

# 3. 全量构建与校验
pnpm.cmd run build
pnpm.cmd run typecheck
pnpm.cmd run test

# 4. 一键打包独立原生桌面端 -> release/Whiteboard/Whiteboard.exe
pnpm.cmd run build:exe
```

---

## 仓库结构

```text
whiteboard/
├── apps/
│   └── desktop/
│       ├── splash/             # 暗色极速启动屏资源
│       └── src-tauri/          # Tauri v2 原生桌面壳、HUD 贴边窗口控制与 Job Object 托管
├── packages/
│   ├── protocol/               # @whiteboard/protocol — 领域模型、RPC 契约、SSE Delta 与预设岗位
│   ├── engine/                 # @whiteboard/engine   — node:sqlite WAL 引擎、时效覆盖机、汇合门禁与出站箱
│   ├── server/                 # @whiteboard/server   — 本地 REST + SSE 服务 (:4318)、宿主驱动与可选 stdio MCP
│   └── web/                    # @whiteboard/web      — React 19 + Vite 6 + Tailwind v4 M3 工作台与透明 HUD 视图
├── scripts/
│   └── build-desktop.mjs       # 全自动前后端打包与桌面端编译脚本
├── AGENTS.md                   # 面向编码智能体的架构不变量与开发规范
└── ROADMAP.md                  # 实机待修项与后续演进里程碑（autoloop 自动找活 · 飞书长连接拍板）
```

> 按单会话挂载可选 stdio MCP 时，可将客户端指向 `packages/server/dist/cli-mcp.js`（开发态）或 `release/Whiteboard/resources/server/whiteboard-mcp.mjs`（桌面打包态），并通过 `WHITEBOARD_DB_PATH` 共享同一 SQLite WAL 库。详细工程约束见 **[AGENTS.md](./AGENTS.md)**，后续演进见 **[ROADMAP.md](./ROADMAP.md)**。

---

## 致谢与灵感来源（Acknowledgements）

白板的诞生站在两个极其优秀的开源项目肩膀之上，特此致以诚挚感谢：

- **[jazzenchen/agent-hud-open](https://github.com/jazzenchen/agent-hud-open)（Agent HUD）**  
  感谢 Agent HUD 带来的屏幕边缘原生悬浮 HUD 交互范式、严苛的零滤镜 GPU 合成层动效准则、灵动的动态机器人角色（`<AgentBotAvatar>`）与配额环（`UsageRing`）视觉设计，以及跨客户端本机运行态观测的深厚工程积累。
- **[KKKKhazix/agent-autoloop](https://github.com/KKKKhazix/agent-autoloop)（agent-autoloop）**  
  感谢 `agent-autoloop` 提出的 *「注意力最贵，默认安静；让你的命令行 Agent 在后台自己接活、自己跟进到底，平时不烦你，遇到拿不准的事才发卡片找你拍板」* 核心产品哲学，以及零全局 MCP 污染、宿主直驱子进程（含 ACP 桥接）与结构化回执回收的极简架构启发。
