import type { ClientKind, LiveStepKind, LiveStepStatus, ProviderCapability, SandboxMode } from '@whiteboard/protocol';

export type DriverProgressEvent =
  | { type: 'thought'; text: string }
  | {
      type: 'step_started';
      stepId: string;
      kind: LiveStepKind;
      target: string;
      label?: string;
    }
  | {
      type: 'step_updated';
      stepId: string;
      kind?: LiveStepKind;
      target?: string;
      label?: string;
      status?: LiveStepStatus;
    }
  | { type: 'composing' };

export interface DriverSessionRequest {
  workspaceCwd: string;
  model: string | null;
  sandboxMode: SandboxMode;
  reasoningEffort?: string | null;
}

export interface DriverTurnAttachment {
  kind: 'image' | 'file' | 'snippet';
  name: string;
  path: string;
  mimeType?: string;
  data?: string;
}

export interface DriverTurnRequest extends DriverSessionRequest {
  signal?: AbortSignal;
  sessionId: string;
  prompt: string;
  attachments?: DriverTurnAttachment[];
  onProgress?: (event: DriverProgressEvent) => void;
}

export interface DriverTurnCompletion {
  turnId: string;
  text: string;
  tokensTotal?: number;
}

export interface DriverTurnHandle {
  appliedReasoningEffort?: string | null;
  completion: Promise<DriverTurnCompletion>;
}

export interface AgentDriver {
  readonly client: ClientKind;
  detectCapabilities(): Promise<ProviderCapability>;
  listModels(): Promise<string[]>;
  startSession(request: DriverSessionRequest): Promise<string>;
  /** Resolves after dispatch. Only completion waits for model output. */
  sendTurn(request: DriverTurnRequest): Promise<DriverTurnHandle>;
  cancelTurn?(sessionId: string): Promise<void>;
  /** Releases an unbound session after a cancelled or skipped spawn. */
  releaseSession?(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

export function selectReasoningEffort(requested: string | null | undefined, supported: string[]): string | undefined {
  if (!requested) return undefined;
  if (supported.includes(requested)) return requested;
  const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const index = levels.indexOf(requested);
  if (index < 0) return undefined;
  return levels.slice(0, index).reverse().find(level => supported.includes(level));
}

export function attachmentPrompt(prompt: string, attachments: DriverTurnAttachment[] = []): string {
  if (!attachments.length) return prompt;
  return `${prompt}\n\nAttachments (workspace paths):\n${attachments.map(item => `- ${JSON.stringify(item.name)}: ${JSON.stringify(item.path)}`).join('\n')}`;
}
