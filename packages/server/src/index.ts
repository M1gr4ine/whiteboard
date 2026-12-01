import fs from 'node:fs';
import path from 'node:path';
import { BoardEngine } from '@whiteboard/engine';
import {
  isExecutedDirectly,
  resolveServerConfig,
  type ServerConfig,
} from './config.js';
import { createHttpServer, type WhiteboardHttpServer } from './http.js';

export * from './config.js';
export * from './http.js';
export * from './mcp.js';

export interface StartedWhiteboardServer {
  engine: BoardEngine;
  httpServer: WhiteboardHttpServer;
  config: ServerConfig;
  url: string;
  close: () => Promise<void>;
}

export async function startWhiteboardServer(
  overrides: Partial<ServerConfig> & { transport?: import('@whiteboard/engine').DoorbellTransport } = {},
): Promise<StartedWhiteboardServer> {
  const config = resolveServerConfig(overrides);

  const engine = new BoardEngine({
    dbPath: config.dbPath,
    transport: overrides.transport ?? null,
    autoSeedIfEmpty: config.autoSeed,
  });

  const httpServer = createHttpServer(engine, {
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    webDistDir: config.webDistDir,
    sseKeepaliveMs: config.sseKeepaliveMs,
    walPollIntervalMs: config.walPollIntervalMs,
    onError: (err) => {
      process.stderr.write(`[whiteboard-server] error: ${String(err)}\n`);
    },
  });

  const bound = await httpServer.listen();

  let closed = false;
  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    await httpServer.close();
    engine.close();
  };

  return {
    engine,
    httpServer,
    config: { ...config, port: bound.port },
    url: bound.url,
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
