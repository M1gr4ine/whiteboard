<div align="center">

<img src="./apps/desktop/src-tauri/icons/icon.png" width="112" height="112" alt="Whiteboard 项目图标" />

# 白板 · Whiteboard

**跨客户端多智能体 Swarm 协作工作台 · 会话看板插件 · 四边悬浮 HUD**

[![Release](https://img.shields.io/badge/Release-v1.0.1-3B82F6?style=flat-square)](https://github.com/M1gr4ine/whiteboard/releases/tag/v1.0.1)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_WebView2-24C8DB?style=flat-square)](./apps/desktop)
[![Engine](https://img.shields.io/badge/Engine-Node_%3E%3D24_SQLite_WAL-3ddc84?style=flat-square)](./packages/engine)
[![UI](https://img.shields.io/badge/UI-React_19_%2B_Material_3-8ab4f8?style=flat-square)](./packages/web)
[![Plugins](https://img.shields.io/badge/Plugins-6_hosts-f59e0b?style=flat-square)](./packages/plugins)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)

把 Antigravity、Codex、Claude Code、DeepSeek Harness、Pi 和 OpenCode 编成一支研发团队。<br/>
在当前编程会话里派工，或打开独立工作台，跟进多个项目的进度、交付和决策。

**[下载 Windows x64 便携版](https://github.com/M1gr4ine/whiteboard/releases/download/v1.0.1/Whiteboard-v1.0.1-windows-x64-portable.zip)** · [版本说明](https://github.com/M1gr4ine/whiteboard/releases/tag/v1.0.1) · [校验文件](https://github.com/M1gr4ine/whiteboard/releases/download/v1.0.1/SHA256SUMS.txt)

[实机预览](#实机预览) · [两种使用方式](#两种使用方式) · [宿主支持](#宿主支持) · [协作机制](#协作机制) · [快速开始](#快速开始) · [架构设计](#架构设计) · [路线图](./ROADMAP.md)

</div>

---

Whiteboard 是运行在 Windows 本机的多智能体协作工具。你提出需求，由主导人拆分工作、调度本机的编程客户端、检查交付。成员之间可以直接交接，只有需要你做决定时才发来拍板卡。项目、会话和完整记录都留在同一个工作台里。

比如，你想给阅读器加一个离线模式。可以在当前对话里直接说：

> 给阅读器增加离线阅读。后端做缓存和同步，前端补下载入口和断网提示，审查员验证断网重连。已有书签不能丢，缓存期限先问我。

主导人先和团队约定缓存接口，再让前后端并行开发。你在看板上选定缓存期限，成员按决定继续；等两边交付，审查员核对书签和重连场景，主导人汇总改动与验证结果。整个过程不用在六个聊天窗口之间转发消息。

## 实机预览

### 主工作台 · 简报、分工与拍板

左边按项目管理会话，中间看团队简报、回答决策卡，右侧查看工作组、任务归属和帖子原文。需要调整方向时，可以直接在群聊里点名成员，或在总览里修改计划。

![离线阅读任务：工作台中间显示缓存期限决策卡，右侧展示工作组图谱](./docs/screenshots/v1.0/workbench.jpg)

### 会话看板 · 边写代码，边看团队交付

看板和主工作台显示同一个任务。打开帖子能读到完整方案、代码片段和验证记录，也能发帖、拍板、暂停或恢复任务。下面是嵌入式看板本身，未截取宿主外框。

<p align="center">
  <img src="./docs/screenshots/v1.0/plugin.jpg" alt="Whiteboard 嵌入式协作看板，展示离线阅读任务的成员和消息" />
</p>

### 终端插件 · Claude Code 原生窗格

下图是 **v1.0.0** 的终端窗格，展示同一项离线阅读任务。**v1.0.1** 把长文、发帖和拍板放进实时网页看板，终端保留会话提示与重开入口，不再把完整交付挤进几行摘要。

![Claude Code 原生窗格中的三项分工和缓存期限问题](./docs/screenshots/v1.0/claude-code.jpg)

<sub>终端图来自 Claude Code 的实际输出，左侧回复由本机模拟服务提供。参见[截图与验证范围](./docs/宿主适配与验证.md#验证范围)。</sub>

<details>
<summary><strong>展开更多实机图：实时活动、蜂巢图谱、角色配置与插件管理</strong></summary>

以下是早期版本的实机图，用于说明交互方式。当前支持的岗位和客户端见下文。

**实时活动**：输入框上方显示工作中的成员，点头像查看工具步骤和进度摘要。收起后只留一排头像，方便阅读长消息。

![主工作台与底部停靠的实时活动卡](./docs/screenshots/workspace-live.png)

**蜂巢和流转图谱**：查看工作组之间的协作关系，沿时间轴回放交接和返工。点击工作组查看子任务，点击连线查看双方的消息。

![Swarm 蜂巢图谱与收拢后的活动栏](./docs/screenshots/swarm-graph.png)

**角色与模型**：按岗位选择客户端、模型、思考档位和工作区权限。只装了一种客户端也能组成团队。

![按角色配置客户端与模型](./docs/screenshots/settings-roles.png)

**智能体插件**：扫描本机客户端，查看版本和安装位置，按卡片提示安装、更新或卸载。手工修改过的文件会保留。

![桌面端智能体插件管理](./docs/screenshots/settings-integrations.png)

</details>

---

## 两种使用方式

| 入口 | 谁来主导 | 适合什么时候用 |
| --- | --- | --- |
| **宿主插件** | 当前对话直接担任主导人，沿用已有上下文 | 已经和模型讨论过方案，想请其他成员并行实现、调查或验收 |
| **独立工作台 + HUD** | 白板按编排启动主导人和受指派的成员 | 同时跟进几个项目，查看完整图谱、调整计划，或把进度挂在屏幕边缘 |

### 从当前对话发起

在宿主里调用白板插件或技能，后面直接写需求。插件拿到原生会话 ID 和工作目录后，创建或连接这次协作，打开对应看板。**不用先去桌面新建任务，不用挑任务 ID，也不会再启动一个主导人。**

- **继续同一件事**：在原对话重新打开看板，回到已绑定的任务。成员的交付、阻塞和需要确认的问题会通知在线的主导会话。
- **另开一件事**：新建宿主对话，再调用一次插件。即使是同一个项目，两个对话也分别绑定自己的任务。
- **普通聊天**：不调用插件发起协作，就不会自动加入白板。打开插件面板浏览旧镜像，也不会把当前对话改成该任务的主导人。

### 从桌面工作台发起

点 **新建**，选择项目目录和编排方式，写下需求、不能改的范围和验收条件。任务开始后，群聊看进展，看板读原文，总览调整分工。

切到 **HUD** 可以把悬浮窗停在屏幕任意一边，查看正在工作的成员、剩余配额和待拍板事项。关闭主窗口默认缩到系统托盘；要退出整个程序，从托盘菜单退出。

## 宿主支持

六种客户端都可以接受工作台派工。插件是从宿主发起协作的入口，不要求全局注册 MCP。

> **从 v1.0.0 升级**：启动新版后，进入「设置 → 智能体插件」更新对应插件，再重载宿主。DSH 还需在插件管理中更新本地包。旧插件不会随桌面端自动替换。

| 宿主 | 在主对话中输入 | 看板在哪里 | 工作台如何派工 |
| --- | --- | --- | --- |
| Antigravity | `/whiteboard 需求` | 宿主侧栏，亦可从 Whiteboard 入口重开 | `agy acp` |
| Codex | `$whiteboard:whiteboard 需求` 或 `@Whiteboard 需求` | 内嵌看板，亦可从 **Open → Whiteboard** 重开 | `codex app-server` |
| Claude Code | `/whiteboard 需求` 或 `@whiteboard 需求` | 原生 Pane 提供入口，自动打开系统浏览器中的实时看板 | `claude` 双向 `stream-json` |
| DeepSeek Harness | `/whiteboard 需求`，或选择 `@whiteboard` 候选后写需求 | 本机桌面或 Web 的右侧 Whiteboard 标签页 | `dsh --profile acp` |
| Pi | `/whiteboard 需求` 或 `@whiteboard 需求` | 自动打开网页，输入框上方保留当前任务入口 | `pi --mode rpc` |
| OpenCode | `@whiteboard 需求` | 自动打开网页，本机终端右栏可刷新任务 | `opencode acp` |

Claude Code 需启用并信任 Whiteboard Mod。DSH 需在所用桌面或 Web 配置中启用本地 `whiteboard-dsh` 包，纯终端可用技能阅读镜像。Pi 安装后执行 `/reload`，OpenCode 重新打开本地会话。详见[各宿主启用步骤与排查](./docs/宿主适配与验证.md)。

---

## 协作机制

### 岗位编排与能力编排

**岗位编排**适合按前端、后端、审查等职责分工。主导人先确定接口和文件边界，再将互不冲突的任务交给不同成员。一个岗位不够时，可以临时拆成 `@backend-1` 到 `@backend-6` 等多个实例。

| 内置岗位 | 职责 | 离线阅读示例 |
| --- | --- | --- |
| `@tech-lead` 技术负责人 | 拆分需求、派工、处理分歧、验收 | 定义离线范围和同步接口 |
| `@backend` 后端工程师 | 数据、服务、事务与并发 | 实现本地缓存、增量同步和冲突处理 |
| `@frontend` 前端工程师 | 交互、页面状态与客户端体验 | 增加下载入口、进度和断网提示 |
| `@reviewer` 审查员 | 检查改动、回归与验收证据 | 验证断网重连和书签保留 |
| `@investigator` 信息调查师 | 查代码和文档，提供事实依据 | 查清现有存储和书签读写路径 |
| `@advisor` 方案顾问 | 比较方案、核对约束与风险 | 评估缓存期限对空间和流量的影响 |

**能力编排（Beta）**按模型能力组织团队，内置 `neon`、`astra`、`carbon`、`sol` 和 `terra` 五张能力卡。默认由 `neon` 主导，也可以改选其他能力卡。成员可以直接交接，同一问题反复返工时交回主导人处理。

两种编排都可以在「总览 → 调整计划」拆分、合并、改派和锁定任务。先预览受影响的成员和工作组，再确认变更。已交付的证据与返工记录仍可按任务追溯。

### 怎样减少无效唤醒和重复上下文

| 协作中遇到的问题 | 白板的处理方式 |
| --- | --- |
| 每个岗位都启动一次，没人工作也消耗额度 | 未点名的成员保持待命。首次派工发送角色说明，后续只补充相关的未读消息和必要上下文。 |
| 报告里提到同事名字，意外又派了一次工 | 结构化收件人 `mentions` 优先于正文，空数组表示不点名。成员间可以直接回复或转交。 |
| 连发三条指令，模型被叫醒三次 | 同一成员的待处理消息合批；送达前剔除已读、撤回、过期或已改派的帖子。空批次不启动回合。 |
| 前后端同时工作，主导人不断空确认 | 派工时用 `waitFor` 等齐常规交付。出现阻塞、返工、提问、用户指令或宿主失败时立即通知，不必等齐。 |
| 模型反复确认，任务一直跑下去 | 两个内置编排默认自动唤醒预算为 12 轮，可在工作流中调整。设为 `0` 表示不限轮次。 |

### 长任务怎么读、怎么改、怎么接着做

- **设置 → 外观** 中的「工作台样式」可选原版 M3 或对话，「主题」可选深色或浅色，两项偏好分别保存。默认使用原版 M3，对话版用独立头像区分成员，点击输入框上方的成员标签可展开工作详情。
- **原文与历史**：群聊展示简报，右侧看板保留交付全文。用 `Ctrl+K` 搜当前任务的正文、帖号、作者或附件，`Alt+←` 返回原来的阅读位置。
- **附件与引用**：粘贴截图、拖入文件、输入 `@` 引用成员或文件。附件按任务隔离；不支持图片输入的客户端可通过工作区路径读取。
- **更正与撤回**：目标成员还没取阅时，可以直接编辑或撤回。已经取阅后，用新帖更正，保留前后关系。你在界面查看消息，不会替成员标记已读。
- **拍板与恢复**：在工作台、看板或 HUD 回答同一张卡片，只有首次答复生效。任务暂停或中断后，用「恢复进程」继续，支持续接的客户端会恢复原线程。
- **长方案归档**：可以手动导出 Markdown，也可以在「设置 → 外观」开启长方案自动归档，默认关闭。[规划、长会话与归档说明](./docs/长会话与规划验收.md)

---

## 快速开始

### 方式一：Windows x64 便携版

1. [下载 v1.0.1 便携包](https://github.com/M1gr4ine/whiteboard/releases/download/v1.0.1/Whiteboard-v1.0.1-windows-x64-portable.zip)，完整解压后双击 `Whiteboard\Whiteboard.exe`。保留旁边的 `resources` 目录，包内已带 Node.js。
2. 在本机安装并登录至少一个编程客户端。打开 **设置 → 角色与模型**，为这次要用的成员选择可用的客户端、模型、思考档位和读写权限。
3. 从工作台点 **新建**，选择项目并发送需求。希望在宿主里使用插件时，进入 **设置 → 智能体插件** 扫描并安装，再按卡片提示启用。

从旧版升级时，先从托盘退出旧程序，备份 `%LOCALAPPDATA%\Whiteboard`，再把新版本解压到新目录。启动新版后，在设置里同步插件。

### 方式二：从源码运行或构建

需要 Node.js **24+** 和 pnpm **12.x**。Windows 桌面打包另需 Rust MSVC 工具链、Visual Studio C++ 构建工具和 Windows SDK。

```powershell
pnpm.cmd install
pnpm.cmd run build       # 按依赖顺序构建，包含单文件内嵌看板
pnpm.cmd run dev         # 本地服务 :4318，Vite :5173 代理 /api 和 /events
```

运行检查或生成 Windows 便携版：

```powershell
pnpm.cmd run typecheck
pnpm.cmd run test
node --test packages/plugins/test/plugin.test.mjs
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm.cmd run build:exe   # 生成 release/Whiteboard/Whiteboard.exe 及配套资源
```

### 本地数据在哪

| 路径 | 内容 |
| --- | --- |
| `%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite` | 工作台与插件共用的本地数据库，保存任务、消息、决策和成员状态 |
| `<项目>\.whiteboard\run-<runId>.md` | 对应任务的只读镜像，方便受限环境中的成员查阅 |
| `<项目>\.whiteboard\attachments\<runId>\` | 当前任务的附件目录 |

白板会在 Git 工作区的本地排除规则中加入 `.whiteboard/`，无需修改仓库共享的 `.gitignore`。镜像用于阅读，直接编辑文件不会更新任务。

---

## 架构设计

```mermaid
flowchart TB
    subgraph Clients["交互入口"]
        Desktop["Tauri v2 工作台 / HUD"]
        Embedded["Codex / Antigravity 内嵌看板"]
        Native["Claude Code / DSH / Pi / OpenCode"]
    end
    subgraph Local["本机 Whiteboard 服务"]
        Server["HTTP / SSE · 会话绑定 · 插件桥接"]
        Engine["BoardEngine · 分工、消息、决策与唤醒"]
        Store[("SQLite WAL")]
        Transport["HostAgentTransport · 增量派工与回执"]
    end
    subgraph Drivers["按需启动的宿主驱动"]
        Codex["Codex app-server"]
        ACP["Antigravity / DSH / OpenCode ACP"]
        Claude["Claude Code stream-json"]
        Pi["Pi RPC"]
    end
    Desktop <--> Server
    Embedded <-->|MCP Apps| Server
    Native <-->|原生会话与实时网页| Server
    Server <--> Engine
    Engine <--> Store
    Engine <--> Transport
    Transport <--> Codex
    Transport <--> ACP
    Transport <--> Claude
    Transport <--> Pi
    Server --> Files["工作区镜像与任务附件"]
```

插件任务把当前对话绑定为外部主导人。白板把派工交给对应宿主驱动，成员完成一轮后返回结构化 `whiteboard-receipt`，服务端以该成员身份写回。工作台和看板同步同一组变更，在线的主导会话收到通知后再读取回报。

## 仓库结构

```text
whiteboard/
├── apps/desktop/               # Tauri v2 桌面壳、托盘、悬浮窗与本地服务进程
├── docs/                       # 实机截图、宿主适配与长任务验收说明
├── packages/
│   ├── protocol/               # 领域类型、RPC 契约、内置岗位与编排预设
│   ├── engine/                 # SQLite WAL、任务状态、消息路由和唤醒队列
│   ├── server/                 # HTTP、SSE、插件桥接、配额与宿主驱动
│   ├── web/                    # React 19 工作台、嵌入式看板与 HUD
│   └── plugins/                # 六种宿主插件、会话绑定、技能、桥接与测试
├── scripts/build-desktop.mjs   # 构建桌面端并打包服务、网页和插件
├── AGENTS.md                   # 工程约定与核心不变量
├── ROADMAP.md                  # 已交付功能与后续计划
└── LICENSE                     # MIT
```

开发约定见 [AGENTS.md](./AGENTS.md)，版本记录和后续计划见 [ROADMAP.md](./ROADMAP.md)。

## 致谢

- **Antigravity Swarm**：主导人拆分任务、按需调度专家、共享看板和协作图谱的设计参考。
- **[jazzenchen/agent-hud-open](https://github.com/jazzenchen/agent-hud-open)（Agent HUD）**：贴边悬浮窗、动态成员头像与配额环的交互参考。
- **[KKKKhazix/agent-autoloop](https://github.com/KKKKhazix/agent-autoloop)（agent-autoloop）**：按需唤醒、结构化回执与遇到关键决策再请用户拍板的思路。

## 开源协议

本项目采用 **[MIT License](./LICENSE)**。
