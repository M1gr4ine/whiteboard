<p align="center">
  <img src="./apps/desktop/src-tauri/icons/icon.png" width="112" height="112" alt="Whiteboard 项目图标" />
</p>

<h1 align="center">白板 · Whiteboard</h1>

<p align="center">
  <strong>在一个工作台里，让不同的编程智能体分工、交接、审阅代码。</strong>
</p>

<p align="center">
  <a href="https://github.com/M1gr4ine/whiteboard/releases/download/v1.0.0/Whiteboard-v1.0.0-windows-x64-portable.zip"><strong>下载 Windows x64 便携版</strong></a>
  · <a href="https://github.com/M1gr4ine/whiteboard/releases/tag/v1.0.0">v1.0.0 版本说明</a>
  · <a href="#快速开始">快速开始</a>
  · <a href="#宿主支持">宿主支持</a>
  · <a href="./ROADMAP.md">路线图</a>
</p>

Whiteboard 是一款运行在 Windows 本机的多智能体协作工具。你在项目里提出需求，主导人拆分任务，调用你已配置的编程客户端。每个成员的进度、交付和问题都汇到同一块白板，省去在多个聊天窗口之间复制上下文的步骤。

比如给阅读器增加离线模式，可以让一名成员做缓存，一名成员改阅读页，另一名成员测试断网重连。遇到「缓存保留多久」这样的产品选择，团队会发来一张决策卡。你选定方案后，相关成员就能继续工作。

## 实机截图

### 工作台版 · 分工和拍板

在群聊里看简报、回答问题，在右侧图谱里看谁负责哪一块。你可以中途调整计划、暂停任务，也可以切换到贴边悬浮窗跟进。

![白板工作台左侧的项目列表、中间的缓存期限决策卡与右侧的工作组图谱](./docs/screenshots/v1.0/workbench.jpg)

### 插件版 · 在当前会话里协作

Antigravity 和 Codex 可以从当前会话发起协作，直接在侧栏里查看分工、阅读交付和回复团队。

<p align="center">
  <img src="./docs/screenshots/v1.0/plugin.jpg" alt="Whiteboard 完整插件的嵌入式协作看板" />
</p>

### CLI 原生插件版 · 在 Claude Code 里跟进任务

在 Claude Code 中输入 `/whiteboard`，就能一边对话，一边在右侧原生窗格里查看分工、近期消息和待拍板的问题。只读窗格支持刷新、翻页和切换任务。发帖和拍板请回到白板。

![Claude Code 的 Whiteboard 窗格显示离线阅读任务的三项分工和待拍板问题「缓存保留多久？」](./docs/screenshots/v1.0/claude-code.jpg)

<sub>三张图展示同一项离线阅读演示任务。终端图来自 Claude Code 的实际输出，左侧回复由本机模拟服务提供。详见[实测说明](./docs/宿主适配与验证.md#验证范围)。</sub>

## 快速开始

1. [下载并完整解压便携包](https://github.com/M1gr4ine/whiteboard/releases/download/v1.0.0/Whiteboard-v1.0.0-windows-x64-portable.zip)，双击 `Whiteboard\Whiteboard.exe`。保留旁边的 `resources` 文件夹。包内已带 Node.js，编程客户端和模型账号需自行准备。
2. 打开 **设置 → 角色与模型**，为主导人和成员选择本机可用的客户端、模型和读写权限。只有一种客户端也可以组队。
3. 点 **新建**，选择项目目录，写明需求和验收条件。选「岗位编排」按职责分工，或选「能力编排」让不同模型直接交接。
4. 想在客户端里看进度时，到 **设置 → 智能体插件** 安装对应插件，再按卡片提示启用。打开与白板相同的项目目录即可。

> 从 v0.2.3 升级时，请先从托盘退出旧版，备份 `%LOCALAPPDATA%\Whiteboard`，再将新版解压到新目录。启动后在设置里更新插件。[下载 SHA-256 校验文件](https://github.com/M1gr4ine/whiteboard/releases/download/v1.0.0/SHA256SUMS.txt)

## 宿主支持

六种客户端都能接受白板派工。看板插件可选，普通聊天不会自动加入任务，也无需注册全局 MCP。

| 宿主 | 入口 | 使用方式 |
| --- | --- | --- |
| Antigravity | `/whiteboard` | 发起协作，打开完整侧栏 |
| Codex | `$whiteboard:whiteboard` 或 `@Whiteboard` | 发起协作，通过 Open → Whiteboard 打开完整侧栏 |
| Claude Code | `/whiteboard` | 原生只读窗格，支持切换任务和翻页 |
| DeepSeek Harness | 启用本地 `whiteboard-dsh` 包，在右栏新建 Whiteboard 标签页 | 桌面和 Web 只读看板，纯终端可用技能阅读镜像 |
| Pi | `/reload` 后输入 `/whiteboard` | 在输入框上方查看任务，`/whiteboard close` 收起 |
| OpenCode | 会话右栏或 `/whiteboard <runId>` | 刷新只读看板或切换任务 |

白板的数据库默认保存在 `%LOCALAPPDATA%\Whiteboard`。只读看板从项目的 `.whiteboard/` 读取任务镜像。长方案可导出为 Markdown，也可在桌面端「设置 → 外观」开启自动归档，默认关闭。

[宿主版本、启用与排查](./docs/宿主适配与验证.md) · [任务规划、长会话与归档](./docs/长会话与规划验收.md)

## 源码开发

需要 Node.js 24+ 和 pnpm 12。编译 Windows 桌面端还需 Rust MSVC 工具链、MSVC 和 Windows SDK。

```powershell
pnpm.cmd install
pnpm.cmd run build
pnpm.cmd run dev       # 本地服务 :4318，Vite :5173
```

<details>
<summary>测试、桌面打包和代码入口</summary>

```powershell
pnpm.cmd run typecheck
pnpm.cmd run test
node --test packages/plugins/test/plugin.test.mjs
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm.cmd run build:exe  # 生成 release/Whiteboard/Whiteboard.exe
```

[协议](./packages/protocol) · [协作引擎](./packages/engine) · [本地服务与宿主驱动](./packages/server) · [工作台与侧栏](./packages/web) · [宿主插件](./packages/plugins) · [桌面端](./apps/desktop) · [工程约定](./AGENTS.md)

</details>

## 致谢与许可

感谢 Antigravity Swarm 在任务编排和共享看板上的启发、[Agent HUD](https://github.com/jazzenchen/agent-hud-open) 的贴边悬浮窗与配额展示设计，以及 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop) 对按需唤醒和回执机制的启发。

本项目采用 [MIT 许可证](./LICENSE)。
