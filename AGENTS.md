# AGENTS.md — Whiteboard Engineering Guide & Hard Invariants

This document is the authoritative contract for coding agents (`Codex`, `Antigravity`, `Claude Code`, `DeepSeek Harness`, `Pi`, `OpenCode`, `Cursor`) working inside this repository. Read these rules before modifying code.

---

## 1. Workspace Topology & Commands

- **Runtime Requirement**: Node.js `>= 24.0.0` (uses built-in `node:sqlite` `DatabaseSync`), `pnpm@12.x`.
- **Package Build DAG**: `@whiteboard/protocol` -> `@whiteboard/engine` -> (`@whiteboard/server` | `@whiteboard/web`) -> `apps/desktop` (Tauri v2).
- **Windows PowerShell Note**: Use `pnpm.cmd` on Windows PowerShell if `.ps1` execution policy is restricted (`pnpm` on POSIX/cmd).

```powershell
pnpm.cmd install          # Install workspace dependencies
pnpm.cmd run build        # Topological build across all packages (required after protocol/engine API edits)
pnpm.cmd run typecheck    # Full TypeScript --noEmit check across all 4 packages
pnpm.cmd run test         # Run full engine + server automated test suites (must stay 100% green)
pnpm.cmd run dev          # Watch server (:4318) + Vite web (:5173 proxying /api & /events)
pnpm.cmd run build:exe    # Bundle server/web and build standalone release/Whiteboard/Whiteboard.exe
```

---

## 2. Git Identity & Repository Hygiene (Mandatory)

1. **Personal GitHub Identity Only**: Remote points to `github.com/M1gr4ine/whiteboard.git`. Before any `git commit`, verify `git config user.name` and `git config user.email`:
   - `user.name = M1gr4ine`
   - `user.email = 134499596+M1gr4ine@users.noreply.github.com`
   - **Never** commit with a corporate/global work email.
2. **Untracked / Runtime Artifacts**: Never stage `.whiteboard/`, `release/`, temporary SQLite `-wal`/`-shm` files, or workspace board mirror files.

---

## 3. Core `BoardEngine` & SQLite WAL Invariants (`packages/engine`)

Every change to `packages/engine` or `packages/protocol` must preserve these tested invariants:

1. **Short `<10ms` Transactions, Zero Blocking Waits**:
   - SQLite runs with `journal_mode = WAL`, `journal_size_limit = 16777216`, `foreign_keys = ON`, `busy_timeout = 3000`.
   - Mutating operations execute inside short `BEGIN IMMEDIATE` transactions (`<10ms`). **Never** implement long-polling `board_wait` tools or hold DB locks across network/process spawns.
2. **Strict Opt-In Run Isolation**:
   - Standalone local coding sessions never enter `board_runs` automatically. A run exists only when created via `startRun` (`board_start_run` or UI `+ 新建会话`).
   - Demo reset/seed operations touch **only** `demo_seed` runs; real user runs, posts, and cursors must never be wiped.
3. **Pull-Horizon, `pullAckToken` & `call_id` Idempotency**:
   - `board_post` with `statusTag: 'done' | 'approved'` enforces the Pre-Completion Unread Guard over relevant unread posts (`@user`/`system`, `@<caller_role>`, `at-all`).
   - Returning `UNREAD_BOARD_UPDATES` atomically advances contiguous `last_pulled_seq`, issues a caller-private `pullAckToken` (never expose it in public `BoardRunMember` DTOs), and records receipts in `board_call_idempotency`. Same `(call_id, principal, params_hash)` replays the cached response; mismatched params/principal returns `IDEMPOTENCY_CONFLICT`.
   - Point reads (`seqs: [...]`) or truncated pages record into `point_pulled_seqs` and promote only contiguous prefixes to `last_pulled_seq` (never skip-advance over unread earlier sequence numbers).
   - In-place `board_edit` / `board_retract` is gated strictly by target agent pull cursors (human GUI viewing never locks edits); once pulled by any target, return `ALREADY_PULLED` so callers use `supersedes`.
4. **Leaf-First Dead-Chain Superseding**:
   - Evaluate supersede chains (`A -> B -> C`) under a single `nowMs` snapshot by resolving the terminal leaf first. If `C` is retracted or expired, the entire chain is dead — **never** resurrect `A` or `B`. Stage-scoped TTL binds to `expire_after_stage_epoch`.
5. **`stage_epoch` Join Barriers & Single-Winner Decisions**:
   - Advancing a stage or looping back on `[changes-requested]` increments `stage_epoch` and updates `stage_started_seq`. Stage transitions validate `run.status === 'running'`, role membership, and `expectedStageEpoch === run.stageEpoch` (`STALE_STAGE` on mismatch).
   - Concurrent `answerCard` calls (Main Window, HUD, or future IM bridge) arbitrate inside one `BEGIN IMMEDIATE` transaction: the single winner writes the `@user` reply, resets `autonomous_wakes_since_user = 0`, and enqueues wakeups; losers receive `DECISION_ALREADY_RESOLVED` with zero side effects.
6. **Cross-Process WAL -> SSE Sync (`board_changes`)**:
   - Every state mutation appends a monotonic row to `board_changes` in the same transaction so `GET /api/bootstrap` (`revision`) and `GET /events?since=<revision>` (`Last-Event-ID`) stream lossless updates across separate OS processes.

---

## 4. Host `AgentDriver` & Zero-Global-MCP Architecture (`packages/server`)

1. **Pluggable `AgentDriver` Under `DoorbellTransport`**:
   - Keep `DoorbellTransport` and leased `board_doorbell_outbox` (`lease_token`, firing outside DB transactions only when target is verified `idle` with no open requests or active subagents).
   - Wire concrete host drivers beneath `DoorbellTransport`:
     - **Codex (`CodexAppServerDriver`)**: Drive native `codex app-server` over stdio JSON-RPC (`thread/start`, `thread/resume`, `turn/start` with explicit per-role `model` and sandbox mode). Windows `codex app-server` natively supports concurrent multi-model threads in one repo (e.g., `gpt-6.2-astra` for `@backend` + `read-only` `gpt-6.2-sol` for `@reviewer`). **Do not** hardcode legacy Desktop `codex://threads/wake` model-nulling or `hold_confirm` restrictions when using `CodexAppServerDriver`, and enumerate models dynamically from the driver rather than relying solely on static constants.
     - **Antigravity & DeepSeek Harness (`AcpDriver`)**: Drive native ACP over stdio JSON-RPC 2.0 (`agy acp`, `dsh --profile acp`) with capability negotiation, `session/new`, `session/load` / `session/resume`, and per-session model selection (`mcpServers` re-passed on resume when required).
     - **Claude Code (`ClaudeStreamDriver`)**: Drive `claude -p --input-format stream-json --output-format stream-json --model <id> --session-id / --resume` (or `@agentclientprotocol/claude-agent-acp`).
2. **Zero Global MCP by Default (Sandbox-Safe)**:
   - Never require users to globally register `whiteboard-mcp` in their everyday CLI/IDE config.
   - **Turn-End Receipts**: On Windows, agent sandboxes commonly block `127.0.0.1` (`EACCES`) and writes outside the repo (`%LOCALAPPDATA%\Whiteboard\whiteboard.sqlite`). Therefore, the host driver parses structured turn-end deliverables and decision blocks directly from the agent's protocol/stdout stream and commits them to `BoardEngine` under that member's bound `participantKey`.
   - **Mid-Turn On-Demand Context**: Maintain a clean, read-only run board mirror file inside the target workspace (e.g., `.whiteboard/runs/<runId>.md`, added to `.git/info/exclude`) updated on board mutations so working or `read-only` agents can inspect fresh board updates with standard file reads. Keep `cli-mcp` strictly optional/per-session when explicitly enabled.

---

## 5. UI, GPU Motion & Win32 Tauri Shell Rules (`packages/web`, `apps/desktop`)

1. **Material Design 3 & Minimalist Craft**:
   - Preserve WCAG-compliant M3 dark/light surface tokens, clean dual-column hierarchy, and `<AgentBotAvatar>` discipline (animate **only** when the role/client is actively `working`; keep idle and historical avatars static).
2. **Zero-Filter GPU Compositor Law**:
   - **Never** animate CSS `filter`, `backdrop-filter`, or `box-shadow` blur radius.
   - Animate only `transform` (`translate`, `scale`, `rotate`), `opacity`, SVG `stroke-dashoffset`, and `grid-template-rows: 0fr <-> 1fr`. Respect `prefers-reduced-motion` and the in-app reduced-motion setting.
3. **Win32 Transparent HUD Drag Safety (`apps/desktop/src-tauri`)**:
   - Never invoke `hud_window.eval(...)`, `set_hud_mode`, or programmatic `SetWindowPos` from a `WindowEvent::Moved` timer while the left mouse button is still held inside a Win32 modal drag loop (`WM_NCLBUTTONDOWN` / `start_dragging`), as re-entering WebView2 STA deadlocks the window (`未响应`).
   - Gate edge-snap and orientation changes strictly on confirmed drag exit (`WM_ENTERSIZEMOVE` / `WM_EXITSIZEMOVE` or `VK_LBUTTON` release), and suppress `HudAgentHoverCard` hover-resize while `is_dragging` is active.

---

## 6. Engineering Discipline (Anti-Bloat)

- **Verify, Never Guess**: Check actual CLI flags (`--help`), protocol schemas, and file lines on the host machine before coding assumptions.
- **Reject Over-Defensive Bloat**: Favor small, deterministic data structures and direct control flow. Do not introduce speculative multi-layer compatibility shims, redundant state tables, or unrequested abstractions.
- **Pre-Commit Verification**: Always run `pnpm.cmd run typecheck` and `pnpm.cmd run test` after code changes.
