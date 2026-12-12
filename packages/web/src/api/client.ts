import type {
  AgentIntegrationStatus,
  AnswerCardRequest,
  AnswerCardResponse,
  BoardAttachment,
  BoardAskUserRequest,
  BoardAskUserResponse,
  BoardEditResponse,
  BoardListRunsResponse,
  BoardListWorkflowsResponse,
  BoardPostRequest,
  BoardPostResponse,
  BoardReadRequest,
  BoardReadResponse,
  BoardRetractResponse,
  BoardRun,
  BoardStartRunRequest,
  BoardStartRunResponse,
  BoardUndoRetractResponse,
  BootstrapResponse,
  ClientKind,
  CreateRoleProfileRequest,
  CreateRoleProfileResponse,
  CreateWorkflowPresetRequest,
  CreateWorkspaceRequest,
  DeleteRoleProfileResponse,
  DeleteRunResponse,
  DeleteWorkflowPresetResponse,
  DeleteWorkspaceResponse,
  DemoAction,
  DemoActionResponse,
  DispatcherSummary,
  HealthResponse,
  InstallIntegrationClientResult,
  InstallIntegrationsResponse,
  ListModelsResponse,
  ListRunFilesResponse,
  RetryRunMemberResponse,
  RunDetail, RunPage, RunPageOptions, SwarmPlanEdit,
  UpdateRoleProfileRequest,
  UpdateRoleProfileResponse,
  UpdateRunRequest,
  UpdateRunResponse,
  UpdateWorkflowPresetRequest,
  UpdateWorkspaceRequest,
  UploadAttachmentResponse,
  WorkflowPresetMutationResponse,
  WorkspaceMutationResponse,
} from '@whiteboard/protocol';
import { makeCallId } from './format.ts';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_POST = 8;

export type UploadAttachmentKind = 'image' | 'file' | 'snippet';

export interface RecoverRunPayload {
  ok: true;
  run: BoardRun;
  wokenRoleIds: string[];
  resetMembers: string[];
}

/**
 * Inspects magic bytes so image uploads match server-side verification
 * (`image/png`, `image/jpeg`, `image/webp`, `image/gif`), falling back to `'file'`
 * for non-bitmap/renamed files (e.g. `.svg`, `.ico`, or misnamed screenshots).
 */
export function detectImageMimeFromBytes(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

async function uploadBinaryAttachment(
  endpointUrl: string,
  payload: Blob | Uint8Array,
  filename: string,
  requestedKind?: UploadAttachmentKind,
): Promise<UploadAttachmentResponse> {
  const byteLength =
    payload instanceof Uint8Array ? payload.byteLength : payload.size;
  if (byteLength <= 0) {
    throw new Error('无法上传空文件');
  }
  if (byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('单个附件不能超过 10 MB');
  }

  const headSlice =
    payload instanceof Uint8Array
      ? payload.subarray(0, 16)
      : new Uint8Array(await payload.slice(0, 16).arrayBuffer());
  const detectedImageMime = detectImageMimeFromBytes(headSlice);

  const kind: UploadAttachmentKind =
    requestedKind === 'snippet'
      ? 'snippet'
      : detectedImageMime
        ? 'image'
        : 'file';

  const contentType =
    kind === 'image' && detectedImageMime
      ? detectedImageMime
      : kind === 'snippet'
        ? 'text/plain; charset=utf-8'
        : payload instanceof Blob && payload.type
          ? payload.type
          : 'application/octet-stream';

  const safeLabel =
    filename.replace(/[\0\r\n]/g, '').trim().slice(0, 240) || 'attachment';

  const body: BodyInit =
    payload instanceof Uint8Array
      ? new Blob([payload.slice()], { type: contentType })
      : payload;

  const res = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'X-Attachment-Filename': encodeURIComponent(safeLabel),
      'X-Attachment-Kind': kind,
    },
    body,
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`上传响应格式异常 (HTTP ${res.status})`);
    }
  }
  if (!res.ok) {
    const msg =
      parsed &&
      typeof parsed === 'object' &&
      'message' in parsed &&
      typeof (parsed as { message?: unknown }).message === 'string'
        ? (parsed as { message: string }).message
        : `上传附件失败 (HTTP ${res.status})`;
    throw new Error(msg);
  }
  return parsed as UploadAttachmentResponse;
}

const STRUCTURED_ERROR_CODES = new Set<string>([
  'UNREAD_BOARD_UPDATES',
  'ALREADY_PULLED',
  'DECISION_ALREADY_RESOLVED',
  'ROLE_DISABLED_IN_WORKFLOW',
  'STALE_STAGE',
  'UNDO_WINDOW_EXPIRED',
  'IDEMPOTENCY_CONFLICT',
  'CALL_ID_REQUIRED',
]);

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON from ${url} (HTTP ${res.status})`);
    }
  }

  // Only unwrap explicit structured domain-union error codes on non-2xx responses;
  // all other errors (400/403/404/500 such as NOT_AUTHOR, RUN_NOT_FOUND, INVALID_ARGUMENT) must throw.
  if (!res.ok) {
    const code =
      parsed &&
      typeof parsed === 'object' &&
      'code' in parsed &&
      typeof (parsed as { code?: unknown }).code === 'string'
        ? (parsed as { code: string }).code
        : null;
    if (code && STRUCTURED_ERROR_CODES.has(code)) {
      return parsed as T;
    }
    const msg =
      parsed &&
      typeof parsed === 'object' &&
      'message' in parsed &&
      typeof (parsed as { message?: unknown }).message === 'string'
        ? (parsed as { message: string }).message
        : `Request failed: HTTP ${res.status}`;
    throw new Error(msg);
  }

  return parsed as T;
}

export const whiteboardApi = {
  getHealth(): Promise<HealthResponse> {
    return requestJson<HealthResponse>('/api/health');
  },

  getBootstrap(runId?: string | null, paged = false): Promise<BootstrapResponse> {
    const query = new URLSearchParams();
    if (runId) query.set('runId', runId);
    if (paged) query.set('paged', '1');
    return requestJson<BootstrapResponse>('/api/bootstrap' + (query.size ? '?' + query : ''));
  },

  getRunPage(runId: string, options: RunPageOptions & { all?: boolean } = {}): Promise<RunPage> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) if (value !== undefined) query.set(key, String(value));
    return requestJson<RunPage>('/api/runs/' + encodeURIComponent(runId) + '/page?' + query);
  },

  editPlan(runId: string, edit: SwarmPlanEdit): Promise<BoardPostResponse> {
    return requestJson<BoardPostResponse>('/api/runs/' + encodeURIComponent(runId) + '/plan', {
      method: 'POST', body: JSON.stringify({ ...edit, callId: makeCallId('plan') }),
    });
  },

  listRuns(project?: string): Promise<BoardListRunsResponse> {
    const query = project ? `?project=${encodeURIComponent(project)}` : '';
    return requestJson<BoardListRunsResponse>(`/api/runs${query}`);
  },

  getRunDetail(runId: string): Promise<RunDetail> {
    return requestJson<RunDetail>(`/api/runs/${encodeURIComponent(runId)}`);
  },

  getDispatcher(): Promise<DispatcherSummary> {
    return requestJson<DispatcherSummary>('/api/dispatcher');
  },

  getWorkflows(): Promise<BoardListWorkflowsResponse> {
    return requestJson<BoardListWorkflowsResponse>('/api/workflows');
  },

  listModels(refresh = false): Promise<ListModelsResponse> {
    const query = refresh ? '?refresh=true' : '';
    return requestJson<ListModelsResponse>(`/api/models${query}`);
  },

  refreshUsage(): Promise<ListModelsResponse> {
    return requestJson<ListModelsResponse>('/api/usage/refresh', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  createWorkflow(
    input: Omit<CreateWorkflowPresetRequest, 'callId'>,
  ): Promise<WorkflowPresetMutationResponse> {
    return requestJson<WorkflowPresetMutationResponse>('/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        callId: makeCallId('wf_create'),
      }),
    });
  },

  updateWorkflow(
    presetId: string,
    patch: Omit<UpdateWorkflowPresetRequest, 'presetId' | 'callId'>,
  ): Promise<WorkflowPresetMutationResponse> {
    return requestJson<WorkflowPresetMutationResponse>(
      `/api/workflows/${encodeURIComponent(presetId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          ...patch,
          callId: makeCallId('wf_update'),
        }),
      },
    );
  },

  deleteWorkflow(presetId: string): Promise<DeleteWorkflowPresetResponse> {
    return requestJson<DeleteWorkflowPresetResponse>(
      `/api/workflows/${encodeURIComponent(presetId)}`,
      {
        method: 'DELETE',
      },
    );
  },

  resetWorkflow(presetId: string): Promise<WorkflowPresetMutationResponse> {
    return requestJson<WorkflowPresetMutationResponse>(
      `/api/workflows/${encodeURIComponent(presetId)}/reset`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  updateRun(
    runId: string,
    patch: UpdateRunRequest,
  ): Promise<UpdateRunResponse> {
    return requestJson<UpdateRunResponse>(`/api/runs/${encodeURIComponent(runId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  deleteRun(runId: string): Promise<DeleteRunResponse> {
    return requestJson<DeleteRunResponse>(`/api/runs/${encodeURIComponent(runId)}`, {
      method: 'DELETE',
    });
  },

  retryMember(runId: string, roleId: string): Promise<RetryRunMemberResponse> {
    return requestJson<RetryRunMemberResponse>(
      `/api/runs/${encodeURIComponent(runId)}/members/${encodeURIComponent(roleId)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  recoverRun(runId: string): Promise<RecoverRunPayload> {
    return requestJson<RecoverRunPayload>(
      `/api/runs/${encodeURIComponent(runId)}/recover`,
      {
        method: 'POST',
        body: JSON.stringify({
          callId: makeCallId('recover'),
        }),
      },
    );
  },

  pickFolder(initialPath?: string): Promise<{ ok: true; path: string | null; cancelled: boolean }> {
    return requestJson<{ ok: true; path: string | null; cancelled: boolean }>(
      '/api/workspaces/pick-folder',
      {
        method: 'POST',
        body: JSON.stringify(initialPath ? { initialPath } : {}),
      },
    );
  },

  createWorkspace(input: CreateWorkspaceRequest): Promise<WorkspaceMutationResponse> {
    return requestJson<WorkspaceMutationResponse>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  updateWorkspace(
    projectId: string,
    patch: UpdateWorkspaceRequest,
  ): Promise<WorkspaceMutationResponse> {
    return requestJson<WorkspaceMutationResponse>(
      `/api/workspaces/${encodeURIComponent(projectId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  },

  deleteWorkspace(projectId: string): Promise<DeleteWorkspaceResponse> {
    return requestJson<DeleteWorkspaceResponse>(
      `/api/workspaces/${encodeURIComponent(projectId)}`,
      {
        method: 'DELETE',
      },
    );
  },

  startRun(input: BoardStartRunRequest): Promise<BoardStartRunResponse> {
    return requestJson<BoardStartRunResponse>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        originSurface: 'hub_sheet',
        callId: input.callId ?? makeCallId('run'),
        ...input,
      }),
    });
  },

  postMessage(
    runId: string,
    input: Omit<BoardPostRequest, 'runId'>,
  ): Promise<BoardPostResponse> {
    return requestJson<BoardPostResponse>(
      `/api/runs/${encodeURIComponent(runId)}/posts`,
      {
        method: 'POST',
        body: JSON.stringify({
          callId: input.callId ?? makeCallId('post'),
          ...input,
        }),
      },
    );
  },

  editPost(runId: string, seq: number, text: string): Promise<BoardEditResponse> {
    return requestJson<BoardEditResponse>(
      `/api/runs/${encodeURIComponent(runId)}/posts/${seq}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          text,
          callId: makeCallId('edit'),
        }),
      },
    );
  },

  retractPost(runId: string, seq: number): Promise<BoardRetractResponse> {
    return requestJson<BoardRetractResponse>(
      `/api/runs/${encodeURIComponent(runId)}/posts/${seq}`,
      {
        method: 'DELETE',
        body: JSON.stringify({
          callId: makeCallId('retract'),
        }),
      },
    );
  },

  undoRetract(runId: string, seq: number): Promise<BoardUndoRetractResponse> {
    return requestJson<BoardUndoRetractResponse>(
      `/api/runs/${encodeURIComponent(runId)}/posts/${seq}/undo`,
      {
        method: 'POST',
        body: JSON.stringify({
          callId: makeCallId('undo'),
        }),
      },
    );
  },

  pullBoard(
    runId: string,
    input: Omit<BoardReadRequest, 'runId'>,
  ): Promise<BoardReadResponse> {
    return requestJson<BoardReadResponse>(
      `/api/runs/${encodeURIComponent(runId)}/read`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  },

  askUser(
    runId: string,
    input: Omit<BoardAskUserRequest, 'runId'>,
  ): Promise<BoardAskUserResponse> {
    return requestJson<BoardAskUserResponse>(
      `/api/runs/${encodeURIComponent(runId)}/decisions`,
      {
        method: 'POST',
        body: JSON.stringify({
          callId: input.callId ?? makeCallId('ask'),
          ...input,
        }),
      },
    );
  },

  answerDecision(
    runId: string,
    seq: number,
    payload: Pick<AnswerCardRequest, 'selectedOptionIds' | 'freeformText' | 'surface'>,
  ): Promise<AnswerCardResponse> {
    return requestJson<AnswerCardResponse>(
      `/api/runs/${encodeURIComponent(runId)}/decisions/${seq}/answer`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          callId: makeCallId('ans'),
        }),
      },
    );
  },

  updateRole(
    roleId: string,
    patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
  ): Promise<UpdateRoleProfileResponse> {
    return requestJson<UpdateRoleProfileResponse>(
      `/api/roles/${encodeURIComponent(roleId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          ...patch,
          callId: makeCallId('role'),
        }),
      },
    );
  },

  createRole(
    input: CreateRoleProfileRequest,
  ): Promise<CreateRoleProfileResponse> {
    return requestJson<CreateRoleProfileResponse>('/api/roles', {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        callId: input.callId ?? makeCallId('role_create'),
      }),
    });
  },

  deleteRole(roleId: string): Promise<DeleteRoleProfileResponse> {
    return requestJson<DeleteRoleProfileResponse>(
      `/api/roles/${encodeURIComponent(roleId)}`,
      {
        method: 'DELETE',
      },
    );
  },

  runDemoAction(action: DemoAction, runId?: string): Promise<DemoActionResponse> {
    return requestJson<DemoActionResponse>(
      `/api/demo/${encodeURIComponent(action)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          action,
          ...(runId ? { runId } : {}),
          callId: makeCallId(`demo_${action}`),
        }),
      },
    );
  },

  uploadRunAttachment(
    runId: string,
    file: File | Blob,
    filename?: string,
    kind?: UploadAttachmentKind,
  ): Promise<UploadAttachmentResponse> {
    const resolvedName =
      filename ||
      (file instanceof File && file.name ? file.name : `upload-${Date.now()}`);
    return uploadBinaryAttachment(
      `/api/runs/${encodeURIComponent(runId)}/attachments`,
      file,
      resolvedName,
      kind,
    );
  },

  uploadWorkspaceAttachment(
    projectId: string,
    file: File | Blob,
    filename?: string,
    kind?: UploadAttachmentKind,
  ): Promise<UploadAttachmentResponse> {
    const resolvedName =
      filename ||
      (file instanceof File && file.name ? file.name : `upload-${Date.now()}`);
    return uploadBinaryAttachment(
      `/api/workspaces/${encodeURIComponent(projectId)}/attachments`,
      file,
      resolvedName,
      kind,
    );
  },

  deleteWorkspaceAttachment(
    projectId: string,
    attachmentId: string,
  ): Promise<{ ok: true }> {
    return requestJson<{ ok: true }>(
      `/api/workspaces/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`,
      {
        method: 'DELETE',
      },
    );
  },

  async uploadSnippetAttachment(
    target: { runId: string } | { projectId: string },
    content: string,
    label?: string,
  ): Promise<BoardAttachment> {
    const lineCount = content.split(/\r?\n/).length;
    const resolvedLabel = label || `粘贴片段 (${lineCount} 行)`;
    const bytes = new TextEncoder().encode(content);
    const endpoint =
      'runId' in target
        ? `/api/runs/${encodeURIComponent(target.runId)}/attachments`
        : `/api/workspaces/${encodeURIComponent(target.projectId)}/attachments`;
    const res = await uploadBinaryAttachment(
      endpoint,
      bytes,
      resolvedLabel,
      'snippet',
    );
    return {
      ...res.attachment,
      preview: content.slice(0, 320),
    };
  },

  listRunFiles(
    runId: string,
    query = '',
    limit = 20,
    signal?: AbortSignal,
  ): Promise<ListRunFilesResponse> {
    const qs = new URLSearchParams();
    if (query) qs.set('q', query);
    qs.set('limit', String(limit));
    return requestJson<ListRunFilesResponse>(
      `/api/runs/${encodeURIComponent(runId)}/files?${qs.toString()}`,
      signal ? { signal } : undefined,
    );
  },

  async fetchAttachmentText(url: string): Promise<string> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`读取附件内容失败 (HTTP ${res.status})`);
    }
    return res.text();
  },

  fetchIntegrations(
    refresh = false,
  ): Promise<{ integrations: AgentIntegrationStatus[] }> {
    const query = refresh ? '?refresh=true' : '';
    return requestJson<{ integrations: AgentIntegrationStatus[] }>(
      `/api/integrations${query}`,
    );
  },

  installIntegrations(
    clients: ClientKind[],
  ): Promise<InstallIntegrationsResponse> {
    return requestJson<InstallIntegrationsResponse>(
      '/api/integrations/install',
      {
        method: 'POST',
        body: JSON.stringify({ clients }),
      },
    );
  },

  uninstallIntegration(
    client: ClientKind,
  ): Promise<InstallIntegrationClientResult> {
    return requestJson<InstallIntegrationClientResult>(
      `/api/integrations/${encodeURIComponent(client)}/uninstall`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },
};
