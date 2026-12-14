import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { BoardEngine, BoardEngineError } from '@whiteboard/engine';
import {
  formatDecisionId,
  type AnswerCardRequest,
  type BoardApiError,
  type BoardAskUserRequest,
  type BoardErrorCode,
  type BoardListRunsRequest,
  type BoardPostRequest,
  type BoardReadRequest,
  type BoardStartRunRequest,
  type BoardStartRunResponse,
  type BootstrapResponse,
  type CallerContext,
  type CreateRoleProfileRequest,
  type CreateWorkflowPresetRequest,
  type CreateWorkspaceRequest,
  type DeleteRunResponse,
  type DeleteWorkspaceResponse,
  type DecisionSurface,
  type DemoAction,
  type HealthResponse,
  type RecoverRunResponse,
  type RunStatus,
  type SwarmPlanEdit,
  type UpdateRoleProfileRequest,
} from '@whiteboard/protocol';
import { createEventStream, type EventStreamOptions } from './events.js';
import { excludeBoardDirectory, removeBoardMirror, WorkspaceBoardMirror } from './drivers/mirror.js';
import { LocalBridge } from './bridge.js';
import { historyWindow } from './history.js';
import { AgentIntegrations } from './integrations/index.js';
import { AttachmentError, claimInboxAttachments, cleanInbox, cleanOrphanScopes, createAttachmentScope, listWorkspaceFiles, MAX_ATTACHMENT_BYTES, readUploadedAttachment, readWorkspaceImageAttachment, removeAttachmentScope, removeInboxAttachment, resolveDriverAttachments, storeUpload } from './attachments.js';
import { parseClientKind, resolveDefaultWebDistDir } from './config.js';
import { pickNativeFolder, type PickFolderOptions } from './folder-picker.js';

export const SERVER_VERSION = '1.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const VALID_DEMO_ACTIONS = new Set<DemoAction>([
  'pull',
  'join',
  'decision',
  'flight',
  'timeliness',
  'reset',
]);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export interface HttpServerOptions extends EventStreamOptions {
  bridgeToken?: string;
  mirror?: WorkspaceBoardMirror;
  host?: string;
  port?: number;
  dbPath?: string;
  webDistDir?: string;
  onRefreshModels?: () => Promise<void> | void;
  onRefreshUsage?: () => Promise<void> | void;
  onStopRun?: (runId: string) => Promise<void> | void;
  onRecoverRun?: (runId: string) => RecoverRunResponse;
  onPickFolder?: (options?: PickFolderOptions) => Promise<string | null>;
  removeRunMirror?: typeof removeBoardMirror;
}

export interface WhiteboardHttpServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly startedAtMs: number;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
}

class HttpRouteError extends BoardEngineError {
  constructor(readonly statusCode: number, code: BoardErrorCode, message: string) {
    super(code, message);
    this.name = 'HttpRouteError';
  }
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && isBoardOrigin(origin, req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  );
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Last-Event-ID, X-Call-Id, X-Whiteboard-Caller, X-Whiteboard-Role, X-Whiteboard-Client, X-Attachment-Filename, X-Attachment-Kind',
  );
}

function isBoardOrigin(origin: string, req: IncomingMessage): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost)(:\d+)?$/i.test(origin)
    || origin === 'tauri://localhost' || origin === 'http://' + req.headers.host;
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  applyCorsHeaders(req, res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req: IncomingMessage, limit: number, tooLarge: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  // Leave the socket available for the 413 response, without retaining the rest of the upload.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += data.length;
    if (total > limit) {
      req.resume();
      throw new HttpRouteError(413, 'INVALID_ARGUMENT', tooLarge);
    }
    chunks.push(data);
  }
  return Buffer.concat(chunks, total);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const bytes = await readBody(req, MAX_BODY_BYTES, `Request body exceeds ${MAX_BODY_BYTES} bytes`);
  const raw = bytes.toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpRouteError(400, 'INVALID_ARGUMENT', 'Invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpRouteError(400, 'INVALID_ARGUMENT', 'JSON request body must be an object');
  }
  return parsed as Record<string, unknown>;
}

async function sendAttachment(req: IncomingMessage, res: ServerResponse, cwd: string, scope: string, id: string) {
  const { meta, data } = await readUploadedAttachment(cwd, scope, id);
  applyCorsHeaders(req, res);
  res.writeHead(200, {
    'Content-Type': meta.mimeType,
    'Content-Length': data.length,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=86400',
    ...(meta.kind === 'image' ? {} : { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(meta.label)}` }),
  });
  res.end(data);
}

function parsePositiveInt(raw: string, fieldName: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
    throw new HttpRouteError(
      400,
      'INVALID_ARGUMENT',
      `Invalid positive integer parameter: ${fieldName}`,
    );
  }
  return parsed;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function resolveHttpCaller(
  req: IncomingMessage,
  body: Record<string, unknown>,
  simulation?: { engine: BoardEngine; runId: string; queryRole?: string | null },
): CallerContext {
  const identity = trimmedString(req.headers['x-whiteboard-caller']);
  if (identity && identity !== 'user') {
    throw new HttpRouteError(403, 'NOT_AUTHOR', 'HTTP callers cannot supply a participant identity');
  }

  const roleId = trimmedString(body.asRoleId) ?? trimmedString(simulation?.queryRole)
    ?? trimmedString(req.headers['x-whiteboard-role']) ?? 'user';
  if (roleId !== 'user' && !simulation?.engine.store.isDemoRun(simulation.runId)) {
    throw new HttpRouteError(403, 'NOT_AUTHOR', 'Role simulation is available only for demo runs');
  }
  const client = parseClientKind(req.headers['x-whiteboard-client']);
  return {
    participantKey: roleId === 'user' ? 'user' : `sim:${roleId}`,
    roleId,
    ...(client ? { client } : {}),
  };
}

function resolveCallId(req: IncomingMessage, body: Record<string, unknown>): string | undefined {
  return trimmedString(body.callId ?? req.headers['x-call-id']);
}

const ENGINE_ERROR_STATUS: Record<BoardErrorCode, number> = {
  RUN_NOT_FOUND: 404,
  POST_NOT_FOUND: 404,
  INVALID_ARGUMENT: 400,
  AMBIGUOUS_RUN: 400,
  CALL_ID_REQUIRED: 400,
  NOT_AUTHOR: 403,
  ALREADY_PULLED: 409,
  DECISION_ALREADY_RESOLVED: 409,
  IDEMPOTENCY_CONFLICT: 409,
  STALE_STAGE: 409,
  UNDO_WINDOW_EXPIRED: 409,
  ROLE_DISABLED_IN_WORKFLOW: 409,
  UNREAD_BOARD_UPDATES: 409,
};

function mapEngineError(err: unknown): {
  statusCode: number;
  payload: BoardApiError;
} {
  if (err instanceof AttachmentError || err instanceof URIError) {
    return { statusCode: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', message: err.message } };
  }
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
    return { statusCode: 404, payload: { ok: false, code: 'INVALID_ARGUMENT', message: 'Requested file not found' } };
  }
  if (err instanceof BoardEngineError) {
    return {
      statusCode: err instanceof HttpRouteError ? err.statusCode : ENGINE_ERROR_STATUS[err.code],
      payload: err.toApiError(),
    };
  }
  return {
    statusCode: 500,
    payload: {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: (err instanceof Error ? err.message : String(err)) || 'Internal server error',
    },
  };
}

function serveStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  webDistDir: string,
  pathname: string,
  assets: Map<string, Buffer>,
): boolean {
  const indexPath = path.join(webDistDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    sendJson(req, res, 400, {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'Malformed URL path',
    });
    return true;
  }

  const normalizedRoot = path.resolve(webDistDir);
  const relative = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(normalizedRoot, relative);

  if (
    candidate !== normalizedRoot &&
    !candidate.startsWith(`${normalizedRoot}${path.sep}`)
  ) {
    sendJson(req, res, 403, {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'Forbidden path',
    });
    return true;
  }

  let targetFile: string | null = null;
  if (assets.has(candidate) || (fs.existsSync(candidate) && fs.statSync(candidate).isFile())) {
    targetFile = candidate;
  } else {
    // SPA fallback for client routes (avoid serving index.html for missing .js/.css/asset files)
    const ext = path.extname(relative);
    if (!ext || ext === '.html') {
      targetFile = indexPath;
    }
  }

  if (!targetFile) {
    return false;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const isImmutableAsset =
    targetFile !== indexPath &&
    candidate.startsWith(path.join(normalizedRoot, 'assets') + path.sep);

  const fileBytes = assets.get(targetFile) ?? fs.readFileSync(targetFile);
  if (isImmutableAsset) assets.set(targetFile, fileBytes);
  applyCorsHeaders(req, res);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': fileBytes.length,
    'Cache-Control': isImmutableAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  });

  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(fileBytes);
  }
  return true;
}

export function createHttpServer(
  engine: BoardEngine,
  options: HttpServerOptions = {},
): WhiteboardHttpServer {
  const host = options.host ?? '127.0.0.1';
  let boundPort = options.port ?? 4318;
  const dbPath = options.dbPath ?? engine.dbPath;
  const assets = new Map<string, Buffer>();
  const webDistDir = options.webDistDir ?? resolveDefaultWebDistDir();
  const startedAtMs = Date.now();
  const bridgeSecret = Buffer.from(options.bridgeToken ?? randomBytes(32).toString('hex'));
  let ownedMirror: WorkspaceBoardMirror | undefined;
  const bridge = new LocalBridge(engine, async id => {
    const mirror = options.mirror ?? (ownedMirror ??= new WorkspaceBoardMirror(engine));
    return (await mirror.syncRun(id)).file;
  }, options.onStopRun, options.onRecoverRun, options.liveActivity);
  const integrations = new AgentIntegrations();

  const events = createEventStream(engine, options);

  const cleanInboxes = () => Promise.all(engine.store.listWorkspaces().map(async workspace => {
    await cleanInbox(workspace.workspaceCwd);
    await cleanOrphanScopes(workspace.workspaceCwd, runId => Boolean(engine.store.getRun(runId)));
  }))
    .catch(error => options.onError?.(error));
  void cleanInboxes();
  const inboxTimer = setInterval(() => void cleanInboxes(), 6 * 60 * 60 * 1000);
  inboxTimer.unref();

  async function deleteWithMirrors<T extends DeleteRunResponse | DeleteWorkspaceResponse>(mutate: () => T) {
    const removed: Array<{ runId: string; workspaceCwd: string }> = [];
    const unsubscribe = engine.subscribe(event => {
      if (event.type === 'RunDeleted') removed.push(event);
    });
    let result: T;
    try { result = mutate(); } finally { unsubscribe(); }
    const failed: string[] = [];
    for (const { runId, workspaceCwd } of removed) {
      try { await (options.removeRunMirror ?? removeBoardMirror)(runId, workspaceCwd); }
      catch (error) {
        failed.push(runId);
        options.onError?.(error);
      }
    }
    return failed.length ? { ...result, mirrorCleanupFailedRunIds: failed } : result;
  }

  async function startRun(request: BoardStartRunRequest, caller: CallerContext): Promise<BoardStartRunResponse> {
    const { attachments, project } = request;
    if (!attachments?.length) return engine.startRun(request, caller);

    // A successful retry must work even after its inbox uploads have been consumed.
    const replay = engine.lookupStartRunIdempotency(request, caller);
    if (replay) return replay;
    const workspace = engine.store.listWorkspaces().find(w => !w.archived &&
      (w.projectId === project || w.name === project || w.workspaceCwd === project));
    if (!workspace) throw new HttpRouteError(400, 'INVALID_ARGUMENT', 'Attachments require a registered workspace');

    const cwd = workspace.workspaceCwd;
    const runId = `run_${randomBytes(6).toString('hex')}`;
    const inboxIds = new Set<string>();
    await createAttachmentScope(cwd, runId);
    let started: BoardStartRunResponse;
    try {
      const claimed = [];
      for (const item of attachments) {
        if (item.relPath === `.whiteboard/attachments/_inbox/${item.id}`) {
          claimed.push(...await claimInboxAttachments(cwd, runId, [item]));
          inboxIds.add(item.id);
        } else {
          await resolveDriverAttachments(cwd, runId, [item]);
          claimed.push(item);
        }
      }
      started = engine.startRun({ ...request, attachments: claimed }, caller, runId, request);
    } catch (error) {
      // A failure after commit must not remove the winning run's files.
      if (!engine.store.getRun(runId)) await removeAttachmentScope(cwd, runId);
      const concurrentReplay = engine.lookupStartRunIdempotency(request, caller);
      if (concurrentReplay) return concurrentReplay;
      throw error;
    }

    if (started.idempotentReplay) {
      await removeAttachmentScope(cwd, runId);
      return started;
    }
    for (const id of inboxIds) {
      try {
        await removeInboxAttachment(cwd, id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        if (options.onError) options.onError(error);
        else process.emitWarning(`Failed to clean claimed inbox attachment ${id}: ${String(error)}`);
      }
    }
    return started;
  }

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (req.headers.origin && !isBoardOrigin(req.headers.origin, req)) {
      sendJson(req, res, 403, { ok: false, code: 'INVALID_ARGUMENT', message: 'Unsupported Whiteboard origin' });
      return;
    }

    if (method === 'OPTIONS') {
      applyCorsHeaders(req, res);
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(
      req.url ?? '/',
      `http://${req.headers.host ?? `${host}:${boundPort}`}`,
    );
    const pathname = url.pathname;

    // -----------------------------------------------------------------------
    // SSE Stream: GET /events (supports ?since=<rev> and Last-Event-ID)
    // -----------------------------------------------------------------------
    if (method === 'GET' && pathname === '/events') {
      applyCorsHeaders(req, res);
      events.connect(req, res, url);
      return;
    }

    // -----------------------------------------------------------------------
    // REST API: /api/*
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/') || pathname === '/api') {
      try {
        // GET /api/health
        if (method === 'GET' && pathname === '/api/health') {
          const payload: HealthResponse & { app: string; version: string; port: number; host: string; pid: number } = {
            ok: true,
            app: 'whiteboard', version: SERVER_VERSION, port: boundPort, host, pid: process.pid,
            dbPath,
            uptimeMs: Date.now() - startedAtMs,
            globalRevision: engine.getGlobalRevision(),
          };
          sendJson(req, res, 200, payload);
          return;
        }

        if (pathname.startsWith('/api/bridge/')) {
          const token = req.headers['x-whiteboard-bridge-token'];
          const supplied = Buffer.from(typeof token === 'string' ? token : '');
          if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.origin ||
              supplied.length !== bridgeSecret.length || !timingSafeEqual(supplied, bridgeSecret)) {
            throw new HttpRouteError(403, 'NOT_AUTHOR', 'Local bridge credentials required');
          }
          if (pathname === '/api/bridge/ui/rpc' && method === 'POST') {
            const body = await readJsonBody(req);
            const result = await bridge.ui(body);
            sendJson(req, res, 200, body.action === 'bootstrap' ? { ...result, serverInfo: { version: SERVER_VERSION, dbPath: '',
              platform: process.platform, uptimeMs: Date.now() - startedAtMs, globalRevision: engine.getGlobalRevision() } } : result);
            return;
          }
          const route = /^\/api\/bridge\/agent\/(attach|state|pending|rpc)$/.exec(pathname);
          if (!route || method !== (route[1] === 'pending' ? 'GET' : 'POST')) throw new HttpRouteError(404, 'INVALID_ARGUMENT', 'Unknown bridge route');
          const body = method === 'GET' ? Object.fromEntries(url.searchParams) : await readJsonBody(req);
          sendJson(req, res, 200, await bridge.agent(route[1], body));
          return;
        }
        if (pathname === '/api/integrations' || pathname.startsWith('/api/integrations/')) {
          if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
              !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? '')) {
            throw new HttpRouteError(403, 'NOT_AUTHOR', 'Local settings only');
          }
          if (method === 'GET' && pathname === '/api/integrations') {
            sendJson(req, res, 200, { integrations: await integrations.scan(url.searchParams.get('refresh') === 'true') });
            return;
          }
          if (method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) throw new HttpRouteError(415, 'INVALID_ARGUMENT', 'Expected application/json');
          if (method === 'POST' && pathname === '/api/integrations/install') {
            const { clients } = await readJsonBody(req);
            if (!Array.isArray(clients) || !clients.length || !clients.every(c => parseClientKind(c) === c && typeof c === 'string')) {
              throw new HttpRouteError(400, 'INVALID_ARGUMENT', 'Select valid clients');
            }
            sendJson(req, res, 200, { results: await Promise.all([...new Set(clients)].map(c => integrations.change(c, 'install'))) });
            return;
          }
          const client = parseClientKind(/^\/api\/integrations\/([^/]+)\/uninstall$/.exec(pathname)?.[1]);
          if (method === 'POST' && client) {
            sendJson(req, res, 200, await integrations.change(client, 'uninstall'));
            return;
          }
        }
        // GET /api/bootstrap (atomic snapshot + revision watermark in 1 SQLite read tx)
        if (method === 'GET' && pathname === '/api/bootstrap') {
          const requestedRunId = url.searchParams.get('runId') ?? undefined;
          const snap = url.searchParams.get('paged') === '1'
            ? engine.getPagedBootstrap(requestedRunId) : engine.getSnapshotWithRevision(requestedRunId);
          const payload: BootstrapResponse = {
            revision: snap.revision,
            workflows: snap.workflows,
            roles: snap.roles,
            providers: snap.providers,
            offeredProjects: snap.offeredProjects,
            dispatcher: snap.dispatcher,
            runs: snap.runs,
            activeRunDetail: 'activeRunDetail' in snap ? snap.activeRunDetail : null,
            ...('activeRunPage' in snap ? { activeRunPage: snap.activeRunPage } : {}),
            projection: snap.projection,
            standaloneSessions: snap.standaloneSessions,
            liveActivities: options.liveActivity?.listSnapshot() ?? [],
            serverInfo: {
              dbPath,
              uptimeMs: Date.now() - startedAtMs,
              globalRevision: snap.globalRevision,
              platform: process.platform,
              version: SERVER_VERSION,
            },
          };
          sendJson(req, res, 200, payload);
          return;
        }

        // GET /api/dispatcher
        if (method === 'GET' && pathname === '/api/dispatcher') {
          sendJson(req, res, 200, engine.getDispatcherSummary());
          return;
        }

        // GET /api/projection
        if (method === 'GET' && pathname === '/api/projection') {
          sendJson(req, res, 200, engine.getProjection());
          return;
        }

        // GET /api/workflows
        if (method === 'GET' && pathname === '/api/workflows') {
          const includeDisabledParam = url.searchParams.get(
            'includeDisabledRoles',
          );
          const includeDisabledRoles = includeDisabledParam !== 'false';
          const wf = engine.listWorkflows({ includeDisabledRoles });
          sendJson(req, res, 200, {
            ...wf,
            workflows: wf.presets,
          });
          return;
        }

        // GET /api/models
        if (method === 'GET' && pathname === '/api/models') {
          const client = parseClientKind(url.searchParams.get('client'));
          const refresh = url.searchParams.get('refresh') === 'true';
          if (refresh && options.onRefreshModels) {
            await options.onRefreshModels();
          }
          sendJson(req, res, 200, engine.listModels({ client, refresh }));
          return;
        }

        if (method === 'POST' && pathname === '/api/usage/refresh') {
          await options.onRefreshUsage?.();
          sendJson(req, res, 200, engine.listModels());
          return;
        }
        if (method === 'POST' && pathname === '/api/workflows') {
          const body = await readJsonBody(req);
          sendJson(req, res, 201, engine.createWorkflowPreset({
            ...(body as unknown as CreateWorkflowPresetRequest), callId: resolveCallId(req, body),
          }));
          return;
        }
        const workflowMatch = pathname.match(/^\/api\/workflows\/([^/]+)(\/reset)?$/);
        if (workflowMatch) {
          const presetId = decodeURIComponent(workflowMatch[1]);
          if (workflowMatch[2] && method === 'POST') {
            sendJson(req, res, 200, engine.resetWorkflowPreset(presetId));
            return;
          }
          if (!workflowMatch[2] && method === 'PATCH') {
            const body = await readJsonBody(req);
            sendJson(req, res, 200, engine.updateWorkflowPreset({ ...body, presetId, callId: resolveCallId(req, body) }));
            return;
          }
          if (!workflowMatch[2] && method === 'DELETE') {
            sendJson(req, res, 200, engine.deleteWorkflowPreset(presetId));
            return;
          }
        }
        if (method === 'POST' && pathname === '/api/workspaces/pick-folder') {
          const body = await readJsonBody(req);
          const title = typeof body.title === 'string' ? body.title : undefined;
          const initialPath = typeof body.initialPath === 'string' ? body.initialPath : undefined;
          const pickedPath = await (options.onPickFolder ?? pickNativeFolder)({ title, initialPath });
          sendJson(req, res, 200, {
            ok: true,
            path: pickedPath,
            cancelled: pickedPath === null,
          });
          return;
        }
        if (method === 'POST' && pathname === '/api/workspaces') {
          const body = await readJsonBody(req);
          sendJson(req, res, 201, engine.createWorkspace(body as unknown as CreateWorkspaceRequest));
          return;
        }
        const workspaceUpload = pathname.match(/^\/api\/workspaces\/([^/]+)\/attachments$/);
        const runUpload = pathname.match(/^\/api\/runs\/([^/]+)\/attachments$/);
        if (method === 'POST' && (workspaceUpload || runUpload)) {
          const scope = workspaceUpload ? '_inbox' : decodeURIComponent(runUpload![1]);
          const workspace = workspaceUpload
            ? engine.store.listWorkspaces().find(w => w.projectId === decodeURIComponent(workspaceUpload[1]) && !w.archived)
            : engine.store.getRun(scope);
          if (!workspace) throw new HttpRouteError(404, 'INVALID_ARGUMENT', 'Workspace or run not found');
          const filename = req.headers['x-attachment-filename'];
          const kind = req.headers['x-attachment-kind'];
          if (typeof filename !== 'string' || (kind !== 'image' && kind !== 'file' && kind !== 'snippet')) {
            throw new HttpRouteError(400, 'INVALID_ARGUMENT', 'Attachment filename and kind are required');
          }
          const label = decodeURIComponent(filename);
          const data = await readBody(req, MAX_ATTACHMENT_BYTES, 'Attachment exceeds 10 MB');
          await excludeBoardDirectory(workspace.workspaceCwd);
          const uploaded = await storeUpload(workspace.workspaceCwd, scope, kind, label,
            (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(), data);
          sendJson(req, res, 201, { ok: true, attachment: workspaceUpload
            ? { ...uploaded, url: `/api/workspaces/${encodeURIComponent(decodeURIComponent(workspaceUpload[1]))}/attachments/${uploaded.id}` }
            : uploaded });
          return;
        }
        const inboxItem = pathname.match(/^\/api\/workspaces\/([^/]+)\/attachments\/([^/]+)$/);
        if (inboxItem && (method === 'GET' || method === 'DELETE')) {
          const workspace = engine.store.listWorkspaces().find(w => w.projectId === decodeURIComponent(inboxItem[1]) && !w.archived);
          if (!workspace) throw new HttpRouteError(404, 'INVALID_ARGUMENT', 'Workspace not found');
          const id = decodeURIComponent(inboxItem[2]);
          if (method === 'DELETE') {
            await removeInboxAttachment(workspace.workspaceCwd, id);
            sendJson(req, res, 200, { ok: true });
          } else {
            await sendAttachment(req, res, workspace.workspaceCwd, '_inbox', id);
          }
          return;
        }
        const attachmentDownload = pathname.match(/^\/api\/runs\/([^/]+)\/attachments\/([^/]+)$/);
        if (method === 'GET' && attachmentDownload) {
          const runId = decodeURIComponent(attachmentDownload[1]);
          const attachmentId = decodeURIComponent(attachmentDownload[2]);
          const run = engine.store.getRun(runId);
          if (!run) throw new HttpRouteError(404, 'INVALID_ARGUMENT', 'Run not found');
          const rawPostSeq = url.searchParams.get('postSeq');
          if (rawPostSeq !== null) {
            const seq = parsePositiveInt(rawPostSeq, 'postSeq');
            const post = engine.store.getPost(runId, seq);
            const attached = post?.attachments.find(item => item.id === attachmentId);
            const rel = attached?.relPath ?? attached?.path;
            if (attached && attached.kind === 'image' && rel && !rel.toLowerCase().startsWith('.whiteboard/')) {
              const { mimeType, data } = await readWorkspaceImageAttachment(run.workspaceCwd, attached);
              applyCorsHeaders(req, res);
              res.writeHead(200, {
                'Content-Type': mimeType,
                'Content-Length': data.length,
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'private, no-cache',
              });
              res.end(data);
              return;
            }
          }
          await sendAttachment(req, res, run.workspaceCwd, runId, attachmentId);
          return;
        }
        const runFiles = pathname.match(/^\/api\/runs\/([^/]+)\/files$/);
        if (method === 'GET' && runFiles) {
          const run = engine.store.getRun(decodeURIComponent(runFiles[1]));
          if (!run) throw new HttpRouteError(404, 'INVALID_ARGUMENT', 'Run not found');
          const rawLimit = url.searchParams.get('limit');
          const limit = rawLimit ? Math.min(parsePositiveInt(rawLimit, 'limit'), 100) : 20;
          sendJson(req, res, 200, { files: await listWorkspaceFiles(run.workspaceCwd, url.searchParams.get('q') ?? '', limit) });
          return;
        }
        const workspaceMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
        if (workspaceMatch && method === 'PATCH') {
          sendJson(req, res, 200, engine.updateWorkspace(decodeURIComponent(workspaceMatch[1]), await readJsonBody(req)));
          return;
        }
        if (workspaceMatch && method === 'DELETE') {
          sendJson(req, res, 200, await deleteWithMirrors(() => engine.deleteWorkspace(decodeURIComponent(workspaceMatch[1]))));
          return;
        }
        const retryMatch = pathname.match(/^\/api\/runs\/([^/]+)\/members\/([^/]+)\/retry$/);
        if (retryMatch && method === 'POST') {
          sendJson(req, res, 200, engine.retryRunMember(decodeURIComponent(retryMatch[1]), decodeURIComponent(retryMatch[2])));
          return;
        }

        // POST /api/roles
        if (method === 'POST' && pathname === '/api/roles') {
          const body = await readJsonBody(req);
          const payload: CreateRoleProfileRequest = {
            ...(body as unknown as CreateRoleProfileRequest),
            callId: resolveCallId(req, body),
          };
          const created = engine.createRoleProfile(payload);
          sendJson(req, res, 201, created);
          return;
        }

        // PATCH /api/roles/:roleId & DELETE /api/roles/:roleId
        const roleMatch = pathname.match(/^\/api\/roles\/([^/]+)$/);
        if (roleMatch && method === 'PATCH') {
          const roleId = decodeURIComponent(roleMatch[1]);
          const body = await readJsonBody(req);
          const payload: UpdateRoleProfileRequest = {
            ...(body as Omit<UpdateRoleProfileRequest, 'roleId'>),
            roleId,
            callId: resolveCallId(req, body),
          };
          const updated = engine.updateRoleProfile(payload);
          sendJson(req, res, 200, updated);
          return;
        }
        if (roleMatch && method === 'DELETE') {
          const roleId = decodeURIComponent(roleMatch[1]);
          const deleted = engine.deleteRoleProfile(roleId);
          sendJson(req, res, 200, deleted);
          return;
        }

        // POST /api/demo/:action
        const demoMatch = pathname.match(/^\/api\/demo\/([^/]+)$/);
        if (method === 'POST' && demoMatch) {
          const action = decodeURIComponent(demoMatch[1]) as DemoAction;
          if (!VALID_DEMO_ACTIONS.has(action)) {
            throw new HttpRouteError(
              400,
              'INVALID_ARGUMENT',
              `Unknown demo action: ${action}. Expected one of: pull, join, decision, flight, timeliness, reset`,
            );
          }
          const body = await readJsonBody(req);
          const runId =
            typeof body.runId === 'string' && body.runId.trim().length > 0
              ? body.runId.trim()
              : undefined;
          const result = engine.runDemoAction(action, runId);
          sendJson(req, res, 200, result);
          return;
        }

        // GET /api/runs
        if (method === 'GET' && pathname === '/api/runs') {
          const project = url.searchParams.get('project') ?? undefined;
          const status = (url.searchParams.get('status') ?? undefined) as
            | RunStatus
            | 'active'
            | undefined;
          const onlyMine =
            url.searchParams.get('onlyMine') === 'true' ||
            url.searchParams.get('onlyMine') === '1';
          const rawLimit = url.searchParams.get('limit');
          const limit = rawLimit
            ? parsePositiveInt(rawLimit, 'limit')
            : undefined;

          const reqPayload: BoardListRunsRequest = {
            project,
            status,
            onlyMine,
            limit,
          };
          const caller = resolveHttpCaller(req, {});
          sendJson(req, res, 200, engine.listRuns(reqPayload, caller));
          return;
        }

        // POST /api/runs
        if (method === 'POST' && pathname === '/api/runs') {
          const body = await readJsonBody(req);
          const caller = resolveHttpCaller(req, body);
          const startReq: BoardStartRunRequest = {
            ...(body as unknown as BoardStartRunRequest),
            originSurface:
              (body.originSurface as BoardStartRunRequest['originSurface']) ??
              'hub_sheet',
            callId: resolveCallId(req, body),
          };
          const started = await startRun(startReq, caller);
          sendJson(req, res, started.idempotentReplay ? 200 : 201, started);
          return;
        }

        const recoverRunMatch = pathname.match(/^\/api\/runs\/([^/]+)\/recover$/);
        if (method === 'POST' && recoverRunMatch) {
          const runId = decodeURIComponent(recoverRunMatch[1]);
          const result = options.onRecoverRun ? options.onRecoverRun(runId) : engine.recoverRun(runId, []);
          sendJson(req, res, 200, result);
          return;
        }

        const historyMatch = pathname.match(/^\/api\/runs\/([^/]+)\/page$/);
        if (method === 'GET' && historyMatch) {
          const number = (name: string) => url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined;
          sendJson(req, res, 200, historyWindow(engine, decodeURIComponent(historyMatch[1]), {
            beforeSeq: number('beforeSeq'), aroundSeq: number('aroundSeq'), limit: number('limit'),
            all: url.searchParams.get('all') === 'true',
          }));
          return;
        }
        const planMatch = pathname.match(/^\/api\/runs\/([^/]+)\/plan$/);
        if (method === 'POST' && planMatch) {
          const body = await readJsonBody(req);
          resolveHttpCaller(req, body);
          sendJson(req, res, 200, engine.editSwarmPlan(decodeURIComponent(planMatch[1]), body as unknown as SwarmPlanEdit,
            resolveCallId(req, body) ?? ''));
          return;
        }
        const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
        if (runDetailMatch && method === 'PATCH') {
          const runId = decodeURIComponent(runDetailMatch[1]);
          const body = await readJsonBody(req);
          const updated = engine.updateRun(runId, body);
          if (updated.run.status === 'paused' || updated.run.status === 'archived') {
            options.liveActivity?.clearRun(runId);
            await options.onStopRun?.(runId);
          }
          sendJson(req, res, 200, updated);
          return;
        }
        if (runDetailMatch && method === 'DELETE') {
          const runId = decodeURIComponent(runDetailMatch[1]);
          options.liveActivity?.clearRun(runId);
          await options.onStopRun?.(runId);
          sendJson(req, res, 200, await deleteWithMirrors(() => engine.deleteRun(runId)));
          return;
        }
        if (method === 'GET' && runDetailMatch) {
          const runId = decodeURIComponent(runDetailMatch[1]);
          const detail = engine.getRunDetail(runId);
          if (!detail) {
            throw new HttpRouteError(
              404,
              'RUN_NOT_FOUND',
              `Run not found: ${runId}`,
            );
          }
          sendJson(req, res, 200, detail);
          return;
        }

        // POST /api/runs/:runId/posts
        const postCreateMatch = pathname.match(/^\/api\/runs\/([^/]+)\/posts$/);
        if (method === 'POST' && postCreateMatch) {
          const runId = decodeURIComponent(postCreateMatch[1]);
          const body = await readJsonBody(req);
          const caller = resolveHttpCaller(req, body, { engine, runId });
          const postReq: BoardPostRequest = {
            ...(body as unknown as Omit<BoardPostRequest, 'runId'>),
            runId,
            expectedStageEpoch:
              typeof body.expectedStageEpoch === 'number' &&
              Number.isInteger(body.expectedStageEpoch)
                ? body.expectedStageEpoch
                : undefined,
            pullAckToken: trimmedString(body.pullAckToken),
            asRoleId:
              typeof body.asRoleId === 'string' ? body.asRoleId : undefined,
            callId: resolveCallId(req, body),
          };
          if (postReq.attachments?.length) {
            const { run, replay } = engine.preparePost(postReq, caller);
            if (replay) {
              sendJson(req, res, 200, replay);
              return;
            }
            await resolveDriverAttachments(run.workspaceCwd, runId, postReq.attachments);
          }
          const result = engine.post(postReq, caller);
          sendJson(req, res, result.posted ? 201 : 200, result);
          return;
        }

        // POST /api/runs/:runId/posts/:seq/undo
        const undoMatch = pathname.match(
          /^\/api\/runs\/([^/]+)\/posts\/([^/]+)\/undo$/,
        );
        if (method === 'POST' && undoMatch) {
          const runId = decodeURIComponent(undoMatch[1]);
          const seq = parsePositiveInt(decodeURIComponent(undoMatch[2]), 'seq');
          const body = await readJsonBody(req);
          const result = engine.undoRetract({
            runId,
            seq,
            callId: resolveCallId(req, body),
          });
          sendJson(req, res, 200, result);
          return;
        }

        // PATCH /api/runs/:runId/posts/:seq & DELETE /api/runs/:runId/posts/:seq
        const postItemMatch = pathname.match(
          /^\/api\/runs\/([^/]+)\/posts\/([^/]+)$/,
        );
        if (postItemMatch && (method === 'PATCH' || method === 'DELETE')) {
          const runId = decodeURIComponent(postItemMatch[1]);
          const seq = parsePositiveInt(decodeURIComponent(postItemMatch[2]), 'seq');
          const body = await readJsonBody(req);
          const queryRole = method === 'DELETE' ? url.searchParams.get('asRoleId') : undefined;
          const caller = resolveHttpCaller(req, body, { engine, runId, queryRole });
          const target = {
            runId,
            seq,
            asRoleId: typeof body.asRoleId === 'string' ? body.asRoleId : queryRole ?? undefined,
            callId: resolveCallId(req, body),
          };
          if (method === 'DELETE') {
            sendJson(req, res, 200, engine.retract(target, caller));
          } else {
            sendJson(req, res, 200, engine.edit({
              ...target,
              text: body.text as string,
              summary: typeof body.summary === 'string' || body.summary === null ? body.summary : undefined,
            }, caller));
          }
          return;
        }

        // POST /api/runs/:runId/read
        const readMatch = pathname.match(/^\/api\/runs\/([^/]+)\/read$/);
        if (method === 'POST' && readMatch) {
          const runId = decodeURIComponent(readMatch[1]);
          const body = await readJsonBody(req);
          const caller = resolveHttpCaller(req, body, { engine, runId });
          const readReq: BoardReadRequest = {
            runId,
            since: typeof body.since === 'number' ? body.since : undefined,
            seqs: Array.isArray(body.seqs)
              ? body.seqs.filter((n): n is number => typeof n === 'number')
              : undefined,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
            asRoleId:
              typeof body.asRoleId === 'string' ? body.asRoleId : undefined,
          };
          sendJson(req, res, 200, engine.read(readReq, caller));
          return;
        }

        // POST /api/runs/:runId/decisions
        const askMatch = pathname.match(/^\/api\/runs\/([^/]+)\/decisions$/);
        if (method === 'POST' && askMatch) {
          const runId = decodeURIComponent(askMatch[1]);
          const body = await readJsonBody(req);
          const caller = resolveHttpCaller(req, body, { engine, runId });
          const askReq: BoardAskUserRequest = {
            ...(body as unknown as Omit<BoardAskUserRequest, 'runId'>),
            runId,
            whyAsking:
              typeof body.whyAsking === 'string' ? body.whyAsking : '',
            asRoleId:
              typeof body.asRoleId === 'string' ? body.asRoleId : undefined,
            callId: resolveCallId(req, body),
          };
          sendJson(req, res, 201, engine.askUser(askReq, caller));
          return;
        }

        // POST /api/runs/:runId/decisions/:seq/answer
        const answerMatch = pathname.match(
          /^\/api\/runs\/([^/]+)\/decisions\/([^/]+)\/answer$/,
        );
        if (method === 'POST' && answerMatch) {
          const runId = decodeURIComponent(answerMatch[1]);
          const seq = parsePositiveInt(
            decodeURIComponent(answerMatch[2]),
            'seq',
          );
          const body = await readJsonBody(req);
          const selectedOptionIds = Array.isArray(body.selectedOptionIds)
            ? body.selectedOptionIds.filter(
                (v): v is string => typeof v === 'string',
              )
            : [];
          const answerReq: AnswerCardRequest = {
            decisionId: formatDecisionId(runId, seq),
            runId,
            seq,
            selectedOptionIds,
            freeformText:
              typeof body.freeformText === 'string'
                ? body.freeformText
                : undefined,
            surface:
              typeof body.surface === 'string'
                ? (body.surface as DecisionSurface)
                : 'hub',
            callId: resolveCallId(req, body),
          };
          sendJson(req, res, 200, engine.answerCard(answerReq));
          return;
        }

        sendJson(req, res, 404, {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: `Unknown API route: ${method} ${pathname}`,
        });
        return;
      } catch (err) {
        options.onError?.(err);
        const mapped = mapEngineError(err);
        sendJson(req, res, mapped.statusCode, mapped.payload);
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Static Web UI Assets + SPA Fallback
    // -----------------------------------------------------------------------
    if (method === 'GET' || method === 'HEAD') {
      if (serveStaticAsset(req, res, webDistDir, pathname, assets)) {
        return;
      }

      if (pathname === '/') {
        const html = [
          '<!doctype html>',
          '<html lang="zh-CN"><head><meta charset="utf-8"><title>白板 Whiteboard Server</title></head>',
          '<body style="font-family:system-ui,sans-serif;background:#0B0E14;color:#E2E8F0;padding:32px;line-height:1.6">',
          '<h1>白板 (Whiteboard) Server Running</h1>',
          `<p>API &amp; SSE active on <code>http://${host}:${boundPort}</code> (SQLite WAL: <code>${dbPath}</code>).</p>`,
          '<p>Web UI dist not built yet. Run <code>pnpm.cmd build</code> to serve the production UI here, or open the Vite dev server at <code>http://localhost:5173</code>.</p>',
          '<p><a style="color:#3B82F6" href="/api/health">/api/health</a> · <a style="color:#3B82F6" href="/api/bootstrap">/api/bootstrap</a></p>',
          '</body></html>',
        ].join('');
        applyCorsHeaders(req, res);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          res.end(html);
        }
        return;
      }
    }

    sendJson(req, res, 404, {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `Not found: ${method} ${pathname}`,
    });
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  return {
    server,
    get host() {
      return host;
    },
    get port() {
      return boundPort;
    },
    get url() {
      return `http://${host}:${boundPort}`;
    },
    startedAtMs,
    listen: () =>
      new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address() as AddressInfo | null;
          if (addr && typeof addr.port === 'number') {
            boundPort = addr.port;
          }
          resolve({
            host,
            port: boundPort,
            url: `http://${host}:${boundPort}`,
          });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(boundPort, host);
      }),
    close: async () => {
      await ownedMirror?.close();
      return new Promise<void>((resolve) => {
        clearInterval(inboxTimer);
        events.close();
        if (!server.listening) {
          resolve();
          return;
        }
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
