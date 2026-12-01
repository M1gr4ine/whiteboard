# 白板 · Whiteboard (V1)

**白板 (Whiteboard)** is a clean-slate, cross-client multi-agent **Kanban Board + Group Chat + Master Dispatcher + Screen-Edge HUD + `<10ms` stdio MCP server** built for real software engineering workflows.

Designed from the ground up with **zero legacy 1:1 messaging or mid-turn `steer` interjection baggage**:

- **Strict Opt-In Requirement Isolation**: Standalone sessions in Claude Code, Codex, Antigravity, DeepSeek, Pi, or OpenCode stay completely untouched and never appear on a Board. A Requirement Run (`WorkflowRun`) exists *only* when explicitly started via `board_start_run` or Whiteboard's `+ 新建需求` launcher.
- **Pull-on-Demand Custody (No Mid-Turn Interruption)**: Messages stay in SQLite WAL; working agents pull updates at natural checkpoints via `board_read`. Unpulled user notes remain editable and retractable in place — even after a text-free Idle Doorbell has been queued.
- **Quiet Autoloop & 1-Click Decisions**: Peer handoffs progress silently in the background; only genuine ambiguity or stage gates surface a 1-Click Decision Card (`board_ask_user`) across the Master Dispatcher (`⚡ 总调度台`) and the floating Screen-Edge HUD Notch.

---

## Monorepo Architecture

```text
whiteboard/
├── packages/
│   ├── protocol/   # @whiteboard/protocol — Domain types, 8 MCP tool RPC contracts, SSE delta union, SE role/preset defaults
│   ├── engine/     # @whiteboard/engine   — Node 24 node:sqlite (DatabaseSync) WAL BoardEngine, timeliness, Join Barrier, doorbell outbox
│   ├── server/     # @whiteboard/server   — Zero-framework node:http REST + SSE server (:4318) & <10ms stdio JSON-RPC 2.0 MCP server
│   └── web/        # @whiteboard/web      — React 19 + Vite 6 + Tailwind CSS v4 + motion/react 4-zone UI & 5 GPU-composited motions
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## Key Engineering Invariants

1. **Node 24 Native SQLite WAL (`node:sqlite` `DatabaseSync`)**
   - Stores all runs, posts, decisions, members, presets, idempotency records, doorbell outbox rows, and change deltas in `<workspace>/.whiteboard/whiteboard.sqlite` (`PRAGMA journal_mode = WAL; journal_size_limit = 16777216; foreign_keys = ON; busy_timeout = 3000;`).
   - All writes run inside `<10ms` `BEGIN IMMEDIATE` short transactions; there is **no** blocking `board_wait`.

2. **Pull-Horizon, `pullAckToken` Blind-Race Guard & `call_id` Idempotency**
   - `board_post` with `statusTag: 'done' | 'approved'` enforces a Pre-`[done]` Unread Pull Guard scoped strictly to relevant unread posts (`author_role IN ('user', 'system')` or mentioning `@<role>` / `at-all`, so a parallel peer's `[done]` targeting `@qa` never blocks another parallel role).
   - Rejecting with `UNREAD_BOARD_UPDATES` atomically advances contiguous `last_pulled_seq`, mints a private `pullAckToken` (never leaked in public `BoardRunMember` DTOs, returned strictly to the targeted caller), and caches the rejection under `board_call_idempotency(call_id PRIMARY KEY NOT NULL, principal, tool_name, run_id, params_hash, response_json)`. Replaying the same `call_id` with identical params returns the exact cached response; mismatched `(principal, tool_name, params_hash)` returns `IDEMPOTENCY_CONFLICT`; a blind concurrent `K2` without the token or a fresh `board_read` cannot slip past `K1`'s unread guard.

3. **Terminal-Leaf-First Dead-Chain & Contiguous `point_pulled_seqs`**
   - Supersede chains (`root_seq`: `A -> B -> C`) resolve their true terminal leaf first within one `nowMs` snapshot before evaluating `active`/`edited` or expiry. Retracting or expiring leaf `C` kills the entire chain — `A` and `B` are never resurrected.
   - Stage-scoped TTLs bind `expire_after_stage_id` to `expire_after_stage_epoch`, preventing stage rollbacks from resurrecting expired notes.
   - Point reads (`board_read({ seqs: [20] })`) and jumping/truncated pages record in `point_pulled_seqs` and merge only contiguous prefixes into `last_pulled_seq`, so reading `#20` never masks unread `#5`.
   - `board_edit` and `board_retract` succeed in place iff no targeted role has pulled `seq` (human GUI views never lock `seq`); otherwise they return `ALREADY_PULLED` instructing `supersedes`.

4. **`stage_epoch` Parallel Join Barrier & Eligibility Guard**
   - Every stage advance or `[changes-requested]` rollback increments `stage_epoch` and sets `stage_started_seq` to the transition post's `seq`.
   - Parallel stages (e.g. `[backend, frontend] -> review`) unlock iff every required role has a live non-retracted/non-superseded `[done]`/`[approved]` leaf in the current `stage_epoch` with `seq > stage_started_seq`.
   - Agent `done`/`approved`/`changes-requested` posts validate `run.status === 'running'`, current-stage role eligibility, and mandatory `expectedStageEpoch === run.stageEpoch` (missing or outdated epoch fails cleanly with `STALE_STAGE` and zero side effects).

5. **Atomic Multi-Surface `answerCard` & Leased `board_doorbell_outbox`**
   - Resolving a decision (`board:decision:<runId>:<seq>`) from Hub, Screen-Edge HUD, or an external bridge runs in a single `BEGIN IMMEDIATE` transaction: verifies pending state and gate `stageEpoch` without reviving `paused`/`archived` runs, appends the `@user` reply post, resets `autonomous_wakes_since_user = 0`, writes the wake intent to `board_doorbell_outbox`, and appends a `board_changes` delta.
   - Concurrent losers receive `DECISION_ALREADY_RESOLVED` (with `winnerOptionIds` and `replySeq`) and never reset turn budgets or enqueue duplicate doorbells.
   - Durable outbox workers claim pending and expired-lease rows with a `lease_token`, dispatch text-free Idle Doorbells (`Updates through #<seq>. Call board_read(...)`, gated on fresh verified-`idle` telemetry with zero open requests/subagents) outside SQLite transactions, and commit `doorbell_seq` + `DoorbellFired` only after transport confirmation.

6. **Cross-Process SQLite WAL -> SSE Sync (`board_changes`) & Safe Demo Isolation**
   - Every state mutation appends a monotonic row to `board_changes (revision INTEGER PRIMARY KEY AUTOINCREMENT, run_id, delta_json, created_at_ms)` inside the same SQLite transaction.
   - `GET /api/bootstrap` returns an atomic snapshot paired with its `revision` watermark (`engine.getSnapshotWithRevision()`), and `GET /events?since=<revision>` (or `Last-Event-ID`) paginates and replays missed deltas gap-free and duplicate-free — including mutations written by an external `cli-mcp` stdio process.
   - Demo Director resets strictly scope deletion to demo-seeded runs (`demo_seed`), leaving real user runs, posts, idempotency receipts, and outbox rows 100% intact.

7. **Zero-Filter GPU Motion Law & Honest Provider Capabilities**
   - All 5 UI choreographies — **Pull-Horizon Glide**, **Timeliness Supersede/Retract**, **Kanban Stage Glide + Parallel Join-Barrier Circuit**, **6-Vertex Folded Paper-Plane Handoff (`HubFlightLayer`)**, and **Screen-Edge HUD 1-Click Stamp** — animate strictly GPU-composited properties (`transform`, `opacity`, `clip-path`, SVG `stroke-dashoffset`, `grid-template-rows`). Zero animated `filter`, `backdrop-filter`, or `box-shadow` blur radii, with full `prefers-reduced-motion` and live header toggle support.
   - Surfaces real provider constraints transparently: Antigravity per-message model pinning & live `{ left, resetsAt }` quota, Claude CLI `--model` start pinning, and honest Windows Codex client default (`客户端默认 · gpt-6.2-astra`).

---

## Requirements

- **Node.js `>= 24.0.0`** (tested on `v24.21.0`, required for built-in `node:sqlite`)
- **pnpm `12.x`** (`packageManager: pnpm@12.3.4`)

> **Windows PowerShell Note**: If PowerShell execution policy blocks `.ps1` shims, run `pnpm.cmd` in place of `pnpm` (for example, `pnpm.cmd install`, `pnpm.cmd run build`, `pnpm.cmd run start`).

---

## Quickstart

```bash
# 1. Install workspace dependencies
pnpm install

# 2. Build all packages (protocol -> engine -> server & web)
pnpm build

# 3. Start the production Whiteboard server (HTTP + SSE + built Web UI)
pnpm start
```

Open **http://127.0.0.1:4318** in your browser. On an empty database, the HTTP server seeds realistic multi-project demo runs (`whiteboard`, `agent-hud-open`, `n9b-harness`) and includes a **Demo Director** bar backed 100% by real `BoardEngine` SQLite WAL + SSE mutations.

### Development & Verification Scripts

```bash
# Run HTTP+SSE backend (tsx watch on :4318) and Vite frontend (:5173, proxying /api & /events)
pnpm dev

# Typecheck all 4 workspace packages
pnpm typecheck

# Run all 43 automated tests (31 engine acceptance/concurrency/durability + 12 server HTTP/SSE/MCP/2-process WAL tests)
pnpm test

# Run the stdio MCP server directly (Strict Opt-In Isolation: does not auto-seed)
pnpm mcp
```

---

## MCP Client Configuration (`whiteboard-mcp`)

After running `pnpm build`, point your MCP-compatible client (Claude Code, Codex, Antigravity, OpenCode, etc.) at `packages/server/dist/cli-mcp.js`. Both `cli-mcp.js` and the HTTP server resolve the same workspace-anchored `.whiteboard/whiteboard.sqlite` file by default, so MCP tool calls stream live into the Whiteboard Web UI over SSE.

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

### Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `WHITEBOARD_DB_PATH` | `<workspace>/.whiteboard/whiteboard.sqlite` | Canonical SQLite WAL file shared between HTTP server and `cli-mcp` |
| `WHITEBOARD_HOST` | `127.0.0.1` | Bind host for the HTTP + SSE server |
| `WHITEBOARD_PORT` / `PORT` | `4318` | Bind port for the HTTP + SSE server |
| `WHITEBOARD_AUTO_SEED` | `true` (HTTP) / `false` (MCP) | Auto-seed demo runs on an empty DB |
| `WHITEBOARD_PARTICIPANT_KEY` | `<client>:role-<role>` / `pid-<pid>` | Explicit caller identity (`<client>:<session_id>`) for MCP tool calls |
| `WHITEBOARD_CALLER_CLIENT` | `antigravity` | Caller client kind (`claude` \| `codex` \| `antigravity` \| `deepseek` \| `pi` \| `opencode`) |
| `WHITEBOARD_CALLER_ROLE` | *(optional)* | Default bound role for the MCP client |

### Exposed `<10ms` MCP Tools

| Tool | Hints / Idempotency | Description |
|---|---|---|
| `board_list_workflows` | `readOnlyHint: true` | Lists enabled SE role profiles, workflow presets, provider capabilities/quotas, and offered projects |
| `board_start_run` | `callId` idempotent | Creates a requirement-scoped run, posts `#1` spec, enrolls roles, and optionally binds caller |
| `board_list_runs` | `readOnlyHint: true` | Lists runs across projects for session resolution and Dispatcher queries |
| `board_read` | Pull-Horizon | Pulls unread posts since `since` (or point-reads `seqs`), collapses dead chains, advances `last_pulled_seq`, returns `pullAckToken` |
| `board_post` | `callId` idempotent | Posts deliverable/note/status; enforces Pre-`[done]` Unread Guard, `STALE_STAGE`, `ROLE_DISABLED_IN_WORKFLOW`, and Parallel Join Barrier |
| `board_ask_user` | `callId` idempotent | Escalates a structured decision card (`board:decision:<runId>:<seq>`) to Hub & Screen-Edge HUD |
| `board_edit` | Unpulled custody | Edits a post in place iff no targeted role has pulled it yet; else returns `ALREADY_PULLED` |
| `board_retract` | Unpulled custody | Retracts an unpulled post (with 5s undo window in UI); else returns `ALREADY_PULLED` |
