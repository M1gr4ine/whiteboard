#!/usr/bin/env node
import { BoardEngine } from '@whiteboard/engine';
import {
  isExecutedDirectly,
  resolveDbPath,
  resolveLocalOfferedProjects,
  resolveMcpCallerFromEnv,
} from './config.js';
import { createMcpServer } from './mcp.js';

export function startStdioMcpServer(options?: {
  dbPath?: string;
  autoSeedIfEmpty?: boolean;
  transport?: import('@whiteboard/engine').DoorbellTransport;
}): { close: () => void } {
  const dbPath = resolveDbPath(options?.dbPath);

  // Strict Opt-In Isolation (AGENT_SPEC.md §1.1): never auto-seed fake runs in MCP stdio mode
  // unless explicitly opted in via WHITEBOARD_AUTO_SEED=true.
  const autoSeedIfEmpty =
    options?.autoSeedIfEmpty ??
    process.env.WHITEBOARD_AUTO_SEED?.toLowerCase() === 'true';

  const engine = new BoardEngine({
    dbPath,
    offeredProjects: resolveLocalOfferedProjects(),
    transport: options?.transport ?? null,
    autoSeedIfEmpty,
  });

  const defaultCaller = resolveMcpCallerFromEnv(process.env);
  const mcpServer = createMcpServer(engine, {
    defaultCaller,
    onError: (err) => {
      process.stderr.write(`[whiteboard-mcp] error: ${String(err)}\n`);
    },
  });

  const attached = mcpServer.attachStdio(process.stdin, process.stdout);

  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    attached.detach();
    engine.close();
  };

  process.stdin.once('end', close);
  process.once('SIGINT', () => {
    close();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    close();
    process.exit(0);
  });

  return { close };
}

if (isExecutedDirectly(import.meta.url)) {
  startStdioMcpServer();
}
