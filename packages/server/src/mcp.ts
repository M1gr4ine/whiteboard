import type { Readable, Writable } from 'node:stream';
import path from 'node:path';
import {
  MCP_TOOL_NAMES,
  type BoardAskUserRequest,
  type BoardAttachment,
  type BoardDecisionOption,
  type BoardDecisionSpec,
  type BoardEditRequest,
  type BoardListRunsRequest,
  type BoardListWorkflowsRequest,
  type BoardPostRequest,
  type BoardReadRequest,
  type BoardRetractRequest,
  type BoardStartRunRequest,
  type CallerContext,
  type McpToolName,
  type OriginSurface,
  type PostKind,
  type RoleOverrideSpec,
  type RunStatus,
  type StatusTag,
} from '@whiteboard/protocol';
import { BoardEngine, BoardEngineError, validateAttachments } from '@whiteboard/engine';
import { resolveMcpCallerFromEnv } from './config.js';
import { validateMcpFileAttachments } from './attachments.js';

export const MCP_SERVER_NAME = 'whiteboard-mcp';
export const MCP_SERVER_VERSION = '0.2.0';
export const DEFAULT_MCP_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
]);

export const WHITEBOARD_MCP_INSTRUCTIONS = [
  'Whiteboard (<10ms Pull-on-Demand Multi-Agent Board) Rules:',
  '1. Never poll or wait in-turn. Every board_* RPC commits/reads SQLite in <10ms; end your turn at 0 idle tokens after posting and wait for the text-free Idle Doorbell.',
  '2. Obey the 4 Pull Checkpoints with board_read(runId, since: lastPulledSeq):',
  '   - on_wake: immediately after waking from an Idle Doorbell.',
  '   - pre_edit / pre_design: before writing code or locking a design decision.',
  '   - pre_verify: before running verification or test suites.',
  '   - pre_handoff: before posting statusTag "done" or "approved" (enforced via UNREAD_BOARD_UPDATES guard).',
  '3. Cite prior board posts by #seq (e.g. #1, #4) instead of re-quoting prose.',
  '4. For statusTag ("done" | "approved" | "changes-requested"), include callId and expectedStageEpoch (from board_read); after UNREAD_BOARD_UPDATES, inspect unreadPosts and pass pullAckToken on retry.',
  '5. Escalate genuine ambiguity or user gates with board_ask_user (concise question, whyAsking, recommended option) and end your turn.',
  '6. Use board_edit / board_retract only while unpulled; if ALREADY_PULLED is returned, post a replacement via board_post(..., supersedes: seq).',
].join('\n');

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
    destructiveHint?: boolean;
  };
}

export const WHITEBOARD_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'board_list_workflows',
    description:
      'List enabled SE role profiles, builtin workflow presets, live provider model/quota capabilities, and offered projects (<10ms, read-only).',
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeDisabledRoles: {
          type: 'boolean',
          description: 'Include disabled role profiles in the result.',
        },
        include_disabled_roles: {
          type: 'boolean',
          description: 'Snake_case alias for includeDisabledRoles.',
        },
      },
    },
  },
  {
    name: 'board_start_run',
    description:
      'Create an explicit opt-in Whiteboard Requirement Run with #1 spec post and enrolled workflow roles (UUID callId idempotent, <10ms).',
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['title', 'requirement'],
      properties: {
        title: { type: 'string', description: 'Short requirement title.' },
        requirement: {
          type: 'string',
          description: 'Requirement brief written as post #1 (kind: spec).',
        },
        project: {
          type: 'string',
          description: 'Canonical projectId or workspace directory path.',
        },
        presetId: {
          type: 'string',
          description: 'Workflow preset ID (e.g. full-delivery, parallel-feature, quick-fix).',
        },
        preset_id: { type: 'string' },
        rolesOverride: {
          type: 'object',
          description: 'Per-role overrides (client, model, enabled, codexLaunchMode, workspaceMode).',
        },
        roles_override: { type: 'object' },
        bindCallerAs: {
          type: ['string', 'null'],
          description: 'Role ID to bind the calling session as (sets last_pulled_seq = 1), or null.',
        },
        bind_caller_as: { type: ['string', 'null'] },
        bindCallerExecutionMode: { type: 'string', enum: ['host', 'external'] },
        bindCallerModelSource: { type: ['string', 'null'], enum: ['explicit', 'host_hook', 'host_transcript', 'host_auto', 'host_unreported', null] },
        originSurface: { type: 'string' },
        origin_surface: { type: 'string' },
        parentRunId: { type: ['string', 'null'] },
        parent_run_id: { type: ['string', 'null'] },
        attachments: { type: 'array', items: { type: 'object' } },
        callId: { type: 'string', description: 'UUID idempotency key.' },
        call_id: { type: 'string' },
      },
    },
  },
  {
    name: 'board_list_runs',
    description:
      'List Whiteboard Runs filtered by project, status, or caller participation (<10ms, read-only).',
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Filter by projectId or workspace path.' },
        status: {
          type: 'string',
          enum: ['active', 'running', 'waiting_decision', 'paused', 'completed', 'archived'],
        },
        onlyMine: {
          type: 'boolean',
          description: 'Return only runs where caller participantKey is enrolled.',
        },
        only_mine: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'board_read',
    description:
      'Pull unread or specific board posts on demand, applying lazy expiry, supersede folding, and dead-chain pruning, and advancing last_pulled_seq (<10ms).',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Optional if caller is bound to exactly 1 active run.',
        },
        run_id: { type: 'string' },
        since: {
          type: 'integer',
          minimum: 0,
          description: 'Return posts strictly after this sequence number.',
        },
        seqs: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          description: 'Point-pull specific post sequence numbers.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'board_post',
    description:
      'Post a deliverable, note, or status update to the board. Enforces Pre-[done] Unread Pull Guard, Disabled Role Guard, status auto-supersede, and Parallel Stage Join Barrier (UUID callId idempotent, <10ms).',
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        runId: { type: 'string' },
        run_id: { type: 'string' },
        text: { type: 'string', description: 'Concise markdown post body; cite earlier posts as #seq.' },
        summary: { type: 'string', description: 'Short human-readable brief for the group chat.' },
        sessionTitle: { type: 'string' },
        swarmPlan: { type: 'object', required: ['goal', 'groups'], properties: {
          goal: { type: 'string' }, groups: { type: 'array', items: { type: 'object', required: ['id', 'title', 'ownerRoleIds', 'status'],
            properties: { id: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' },
              ownerRoleIds: { type: 'array', items: { type: 'string' } }, status: { enum: ['pending', 'in_progress', 'done', 'blocked'] } } } },
        } },
        kind: {
          type: 'string',
          enum: ['deliverable', 'note', 'status'],
          default: 'deliverable',
        },
        statusTag: {
          type: 'string',
          enum: ['done', 'approved', 'changes-requested', 'blocked'],
        },
        status_tag: {
          type: 'string',
          enum: ['done', 'approved', 'changes-requested', 'blocked'],
        },
        mentions: { type: 'array', items: { type: 'string' } },
        waitFor: { type: 'array', items: { type: 'string' }, description: 'Swarm coordinator: dispatched roles whose completions should wake you together.' },
        replyTo: { type: 'integer', minimum: 1 },
        reply_to: { type: 'integer', minimum: 1 },
        supersedes: {
          type: 'integer',
          minimum: 1,
          description: 'Sequence number of an already-pulled post that this post supersedes.',
        },
        ttlMs: { type: 'integer', minimum: 1000 },
        ttl_ms: { type: 'integer', minimum: 1000 },
        expireAfterCurrentStage: { type: 'boolean' },
        expire_after_current_stage: { type: 'boolean' },
        expectedStageEpoch: {
          type: 'integer',
          minimum: 1,
          description: "Required when statusTag is set ('done' | 'approved' | 'changes-requested' | 'blocked'): optimistic stageEpoch from board_read.",
        },
        expected_stage_epoch: { type: 'integer', minimum: 1 },
        pullAckToken: {
          type: 'string',
          description: 'Token returned by UNREAD_BOARD_UPDATES or board_read confirming unread posts were inspected.',
        },
        pull_ack_token: { type: 'string' },
        attachments: { type: 'array', items: { type: 'object' } },
        callId: {
          type: 'string',
          description: "UUID idempotency key (required when statusTag is 'done' or 'approved').",
        },
        call_id: { type: 'string' },
      },
    },
  },
  {
    name: 'board_ask_user',
    description:
      'Surface a structured 1-click Decision Card on the Whiteboard UI and HUD Notch/Dock, transitioning run status to waiting_decision (UUID callId idempotent, <10ms).',
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['question', 'whyAsking', 'options'],
      properties: {
        runId: { type: 'string' },
        run_id: { type: 'string' },
        question: { type: 'string', description: 'Clear decision question.' },
        whyAsking: { type: 'string', description: 'Why user input is required now.' },
        why_asking: { type: 'string' },
        options: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['id', 'label'],
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              description: { type: 'string' },
              recommended: { type: 'boolean' },
            },
          },
        },
        multiSelect: { type: 'boolean' },
        multi_select: { type: 'boolean' },
        freeformAllowed: { type: 'boolean' },
        freeform_allowed: { type: 'boolean' },
        category: {
          type: 'string',
          enum: ['ambiguity'],
          description: 'Decision category (agents may only request ambiguity; workflow gates are engine-managed).',
        },
        callId: { type: 'string', description: 'UUID idempotency key.' },
        call_id: { type: 'string' },
      },
    },
  },
  {
    name: 'board_edit',
    description:
      'Edit an existing board post in-place iff no targeted role has pulled past seq yet; otherwise returns ALREADY_PULLED instructing board_post(..., supersedes: seq) (<10ms).',
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['seq', 'text'],
      properties: {
        runId: { type: 'string' },
        run_id: { type: 'string' },
        seq: { type: 'integer', minimum: 1 },
        text: { type: 'string' },
        mentions: { type: 'array', items: { type: 'string' } },
        summary: { type: ['string', 'null'], description: 'Replacement brief. Editing without a brief clears the previous one.' },
        callId: { type: 'string' },
        call_id: { type: 'string' },
      },
    },
  },
  {
    name: 'board_retract',
    description:
      'Retract an existing board post in-place iff no targeted role has pulled past seq yet; otherwise returns ALREADY_PULLED (<10ms).',
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
      destructiveHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['seq'],
      properties: {
        runId: { type: 'string' },
        run_id: { type: 'string' },
        seq: { type: 'integer', minimum: 1 },
        callId: { type: 'string' },
        call_id: { type: 'string' },
      },
    },
  },
] as const;

const TOOL_NAME_SET = new Set<string>(MCP_TOOL_NAMES);

export interface McpServerOptions {
  defaultCaller?: CallerContext;
  env?: NodeJS.ProcessEnv;
  onError?: (err: unknown) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function asRequiredString(value: unknown, field: string, allowBlank = false): string {
  if (typeof value !== 'string' || (!allowBlank && value.trim().length === 0)) {
    throw new McpInvalidParamsError(`Missing or invalid required string field: ${field}`);
  }
  return value;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asOptionalInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function asRequiredPositiveInt(value: unknown, field: string): number {
  const parsed = asOptionalInt(value);
  if (parsed === undefined || parsed < 1) {
    throw new McpInvalidParamsError(`Missing or invalid positive integer field: ${field}`);
  }
  return parsed;
}

function asOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((v): v is string => typeof v === 'string');
}

function asOptionalIntArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const nums: number[] = [];
  for (const item of value) {
    const parsed = asOptionalInt(item);
    if (parsed !== undefined && parsed >= 1) {
      nums.push(parsed);
    }
  }
  return nums;
}

class McpInvalidParamsError extends BoardEngineError {
  constructor(message: string) {
    super('INVALID_ARGUMENT', message);
    this.name = 'McpInvalidParamsError';
  }
}

export class WhiteboardMcpServer {
  private readonly engine: BoardEngine;
  private readonly baseCaller: CallerContext;
  private readonly onError?: (err: unknown) => void;

  constructor(engine: BoardEngine, options: McpServerOptions = {}) {
    this.engine = engine;
    const resolved =
      options.defaultCaller ?? resolveMcpCallerFromEnv(options.env ?? process.env);
    const participantKey = resolved.participantKey?.trim();
    if (!participantKey || /^(?:user|system)(?::|$)|^sim:/i.test(participantKey)) {
      throw new Error('MCP caller participant identity is missing or reserved');
    }
    this.baseCaller = {
      participantKey,
      ...(resolved.roleId ? { roleId: resolved.roleId } : {}),
      ...(resolved.client ? { client: resolved.client } : {}),
    };
    this.onError = options.onError;
  }

  private resolveCallId(
    args: Record<string, unknown>,
    meta: Record<string, unknown>,
  ): string | undefined {
    const raw =
      args.callId ??
      args.call_id ??
      meta.callId ??
      meta.call_id ??
      meta.idempotencyKey ??
      meta.idempotency_key;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return String(raw);
    }
    return undefined;
  }

  dispatchTool(
    toolName: McpToolName,
    rawArgs: Record<string, unknown>,
    meta: Record<string, unknown> = {},
  ): unknown {
    const identityKeys = [
      'asRoleId', 'as_role_id', 'roleId', 'role_id',
      'participantKey', 'participant_key', 'caller', 'callerId', 'caller_id',
    ];
    if (identityKeys.some((key) => key in rawArgs || key in meta)) {
      throw new McpInvalidParamsError('Caller identity and role cannot be supplied in tool arguments or metadata');
    }
    const callId = this.resolveCallId(rawArgs, meta);
    const caller = this.baseCaller;

    switch (toolName) {
      case 'board_list_workflows': {
        const req: BoardListWorkflowsRequest = {
          includeDisabledRoles: asOptionalBoolean(
            rawArgs.includeDisabledRoles ?? rawArgs.include_disabled_roles,
          ),
        };
        return this.engine.listWorkflows(req);
      }

      case 'board_start_run': {
        const mode = rawArgs.bindCallerExecutionMode;
        if (mode !== undefined && mode !== 'host' && mode !== 'external') throw new McpInvalidParamsError('Invalid bindCallerExecutionMode');
        const source = rawArgs.bindCallerModelSource;
        if (source != null && (typeof source !== 'string' || !['explicit','host_hook','host_transcript','host_auto','host_unreported'].includes(source))) {
          throw new McpInvalidParamsError('Invalid bindCallerModelSource');
        }
        const rawBind =
          rawArgs.bindCallerAs !== undefined
            ? rawArgs.bindCallerAs
            : rawArgs.bind_caller_as;
        const bindCallerAs =
          rawBind === null ? null : asOptionalString(rawBind);

        const rawParent =
          rawArgs.parentRunId !== undefined
            ? rawArgs.parentRunId
            : rawArgs.parent_run_id;
        const parentRunId =
          rawParent === null ? null : asOptionalString(rawParent);

        const defaultSurface: OriginSurface = caller.client
          ? `mcp:${caller.client}`
          : 'mcp:antigravity';

        const req: BoardStartRunRequest = {
          title: asRequiredString(rawArgs.title, 'title'),
          requirement: asRequiredString(rawArgs.requirement, 'requirement', Array.isArray(rawArgs.attachments) && rawArgs.attachments.length > 0),
          project: asOptionalString(rawArgs.project),
          presetId: asOptionalString(rawArgs.presetId ?? rawArgs.preset_id),
          rolesOverride:
            (rawArgs.rolesOverride ?? rawArgs.roles_override) as
              | Record<string, RoleOverrideSpec>
              | undefined,
          bindCallerAs,
          bindCallerExecutionMode: mode,
          bindCallerModelSource: source as BoardStartRunRequest['bindCallerModelSource'],
          originSurface:
            (asOptionalString(
              rawArgs.originSurface ?? rawArgs.origin_surface,
            ) as OriginSurface | undefined) ?? defaultSurface,
          parentRunId,
          attachments: Array.isArray(rawArgs.attachments)
            ? (rawArgs.attachments as BoardAttachment[])
            : undefined,
          callId,
        };
        if (req.attachments?.length) {
          const replay = this.engine.lookupStartRunIdempotency(req, caller);
          if (replay) return replay;
          validateAttachments(req.attachments);
          if (req.attachments.some(item => item.path || item.relPath || item.kind === 'file' || item.kind === 'image')) {
            const projects = this.engine.store.listWorkspaces();
            const project = req.project?.trim();
            const normalize = (value: string) => {
              const resolved = path.resolve(value);
              return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
            };
            const workspace = !project ? projects[0] : projects.find(item =>
              /[\\/]/.test(project) || /^[a-z]:/i.test(project)
                ? normalize(item.workspaceCwd) === normalize(project)
                : item.projectId.toLowerCase() === project.toLowerCase() || item.name.toLowerCase() === project.toLowerCase());
            if (!workspace) throw new BoardEngineError('INVALID_ARGUMENT', 'File attachments require a registered workspace');
            try { validateMcpFileAttachments(workspace.workspaceCwd, undefined, req.attachments); }
            catch (error) { throw new BoardEngineError('INVALID_ARGUMENT', error instanceof Error ? error.message : String(error)); }
          }
        }
        return this.engine.startRun(req, caller);
      }

      case 'board_list_runs': {
        const req: BoardListRunsRequest = {
          project: asOptionalString(rawArgs.project),
          status: asOptionalString(rawArgs.status) as
            | RunStatus
            | 'active'
            | undefined,
          onlyMine: asOptionalBoolean(rawArgs.onlyMine ?? rawArgs.only_mine),
          limit: asOptionalInt(rawArgs.limit),
        };
        return this.engine.listRuns(req, caller);
      }

      case 'board_read': {
        const req: BoardReadRequest = {
          runId: asOptionalString(rawArgs.runId ?? rawArgs.run_id),
          since: asOptionalInt(rawArgs.since),
          seqs: asOptionalIntArray(rawArgs.seqs),
          limit: asOptionalInt(rawArgs.limit),
        };
        return this.engine.read(req, caller);
      }

      case 'board_post': {
        const req: BoardPostRequest = {
          runId: asOptionalString(rawArgs.runId ?? rawArgs.run_id),
          text: asRequiredString(rawArgs.text, 'text', Array.isArray(rawArgs.attachments) && rawArgs.attachments.length > 0),
          summary: asOptionalString(rawArgs.summary),
          sessionTitle: asOptionalString(rawArgs.sessionTitle),
          swarmPlan: rawArgs.swarmPlan as BoardPostRequest['swarmPlan'],
          kind: asOptionalString(rawArgs.kind) as
            | Exclude<PostKind, 'spec' | 'decision'>
            | undefined,
          statusTag: asOptionalString(
            rawArgs.statusTag ?? rawArgs.status_tag,
          ) as StatusTag | undefined,
          mentions: asOptionalStringArray(rawArgs.mentions),
          waitFor: rawArgs.waitFor as BoardPostRequest['waitFor'],
          replyTo: asOptionalInt(rawArgs.replyTo ?? rawArgs.reply_to),
          supersedes: asOptionalInt(rawArgs.supersedes),
          ttlMs: asOptionalInt(rawArgs.ttlMs ?? rawArgs.ttl_ms),
          expireAfterCurrentStage: asOptionalBoolean(
            rawArgs.expireAfterCurrentStage ??
              rawArgs.expire_after_current_stage,
          ),
          expectedStageEpoch: asOptionalInt(
            rawArgs.expectedStageEpoch ?? rawArgs.expected_stage_epoch,
          ),
          pullAckToken: asOptionalString(
            rawArgs.pullAckToken ?? rawArgs.pull_ack_token,
          ),
          attachments: Array.isArray(rawArgs.attachments)
            ? (rawArgs.attachments as BoardAttachment[])
            : undefined,
          callId,
        };
        if (req.attachments?.length) {
          const replay = this.engine.lookupPostIdempotency(req, caller);
          if (replay) return replay;
          validateAttachments(req.attachments);
          if (req.attachments.some(item => item.path || item.relPath || item.kind === 'file' || item.kind === 'image')) {
            const receiptRun = !req.runId && req.callId && caller.participantKey
              ? this.engine.store.lookupIdempotentRunId(req.callId, caller.participantKey, 'board_post') : undefined;
            const active = !req.runId && !receiptRun && caller.participantKey
              ? [...new Set(this.engine.store.findActiveMembersByParticipant(caller.participantKey).map(member => member.runId))] : [];
            if (active.length > 1) throw new BoardEngineError('AMBIGUOUS_RUN', `Participant ${caller.participantKey} is bound to multiple active runs (${active.join(', ')}); specify runId explicitly`, { runIds: active });
            const runId = req.runId ?? receiptRun ?? active[0];
            const run = runId && this.engine.store.getRun(runId);
            if (!run) throw new BoardEngineError('RUN_NOT_FOUND', runId ? `Run not found: ${runId}` : `No active run bound for participant ${caller.participantKey}`);
            try { validateMcpFileAttachments(run.workspaceCwd, run.runId, req.attachments); }
            catch (error) { throw new BoardEngineError('INVALID_ARGUMENT', error instanceof Error ? error.message : String(error)); }
          }
        }
        return this.engine.post(req, caller);
      }

      case 'board_ask_user': {
        const optionsRaw = rawArgs.options;
        if (!Array.isArray(optionsRaw) || optionsRaw.length === 0) {
          throw new McpInvalidParamsError(
            'board_ask_user requires a non-empty options array',
          );
        }
        const options: BoardDecisionOption[] = optionsRaw.map((item, idx) => {
          const rec = asRecord(item);
          return {
            id: asRequiredString(rec.id, `options[${idx}].id`),
            label: asRequiredString(rec.label, `options[${idx}].label`),
            description: asOptionalString(rec.description),
            recommended: asOptionalBoolean(rec.recommended),
          };
        });

        const req: BoardAskUserRequest = {
          runId: asOptionalString(rawArgs.runId ?? rawArgs.run_id),
          question: asRequiredString(rawArgs.question, 'question'),
          whyAsking: asRequiredString(
            rawArgs.whyAsking ?? rawArgs.why_asking,
            'whyAsking',
          ),
          options,
          multiSelect: asOptionalBoolean(
            rawArgs.multiSelect ?? rawArgs.multi_select,
          ),
          freeformAllowed: asOptionalBoolean(
            rawArgs.freeformAllowed ?? rawArgs.freeform_allowed,
          ),
          category: asOptionalString(rawArgs.category) as
            | BoardDecisionSpec['category']
            | undefined,
          callId,
        };
        return this.engine.askUser(req, caller);
      }

      case 'board_edit': {
        const req: BoardEditRequest = {
          runId: asOptionalString(rawArgs.runId ?? rawArgs.run_id),
          seq: asRequiredPositiveInt(rawArgs.seq, 'seq'),
          text: asRequiredString(rawArgs.text, 'text'),
          summary: asOptionalString(rawArgs.summary),
          mentions: asOptionalStringArray(rawArgs.mentions),
          callId,
        };
        return this.engine.edit(req, caller);
      }

      case 'board_retract': {
        const req: BoardRetractRequest = {
          runId: asOptionalString(rawArgs.runId ?? rawArgs.run_id),
          seq: asRequiredPositiveInt(rawArgs.seq, 'seq'),
          callId,
        };
        return this.engine.retract(req, caller);
      }
    }
  }

  handleMessage(raw: unknown): JsonRpcResponse | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const msg = raw as Partial<JsonRpcRequest>;
    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (isNotification) {
        return null;
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    const params = asRecord(msg.params);

    switch (msg.method) {
      case 'initialize': {
        const requestedVersion = asOptionalString(params.protocolVersion);
        const protocolVersion =
          requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
            ? requestedVersion
            : DEFAULT_MCP_PROTOCOL_VERSION;

        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: MCP_SERVER_NAME,
              version: MCP_SERVER_VERSION,
            },
            instructions: WHITEBOARD_MCP_INSTRUCTIONS,
          },
        };
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'initialized': {
        return null;
      }

      case 'ping': {
        if (isNotification) {
          return null;
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {},
        };
      }

      case 'tools/list': {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: WHITEBOARD_MCP_TOOLS,
          },
        };
      }

      case 'tools/call': {
        const name = asOptionalString(params.name);
        if (!name || !TOOL_NAME_SET.has(name)) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: `Unknown MCP tool: ${name ?? '<missing>'}`,
            },
          };
        }

        const args = asRecord(params.arguments);
        const meta = {
          ...asRecord(args._meta),
          ...asRecord(params._meta),
        };

        try {
          const result = this.dispatchTool(name as McpToolName, args, meta);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(result),
                },
              ],
              structuredContent: result,
              isError: false,
            },
          };
        } catch (err) {
          if (err instanceof McpInvalidParamsError) {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: err.message,
              },
            };
          }

          this.onError?.(err);
          const errorPayload = serializeToolError(err);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(errorPayload),
                },
              ],
              structuredContent: errorPayload,
              isError: true,
            },
          };
        }
      }

      default: {
        if (isNotification) {
          return null;
        }
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method not found: ${msg.method}`,
          },
        };
      }
    }
  }

  handleLine(line: string): string | null {
    const trimmed = line.trim();
    if (!trimmed) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      };
      return JSON.stringify(errResp);
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty batch' },
        });
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const resp = this.handleMessage(item);
        if (resp) {
          responses.push(resp);
        }
      }
      return responses.length > 0 ? JSON.stringify(responses) : null;
    }

    const resp = this.handleMessage(parsed);
    return resp ? JSON.stringify(resp) : null;
  }

  attachStdio(
    stdin: Readable = process.stdin,
    stdout: Writable = process.stdout,
  ): { detach: () => void } {
    let buffer: Buffer = Buffer.alloc(0);

    const flushLine = (lineBuf: Buffer) => {
      const line = lineBuf.toString('utf8');
      const out = this.handleLine(line);
      if (out !== null) {
        stdout.write(`${out}\n`);
      }
    };

    const onData = (chunk: Buffer | string) => {
      const incoming = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);

      let newlineIdx = buffer.indexOf(0x0a);
      while (newlineIdx !== -1) {
        const lineBuf = buffer.subarray(0, newlineIdx);
        buffer = buffer.subarray(newlineIdx + 1);
        flushLine(lineBuf);
        newlineIdx = buffer.indexOf(0x0a);
      }
    };

    const onEnd = () => {
      if (buffer.length > 0) {
        const remaining = buffer;
        buffer = Buffer.alloc(0);
        flushLine(remaining);
      }
    };

    stdin.on('data', onData);
    stdin.on('end', onEnd);

    return {
      detach: () => {
        stdin.off('data', onData);
        stdin.off('end', onEnd);
      },
    };
  }
}

function serializeToolError(err: unknown): Record<string, unknown> {
  if (err instanceof BoardEngineError) {
    return err.toApiError() as unknown as Record<string, unknown>;
  }
  if (err && typeof err === 'object') {
    const maybe = err as {
      code?: unknown;
      message?: unknown;
      details?: unknown;
    };
    return {
      ok: false,
      code: typeof maybe.code === 'string' ? maybe.code : 'INTERNAL_ERROR',
      message:
        typeof maybe.message === 'string' ? maybe.message : String(err),
      ...(maybe.details && typeof maybe.details === 'object'
        ? { details: maybe.details }
        : {}),
    };
  }
  return {
    ok: false,
    code: 'INTERNAL_ERROR',
    message: String(err),
  };
}

export function createMcpServer(
  engine: BoardEngine,
  options?: McpServerOptions,
): WhiteboardMcpServer {
  return new WhiteboardMcpServer(engine, options);
}
