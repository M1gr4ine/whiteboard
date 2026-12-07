import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BoardEngine } from '../src/index.js';

test('numbered swarm members inherit their template, respect real roles, and stop at twelve', t => {
  const engine = new BoardEngine();
  t.after(() => engine.close());
  engine.createRoleProfile({ roleId: 'backend-1', title: 'Real role', responsibilities: 'real', client: 'codex' });
  const { run } = engine.startRun({ title: 'instances', requirement: 'test', presetId: 'swarm-auto' });
  const result = engine.post({ runId: run.runId, text: '@backend-1 @backend-2 work' });
  assert.ok(result.posted);
  const real = engine.store.getMember(run.runId, 'backend-1')!;
  const clone = engine.store.getMember(run.runId, 'backend-2')!;
  const base = engine.store.getMember(run.runId, 'backend')!;
  assert.equal(real.templateRoleId, null);
  assert.equal(clone.templateRoleId, 'backend');
  assert.equal(clone.effectiveClient, base.effectiveClient);
  assert.equal(clone.effectiveModel, base.effectiveModel);
  assert.equal(clone.effectiveSandboxMode, base.effectiveSandboxMode);
  const eleven = [...Array.from({ length: 6 }, (_, i) => `@reviewer-${i + 1}`),
    ...Array.from({ length: 5 }, (_, i) => `@investigator-${i + 1}`)].join(' ');
  assert.ok(engine.post({ runId: run.runId, text: eleven }).posted);
  assert.throws(() => engine.post({ runId: run.runId, text: '@investigator-6' }), { code: 'INVALID_ARGUMENT' });
  assert.equal(engine.store.getMember(run.runId, 'investigator-6'), null);
});

test('reply targets explicit third parties first and locks after the actual target reads', t => {
  const engine = new BoardEngine();
  t.after(() => engine.close());
  const { run } = engine.startRun({ title: 'replies', requirement: 'test', presetId: 'swarm-auto' });
  const source = engine.post({ runId: run.runId, asRoleId: 'backend', text: 'source' });
  assert.ok(source.posted);
  const directed = engine.post({ runId: run.runId, replyTo: source.post.seq, text: '@reviewer please check' });
  assert.ok(directed.posted);
  assert.deepEqual(directed.doorbellTargets, ['reviewer']);
  engine.read({ runId: run.runId, asRoleId: 'reviewer' });
  const locked = engine.edit({ runId: run.runId, seq: directed.post.seq, text: '@reviewer revised' });
  assert.ok(!locked.ok && locked.code === 'ALREADY_PULLED');
  const direct = engine.post({ runId: run.runId, replyTo: source.post.seq, text: 'direct reply' });
  assert.ok(direct.posted);
  assert.deepEqual(direct.doorbellTargets, ['backend']);
  engine.read({ runId: run.runId, asRoleId: 'backend' });
  const directLocked = engine.edit({ runId: run.runId, seq: direct.post.seq, text: 'revised reply' });
  assert.ok(!directLocked.ok && directLocked.code === 'ALREADY_PULLED');
});
