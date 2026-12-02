import type { ClientKind, ProviderCapability, SandboxMode } from '@whiteboard/protocol';

export interface DriverSessionRequest {
  workspaceCwd: string;
  model: string | null;
  sandboxMode: SandboxMode;
}

export interface DriverTurnRequest extends DriverSessionRequest {
  sessionId: string;
  prompt: string;
}

export interface DriverTurnCompletion {
  turnId: string;
  text: string;
  tokensTotal?: number;
}

export interface DriverTurnHandle {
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
  close(): Promise<void>;
}
