import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BoardEngine } from '../src/engine.js';

const caller = { participantKey: 'codex:reader', client: 'codex' as const, roleId: 'backend' };
function fixture(enablePointReadFastPath?: boolean) {
  const engine = new BoardEngine({ enablePointReadFastPath, dbPath: ':memory:', now: () => 1_800_000_000_000 });
  const runId = engine.startRun({ presetId: 'swarm-auto', title: 'Paged', requirement: 'Requirement', bindCallerAs: 'backend' }, caller).run.runId;
  const spec = engine.store.getPost(runId, 1)!;
  engine.store.withWriteTransaction(() => {
    for (let seq = 2; seq <= 120; seq++) {
      engine.store.insertPost({ ...spec, seq, rootSeq: seq, globalRevision: engine.store.nextGlobalRevision(),
        authorRole: 'frontend', authorKey: 'fixture', kind: seq === 40 ? 'decision' : seq % 30 === 0 ? 'status' : 'note',
        statusTag: seq % 30 === 0 ? 'done' : null, mentions: ['@backend'], explicitMentions: true,
        body: `post ${seq}`, callId: null,
        decision: seq === 40 ? { decisionId: `decision:${runId}:40`, question: 'Choose', whyAsking: 'Test', options: [{ id: 'yes', label: 'Yes' }] } : null });
    }
    engine.store.updateRun(runId, { nextSeq: 121 });
  });
  return { engine, runId };
}

test('sparse point read matches full history and retains cursor holes', () => {
  const { engine, runId } = fixture();
  try {
    const store = engine.store;
    const original = store.listPointReadCandidates.bind(store);
    const before = store.getMember(runId, 'backend')!;
    const startRevision = store.getLatestChangeRevision();
    const actual = engine.read({ runId, seqs: [91, 117, 117, 999] }, caller);
    const deltas = engine.getChangesSince(startRevision).map(({delta: {revision, globalRevision, ...rest}}) => rest);
    const cursor = store.getMember(runId, 'backend')!;
    store.updateMember(runId, 'backend', { lastPulledSeq: before.lastPulledSeq, pointPulledSeqs: before.pointPulledSeqs, updatedAtMs: before.updatedAtMs });
    store.listPointReadCandidates = (run) => store.listPosts(run.runId);
    const secondRevision = store.getLatestChangeRevision();
    const expected = engine.read({ runId, seqs: [91, 117, 117, 999] }, caller);
    const expectedDeltas = engine.getChangesSince(secondRevision).map(({delta: {revision, globalRevision, ...rest}}) => rest);
    store.listPointReadCandidates = original;
    assert.deepEqual(actual, expected);
    assert.deepEqual(deltas, expectedDeltas);
    assert.deepEqual(cursor.pointPulledSeqs, [91, 117]);
    assert.equal(cursor.lastPulledSeq, before.lastPulledSeq);
  } finally { engine.close(); }
});

test('pages match full detail and preserve older decisions and requirement', () => {
  const { engine, runId } = fixture();
  try {
    const full = engine.getRunDetail(runId)!;
    const page = engine.getRunPage(runId)!;
    assert.deepEqual(page.detail, { ...full, posts: full.posts.slice(-50) });
    assert.deepEqual(page.pinnedPosts.map(p => p.seq), [1, 40]);
    assert.equal(page.beforeSeq, 71);
    assert.equal(page.latestSeq, 120);
    assert.equal(page.revision, engine.getLatestChangeRevision());
    assert.deepEqual(engine.getRunPage(runId, { beforeSeq: page.beforeSeq! })!.detail.posts, full.posts.slice(20, 70));
    assert.ok(engine.getRunPage(runId, { aroundSeq: 40 })!.detail.posts.some(p => p.seq === 40));
    const bootstrap = engine.getPagedBootstrap(runId);
    assert.equal(bootstrap.activeRunPage!.revision, bootstrap.revision);
    assert.deepEqual(bootstrap.activeRunPage!.detail.posts, page.detail.posts);
  } finally { engine.close(); }
});

test('ordinary one-hop reply reads match the full path; page still falls back', () => {
  const { engine, runId } = fixture();
  try {
    engine.store.prepare('UPDATE board_posts SET reply_to_seq=3, mentions_json=?, explicit_mentions=0 WHERE run_id=? AND seq=110').run('[]', runId);
    engine.store.prepare("UPDATE board_posts SET author_role='reviewer' WHERE run_id=? AND seq=3").run(runId);
    engine.store.updateMember(runId, 'reviewer', { lastPulledSeq: 110 });
    let fullCalls = 0;
    const full = engine.store.listPosts.bind(engine.store);
    engine.store.listPosts = id => { fullCalls++; return full(id); };
    const page = engine.getRunPage(runId)!;
    assert.ok(fullCalls > 0);
    assert.deepEqual(page.detail.posts, engine.getRunDetail(runId)!.posts.slice(-50));
    fullCalls = 0;
    const before = engine.store.getMember(runId, 'backend')!;
    const actual = engine.read({ runId, seqs: [110] }, caller);
    assert.equal(fullCalls, 0);
    engine.store.updateMember(runId, 'backend', { lastPulledSeq: before.lastPulledSeq,
      pointPulledSeqs: before.pointPulledSeqs, updatedAtMs: before.updatedAtMs });
    const original = engine.store.listPointReadCandidates.bind(engine.store);
    engine.store.listPointReadCandidates = run => full(run.runId);
    const expected = engine.read({ runId, seqs: [110] }, caller);
    engine.store.listPointReadCandidates = original;
    assert.deepEqual(actual, expected);
    assert.deepEqual(actual.posts[0].pulledByRoleIds, ['reviewer']);
  } finally { engine.close(); }
});


test('TTL and supersede chains fall back without reviving dead ancestors', () => {
  const { engine, runId } = fixture();
  try {
    const store = engine.store;
    store.prepare("UPDATE board_posts SET status='superseded', superseded_by_seq=110 WHERE run_id=? AND seq=109").run(runId);
    store.prepare("UPDATE board_posts SET root_seq=109, supersedes_seq=109, status='retracted' WHERE run_id=? AND seq=110").run(runId);
    let calls = 0;
    const full = store.listPosts.bind(store);
    store.listPosts = id => { calls++; return full(id); };
    const result = engine.read({ runId, seqs: [109, 110] }, caller);
    assert.ok(calls > 0);
    assert.deepEqual(result.posts, []);
    assert.deepEqual(result.tombstones.map(t => t.seq), [109, 110]);
    calls = 0;
    store.prepare("UPDATE board_posts SET expires_at_ms=? WHERE run_id=? AND seq=10").run(1_799_999_999_999, runId);
    const page = engine.getRunPage(runId)!;
    assert.ok(calls > 0);
    assert.equal(page.detail.posts.find(p => p.seq === 110)?.isDeadChain, true);
  } finally { engine.close(); }
});


test('point optimization can be disabled independently', () => {
  const { engine, runId } = fixture(false);
  try {
    let fullCalls = 0;
    const full = engine.store.listPosts.bind(engine.store);
    engine.store.listPosts = id => { fullCalls++; return full(id); };
    const result = engine.read({ runId, seqs: [117] }, caller);
    assert.ok(fullCalls > 0);
    assert.equal(result.posts[0].seq, 117);
    assert.deepEqual(engine.store.getMember(runId, 'backend')!.pointPulledSeqs, [117]);
  } finally { engine.close(); }
});

test('another process updates the WAL and a later page observes its event watermark', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-page-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const engine = new BoardEngine({ dbPath });
  try {
    const runId = engine.startRun({ presetId: 'swarm-auto', title: 'WAL', requirement: 'Requirement' }).run.runId;
    const initial = engine.getRunPage(runId)!;
    const script = `import { BoardEngine } from './src/engine.ts';
      const e = new BoardEngine({dbPath:process.argv[1]});
      const result = e.post({runId:process.argv[2],text:'Cross-process update'});
      if (!result.posted) throw new Error('post failed'); e.close();`;
    const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dbPath, runId], { cwd, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const after = engine.getRunPage(runId)!;
    assert.ok(after.revision > initial.revision);
    assert.equal(after.latestSeq, initial.latestSeq + 1);
    assert.equal(after.detail.posts.at(-1)?.body, 'Cross-process update');
    assert.ok(engine.getChangesSince(initial.revision).some(change => change.revision <= after.revision));
  } finally {
    engine.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
    fs.rmdirSync(dir);
  }
});


test('reply with missing, nested, retracted or superseded parent falls back', () => {
  const { engine, runId } = fixture();
  try {
    const store = engine.store;
    let fullCalls = 0;
    const full = store.listPosts.bind(store);
    store.listPosts = id => { fullCalls++; return full(id); };
    for (const [parent, expected] of [[999, 'missing'], [3, 'nested'], [3, 'retracted'], [3, 'superseded']] as const) {
      store.prepare("UPDATE board_posts SET status='active', reply_to_seq=NULL, superseded_by_seq=NULL WHERE run_id=? AND seq=3").run(runId);
      if (expected === 'nested') store.prepare('UPDATE board_posts SET reply_to_seq=2 WHERE run_id=? AND seq=3').run(runId);
      if (expected === 'retracted') store.prepare("UPDATE board_posts SET status='retracted' WHERE run_id=? AND seq=3").run(runId);
      if (expected === 'superseded') store.prepare("UPDATE board_posts SET status='superseded', superseded_by_seq=4 WHERE run_id=? AND seq=3").run(runId);
      store.prepare('UPDATE board_posts SET reply_to_seq=? WHERE run_id=? AND seq=110').run(parent, runId);
      fullCalls = 0;
      engine.read({ runId, seqs: [110] }, caller);
      assert.ok(fullCalls > 0, expected);
    }
  } finally { engine.close(); }
});

test('environment switch disables point optimization unless explicitly overridden', () => {
  const previous = process.env.WHITEBOARD_POINT_READ;
  process.env.WHITEBOARD_POINT_READ = 'off';
  try {
    for (const enabled of [undefined, true] as const) {
      const { engine, runId } = fixture(enabled);
      try {
        let calls = 0;
        const full = engine.store.listPosts.bind(engine.store);
        engine.store.listPosts = id => { calls++; return full(id); };
        engine.read({ runId, seqs: [117] }, caller);
        assert.equal(calls > 0, enabled !== true);
      } finally { engine.close(); }
    }
  } finally {
    if (previous === undefined) delete process.env.WHITEBOARD_POINT_READ;
    else process.env.WHITEBOARD_POINT_READ = previous;
  }
});

test('due expiry and pending private receipt each force the original path', () => {
  const { engine, runId } = fixture();
  try {
    const store = engine.store;
    let fullCalls = 0;
    const full = store.listPosts.bind(store);
    store.listPosts = id => { fullCalls++; return full(id); };
    store.prepare('UPDATE board_posts SET expires_at_ms=? WHERE run_id=? AND seq=10').run(1_799_999_999_999, runId);
    engine.read({ runId, seqs: [117] }, caller);
    assert.ok(fullCalls > 0);
    assert.equal(store.getPost(runId, 10)?.status, 'expired');
    store.updateMember(runId, 'backend', { pendingPullAckToken: 'private-token', pendingPullAckSeqs: [116] });
    fullCalls = 0;
    const result = engine.read({ runId, seqs: [116] }, caller);
    assert.ok(fullCalls > 0);
    assert.equal(result.pullAckToken, 'private-token');
    assert.equal(JSON.stringify(engine.getRunPage(runId)).includes('private-token'), false);
  } finally { engine.close(); }
});

test('a cross-process edit between snapshot and cursor commit invalidates prepared context', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-read-race-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const engine = new BoardEngine({ dbPath });
  try {
    const runId = engine.startRun({ presetId: 'swarm-auto', title: 'race', requirement: 'Requirement', bindCallerAs: 'backend' }, caller).run.runId;
    const post = engine.post({ runId, text: 'before' });
    assert.ok(post.posted);
    const original = engine.store.withWriteTransaction.bind(engine.store);
    let intervened = false;
    engine.store.withWriteTransaction = fn => {
      if (!intervened) {
        intervened = true;
        const script = `import { BoardEngine } from './src/engine.ts';
          const e = new BoardEngine({dbPath:process.argv[1]});
          const r = e.edit({runId:process.argv[2],seq:2,text:'after'});
          if (!r.ok) throw new Error(JSON.stringify(r)); e.close();`;
        const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dbPath, runId], { cwd, encoding: 'utf8' });
        assert.equal(child.status, 0, child.stderr);
      }
      return original(fn);
    };
    const result = engine.read({ runId, seqs: [2] }, caller);
    assert.equal(intervened, true);
    assert.equal(result.posts[0].body, 'after');
    assert.equal(engine.store.getMember(runId, 'backend')?.lastPulledSeq, 2);
  } finally {
    engine.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
    fs.rmdirSync(dir);
  }
});
