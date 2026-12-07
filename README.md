<div align="center">

# 白板 · Whiteboard

**跨客户端多智能体 Swarm 协作工作台 · 主流智能体侧边看板插件 · 零全局 MCP · 四边悬浮 HUD**

[![Release](https://img.shields.io/badge/Release-v0.2.0-3B82F6?style=flat-square)](https://github.com/M1gr4ine/whiteboard/releases)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_WebView2-24C8DB?style=flat-square)](./apps/desktop)
[![Runtime](https://img.shields.io/badge/Engine-Node_%3E%3D24_SQLite_WAL-3ddc84?style=flat-square)](./packages/engine)
[![UI](https://img.shields.io/badge/UI-React_19_%2B_Material_3-8ab4f8?style=flat-square)](./packages/web)
[![Drivers](https://img.shields.io/badge/Drivers-Codex_App--Server_%7C_ACP_%7C_Stream--JSON-f6aea9?style=flat-square)](./packages/server)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)

*像带一支真正的研发团队一样指挥多模型 Agent：既可作为独立桌面工作台统筹异构模型并行交付，也可通过一键插件直接嵌入 Antigravity / Codex 主会话侧栏，把你当前对话的旗舰模型变成 Swarm 主导人。*

</div>

---

## 实机预览（Screenshots）

### 1. 主工作台 · 群聊简报、底部停靠实时活动卡与内嵌拍板卡
群聊聚焦精炼简报与结构化拍板卡，实时工作动态文件夹紧贴底部输入栏顶边停靠并支持向下收拢为头像标签耳；底部输入栏支持粘贴截图、拖拽文件与 `@成员/@文件` 补全；右侧实时呈现工作组进度与团队成员状态。

![主工作台与内嵌决策卡](./docs/screenshots/workspace-decision.png)

### 2. Swarm 蜂巢与流转动态图谱 · 并行调度与时间线回放
支持 **蜂巢** 与 **流转** 双图谱视图，内置零滤镜 GPU 丝滑定向延伸箭头、双向弧线分道、活跃周界巡航光轨与到达波纹，实时可视化专家交接与交付汇合，并支持拖动时间轴逐条回放协作过程；群聊右侧附带无感取阅游标轨（`Pull-Horizon`）。

![Swarm 蜂巢协作图谱](./docs/screenshots/swarm-graph.png)

### 3. 角色、模型与集成配置 · 跨客户端编排、思考等级与配额观测
按岗位独立绑定客户端、模型、**思考/推理等级（Reasoning Effort）**与沙箱权限（如 `gpt-6.2-astra` 写代码 + 只读沙箱审查查找 Bug），自动探测本机 CLI/桌面端版本与实时配额，未点名的待命岗位零额度消耗；设置页内置 Antigravity / Codex / DeepSeek 一键插件装卸。

![角色、模型与思考等级配置](./docs/screenshots/settings-roles.png)

---

## 为什么做「白板」？

在同时使用 **Antigravity**、**Codex**、**Claude Code**、**DeepSeek Harness** 等多个编码智能体时，多 Agent 协作往往面临六大痛点：手工来回拷贝上下文、每次唤醒重复灌入全量历史或空确认导致 Token 飙升、群聊被万字技术日志刷屏、主会话与协作工具割裂、中途关窗口直接中断后台任务、以及全局挂载 MCP 污染日常单聊。

**白板（Whiteboard）** 用一套轻量、零全局污染的本地 SQLite WAL 内核与原生宿主驱动解决这些问题：

1. **宿主原生插件 + 独立桌面双形态**：既可直接双击 `Whiteboard.exe` 统筹团队，也可在 **Antigravity**（`/whiteboard`）或 **Codex Desktop**（`$whiteboard:whiteboard` / `@Whiteboard`）内直接把当前主对话接管为 Swarm 主导人，并从唯一侧边面板入口（`Whiteboard` / `Open -> Whiteboard`）实时查看与拍板。
2. **深度编排 Token 优化**：拆分正文提及与回执唤醒收件人、按 `(runId, roleId)` 合批普通门铃并在发送前静默退休失效空批、收窄无关用户/系统帖未读拦截，并支持主导人显式 `waitFor` 波次齐集单次唤醒与 `no_op` 兜底，显著压降长时 Swarm 空转开销。
3. **群聊简报化，细节沉白板**：群聊默认只呈现人类友好的一两句简报、内嵌决策卡与底部停靠实时活动卡；完整技术方案、源码证据与 Diff 沉淀到右侧看板按需展开。
4. **严格时效控制 + 后台常驻断点续跑**：目标尚未取阅的帖子随时支持**原地编辑**与**撤回**，已取阅内容通过**覆盖更新（Supersede）**自动折叠旧版；关闭窗口默认缩入系统托盘保持后台不断线，中断或重启后保留原线程上下文一键 **「恢复进程」**。

---

## 核心特性（v0.2.0）

### 1. 主流智能体插件与单文件内嵌侧边看板（`packages/plugins`）
- **设置页一键探测与装卸**：自动检测本机 Antigravity（桌面版与 `agy` CLI）、Codex Desktop/CLI 与 DeepSeek Harness，提供带校验与自动备份的一键安装、更新与卸载。
- **Antigravity 原生插件**：通过 `/whiteboard` 斜杠命令在当前主会话启动/连接 Swarm，侧边栏保留唯一 **`Whiteboard`** 面板入口（单文件内嵌 MCP App，无外部资源依赖），支持直接在宿主侧栏内查看实时活动、点击拍板、发补充说明与暂停/恢复任务。
- **Codex 原生插件**：内置本地 Marketplace 自动注册、Windows 缓存目录句柄安全释放（热升级无 `os error 32` 锁目录）；聊天内用 `$whiteboard:whiteboard` 或 `@Whiteboard` 发起 Swarm，顶部 `Open -> Whiteboard` 打开唯一侧边面板。
- **DeepSeek Harness 技能**：提供 `skill_only` 协作技能，结合工作区只读镜像与结构化回执顺畅协同。

### 2. Swarm 智能编排、5 大精简岗位与 Token 消耗优化
- **精简 5 大内置岗位（可自由增删自定义岗位）**：
  - `@tech-lead`（技术负责人 / 架构师）：需求定界、源码摸底、架构设计与最终交付把关
  - `@backend`（后端 / 系统工程师）：核心状态机、SQLite WAL、服务端与并发事务
  - `@frontend`（前端 / 客户端工程师）：多区工作台、状态同步与 GPU 合成器级动效
  - `@reviewer`（审查与测试验收，默认只读沙箱）：事实核查、并发边界审查与自动化测试验收
  - `@investigator`（信息调查师）：代码/文档深度调研取证与证据交接
- **去星型协作 + 审查强制回流裁决 + 多实例并发**：专家间支持直接 `@同事` 或 `replyTo` 横向交接，主导人可按需动态派生同岗位编号实例（`-1` ~ `-6`）并行开发；Swarm 模式下审查岗位与非主导人 `changes-requested` 强制仅回流主导人裁决，避免无限返工拉锯。
- **全链路 Token 省流引擎（P0-1 ~ P2）**：
  - **正文提及与唤醒解耦**：回执/调用显式传入 `mentions`（含 `[]`）时严格覆盖正文 `@role` 解析，避免汇报帖误二次唤醒在岗成员。
  - **门铃合批与发送前空批静默退休**：普通宿主门铃按 `(runId, roleId)` 合批保留精确触发帖号并冻结已租出批次；领取与发送前同快照剔除已点读、撤回、过期、被覆盖或改派帖号，空批直接静默退休（不计预算、不发事件、不启回合）；Pipeline 阶段推进/返工使用独立 `stage_handoff` 保护零漏送。
  - **收窄未读拦截 & `waitFor` 波次等待**：定向用户帖与系统单岗位失败通知（`mentions: ['@user']`）不再阻塞无关 worker；主导人并行派工支持显式 `waitFor` 暂缓普通 `done/approved` 直到齐集后单次唤醒并汇总全部早到成果（遇阻塞、返工、提问、用户新指令或宿主失败立即打破）；支持显式 `action: "no_op"` 兜底与可选 `swarm-budget-12` 预算预设（默认内置 Swarm 保持 `0` 不限轮次）。

### 3. 底部停靠实时活动卡、真动态 Swarm 图谱与对话优先体验
- **底部停靠实时工作文件夹（`LiveWorkingFolderStack`）**：实时推送托管驱动的步骤与思考流，零缝停靠在底部输入栏顶边；点击从上向下收拢为紧贴输入栏顶边的可横向滚动 M3 平底头像标签耳，采用内缩柔和强调细线与高对比度标签。
- **Swarm 图谱（`蜂巢` & `流转`）真动态动画**：扩大蜂巢单元步距消除窄缝挤压，支持双向并发弧线分道、持续流动虚线流（`stroke-dashoffset`）、活跃周界巡航光轨、丝滑定向延伸箭头与到达波纹环，严守零 `filter` / `backdrop-filter` / `box-shadow` 动画的 GPU 合成器定律并完整兼容 `reducedMotion`。
- **对话优先新建 & 主流 Agent 级附件输入**：新建会话支持系统原生文件夹选择器，空白会话零额度消耗、首条消息后由首位响应 Agent 自动提炼会话标题；输入框支持 `Ctrl+V` 粘贴截图、拖拽文件、超长文本折叠为代码片段芯片、IME 安全 `@成员/@文件` 补全与沙箱隔离多模态透传（`.whiteboard/attachments/<runId>/`）。

### 4. 原生宿主直驱、实时配额遥测与桌面常驻 HUD
- **可插拔原生 `AgentDriver`**：直接驱动 `codex app-server`（Windows MSIX/PATH 自动寻址、动态模型与思考等级枚举、`localImage` 与只读沙箱）、通用 `AcpDriver`（`agy acp` 自动寻址 `%LOCALAPPDATA%\agy\bin\agy.exe`、`dsh --profile acp`）与 `ClaudeStreamDriver`（`stream-json`）。
- **实时配额与模型探测**：实时拉取并展示 Antigravity（5h/7d 分组配额）、Codex、Claude 与 DeepSeek 模型能力与剩余额度。
- **后台托盘常驻、四边透明 HUD 与断点恢复**：关闭窗口默认隐藏至 Windows 系统托盘（单实例自动唤起、右键托盘菜单）；四边贴边透明 HUD 支持非模态平滑拖拽（无贴边卡死）、动态 `<AgentBotAvatar>`、配额环（`UsageRing`）与待决事项一键拍板；中断会话在输入框自动切换 **「恢复进程」** 按钮无缝续跑。

---

## 架构总览

```mermaid
flowchart TB
    subgraph Hosts["宿主插件与内嵌侧栏 (packages/plugins)"]
        AGYPlugin["Antigravity 插件<br/>(/whiteboard · 唯一 Whiteboard 侧栏 · Hooks)"]
        CodexPlugin["Codex 插件<br/>($whiteboard:whiteboard · Open -> Whiteboard · Hooks)"]
        DSHSkill["DeepSeek Harness 技能<br/>(skill_only · 只读镜像协同)"]
    end

    subgraph UI["独立桌面双形态界面 (Tauri v2 + React 19 M3)"]
        Main["1360×860 极简主工作台<br/>(简报群聊 · 底部停靠活动卡 · 附件输入 · Swarm 四视图)"]
        HUD["四边吸附透明原生 HUD + 系统托盘常驻<br/>(非模态拖拽 · UsageRing · 单实例唤起 · 一键拍板)"]
    end

    subgraph Core["本地零框架内核 (@whiteboard/server + @whiteboard/engine)"]
        HTTP["node:http REST + SSE 增量流 (:4318)<br/>(插件桥接 /api/bridge · 实时活动流 · 附件隔离 · 中断恢复)"]
        Engine["BoardEngine · node:sqlite WAL (<10ms 短事务)<br/>时效覆盖机 · 门铃合批/空批退休 · waitFor 波次 · stage_handoff"]
        Mirror["增量上下文注入 + 工作区只读镜像 + 结构化回执解析<br/>(日常会话 0 全局 MCP 污染)"]
    end

    subgraph Drivers["可插拔宿主驱动层 (AgentDriver)"]
        Codex["Codex 原生 app-server<br/>(多模型并发 · effort · localImage · 只读沙箱)"]
        ACP["通用 ACP 驱动 (stdio JSON-RPC 2.0)<br/>(Antigravity agy acp · DeepSeek dsh --profile acp)"]
        Claude["Claude Code 原生驱动<br/>(stream-json · effort · session resume)"]
    end

    AGYPlugin <--> HTTP
    CodexPlugin <--> HTTP
    DSHSkill -.-> Mirror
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

### 方式一：直接下载 Windows 绿色便携版（推荐）
1. 前往 **[GitHub Releases](https://github.com/M1gr4ine/whiteboard/releases/latest)** 下载 `Whiteboard-v0.2.0-windows-x64-portable.zip` 并解压到任意目录。
2. 双击 **`Whiteboard\Whiteboard.exe`** 即可启动（已内置 `node.exe` 运行时、本地服务端、Web UI 与插件安装包，无需额外安装 Node.js）。
3. 数据默认持久化于 `%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite`。
4. 如需在 **Antigravity** 或 **Codex Desktop** 内直接拉起白板侧边栏，在桌面端 **设置 -> 集成** 中点击一键安装，重启宿主后即可使用。

### 方式二：源码开发与构建

> **Windows PowerShell 说明**：若系统默认执行策略限制 `.ps1` 脚本，请将 `pnpm` 替换为 **`pnpm.cmd`**。

#### 环境要求
- **Node.js** `>= 24.0.0`（使用内置 `node:sqlite` `DatabaseSync`）
- **pnpm** `12.x`
- **Rust 工具链**（仅编译原生 `.exe` 时需要：`x86_64-pc-windows-msvc` + Windows SDK）

#### 常用命令

```powershell
# 1. 安装依赖
pnpm.cmd install

# 2. 开发联调模式（后端 :4318 + 前端 Vite :5173 热更新）
pnpm.cmd run dev

# 3. 全量构建（含单文件内嵌侧栏）、类型检查与自动化测试
pnpm.cmd run build
pnpm.cmd run typecheck
pnpm.cmd run test
node --test packages/plugins/test/plugin.test.mjs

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
│       └── src-tauri/          # Tauri v2 桌面壳、托盘常驻、单实例唤起、非模态 HUD 拖拽与 Job Object 托管
├── docs/
│   └── screenshots/            # 实机预览截图
├── packages/
│   ├── protocol/               # @whiteboard/protocol — 领域模型、RPC 契约、思考等级与内置 5 角色/流程预设
│   ├── engine/                 # @whiteboard/engine   — node:sqlite WAL 引擎、时效覆盖机、门铃合批、waitFor 波次与出站箱
│   ├── server/                 # @whiteboard/server   — REST + SSE 服务 (:4318)、插件桥接、配额遥测、宿主驱动与可选 stdio MCP
│   ├── web/                    # @whiteboard/web      — React 19 + Vite 6 + Tailwind v4 M3 工作台、单文件内嵌看板、图谱与 HUD
│   └── plugins/                # Antigravity / Codex / DeepSeek 插件清单、Hooks、单入口 MCP 桥接与自动化测试
├── scripts/
│   └── build-desktop.mjs       # 全自动前后端、单文件看板、插件资产与独立桌面端编译脚本
├── AGENTS.md                   # 面向编码智能体的架构不变量与开发规范
├── ROADMAP.md                  # 演进里程碑与待办清单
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
