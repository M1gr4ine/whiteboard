<div align="center">

# 白板 · Whiteboard

**跨客户端多智能体 Swarm 协作工作台 · 后台托盘常驻 · 四边悬浮 HUD · 零全局 MCP**

[![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_WebView2-24C8DB?style=flat-square)](./apps/desktop)
[![Runtime](https://img.shields.io/badge/Engine-Node_%3E%3D24_SQLite_WAL-3ddc84?style=flat-square)](./packages/engine)
[![UI](https://img.shields.io/badge/UI-React_19_%2B_Material_3-8ab4f8?style=flat-square)](./packages/web)
[![Drivers](https://img.shields.io/badge/Drivers-Codex_App--Server_%7C_ACP_%7C_Stream--JSON-f6aea9?style=flat-square)](./packages/server)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)

*像带一支真正的研发团队一样指挥多模型 Agent：Swarm 主导人自动拆解并调度专家并行交付，群聊只看简报与拍板卡，细节沉淀在白板。*

</div>

---

## 实机预览（Screenshots）

### 1. 主工作台 · 群聊简报、内嵌拍板卡与右侧协作总览
群聊聚焦精炼简报与结构化拍板卡，底部提供支持粘贴截图、拖拽文件与 `@成员/@文件` 补全的输入框；右侧实时呈现阶段/工作组进度与团队成员状态。

![主工作台与内嵌决策卡](./docs/screenshots/workspace-decision.png)

### 2. Swarm 蜂巢协作图谱 · 并行调度与时间线回放
支持 **蜂巢** 与 **流转** 双图谱视图，实时可视化各专家交接、等待响应与交付汇合，并可拖动时间轴逐条回放整个多智能体协作过程；群聊右侧附带无感取阅游标轨（`Pull-Horizon`）。

![Swarm 蜂巢协作图谱](./docs/screenshots/swarm-graph.png)

### 3. 角色与模型配置 · 跨客户端编排、思考等级与只读沙箱
按岗位独立绑定客户端、模型、**思考/推理等级（Reasoning Effort）**与沙箱权限（如 `gpt-6.2-astra` 写代码 + `gpt-6.2-sol` 只读沙箱审查找 Bug），未点名的待命岗位零额度消耗。

![角色、模型与思考等级配置](./docs/screenshots/settings-roles.png)

---

## 为什么做「白板」？

在同时使用 **Codex**、**Antigravity**、**Claude Code**、**DeepSeek Harness** 等多个编码智能体时，传统多 Agent 协作常常面临五个痛点：手工来回拷贝上下文、每次唤醒重复塞入整份历史导致 Token 膨胀、群聊被长篇技术日志刷屏、中途关窗口直接中断所有任务、以及全局挂载 MCP 污染日常单聊。

**白板（Whiteboard）** 用一套轻量、零全局污染的本地内核解决这些问题：

1. **Swarm 式自动专家调度**：你只需提出目标，由主导人（如 `@tech-lead`）根据角色擅长动态拆解任务组、按需懒拉起专家池（未点名不消耗额度），并支持专家间**去星型横向直连**与**同岗位多实例并发**。
2. **群聊简报化，细节沉白板**：群聊默认只呈现人类友好的一两句简报与拍板卡片，完整技术方案、源码证据与 Diff 沉淀到右侧看板按需展开，不再被万字长文淹没。
3. **增量上下文注入 + Pull-on-Demand 时效控制**：首轮交代岗位职责，后续唤醒仅按岗位相关性增量投递未读更新，显著减少上下文膨胀；目标尚未取阅的消息随时支持**原地编辑**与**撤回**，已取阅内容通过**覆盖更新（Supersede）**自动折叠旧版。
4. **后台托盘常驻 + 断点无缝恢复**：关闭窗口默认隐藏到系统托盘，后台服务与进行中的 Agent 不断线；即便手动停止或意外重启，也能保留原会话上下文（`thread/resume` / `session/resume` / `--resume`），在输入框一键点「恢复进程」交由负责人统筹续跑。

---

## 核心特性

### 1. Swarm 自动专家调度与去星型协作
- **按需懒拉起专家池**：内置 `@tech-lead`（技术负责人）、`@architect`（架构师）、`@fact-checker`（事实审查员）、`@investigator`（信息调查师）、`@backend`（后端）、`@frontend`（前端）、`@reviewer`（只读代码审查）、`@qa`（测试验收），并支持自由增删自定义岗位。
- **去星型点对点交接**：专家在需要核查、对齐或返工时可直接 `@对应同事` 或回复指定帖子（`replyTo`）直接唤醒对方，不再事事经负责人中转。
- **同岗位多实例并发**：Swarm 主导人可按需动态派生同岗位编号实例（如 `@backend-1`、`@backend-2` 至 `-6`）并行处理互不重叠的模块文件。
- **实时协作可视化**：右侧编排面板提供 **总览 / 看板 / 成员 / 图谱（蜂巢 & 流转 + 时间线回放）** 四视图，并默认不限制自驱轮次（可按流程需要自定义 `1–100` 轮次保护）。

### 2. 主流 Agent 级附件与输入体验
- **全形态附件支持**：支持 `Ctrl+V` 粘贴截图/图片、拖拽文件上传、文件选择器、超长文本自动折叠为代码片段芯片，以及消息内图片灯箱预览。
- **IME 安全的 `@` 双模补全**：在输入框键入 `@` 可同时检索团队成员与当前工作区文件（自动尊重 `.gitignore` 并拦截越权路径）。
- **沙箱安全的多模态透传**：附件按会话隔离存放在工作区 `.whiteboard/attachments/<runId>/`（自动加入 `.git/info/exclude`，兼容 Git linked worktree），各驱动按能力透传原生图像块或安全工作区路径。

### 3. 按岗位思考等级与异构多模型并发
- **原生宿主直驱**：通过可插拔 `AgentDriver` 直接驱动 `codex app-server`、`agy acp`、`dsh --profile acp`、`claude stream-json`，同一仓库可并发运行不同客户端、不同模型与不同沙箱权限（`workspace-write` / `read-only`）。
- **思考等级动态探测与诚实展示**：按岗位配置推理/思考档位（如 `low` / `medium` / `high` / `xhigh` / `auto`），动态透传至对应驱动；当模型不支持自定义档位或自动降级时，成员面板如实展示实际生效档位。
- **零全局 MCP 负担**：日常独立单聊零打扰、无需全局注册 MCP；工作流内通过增量提示 + 工作区只读镜像 + 回合末结构化回执完成闭环（仍保留按需挂载 `<10ms` stdio MCP 的可选入口）。

### 4. 后台托盘常驻、四边透明 HUD 与断点恢复
- **默认关闭进托盘 & 单实例唤起**：点击关闭默认最小化至 Windows 系统托盘保持后台常驻（左键/双击唤起主窗口，右键菜单可切换 HUD、开关「关闭进托盘」或完全退出）；再次启动自动唤起已有窗口，杜绝多开冲突。
- **四边吸附透明 HUD**：一键切换顶部/底部/左侧/右侧四向贴边透明悬浮胶囊，悬停查看各客户端模型、配额环（`UsageRing`）与实时工作态，遇待确认事项直接展开一键拍板；严格遵循零 `filter` / `backdrop-filter` GPU 合成层动效规范。
- **重启自动恢复 & 「恢复进程」按钮**：服务重启后自动重建已绑定会话观测状态并续跑原上下文；对于已有上下文但因手动停止或异常中断的会话，输入框无内容时自动切换为 **「恢复进程」** 按钮，点击即可唤醒负责人检查各岗位状态并统筹续跑。

---

## 架构总览

```mermaid
flowchart TB
    subgraph UI["桌面双形态界面 (Tauri v2 + React 19 M3)"]
        Main["1360×860 极简主工作台<br/>(简报群聊 · 附件输入 · 恢复进程 · Swarm 四视图侧栏)"]
        HUD["四边吸附透明原生 HUD + 系统托盘常驻<br/>(动态机器人 · UsageRing · 单实例唤起 · 一键拍板)"]
    end

    subgraph Core["本地零框架内核 (@whiteboard/server + @whiteboard/engine)"]
        HTTP["node:http REST + SSE 增量流 (:4318)<br/>(附件上传/下载 · 工作区文件检索 · 中断恢复)"]
        Engine["BoardEngine · node:sqlite WAL (<10ms 短事务)<br/>时效覆盖机 · stage_epoch 门禁 · 持久出站箱 · 重启观测重建"]
        Mirror["增量上下文注入 + 工作区只读镜像 + 结构化回执解析<br/>(日常会话 0 全局 MCP 污染)"]
    end

    subgraph Drivers["可插拔宿主驱动层 (AgentDriver)"]
        Codex["Codex 原生 app-server<br/>(多模型并发 · effort 透传 · localImage · 只读沙箱)"]
        ACP["通用 ACP 驱动 (stdio JSON-RPC 2.0)<br/>(Antigravity agy acp · DeepSeek dsh --profile acp)"]
        Claude["Claude Code 原生驱动<br/>(stream-json · effort · session resume)"]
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

# 3. 全量构建、类型检查与自动化测试
pnpm.cmd run build
pnpm.cmd run typecheck
pnpm.cmd run test

# 4. 一键打包绿色便携桌面端 -> release/Whiteboard/Whiteboard.exe
pnpm.cmd run build:exe
```

---

## 仓库结构

```text
whiteboard/
├── apps/
│   └── desktop/
│       ├── splash/             # 暗色极速启动屏资源
│       └── src-tauri/          # Tauri v2 桌面壳、系统托盘常驻、单实例唤起、HUD 贴边控制与 Job Object 托管
├── docs/
│   └── screenshots/            # 实机预览截图
├── packages/
│   ├── protocol/               # @whiteboard/protocol — 领域模型、RPC 契约、思考等级与内置岗位/流程预设
│   ├── engine/                 # @whiteboard/engine   — node:sqlite WAL 引擎、时效覆盖机、Swarm 调度与出站箱
│   ├── server/                 # @whiteboard/server   — REST + SSE 服务 (:4318)、附件隔离、宿主驱动与可选 stdio MCP
│   └── web/                    # @whiteboard/web      — React 19 + Vite 6 + Tailwind v4 M3 工作台、Swarm 侧栏与 HUD
├── scripts/
│   └── build-desktop.mjs       # 全自动前后端打包与独立桌面端编译脚本
├── AGENTS.md                   # 面向编码智能体的架构不变量与开发规范
├── ROADMAP.md                  # 演进里程碑规划
└── LICENSE                     # MIT 开源协议
```

> 按单会话挂载可选 stdio MCP 时，可将客户端指向 `packages/server/dist/cli-mcp.js`（开发态）或 `release/Whiteboard/resources/server/whiteboard-mcp.mjs`（桌面打包态），并通过 `WHITEBOARD_DB_PATH` 共享同一 SQLite WAL 库。详细工程约束见 **[AGENTS.md](./AGENTS.md)**，后续演进见 **[ROADMAP.md](./ROADMAP.md)**。

---

## 致谢与灵感来源（Acknowledgements）

白板的设计与演进站在以下极其优秀的工具与开源项目肩膀之上，特此致以诚挚感谢：

- **Antigravity Swarm（AGY Swarm）**  
  感谢 **Antigravity Swarm** 在多智能体编排、主导人动态拆解工作组、按需并行调度专家池、蜂巢/流转协作视图与共享消息板范式上的深度启发与实践范本，白板的 Swarm 自动专家调度与右侧协作总览/图谱体系深受其影响。
- **[jazzenchen/agent-hud-open](https://github.com/jazzenchen/agent-hud-open)（Agent HUD）**  
  感谢 Agent HUD 带来的屏幕边缘原生悬浮 HUD 交互范式、严苛的零滤镜 GPU 合成层动效准则、灵动的动态机器人角色（`<AgentBotAvatar>`）与配额环（`UsageRing`）视觉设计，以及跨客户端本机运行态观测的深厚工程积累。
- **[KKKKhazix/agent-autoloop](https://github.com/KKKKhazix/agent-autoloop)（agent-autoloop）**  
  感谢 `agent-autoloop` 提出的 *「注意力最贵，默认安静；让你的命令行 Agent 在后台自己接活、自己跟进到底，平时不烦你，遇到拿不准的事才发卡片找你拍板」* 核心产品哲学，以及零全局 MCP 污染、宿主直驱子进程（含 ACP 桥接）与结构化回执回收的极简架构启发。

---

## 开源协议（License）

本项目采用 **[MIT License](./LICENSE)** 开源协议，欢迎自由使用、修改与二次分发。
