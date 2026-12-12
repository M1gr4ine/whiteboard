import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BoardEngine } from '@whiteboard/engine';
import type { BoardDeltaEvent, LiveActivitySseEvent } from '@whiteboard/protocol';
import type { LiveActivityHub } from './drivers/live-activity.js';

export interface EventStreamOptions {
  liveActivity?: LiveActivityHub;
  sseKeepaliveMs?: number;
  walPollIntervalMs?: number;
  ssePageSize?: number;
  onError?: (err: unknown) => void;
}

interface SseClientEntry {
  res: ServerResponse;
  clientRevision: number;
  syncTarget: number | null;
  waitingForDrain: boolean;
  pendingActivity: Map<string, string>;
}

function syncedFrame(revision: number): string {
  return `event: synced\ndata: ${JSON.stringify({ revision })}\n\n`;
}

export function createEventStream(engine: BoardEngine, options: EventStreamOptions) {
  const sseKeepaliveMs = options.sseKeepaliveMs ?? 15_000;
  const walPollIntervalMs = options.walPollIntervalMs ?? 500;
  const ssePageSize = Math.max(
    1,
    Math.min(500, Math.floor(options.ssePageSize ?? 200)),
  );
  const sseClients = new Set<SseClientEntry>();
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  let walPollTimer: ReturnType<typeof setInterval> | undefined;
  let flushing = false;
  let flushQueued = false;

  function stopSseTimers() {
    clearInterval(keepaliveTimer);
    clearInterval(walPollTimer);
    keepaliveTimer = undefined;
    walPollTimer = undefined;
  }

  function removeSseClient(entry: SseClientEntry) {
    if (sseClients.delete(entry) && sseClients.size === 0) stopSseTimers();
  }

  function write(entry: SseClientEntry, frame: string): boolean {
    if (entry.res.writableEnded || entry.res.destroyed) {
      removeSseClient(entry);
      return false;
    }
    if (entry.waitingForDrain) return false;
    try {
      if (entry.res.write(frame)) return true;
      // Node accepted the frame. Resume from the next revision after drain.
      entry.waitingForDrain = true;
      entry.res.once('drain', () => {
        entry.waitingForDrain = false;
        if (sseClients.has(entry)) flushAllClients();
      });
    } catch {
      removeSseClient(entry);
    }
    return false;
  }

  // Activity has no WAL history. Coalesce by member, including clear events that
  // cannot be reconstructed from a later snapshot of active turns.
  function activityKey(event: LiveActivitySseEvent) {
    const { runId, roleId } = event.type === 'upsert' ? event.activity : event;
    return `${runId}\0${roleId}`;
  }

  type SsePage = { revision: number; frame: string }[];
  function flushClient(entry: SseClientEntry, latest = engine.getLatestChangeRevision(), pages = new Map<number, SsePage>()) {
    if (entry.waitingForDrain) return;
    while (
      sseClients.has(entry) &&
      !entry.res.writableEnded &&
      !entry.res.destroyed
    ) {
      const horizon = entry.syncTarget ?? latest;
      if (entry.clientRevision < horizon) {
        let page = pages.get(entry.clientRevision);
        if (!page) {
          page = engine.getChangesSince(entry.clientRevision, ssePageSize).map(({ revision, delta }) => ({
            revision,
            frame: `id: ${revision}\ndata: ${JSON.stringify({ ...delta, revision })}\n\n`,
          }));
          pages.set(entry.clientRevision, page);
        }
        for (const change of page) {
          if (change.revision > horizon) break;
          entry.clientRevision = change.revision;
          if (!write(entry, change.frame)) return;
        }
        if (page.length === ssePageSize && page[page.length - 1].revision < horizon) continue;
      }
      if (entry.syncTarget === null) {
        for (const [key, frame] of entry.pendingActivity) {
          entry.pendingActivity.delete(key);
          if (!write(entry, frame)) return;
        }
        return;
      }
      // Deleting a run may remove the target row. Exhausting that revision range
      // still ends replay, before any newer live event is sent.
      entry.clientRevision = horizon;
      entry.syncTarget = null;
      for (const activity of options.liveActivity?.listSnapshot() ?? []) {
        const event = { type: 'upsert', activity } as const;
        entry.pendingActivity.set(activityKey(event), liveActivityFrame(event));
      }
      if (!write(entry, syncedFrame(horizon))) return;
    }
  }

  // Read local notifications and cross-process WAL commits in the same revision order.
  // Clients with the same cursor can share a page, never the cursor itself.
  function flushAllClients() {
    if (!sseClients.size) return;
    if (flushing) {
      flushQueued = true;
      return;
    }
    flushing = true;
    try {
      do {
        flushQueued = false;
        const latest = engine.getLatestChangeRevision();
        const pages = new Map<number, SsePage>();
        for (const entry of sseClients) {
          if (entry.syncTarget !== null || entry.clientRevision < latest || entry.pendingActivity.size) {
            flushClient(entry, latest, pages);
          }
        }
      } while (flushQueued && sseClients.size > 0);
    } catch (err) {
      options.onError?.(err);
    } finally {
      flushing = false;
    }
  }

  const unsubscribeEngine = engine.subscribe(flushAllClients);

  const liveActivityFrame = (event: LiveActivitySseEvent): string =>
    `event: live_activity\ndata: ${JSON.stringify(event)}\n\n`;

  const unsubscribeLiveActivity = options.liveActivity?.subscribe(event => {
    if (!sseClients.size) return;
    const frame = liveActivityFrame(event);
    for (const entry of sseClients) {
      if (entry.waitingForDrain || entry.syncTarget !== null) entry.pendingActivity.set(activityKey(event), frame);
      else write(entry, frame);
    }
  });

  function keepalive() {
    for (const entry of sseClients) write(entry, ': keepalive\n\n');
  }

  function connect(req: IncomingMessage, res: ServerResponse, url: URL) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(': connected\n\n');

    const lastId = req.headers['last-event-id'];
    const rawSince = typeof lastId === 'string'
      ? lastId : url.searchParams.get('since') ?? url.searchParams.get('lastEventId');

    const latest = engine.getLatestChangeRevision();
    const parsedSince = rawSince !== null && /^\d+$/.test(rawSince)
      ? Number(rawSince) : NaN;
    const hasExplicitSince = Number.isSafeInteger(parsedSince) && parsedSince <= latest;
    const entry: SseClientEntry = {
      res,
      clientRevision: hasExplicitSince ? parsedSince : latest,
      syncTarget: latest,
      waitingForDrain: false,
      pendingActivity: new Map(),
    };
    sseClients.add(entry);
    if (sseClients.size === 1) {
      keepaliveTimer = setInterval(keepalive, sseKeepaliveMs).unref();
      walPollTimer = setInterval(flushAllClients, walPollIntervalMs).unref();
    }

    if (!hasExplicitSince && rawSince !== null) {
      const reset: BoardDeltaEvent = {
        type: 'SnapshotReset', reason: 'reconnect', revision: latest,
        globalRevision: engine.getGlobalRevision(), timestampMs: engine.getNowMs(),
      };
      res.write(`id: ${latest}\ndata: ${JSON.stringify(reset)}\n\n`);
    }
    const cleanup = () => removeSseClient(entry);
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
    flushClient(entry);
  }

  function close() {
    stopSseTimers();
    unsubscribeEngine();
    unsubscribeLiveActivity?.();
    for (const { res } of sseClients) res.end();
    sseClients.clear();
  }

  return { connect, close };
}
