import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { publishInstance } from './instance.js';
import { BoardEngine, type DoorbellTransport } from '@whiteboard/engine';
import type { ClientKind, ProviderCapability } from '@whiteboard/protocol';
import {
  isExecutedDirectly,
  resolveLocalOfferedProjects,
  resolveServerConfig,
  type ServerConfig,
} from './config.js';
import {
  createHostRuntime,
  mergeProviderCapabilities,
  type AgentDriver,
  type HostAgentTransport,
} from './drivers/index.js';
import { createHttpServer, SERVER_VERSION, type WhiteboardHttpServer } from './http.js';
import { applyProviderUsage, collectProviderUsage, type UsageByClient } from './usage/index.js';

export * from './config.js';
export * from './drivers/index.js';
export * from './http.js';
export * from './mcp.js';

export interface StartedWhiteboardServer {
  engine: BoardEngine;
  httpServer: WhiteboardHttpServer;
  hostRuntime: HostAgentTransport | null;
  config: ServerConfig;
  url: string;
  refreshModels: () => Promise<void>;
  refreshUsage: () => Promise<void>;
  close: () => Promise<void>;
}

export interface StartWhiteboardServerOptions extends Partial<ServerConfig> {
  appDataDir?: string;
  transport?: DoorbellTransport | null;
  enableHostDrivers?: boolean;
  drivers?: AgentDriver[];
  discoverModelsOnStart?: boolean;
  collectUsage?: () => Promise<UsageByClient>;
}

export async function startWhiteboardServer(
  overrides: StartWhiteboardServerOptions = {},
): Promise<StartedWhiteboardServer> {
  const config = resolveServerConfig(overrides);

  let hostRuntime: HostAgentTransport | null = null;
  let refreshProvider: (client: ClientKind) => Promise<ProviderCapability | null> = async () => null;
  const useHostDrivers =
    overrides.transport === undefined &&
    process.env.WHITEBOARD_DISABLE_HOST_DRIVERS !== '1' &&
    (overrides.enableHostDrivers ??
      (Boolean(overrides.drivers) || config.dbPath !== ':memory:'));
  const shouldDiscoverOnStart =
    overrides.discoverModelsOnStart ??
    (useHostDrivers && config.dbPath !== ':memory:');

  const delegatingTransport: DoorbellTransport | null =
    overrides.transport !== undefined
      ? overrides.transport
      : useHostDrivers
        ? {
            hasActiveTurn: runId => hostRuntime?.hasActiveTurn(runId) ?? false,
            spawnSession: (payload) => {
              if (!hostRuntime) {
                throw new Error('Host runtime initializing');
              }
              return hostRuntime.spawnSession(payload);
            },
            enqueueDoorbell: (payload) => {
              if (!hostRuntime) {
                throw new Error('Host runtime initializing');
              }
              return hostRuntime.enqueueDoorbell(payload);
            },
            reprobeProvider: (client) => refreshProvider(client),
          }
        : null;

  const engine = new BoardEngine({
    dbPath: config.dbPath,
    transport: delegatingTransport,
    offeredProjects: resolveLocalOfferedProjects(),
    autoSeedIfEmpty: config.autoSeed,
  });

  if (useHostDrivers) {
    hostRuntime = createHostRuntime(engine, {
      drivers: overrides.drivers,
      onError: (err) => {
        process.stderr.write(`[whiteboard-driver] error: ${String(err)}\n`);
      },
    });
  }

  let closed = false;
  let capabilities = engine.listModels().providers;
  let usage: UsageByClient = {};
  let usagePending: Promise<void> | undefined;
  let modelsPending: Promise<void> | undefined;
  const providerProbes = new Map<ClientKind, Promise<ProviderCapability | null>>();
  const readUsage = overrides.collectUsage ?? (useHostDrivers && !overrides.drivers ? collectProviderUsage : undefined);
  const publishProviders = () => {
    if (!closed) engine.updateProviderCapabilities(applyProviderUsage(capabilities, usage));
  };
  refreshProvider = async (client: ClientKind): Promise<ProviderCapability | null> => {
    if (closed || !hostRuntime) return null;
    const inFlight = providerProbes.get(client);
    if (inFlight) return inFlight;
    const task = (async () => {
      if (modelsPending) {
        await modelsPending;
        return capabilities.find(p => p.client === client) ?? null;
      }
      const probed = await hostRuntime.probeProviderCapability(client);
      if (!probed || closed) return probed;
      capabilities = mergeProviderCapabilities([probed], capabilities);
      publishProviders();
      return capabilities.find(p => p.client === client) ?? probed;
    })().finally(() => {
      if (providerProbes.get(client) === task) providerProbes.delete(client);
    });
    providerProbes.set(client, task);
    return task;
  };
  const refreshUsage = async () => {
    if (!readUsage || closed) return;
    return usagePending ??= readUsage().then(result => {
      usage = result;
      publishProviders();
    }).finally(() => { usagePending = undefined; });
  };
  const refreshModels = async () => {
    if (closed) return;
    if (hostRuntime && !modelsPending) {
      modelsPending = hostRuntime.discoverProviderCapabilities().then(result => {
        capabilities = mergeProviderCapabilities(result);
        publishProviders();
        if (!closed) engine.doorbell.recover();
      }).finally(() => { modelsPending = undefined; });
    }
    await Promise.all([modelsPending, refreshUsage()]);
  };
  const reportRefreshFailure = (err: unknown) => process.emitWarning(String(err), 'WhiteboardRefresh');
  const usageTimer = readUsage && setInterval(() => {
    void refreshUsage().catch(reportRefreshFailure);
  }, 180_000).unref();

  const bridgeToken = randomBytes(32).toString('hex');
  const httpServer = createHttpServer(engine, {
    bridgeToken, mirror: hostRuntime?.mirror, liveActivity: hostRuntime?.liveActivity,
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    webDistDir: config.webDistDir,
    sseKeepaliveMs: config.sseKeepaliveMs,
    walPollIntervalMs: config.walPollIntervalMs,
    onRefreshModels: refreshModels,
    onRefreshUsage: refreshUsage,
    onStopRun: hostRuntime ? (runId) => hostRuntime!.stopRun(runId) : undefined,
    onRecoverRun: hostRuntime?.recoverRun.bind(hostRuntime),
    removeRunMirror: hostRuntime?.mirror.removeRun.bind(hostRuntime.mirror),
    onError: (err) => {
      process.stderr.write(`[whiteboard-server] error: ${String(err)}\n`);
    },
  });

  const bound = await httpServer.listen();
  let unpublish: (() => void) | undefined;

  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    try { unpublish?.(); }
    catch (error) { process.emitWarning('Could not unregister Whiteboard instance: ' + (error as Error).name); }
    clearInterval(usageTimer);
    engine.doorbell.close();
    if (hostRuntime) {
      await hostRuntime.close();
    }
    await Promise.allSettled([modelsPending, usagePending, ...providerProbes.values()]);
    await httpServer.close();
    engine.close();
  };

  try {
    if (config.dbPath !== ':memory:') unpublish = publishInstance({ host: bound.host, port: bound.port, dbPath: config.dbPath, webDistDir: config.webDistDir,
      bridgeToken, version: SERVER_VERSION, startedAtMs: httpServer.startedAtMs }, overrides.appDataDir);
    if (hostRuntime) hostRuntime.rehydrateIdleSessions();
    else engine.restoreHostedSessions([]);
    if (shouldDiscoverOnStart) void refreshModels().catch(reportRefreshFailure);
    else {
      if (hostRuntime) engine.doorbell.recover();
      void refreshUsage().catch(reportRefreshFailure);
    }
  } catch (error) {
    await close();
    throw error;
  }

  return {
    engine,
    httpServer,
    hostRuntime,
    config: { ...config, port: bound.port },
    url: bound.url,
    refreshModels,
    refreshUsage,
    close,
  };
}

if (isExecutedDirectly(import.meta.url)) {
  startWhiteboardServer()
    .then((started) => {
      const hasStaticUi = fs.existsSync(
        path.join(started.config.webDistDir, 'index.html'),
      );
      const runs = started.engine.listRuns({ limit: 100 });
      process.stdout.write(
        [
          `[whiteboard] HTTP + SSE server listening on ${started.url}`,
          `[whiteboard] SQLite WAL: ${started.config.dbPath} (runs: ${runs.total}, rev: ${started.engine.getLatestChangeRevision()})`,
          `[whiteboard] Static Web UI: ${hasStaticUi ? started.config.webDistDir : 'not built (API-only / use Vite dev server)'}`,
        ].join('\n') + '\n',
      );

      const shutdown = (signal: string) => {
        process.stderr.write(`[whiteboard] Received ${signal}, shutting down...\n`);
        void started.close().finally(() => {
          process.exit(0);
        });
      };

      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      process.stderr.write(`[whiteboard] Failed to start server: ${String(err)}\n`);
      process.exit(1);
    });
}
