<div align="center">

# 白板 · Whiteboard

**跨客户端多智能体 Swarm 协作工作台 · Antigravity / Codex 原生侧边看板插件 · 四边悬浮 HUD**

[![Release](https://img.shields.io/badge/Release-v0.2.3-3B82F6?style=flat-square)](https://github.com/M1gr4ine/whiteboard/releases/tag/v0.2.3)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_WebView2-24C8DB?style=flat-square)](./apps/desktop)
[![Engine](https://img.shields.io/badge/Engine-Node_%3E%3D24_SQLite_WAL-3ddc84?style=flat-square)](./packages/engine)
[![UI](https://img.shields.io/badge/UI-React_19_%2B_Material_3-8ab4f8?style=flat-square)](./packages/web)
[![Plugins](https://img.shields.io/badge/Plugins-Antigravity_%7C_Codex_%7C_DeepSeek-f59e0b?style=flat-square)](./packages/plugins)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)

*把你的 Antigravity、Codex、Claude Code、DeepSeek 编成一支真正并肩作战的研发团队：<br/>
既可在日常 IDE / 客户端主会话里用一条命令展开同款实时侧边看板，也能作为独立桌面工作台后台常驻统筹多模型并行交付。*

[实机预览](#实机预览) · [双形态使用](#双形态无缝协作) · [核心机制与省流引擎](#核心机制与-token-省流引擎) · [快速开始](#快速开始) · [架构与目录](#架构设计)

</div>

---

## 实机预览

### 1. 主工作台 · 底部停靠实时活动卡、简报群聊与 Swarm 总览
群聊只保留人类可读的简报与决策卡，长文与源码证据沉淀至右侧看板；实时工作动态文件夹（`LiveWorkingFolderStack`）零缝停靠在底部输入栏顶边，实时展示在途成员的思考摘要与工具步骤，点击不同成员耳条即可切换追踪。

![主工作台与底部停靠实时活动文件夹](./docs/screenshots/workspace-live.png)

### 2. Swarm 蜂巢动态图谱 & 向下收拢头像耳条
重做的宽通道蜂巢 / 流转双视图支持双向并发弧线分道、持续流动虚线、丝滑定向延伸箭头与活跃周界巡航光轨，并支持拖动时间轴回放整场协作；实时活动卡可从上向下收拢为紧贴输入栏顶边的可横向滚动 M3 头像耳条，释放完整阅读视野。

![Swarm 蜂巢动态图谱与收拢头像耳条](./docs/screenshots/swarm-graph.png)

### 3. 智能体插件一键集成（Antigravity · Codex · DeepSeek）
无需手动折腾全局 MCP 配置。在设置页自动扫描本机客户端与 CLI 版本，一键安装、升级或卸载插件（自动备份原配置，卸载仅清理 Whiteboard 自有文件），安装后即可在宿主主会话内直接拉起同款单文件侧边看板。

![主流智能体插件一键集成](./docs/screenshots/settings-integrations.png)

### 4. 精简 6 大默认岗位 · 跨客户端模型、思考档位与沙箱隔离
内置岗位精简为 6 个高频角色（支持自由增删自定义角色），可按岗位独立指定客户端、模型、推理/思考等级与读写/只读沙箱权限，动态读取本机模型与配额，未点名的待命岗位零额度消耗。

![精简 5 大角色与跨客户端模型配置](./docs/screenshots/settings-roles.png)

---

## 双形态无缝协作

Whiteboard `v0.2.3` 共享同一本地 SQLite WAL 内核与只读工作区镜像，提供两种互不冲突的使用入口：

| 使用形态 | 适用场景 | 启动与交互方式 |
| --- | --- | --- |
| **宿主原生侧边插件** | 已在 **Antigravity** 或 **Codex Desktop** 主会话里写代码，想把当前旗舰模型直接升级为 Swarm 主导人 | 设置页一键安装并重启宿主：<br/>• **Antigravity**：聊天输入 `/whiteboard` 启动或连接协作，侧栏点击唯一 **`Whiteboard`** 入口打开看板。<br/>• **Codex Desktop**：聊天输入 `$whiteboard:whiteboard`（或 `@Whiteboard`）启动协作，右上角 **`Open -> Whiteboard`** 打开看板。<br/>• **DeepSeek Harness**：提供 `skill_only` 技能，经只读镜像与结构化回执协同。 |
| **独立桌面工作台 + HUD** | 需要多项目管理、全屏审阅图谱/看板、后台托盘常驻或屏幕边缘轻量监工 | 双击 **`Whiteboard.exe`** 打开 `1360×860` 主窗口；关闭窗口默认缩入系统托盘不断线；左下角一键切换四边透明悬浮 **HUD**（非模态平滑拖拽、配额环、待决事项一键拍板）。 |

> **零全局 MCP 污染**：日常单聊不会自动进入白板任务，也不会往你的日常 CLI 配置里硬塞全局 MCP；托管专家通过宿主直驱协议流 + 回合末结构化回执（`whiteboard-receipt`）+ 工作区只读镜像（`.whiteboard/run-<runId>.md`）闭环协作。

---

## 核心机制与 Token 省流引擎

### 1. 精简 6 大内置岗位与 Swarm 智能编排

| 岗位 | 职责定位 | 默认沙箱 | 典型分工 |
| --- | --- | --- | --- |
| **`@tech-lead`** | 技术负责人 / 架构师 | 读写 | 需求定界、架构设计与任务拆解、按专长派工与裁决收敛交付 |
| **`@backend`** | 后端 / 系统工程师 | 读写 | 核心状态机、SQLite WAL、服务与并发事务 |
| **`@frontend`** | 前端 / 客户端工程师 | 读写 | 界面布局、状态同步、GPU 合成器级动效 |
| **`@reviewer`** | 审查与测试验收 | **只读** | 源码事实核查、并发边界审查与自动化验收 |
| **`@investigator`** | 信息调查师 | **只读** | 代码/文档深度调研取证并向同事移交证据 |
| **`@advisor`** | 方案顾问 | **只读** | 架构与实现方案源码事实核查、风险权衡与可行性建议（默认 Codex `gpt-6.2-astra` `xhigh`） |

- **懒拉起 & 多实例并发**：未点名岗位保持 `standby` 零消耗；主导人可按需动态派生同岗位编号实例（如 `@backend-1` ~ `@backend-6`）并行开发互不重叠的文件。
- **去星型直连 & 审查强制回流裁决**：专家间可直接 `@同事` 或 `replyTo` 点对点交接；Swarm 模式下审查岗位与所有非主导人的 `changes-requested` 强制仅回流主导人裁决，避免过度防御与无限返工拉锯。

### 2. 专为长时 Swarm 设计的 Token 省流引擎（P0-1 ~ P2）

针对多智能体长任务中最常见的“主导人空确认唤醒、过期门铃重复拉起、无关消息拦全员”三大损耗源，引擎在协议层与存储层做了全链路收敛：

| 机制 | 解决的问题 | 核心行为 |
| --- | --- | --- |
| **正文提及与唤醒解耦** | 汇报帖顺手写到同事导致误二次唤醒 | 显式传入 `mentions`（含空数组 `[]`）严格覆盖正文 `@role` 解析；仅手写用户帖与未传 `mentions` 回退正文解析。 |
| **门铃合批 + 空批静默退休** | 连续消息或撤回/过期帖反复拉起无效回合 | 普通宿主门铃按 `(runId, roleId)` 合批保存精确触发帖号，已租出批次冻结；领取与发送前同快照剔除已点读、撤回、过期、覆盖或改派帖号，空批静默退休（不计预算、不发事件、不启回合）。 |
| **`stage_handoff` 独立保护** | Pipeline 带阶段 TTL 的交接帖被过滤丢唤醒 | 阶段推进与返工使用独立 `stage_handoff` 门铃，确保接手岗位必然唤醒，同时提示词仍正常过滤过期正文。 |
| **收窄未读拦截守卫** | 单个定向指令或单岗位报错卡死全员收尾 | 定向用户帖仅作用于目标岗位；系统单岗位失败通知（`mentions: ['@user']`）不再阻塞任何 worker，同时完整保留 `getTargetRoleIds()` 用户帖原地编辑锁。 |
| **`waitFor` 波次等待 + `no_op`** | 并行派工时每完成一人就打断主导人一次 | 主导人派工可声明 `waitFor: string[]`（绑定派工帖号、`stageEpoch` 与作者拉取记录），暂缓普通 `done/approved` 直到齐集后单次唤醒并一次汇总全部早到成果；遇阻塞、返工、提问、用户新指令或宿主失败立即打破防死锁。支持显式 `action: "no_op"` 兜底与可选 `swarm-budget-12` 预算预设（默认内置仍为 `0` 不限轮次）。 |

### 3. 桌面端 craft、多模态输入与可靠恢复

- **对话优先新建**：原生系统文件夹选择器（Windows `IFileOpenDialog`）、空白会话不提前消耗额度、发出首条消息后由首位响应 Agent 自动提炼标题（手动重命名后锁定）。
- **全形态附件与 `@` 双模补全**：支持 `Ctrl+V` 粘贴截图、拖拽文件、超长文本自动折叠为代码片段芯片、图片灯箱预览、IME 安全 `@成员/@文件` 补全（自动尊重 `.gitignore`）；附件按会话隔离存于 `.whiteboard/attachments/<runId>/` 并自动写入 `.git/info/exclude`（兼容 Git linked worktree）。
- **Pull-Horizon 时效控制**：目标尚未取阅的帖子随时**原地编辑**或**撤回**；已取阅后自动切换为**覆盖更新（Supersede）**并遵守叶子优先死链规则（绝不复活已撤回/过期旧版）。
- **零滤镜 GPU 合成层动效**：严格禁止动画 CSS `filter`、`backdrop-filter` 与 `box-shadow` 模糊半径，仅使用 `transform`、`opacity`、SVG `stroke-dashoffset` 与 `grid-template-rows`，完整支持系统与应用内 `reducedMotion`。
- **原线程断点恢复**：服务重启后自动重建已绑定会话观测状态；手动暂停或中断的会话在输入框空置时自动显示 **「恢复进程」**，一键续跑 `thread/resume` / `session/resume` / `--resume` 上下文。

---

## 架构设计

```mermaid
flowchart TB
    subgraph Plugins["宿主插件与单文件侧栏 (packages/plugins)"]
        AGY["Antigravity 插件<br/>/whiteboard · 唯一 Whiteboard 侧栏 · Hooks"]
        CDX["Codex 插件<br/>$whiteboard:whiteboard · Open -> Whiteboard · Hooks"]
        DSH["DeepSeek Harness 技能<br/>skill_only · 只读镜像协同"]
    end

    subgraph Desktop["桌面双形态 (Tauri v2 + React 19 M3)"]
        Main["1360×860 主工作台<br/>简报群聊 · 底部停靠活动卡 · 动态图谱 · 插件集成"]
        HUD["四边透明非模态 HUD + 托盘常驻<br/>单实例唤起 · UsageRing · 一键拍板"]
    end

    subgraph Kernel["本地零框架内核 (@whiteboard/server + @whiteboard/engine)"]
        HTTP["node:http REST + SSE (:4318)<br/>/api/bridge · 实时活动流 · 附件隔离 · 断点恢复"]
        Engine["BoardEngine · node:sqlite WAL (<10ms 短事务)<br/>时效覆盖机 · 门铃合批/空批退休 · waitFor 波次 · stage_handoff"]
        Mirror["增量上下文注入 + 工作区只读镜像 + 回执解析"]
    end

    subgraph Drivers["可插拔原生宿主驱动 (AgentDriver)"]
        CodexDrv["CodexAppServerDriver<br/>codex app-server · 多模型并发 · effort · localImage"]
        AcpDrv["AcpDriver (stdio JSON-RPC 2.0)<br/>agy acp (自动寻址) · dsh --profile acp"]
        ClaudeDrv["ClaudeStreamDriver<br/>claude stream-json · effort · session resume"]
    end

    AGY <--> HTTP
    CDX <--> HTTP
    DSH -.-> Mirror
    Main <--> HTTP
    HUD <--> HTTP
    HTTP <--> Engine
    Engine <--> Mirror
    Engine <--> CodexDrv
    Engine <--> AcpDrv
    Engine <--> ClaudeDrv
```

---

## 快速开始

### 方式一：下载 Windows x64 绿色便携版（推荐）

1. 前往 **[GitHub Releases](https://github.com/M1gr4ine/whiteboard/releases/latest)** 下载 **`Whiteboard-v0.2.3-windows-x64-portable.zip`** 并解压到任意目录。
2. 直接双击 **`Whiteboard\Whiteboard.exe`** 启动（内置 `node.exe` 运行时、本地服务端、Web UI 与全套插件资产，无需额外安装 Node.js）。
3. 数据默认持久化于 `%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite`。
4. 如需在 **Antigravity** 或 **Codex Desktop** 内使用侧边看板，在桌面端打开 **设置 → 智能体插件** 点击一键安装并重启对应宿主即可。

### 方式二：源码开发与编译

> **Windows PowerShell 说明**：若系统执行策略限制 `.ps1`，请将 `pnpm` 替换为 **`pnpm.cmd`**。

- **环境要求**：Node.js `>= 24.0.0`（内置 `node:sqlite`）、`pnpm@12.x`；编译原生 `.exe` 另需 Rust (`x86_64-pc-windows-msvc`) + Windows SDK。

```powershell
# 1. 安装依赖
pnpm.cmd install

# 2. 开发模式（后端 :4318 + 前端 Vite :5173 代理热更新）
pnpm.cmd run dev

# 3. 拓扑构建（含单文件内嵌看板）、类型检查与全量测试
pnpm.cmd run build
pnpm.cmd run typecheck
pnpm.cmd run test
node --test packages/plugins/test/plugin.test.mjs

# 4. 一键编译绿色便携桌面端 -> release/Whiteboard/Whiteboard.exe
pnpm.cmd run build:exe
```

---

## 仓库结构

```text
whiteboard/
├── apps/
│   └── desktop/
│       ├── splash/             # 暗色极速启动屏
│       └── src-tauri/          # Tauri v2 壳、托盘常驻、单实例唤起、非模态 HUD 拖拽与 Job Object 托管
├── docs/
│   └── screenshots/            # v0.2.0 实机界面截图
├── packages/
│   ├── protocol/               # @whiteboard/protocol — 领域类型、RPC 契约、内置角色与 Swarm 预设
│   ├── engine/                 # @whiteboard/engine   — node:sqlite WAL 状态机、门铃合批、waitFor 与时效引擎
│   ├── server/                 # @whiteboard/server   — REST + SSE 服务 (:4318)、插件桥接、配额遥测与原生驱动
│   ├── web/                    # @whiteboard/web      — React 19 + Tailwind v4 M3 工作台、单文件嵌入看板与 HUD
│   └── plugins/                # Antigravity / Codex / DeepSeek 插件清单、Hooks、单入口 MCP 桥接与单测
├── scripts/
│   └── build-desktop.mjs       # 前后端、单文件看板、插件资产与独立桌面端一键构建脚本
├── AGENTS.md                   # 编码智能体工程规范与硬不变量
├── ROADMAP.md                  # 已落地里程碑与后续规划
└── LICENSE                     # MIT 开源协议
```

> 详细内核不变量与工程规范见 **[AGENTS.md](./AGENTS.md)**，已落地里程碑与下阶段规划见 **[ROADMAP.md](./ROADMAP.md)**。

---

## 致谢（Acknowledgements）

白板的设计与演进深受以下优秀工具与开源项目启发，特此致谢：

- **Antigravity Swarm（AGY Swarm）** — 在主导人动态拆解工作组、专家池按需并行调度、蜂巢/流转协作图谱与共享消息板范式上的深度实践范本。
- **[jazzenchen/agent-hud-open](https://github.com/jazzenchen/agent-hud-open)（Agent HUD）** — 屏幕边缘原生悬浮 HUD 范式、零滤镜 GPU 合成层动效准则、动态机器人（`<AgentBotAvatar>`）与配额环（`UsageRing`）设计及跨客户端本机遥测经验。
- **[KKKKhazix/agent-autoloop](https://github.com/KKKKhazix/agent-autoloop)（agent-autoloop）** — *「注意力最贵，默认安静；让后台 Agent 自己接活跟进，拿不准才发卡片拍板」* 产品哲学，以及零全局 MCP 污染与结构化回执回收架构启发。

---

## 开源协议（License）

本项目采用 **[MIT License](./LICENSE)** 开源协议，欢迎自由使用、修改与二次分发。
