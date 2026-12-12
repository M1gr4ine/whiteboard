import { BoardEngineError, type BoardEngine } from '@whiteboard/engine';
import type { RunPage, RunPageOptions } from '@whiteboard/protocol';

export function historyWindow(engine: BoardEngine, runId: string, options: RunPageOptions & { all?: boolean }): RunPage {
  for (const n of [options.beforeSeq, options.aroundSeq, options.limit]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0)) throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid history cursor');
  }
  const page = options.all === true ? engine.store.withReadTransaction(() => {
    const detail = engine.getRunDetail(runId);
    return detail && { detail, pinnedPosts: [], beforeSeq: null, latestSeq: detail.posts.at(-1)?.seq ?? 0,
      revision: engine.getLatestChangeRevision() };
  }) : engine.getRunPage(runId, options);
  if (!page) throw new BoardEngineError('RUN_NOT_FOUND', 'Run not found');
  return page;
}
