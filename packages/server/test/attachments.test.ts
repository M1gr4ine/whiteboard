import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BoardEngine } from '@whiteboard/engine';
import { claimInboxAttachments, cleanInbox, cleanOrphanScopes, createAttachmentScope, readUploadedAttachment,
  listWorkspaceFiles, removeAttachmentScope, resolveDriverAttachments, storeUpload } from '../src/attachments.js';
import { createHttpServer } from '../src/http.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const runId = 'run_111111111111';

test('uploads and workspace images share the four inline slots and respect scope and content checks', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-attachments-'));
  try {
    const inbox = await storeUpload(cwd, '_inbox', 'image', 'image.png', 'image/png', image);
    await createAttachmentScope(cwd, runId);
    const [claimed] = await claimInboxAttachments(cwd, runId, [inbox]);
    await writeFile(path.join(cwd, 'local.png'), image);
    const local = { id: 'local', kind: 'image' as const, label: 'local.png', relPath: 'local.png' };
    const delivered = await resolveDriverAttachments(cwd, runId, [claimed, local, claimed, local, claimed, local]);
    assert.deepEqual(delivered.map(item => item.kind), ['image', 'image', 'image', 'image', 'file', 'file']);
    assert.equal(delivered[1].data, image.toString('base64'));
    assert.equal(delivered[4].data, undefined);
    assert.equal(delivered[5].data, undefined);
    assert.equal(delivered[0].data, image.toString('base64'));
    await assert.rejects(resolveDriverAttachments(cwd, 'run_222222222222', [claimed]), /different run/);
    await assert.rejects(storeUpload(cwd, runId, 'image', 'bad.png', 'image/png', Buffer.from('not an image')), /MIME/);
    await writeFile(path.join(cwd, ...claimed.relPath!.split('/')), 'replaced');
    await assert.rejects(readUploadedAttachment(cwd, runId, claimed.id), /does not match/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('workspace references reject traversal, git paths, forged run paths and symlinks', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-refs-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-outside-'));
  try {
    await writeFile(path.join(cwd, 'ok.txt'), 'ok');
    const reference = { id: 'file-1', kind: 'file' as const, label: 'x', relPath: 'ok.txt' };
    assert.equal((await resolveDriverAttachments(cwd, runId, [reference]))[0].path, path.join(cwd, 'ok.txt'));
    await mkdir(path.join(cwd, 'nested', '.whiteboard'), { recursive: true });
    await writeFile(path.join(cwd, 'nested', '.whiteboard', 'secret.txt'), 'secret');
    for (const relPath of ['../outside', '..\\outside', 'C:/secret', '.git/config', '.GIT/config',
      'nested/.whiteboard/secret.txt', 'nested/.WHITEBOARD/secret.txt', '.whiteboard/attachments/run_222222222222/att_aaaaaaaaaaaa']) {
      await assert.rejects(resolveDriverAttachments(cwd, runId, [{ ...reference, relPath }]));
    }
    await assert.rejects(resolveDriverAttachments(cwd, runId, [{ ...reference, relPath: 'ok.txt:stream' }]), /Invalid attachment path/);
    await writeFile(path.join(outside, 'secret'), 'secret');
    try { await symlink(outside, path.join(cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlink creation requires privilege'); throw error; }
    await assert.rejects(resolveDriverAttachments(cwd, runId, [{ ...reference, relPath: 'link/secret' }]), /Symbolic/);
  } finally { await rm(cwd, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('workspace listing honors git ignores, internal directories, symlinks and the workspace cache', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-list-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    await writeFile(path.join(cwd, '.gitignore'), 'ignored.txt\n');
    await writeFile(path.join(cwd, 'tracked.txt'), 'tracked');
    execFileSync('git', ['add', 'tracked.txt'], { cwd });
    await writeFile(path.join(cwd, 'ignored.txt'), 'ignored');
    await writeFile(path.join(cwd, 'untracked.txt'), 'untracked');
    await mkdir(path.join(cwd, '.codex'));
    await writeFile(path.join(cwd, '.codex', 'secret.txt'), 'secret');
    await mkdir(path.join(cwd, '.whiteboard'));
    await writeFile(path.join(cwd, '.whiteboard', 'secret.txt'), 'secret');
    try { await symlink(path.join(cwd, 'tracked.txt'), path.join(cwd, 'linked.txt')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; t.diagnostic('symlink creation requires privilege'); }
    const files = await listWorkspaceFiles(cwd, '.txt', 100);
    assert.deepEqual(files.map(file => file.path).sort(), ['tracked.txt', 'untracked.txt']);
    await writeFile(path.join(cwd, 'later.txt'), 'later');
    assert.deepEqual(await listWorkspaceFiles(cwd, 'later', 100), []);
    let now = Date.now() + 5001;
    t.mock.method(Date, 'now', () => now);
    assert.deepEqual(await listWorkspaceFiles(cwd, 'later', 100), [{ path: 'later.txt', name: 'later.txt' }]);
    await writeFile(path.join(cwd, '.git/index'), 'invalid index');
    now += 5001;
    await assert.rejects(listWorkspaceFiles(cwd, 'ignored.txt', 100), /index/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('non-git workspace uses bounded listing and missing files can be reported per item', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-list-fallback-'));
  try {
    await mkdir(path.join(cwd, 'src'));
    await mkdir(path.join(cwd, '.whiteboard'));
    await writeFile(path.join(cwd, 'src', 'ok.txt'), 'ok');
    await writeFile(path.join(cwd, '.whiteboard', 'secret.txt'), 'secret');
    assert.deepEqual(await listWorkspaceFiles(cwd, '.txt', 100), [{ path: 'src/ok.txt', name: 'ok.txt' }]);
    const missing = { id: 'missing', kind: 'image' as const, label: 'missing', relPath: 'missing.png' };
    const present = { id: 'present', kind: 'file' as const, label: 'present', relPath: 'src/ok.txt' };
    await assert.rejects(resolveDriverAttachments(cwd, runId, [missing]), { code: 'ENOENT' });
    const unavailable: string[] = [];
    const delivered = await resolveDriverAttachments(cwd, runId, [missing, present], item => unavailable.push(item.id));
    assert.deepEqual(unavailable, ['missing']);
    assert.equal(delivered[0].name, 'ok.txt');
    await assert.rejects(resolveDriverAttachments(cwd, runId, [{ ...missing, relPath: '../missing' }], () => {}), /Invalid attachment path/);
    await assert.rejects(resolveDriverAttachments(path.join(cwd, 'missing-root'), runId, [missing], () => {}), { code: 'ENOENT' });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('stale inbox and orphan run folders are removed without touching live run files', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-clean-'));
  try {
    const item = await storeUpload(cwd, '_inbox', 'file', 'test.txt', 'text/plain', Buffer.from('x'));
    await createAttachmentScope(cwd, runId);
    await createAttachmentScope(cwd, 'run_222222222222');
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(path.join(cwd, ...item.relPath!.split('/')), old, old);
    await utimes(path.join(cwd, ...item.relPath!.split('/')) + '.json', old, old);
    await utimes(path.join(cwd, '.whiteboard', 'attachments', runId), old, old);
    await utimes(path.join(cwd, '.whiteboard', 'attachments', 'run_222222222222'), old, old);
    await cleanInbox(cwd);
    await cleanOrphanScopes(cwd, id => id === runId);
    await assert.rejects(readFile(path.join(cwd, ...item.relPath!.split('/'))), { code: 'ENOENT' });
    await assert.rejects(lstat(path.join(cwd, '.whiteboard', 'attachments', 'run_222222222222')), { code: 'ENOENT' });
    await writeFile(path.join(cwd, '.whiteboard', 'attachments', runId, 'keep'), 'ok');
    await removeAttachmentScope(cwd, runId);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('HTTP inbox preview, run claim, idempotent replay and run-scoped download', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-http-files-'));
  const engine = new BoardEngine({ transport: null });
  installLegacyPresets(engine);
  const server = createHttpServer(engine, { port: 0 });
  try {
    const { workspace } = engine.createWorkspace({ workspaceCwd: cwd, name: 'files' });
    const { url } = await server.listen();
    const inboxUrl = `${url}/api/workspaces/${workspace.projectId}/attachments`;
    assert.equal((await fetch(inboxUrl, { method: 'POST', headers: { 'Content-Type': 'image/png',
      'X-Attachment-Filename': '%', 'X-Attachment-Kind': 'image' }, body: image })).status, 400);
    const upload = await fetch(inboxUrl, { method: 'POST', headers: { 'Content-Type': 'image/png',
      'X-Attachment-Filename': 'pic.png', 'X-Attachment-Kind': 'image' }, body: image });
    assert.equal(upload.status, 201);
    const { attachment } = await upload.json() as { attachment: { id: string; url: string } };
    assert.equal((await fetch(url + attachment.url)).status, 200);
    const body = { title: 'files', requirement: 'read the picture', project: workspace.projectId,
      presetId: 'quick-fix', callId: 'attachment-test', attachments: [attachment] };
    const start = () => fetch(`${url}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const first = await start();
    assert.equal(first.status, 201);
    const created = await first.json() as { run: { runId: string }; specPost: { attachments: Array<{ url: string }> } };
    const post = engine.store.listPosts(created.run.runId)[0];
    const download = await fetch(url + post.attachments[0].url);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), image);
    assert.equal((await fetch(url + attachment.url)).status, 404);
    const replay = await start();
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { idempotentReplay: boolean }).idempotentReplay, true);
    assert.equal((await fetch(`${url}/api/runs/${created.run.runId}/attachments/att_ffffffffffff`)).status, 404);
    await writeFile(path.join(cwd, 'referenced.txt'), 'temporary');
    const postBody = { text: 'see file', kind: 'note', callId: 'referenced-file-post',
      attachments: [{ id: 'reference', kind: 'file', label: 'referenced.txt', relPath: 'referenced.txt' }] };
    const postFile = () => fetch(`${url}/api/runs/${created.run.runId}/posts`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(postBody) });
    const firstPost = await postFile();
    assert.equal(firstPost.status, 201);
    const firstResult = await firstPost.json() as { post: { seq: number } };
    await rm(path.join(cwd, 'referenced.txt'));
    const replayPost = await postFile();
    assert.equal(replayPost.status, 200);
    assert.equal((await replayPost.json() as { post: { seq: number } }).post.seq, firstResult.post.seq);
  } finally { await server.close(); engine.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('run creation retains committed attachments on dispatch failure, rolls back failures and deduplicates concurrent calls', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-claim-failure-'));
  const engine = new BoardEngine({ transport: null });
  installLegacyPresets(engine);
  const server = createHttpServer(engine, { port: 0 });
  try {
    const { workspace } = engine.createWorkspace({ workspaceCwd: cwd, name: 'claims' });
    const { url } = await server.listen();
    const post = (body: object) => fetch(`${url}/api/runs`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const request = (attachment: object) => ({ title: 'files', requirement: 'read', project: workspace.projectId,
      presetId: 'quick-fix', attachments: [attachment] });

    const rollback = await storeUpload(cwd, '_inbox', 'file', 'rollback.txt', '', Buffer.from('rollback'));
    assert.equal((await post({ ...request(rollback), presetId: 'missing' })).status, 400);
    assert.deepEqual((await readdir(path.join(cwd, '.whiteboard', 'attachments'))).sort(), ['_inbox']);
    assert.equal((await readUploadedAttachment(cwd, '_inbox', rollback.id)).data.toString(), 'rollback');

    const committed = await storeUpload(cwd, '_inbox', 'file', 'committed.txt', '', Buffer.from('committed'));
    const dispatch = engine.doorbell.dispatchOutboxRecord;
    engine.doorbell.dispatchOutboxRecord = () => { throw new Error('injected dispatch failure'); };
    assert.equal((await post(request(committed))).status, 500);
    engine.doorbell.dispatchOutboxRecord = dispatch;
    const [run] = engine.store.listRuns();
    const [attached] = engine.store.listPosts(run.runId)[0].attachments;
    assert.equal((await readUploadedAttachment(cwd, run.runId, attached.id)).data.toString(), 'committed');

    const concurrent = await storeUpload(cwd, '_inbox', 'file', 'concurrent.txt', '', Buffer.from('concurrent'));
    const body = { ...request(concurrent), callId: 'concurrent-attachment-test' };
    const results = await Promise.all([post(body), post(body)]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 201]);
    const responses = await Promise.all(results.map(result => result.json() as Promise<{ run: { runId: string } }>));
    assert.equal(responses[0].run.runId, responses[1].run.runId);
    assert.equal(engine.store.listRuns().length, 2);
    const scopes = (await readdir(path.join(cwd, '.whiteboard', 'attachments'))).filter(name => name.startsWith('run_'));
    assert.equal(scopes.length, 2);
    assert.equal((await readUploadedAttachment(cwd, responses[0].run.runId, concurrent.id)).data.toString(), 'concurrent');
  } finally { await server.close(); engine.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('HTTP attachment endpoint serves committed workspace images by postSeq but blocks non-image workspace files', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-ws-img-'));
  const engine = new BoardEngine({ transport: null });
  installLegacyPresets(engine);
  const server = createHttpServer(engine, { port: 0 });
  try {
    const { workspace } = engine.createWorkspace({ workspaceCwd: cwd, name: 'ws-img' });
    const { url } = await server.listen();
    await mkdir(path.join(cwd, 'docs'), { recursive: true });
    await writeFile(path.join(cwd, 'docs', 'mock.png'), image);
    await writeFile(path.join(cwd, 'docs', 'secret.txt'), 'plain text');

    const started = await fetch(`${url}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'ws-img', requirement: 'check', project: workspace.projectId, presetId: 'quick-fix' }),
    });
    assert.equal(started.status, 201);
    const { run } = await started.json() as { run: { runId: string } };

    const postRes = await fetch(`${url}/api/runs/${run.runId}/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'workspace refs',
        kind: 'note',
        callId: 'ws-img-post',
        attachments: [
          { id: 'att_aaaaaaaaaaaa', kind: 'image', label: 'mock.png', path: 'docs/mock.png', relPath: 'docs/mock.png', mimeType: 'image/png' },
          { id: 'att_bbbbbbbbbbbb', kind: 'file', label: 'secret.txt', path: 'docs/secret.txt', relPath: 'docs/secret.txt' },
        ],
      }),
    });
    assert.equal(postRes.status, 201);
    const { post } = await postRes.json() as { post: { seq: number } };

    const imgRes = await fetch(`${url}/api/runs/${run.runId}/attachments/att_aaaaaaaaaaaa?postSeq=${post.seq}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), image);

    // Without postSeq or for non-image workspace files, endpoint must not serve workspace files
    assert.equal((await fetch(`${url}/api/runs/${run.runId}/attachments/att_aaaaaaaaaaaa`)).status, 404);
    assert.equal((await fetch(`${url}/api/runs/${run.runId}/attachments/att_bbbbbbbbbbbb?postSeq=${post.seq}`)).status, 404);
  } finally { await server.close(); engine.close(); await rm(cwd, { recursive: true, force: true }); }
});
