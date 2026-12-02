import type {
  AnswerCardRequest,
  AnswerCardResponse,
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
  BoardStartRunRequest,
  BoardStartRunResponse,
  BoardUndoRetractResponse,
  BootstrapResponse,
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
  ListModelsResponse,
  RetryRunMemberResponse,
  RunDetail,
  UpdateRoleProfileRequest,
  UpdateRoleProfileResponse,
  UpdateRunRequest,
  UpdateRunResponse,
  UpdateWorkflowPresetRequest,
  UpdateWorkspaceRequest,
  WorkflowPresetMutationResponse,
  WorkspaceMutationResponse,
} from '@whiteboard/protocol';
import { makeCallId } from './format';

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

  getBootstrap(runId?: string | null): Promise<BootstrapResponse> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return requestJson<BootstrapResponse>(`/api/bootstrap${query}`);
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
};
