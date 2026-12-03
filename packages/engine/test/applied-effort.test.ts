import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BoardEngine } from '../src/index.js';

test('applied effort distinguishes unknown, omitted, and actual values across legacy migration', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whiteboard-effort-'));
  const dbPath = path.join(dir, 'board.sqlite');
  let engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
  try {
    const caller = { participantKey: 'codex:effort-test', client: 'codex' as const };
    const { run } = engine.startRun({ title: 'effort', requirement: 'test', presetId: 'parallel-feature', bindCallerAs: 'architect' }, caller);
    const member = () => engine.getRunDetail(run.runId)!.members.find(item => item.roleId === 'architect')!;
    const observe = (appliedReasoningEffort?: string | null) => engine.observeSession({
      ...caller, state: 'working', openRequestCount: 1, activeSubagentCount: 0, appliedReasoningEffort,
    });
    assert.equal(Object.hasOwn(member(), 'appliedReasoningEffort'), false);
    observe();
    assert.equal(Object.hasOwn(member(), 'appliedReasoningEffort'), false);
    observe(null);
    assert.equal(member().appliedReasoningEffort, null);
    assert.equal(engine.store.db.prepare('SELECT applied_reasoning_effort FROM board_run_members WHERE run_id = ? AND role_id = ?').get(run.runId, 'architect')?.applied_reasoning_effort, '');
    observe('high');
    assert.equal(member().appliedReasoningEffort, 'high');
    observe();
    assert.equal(member().appliedReasoningEffort, 'high');

    engine.close();
    engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
    assert.equal(member().appliedReasoningEffort, 'high');
    const untouched = engine.getRunDetail(run.runId)!.members.find(item => item.roleId !== 'architect')!;
    assert.equal(Object.hasOwn(untouched, 'appliedReasoningEffort'), false);
    observe(null);
    assert.equal(member().appliedReasoningEffort, null);
    engine.close();
    engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
    assert.equal(member().appliedReasoningEffort, null);
    engine.store.db.exec('ALTER TABLE board_run_members DROP COLUMN applied_reasoning_effort');
    engine.close();
    engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
    assert.equal(Object.hasOwn(member(), 'appliedReasoningEffort'), false);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
