# AGENTS.md — Whiteboard Engineering Guide & Hard Invariants

This document is the authoritative contract for coding agents (`Codex`, `Antigravity`, `Claude Code`, `DeepSeek Harness`, `Pi`, `OpenCode`, `Cursor`) working inside this repository. Read these rules before modifying code.

---

## 1. Workspace Topology & Commands

- **Runtime Requirement**: Node.js `>= 24.0.0` (uses built-in `node:sqlite` `DatabaseSync`), `pnpm@12.x`.
- **Package Build DAG**: `@whiteboard/protocol` -> `@whiteboard/engine` -> (`@whiteboard/server` | `@whiteboard/web`) -> `apps/desktop` (Tauri v2).
  - `@whiteboard/web`'s `build` runs `tsc --noEmit`, `vite build`, and `scripts/build-embed.mjs` (producing the single-file embedded sidebar HTML for host plugins).
  - `packages/plugins/` contains the six host integrations, shared hooks, compact mirror readers and single-entrypoint MCP bridge. `scripts/build-desktop.mjs` bundles their assets into the portable app.
- **Windows PowerShell Note**: Use `pnpm.cmd` on Windows PowerShell if `.ps1` execution policy is restricted (`pnpm` on POSIX/cmd).

```powershell
pnpm.cmd install                                 # Install workspace dependencies
pnpm.cmd run build                               # Topological build across all 4 workspace packages (incl. embed sidebar)
pnpm.cmd run typecheck                           # Full TypeScript --noEmit check across all 4 workspace packages
pnpm.cmd run test                                # Run engine + server + web automated test suites (must stay 100% green)
node --test packages/plugins/test/plugin.test.mjs # Run host plugin & MCP bridge tests
pnpm.cmd run dev                                 # Watch server (:4318) + Vite web (:5173 proxying /api & /events)
pnpm.cmd run build:exe                           # Bundle server/web/plugins and build release/Whiteboard/Whiteboard.exe
```

---

## 2. Repository Hygiene (Mandatory)

1. **Git Identity Verification**: Before any `git commit`, verify `git config user.name` and `git config user.email` match your intended contributor identity for this repository.
2. **Untracked / Runtime Artifacts**: Never stage `.whiteboard/`, `release/`, `_work/`, temporary SQLite `-wal`/`-shm` files, workspace board mirror files, or uploaded attachment folders.

---

## 3. Core `BoardEngine` & SQLite WAL Invariants (`packages/engine`)

Every change to `packages/engine` or `packages/protocol` must preserve these tested invariants:

1. **Short `<10ms` Transactions, `user_version = 6` Fast Reopen & Zero Idle Timers**:
   - SQLite runs with `journal_mode = WAL`, `journal_size_limit = 16777216`, `foreign_keys = ON`, `busy_timeout = 3000`, `synchronous = NORMAL`, `temp_store = MEMORY`, and `cache_size = -16000`.
   - `initDatabase` skips full DDL/migration checks when `PRAGMA user_version >= 6`; bump `SCHEMA_USER_VERSION` whenever adding tables, columns, indexes, or one-time built-in catalog migrations so existing databases migrate once cleanly.
   - Mutating operations execute inside short `BEGIN IMMEDIATE` transactions (`<10ms`). **Never** implement long-polling `board_wait` tools or hold DB locks across network/process spawns. `DoorbellManager` is deadline-driven with zero idle polling timers.
2. **Strict Opt-In Run Isolation**:
   - Standalone local coding sessions never enter `board_runs` automatically. A run exists only when created via `startRun` (`board_start_run` or UI `+ 新建`).
   - Demo reset/seed operations touch **only** `demo_seed` runs; real user runs, posts, and cursors must never be wiped.
3. **Pull-Horizon, `mentions` Decoupling, Narrowed Unread Guard & `call_id` Idempotency**:
   - Explicit `mentions` (including `[]`, stored via `explicit_mentions = 1`) strictly overrides body `@role` parsing; only user posts or omitted `mentions` fall back to body parsing. Explicit `@<role>` mentions also take precedence over `replyTo` across routing, pull-horizon immutability, incremental delivery filtering, and `pendingBatch`.
   - `board_post` with `statusTag: 'done' | 'approved'` enforces the narrowed Pre-Completion Unread Guard: targeted `@user` posts guard only their target role(s), and single-role system failure notices (`mentions: ['@user']`) never block workers, while `getTargetRoleIds()` still preserves in-place edit locking.
   - Returning `UNREAD_BOARD_UPDATES` atomically advances contiguous `last_pulled_seq`, issues a caller-private `pullAckToken` (never expose it in public `BoardRunMember` DTOs), and records receipts in `board_call_idempotency`. Same `(call_id, principal, params_hash)` replays the cached response; mismatched params/principal returns `IDEMPOTENCY_CONFLICT`.
   - Point reads (`seqs: [...]`) or truncated pages record into `point_pulled_seqs` and promote only contiguous prefixes to `last_pulled_seq` (never skip-advance over unread earlier sequence numbers).
   - In-place `board_edit` / `board_retract` is gated strictly by target agent pull cursors (human GUI viewing never locks edits); once pulled by any target, return `ALREADY_PULLED` so callers use `supersedes`. Editing a post updates/clears stale `summary`, retires invalidated `pending` / `awaiting_external` outbox records for removed recipients, and enqueues budget-exempt `edit_redelivery` for unread recipients.
4. **Doorbell Outbox Batching, Empty-Batch Retirement & `stage_handoff` Protection**:
   - Ordinary host doorbells batch per `(runId, roleId)` storing exact `trigger_seqs_json` and freeze once leased (`batch_sealed = 1`). Stale, already-pulled, retracted, expired, superseded, or reassigned trigger seqs are pruned under one snapshot before claim and before `driver.sendTurn()`; empty batches retire silently (no budget increment, no `DoorbellFired`, no turn).
   - Pipeline stage advances and `[changes-requested]` rollbacks emit dedicated `stage_handoff` outbox records so stage-scoped TTL pruning never drops handoff wakeups.
   - External coordinator sessions (`execution_mode = 'external'`) transition outbox rows to `awaiting_external` (surfaced as `awaitingExternalSeq`) rather than dispatching hosted drivers.
5. **Leaf-First Dead-Chain Superseding**:
   - Evaluate supersede chains (`A -> B -> C`) under a single `nowMs` snapshot by resolving the terminal leaf first. If `C` is retracted or expired, the entire chain is dead — **never** resurrect `A` or `B`. Stage-scoped TTL binds to `expire_after_stage_epoch`.
6. **`stage_epoch` Join Barriers, Swarm Orchestration, `waitFor` Waves & Single-Winner Decisions**:
   - Builtin profiles are 6 `kind = 'role'` roles (`tech-lead`, `backend`, `frontend`, `reviewer` [read-only], `investigator` [Codex `gpt-6.1-terra`, read-only], `advisor` [Codex `gpt-6.2-astra`, `xhigh`, read-only]) + 5 `kind = 'capability'` cards (`neon` lead, `astra`, `carbon`, `sol` [read-only], `terra` [Codex `gpt-6.1-terra`, read-only]); builtin workflow presets are `swarm-auto` (`岗位编排`, `swarmStyle = 'roles'`) and `swarm-capability` (`能力编排`, `swarmStyle = 'capability'`, Beta UI), both defaulting to `maxAutonomousTurns = 12` (configurable, `0` = unlimited). Swarm runs enroll only profiles matching `profileKindForStyle(style)` (except unfiltered `bindCallerAs`), validate coordinator kind, and allow updating builtin `swarm-capability`'s `coordinatorRoleId` to another capability card and editing `neon`'s model/effort.
   - Advancing a stage or rolling back on `[changes-requested]` increments `stage_epoch` and updates `stage_started_seq`. Stage transitions validate `run.status === 'running'`, role membership, and `expectedStageEpoch === run.stageEpoch` (`STALE_STAGE` on mismatch). In Swarm mode, in-flight non-coordinator specialists may still submit deliverables while `run.status === 'waiting_decision'` without advancing the stage.
   - Swarm mode supports dynamic multi-instance role cloning (`<role>-1` .. `<role>-6`) and peer-to-peer handoffs. Under `swarmStyle = 'roles'`, review/verification posts and any non-coordinator `[changes-requested]` route exclusively to the coordinator. Under `swarmStyle = 'capability'`, non-coordinator `changes-requested` / `approved` / `blocked` posts CC `@<coordinator>` in stored `mentions`. A pair of members may send two direct rework requests per stage and topic (task ID, then thread). Further requests route only to the coordinator until approval or targeted coordinator/user intervention. Keep the original body, persist the new recipients on post and edit, and derive counts from the same live transaction snapshot.
   - Coordinator dispatches may specify `waitFor: string[]` (bound to dispatch seq, `stageEpoch`, role instances, and pull records) to hold routine `done`/`approved` notices until all awaited roles settle — breaking immediately on `blocked`, `changes-requested`, `question`, user directives, or host failures.
   - Concurrent `answerCard` calls (Main Window, HUD, or future IM bridge) arbitrate inside one `BEGIN IMMEDIATE` transaction: the single winner writes the `@user` reply, resets `autonomous_wakes_since_user = 0`, and enqueues wakeups; losers receive `DECISION_ALREADY_RESOLVED` with zero side effects.
7. **Restart Rehydration & Interrupted Run Recovery**:
   - Process restarts rehydrate host-managed bound sessions into `DoorbellManager` as verified `idle` (clearing stale `working` states left by terminated processes) so persisted threads resume without getting stuck on `requires_verified_idle`.
   - `POST /api/runs/:runId/recover` resumes an interrupted run (e.g., manually paused or process-interrupted) and wakes the coordinator (Swarm) or active stage owner (Pipeline) to inspect member states and continue cleanly.
8. **Cross-Process WAL -> SSE Sync (`board_changes`)**:
   - Every state mutation appends a monotonic row to `board_changes` in the same transaction so `GET /api/bootstrap` (`revision`) and `GET /events?since=<revision>` (`Last-Event-ID`) stream lossless updates across separate OS processes, backed by lazy SSE keepalive/poll timers that spin down when no clients are connected.

---

## 4. Host `AgentDriver`, Plugins, Telemetry & Zero-Global-MCP (`packages/server`, `packages/plugins`)

1. **Pluggable `AgentDriver` Under `HostAgentTransport` (`DoorbellTransport`)**:
   - Keep `DoorbellTransport` and leased `board_doorbell_outbox` (`lease_token`, firing outside DB transactions only when target is verified `idle` with no open requests or active subagents), streaming live thought/tool steps via `live-activity.ts`.
   - Concrete host drivers:
     - **Codex (`CodexAppServerDriver`)**: Native `codex app-server` over stdio JSON-RPC (`thread/start`, `thread/resume`, `turn/start`, `turn/interrupt` on cancel) with explicit per-role `model`, `effort`, multimodal `localImage` blocks, sandbox mode, and dynamic model/effort enumeration.
     - **Antigravity & DeepSeek Harness (`AcpDriver`)**: Native ACP over stdio JSON-RPC 2.0 (`agy acp --sandbox --process-per-session`, `dsh --profile acp`) with capability negotiation, native `auto` mode + workspace fail-closed permission guard, `session/new`, `session/load` / `session/resume`, per-session model & reasoning effort config options, image capability gating, `session/cancel` on stop, and `mcpServers: []` isolation.
     - **Claude Code (`ClaudeStreamDriver`)**: `claude -p --verbose --input-format stream-json --output-format stream-json --model <id> --effort <level> --session-id / --resume` with `--permission-mode auto` (fallback `acceptEdits`) for writable roles and `--tools Read,Glob,Grep --permission-mode dontAsk` for read-only roles.
     - **OpenCode (`AcpDriver`)** uses `opencode acp` with per-child permissions. Never auto-grant shell or subagent access. Grant an edit once only after validating the writable role and the workspace path.
     - **Pi (`PiDriver`)** uses `pi --mode rpc` with a scoped session directory, explicit role tools and a verified workspace guard. Finalize only on `agent_settled` because `agent_end` can precede automatic retries.
2. **Incremental Context Injection & Zero Global MCP by Default (Sandbox-Safe)**:
   - Never require users to globally register `whiteboard-mcp` in their everyday CLI/IDE config.
   - **Incremental Delivery**: Send full role/Swarm instructions on initial spawn only; subsequent wakes deliver only relevant unread posts and point-read only the exact delivered post revisions.
   - **Turn-End Receipts**: On Windows, agent sandboxes commonly block `127.0.0.1` (`EACCES`) and writes outside the repo (`%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite`). Therefore, `HostAgentTransport` parses trailing `whiteboard-receipt` fenced blocks directly from the agent's protocol/stdout stream (`action: 'post' | 'ask_user' | 'no_op'`, plus optional `summary`, `replyTo`, `mentions`, `waitFor`, `reuseBody`, `swarmPlan`, `sessionTitle`, `pullAckToken`) and commits them to `BoardEngine` under that member's bound `participantKey`.
   - **Workspace Mirror & Scoped Attachments**: Maintain read-only run board mirrors (`.whiteboard/run-<runId>.md`) and run-scoped attachments (`.whiteboard/attachments/<runId>/`, claimed atomically after idempotency preflight) inside the target workspace, adding `.whiteboard/` to `.git/info/exclude` (handling both regular repos and linked Git worktrees). Keep `cli-mcp` strictly optional/per-session when explicitly enabled.
3. **Host Plugins, Bridge API & Live Quota Telemetry**:
   - Antigravity and Codex use the full integration with hooks (`shared/hook.mjs`) and the single-entrypoint MCP bridge (`shared/whiteboard-plugin-mcp.mjs`, `relevantOnly`/`summaryOnly` reads). Claude Code, DeepSeek Harness, Pi and OpenCode use compact, read-only workspace views. Never infer a run from recency when multiple mirrors exist. `packages/server/src/integrations/index.ts` installs/updates/uninstalls plugins atomically using SHA-256 install receipts and must never delete non-Whiteboard files.
   - `packages/server/src/usage/` collects live quota windows and API balances (`antigravity`, `codex`, `claude`, `deepseek`) on startup and every 180s (`applyProviderUsage`), syncing `provider.quota` / `model.quota` / `resetsAt` to Settings and HUD rings.

---

## 5. UI, GPU Motion & Win32 Tauri Shell Rules (`packages/web`, `apps/desktop`)

1. **Material Design 3, Incremental State & Embedded MCP Apps**:
   - Preserve WCAG-compliant M3 dark/light surface tokens, dual-column + collapsible Swarm side panel hierarchy, brief-first group chat rows (`React.memo`, full content in right-side board tab), inline decision cards (including `authorRole === 'system'`), 3-state composer action slot (Send / Stop / Resume Run), `LiveWorkingFolderStack` docked flush above `ChatComposer` (collapsing downward via `grid-template-rows: 1fr -> 0fr` to horizontal avatar tabs), wide-channel Swarm hive/flow graph (`SwarmGraphTab`), and `<AgentBotAvatar>` discipline (animate **only** when actively `working`; keep idle and historical avatars static).
   - Apply SSE / bridge deltas through the pure incremental `deltaReducer` (`packages/web/src/api/deltaReducer.ts`); never trigger full bootstrap storms on routine delta events.
   - In embedded MCP Apps mode (`McpAppPostMessageTransport`), fire event-driven external coordinator wakeups via `ui/message` strictly through `resolveExternalCoordinatorWakeup` (at most once per `(runId, seq)` when the external coordinator is `idle` and not in reconnect catchup).
2. **Zero-Filter GPU Compositor Law**:
   - **Never** animate CSS `filter`, `backdrop-filter`, or `box-shadow` blur radius.
   - Animate only `transform` (`translate`, `scale`, `rotate`), `opacity`, SVG `stroke-dashoffset`, and `grid-template-rows: 0fr <-> 1fr`, sharing `rAF` work where applicable. Respect `prefers-reduced-motion` and the in-app reduced-motion setting.
3. **Win32 Transparent HUD Drag Safety, System Tray & Single-Instance (`apps/desktop/src-tauri`)**:
   - On Windows, never enter a Win32 modal drag loop (`window.start_dragging()`) while issuing background `hud_window.eval(...)`, `set_hud_mode`, or `SetWindowPos`, as re-entering WebView2 STA deadlocks the HUD (`未响应`).
   - Keep Windows HUD dragging on the non-modal cursor-tracking loop (`GetCursorPos` + `GetAsyncKeyState(VK_LBUTTON / VK_ESCAPE)`), dispatching `SetWindowPos` and release edge-snap serially via `run_on_main_thread`, with `is_dragging` atomic gating suppressing `set_hud_mode` and `HudAgentHoverCard` hover-resize throughout the drag.
   - Preserve Job Object sidecar lifecycle management (`sidecar.rs`), default close-to-tray persistence (`prefs.rs` / `desktop-prefs.json`) with tray menu actions, and Windows single-instance window activation (`single_instance.rs`).

---

## 6. Engineering Discipline (Anti-Bloat)

- **Verify, Never Guess**: Check actual CLI flags (`--help`), protocol schemas, and file lines on the host machine before coding assumptions.
- **Reject Over-Defensive Bloat**: Favor small, deterministic data structures and direct control flow. Do not introduce speculative multi-layer compatibility shims, redundant state tables, or unrequested abstractions.
- **Pre-Commit Verification**: Always run `pnpm.cmd run typecheck` and `pnpm.cmd run test` after code changes, and run `node --test packages/plugins/test/plugin.test.mjs` whenever modifying plugins or bridge contracts.

---

## 7. `ROADMAP.md` Maintenance Contract (Mandatory)

All updates to [ROADMAP.md](./ROADMAP.md) MUST follow this fixed format so the document stays scannable and accurate:

1. **Fixed 3-Section Skeleton (Exact Order)**:
   - Metadata header line: `> 当前版本：vX.Y.Z · 最后核对：YYYY-MM-DD`
   - `## 当前待办（Next）` — Concrete near-term priorities ready for implementation.
   - `## 规划中（Backlog）` — Mid/long-term ideas and deferred integrations.
   - `## 已完成（Shipped）` — Completed items grouped under `### vX.Y.Z` headings in **reverse chronological order** (use `### Unreleased` for shipped commits not yet tagged).
   - Never create ad-hoc sections, duplicate headings, or mix completed and uncompleted items in the same section.
2. **Strict Single-Line Item Syntax (No Nested Sub-Lists or Essays)**:
   - Next / Backlog items:
     `- [ ] **[P0|P1|P2] 标题**（\`模块或子系统\`）：一句话说明目标、边界或验收标准。`
   - Shipped items:
     `- [x] **[feat|fix|perf] 标题**（\`模块或子系统\`）：一句话概括已落地结果。`
   - Keep each item to 1–2 concise sentences. Detailed root-cause analyses belong in commit messages or `AGENTS.md` invariants, never inside `ROADMAP.md`.
3. **Code-Verified Sync**:
   - When an item is implemented, move it from `Next` / `Backlog` to `Shipped` under the matching version and update `最后核对`.
   - Always verify against live source files before marking `[x]` or keeping an item in `Next` / `Backlog`.
