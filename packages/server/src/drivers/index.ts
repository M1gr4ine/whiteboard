import type { BoardEngine } from '@whiteboard/engine';
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  type ClientModelInfo,
  type ProviderCapability,
} from '@whiteboard/protocol';
import AcpDriver from './acp-driver.js';
import { ClaudeStreamDriver } from './claude-stream-driver.js';
import { CodexAppServerDriver } from './codex-app-server.js';
import { HostAgentTransport, type HostTransportOptions } from './host-transport.js';

export * from './types.js';
export * from './mirror.js';
export * from './receipt.js';
export * from './live-activity.js';
export * from './host-transport.js';
export { AcpDriver, ClaudeStreamDriver, CodexAppServerDriver };

export function mergeProviderCapabilities(
  discovered: ProviderCapability[],
  base: ProviderCapability[] = DEFAULT_PROVIDER_CAPABILITIES,
): ProviderCapability[] {
  const byClient = new Map(discovered.map((item) => [item.client, item]));
  const seen = new Set<string>();

  const merged = base.map((fallback): ProviderCapability => {
    seen.add(fallback.client);
    const live = byClient.get(fallback.client);
    if (!live) return fallback;

    const baseModelMap = new Map(fallback.models.map((m) => [m.id, m]));
    const defaultModel = live.defaultModel || fallback.defaultModel;
    const models: ClientModelInfo[] =
      live.models.length > 0
        ? live.models.map((m) => {
            const prior = baseModelMap.get(m.id);
            return {
              ...prior,
              ...m,
              isDefault: m.id === defaultModel,
              ...(prior?.quota && !m.quota ? { quota: prior.quota } : {}),
            };
          })
        : fallback.models;

    return {
      ...fallback,
      atStart: live.atStart,
      perMessage: live.perMessage,
      defaultModel,
      requiresHoldConfirmForCustomModel:
        live.requiresHoldConfirmForCustomModel ?? false,
      available: live.available,
      availabilityReason: live.availabilityReason,
      ...(live.honestDefaultNotice
        ? { honestDefaultNotice: live.honestDefaultNotice }
        : {}),
      models,
    };
  });

  for (const extra of discovered) {
    if (!seen.has(extra.client)) {
      merged.push(extra);
    }
  }

  return merged;
}

export function createHostRuntime(engine: BoardEngine, options: Partial<HostTransportOptions> = {}) {
  return new HostAgentTransport(engine, {
    onError: options.onError,
    drivers: options.drivers ?? [
      new CodexAppServerDriver(), new AcpDriver('antigravity'), new AcpDriver('deepseek'), new ClaudeStreamDriver(),
    ],
  });
}
