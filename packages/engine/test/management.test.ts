import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { BoardEngine } from '../src/engine.js';
import { InMemoryDoorbellTransport } from '../src/doorbell.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

it('user retry replaces a legacy empty-output host session without waking its unverified participant', () => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ transport });
  installLegacyPresets(engine);
  try {
    const { run } = engine.startRun({ title: 'Legacy host', requirement: 'Resume', presetId: 'quick-fix' });
    const old = engine.store.getMember(run.runId, 'backend')!;
    engine.observeSession({ participantKey: old.participantKey!, client: 'codex', state: 'unverified',
      currentActivity: 'Error: Agent returned an empty board post', openRequestCount: 0, activeSubagentCount: 0 });
    const { member } = engine.retryRunMember(run.runId, 'backend');
    assert.notEqual(member.participantKey, old.participantKey);
    assert.equal(transport.spawns.length, 2);
    assert.equal(transport.spawns[1].throughSeq, 1);
  } finally { engine.close(); }
});

it('persists workspaces and deletes runs, receipts and related data without reseeding', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whiteboard-management-'));
  const dbPath = path.join(dir, 'board.sqlite');
  let engine = new BoardEngine({dbPath, offeredProjects: []});
  installLegacyPresets(engine);
  try {
    const created = engine.createWorkspace({name:'Project',workspaceCwd:'E:\\project'});
    const id = created.workspace.projectId;
    const run = engine.startRun({title:'Task',requirement:'Do it',project:id,presetId:'quick-fix',callId:'start-managed'}).run;
    engine.updateWorkspace(id,{pinned:true,archived:true});
    engine.startRun({title:'Another',requirement:'Do it',project:id,presetId:'quick-fix'});
    assert.equal(engine.listWorkflows().offeredProjects.find(p=>p.projectId===id)?.archived,false);
    const revision = engine.getLatestChangeRevision();
    const deleted = engine.deleteWorkspace(id);
    assert.equal(deleted.deletedRunIds.length,2);
    assert.equal(engine.store.getRun(run.runId),null);
    assert.equal(engine.store.db.prepare('SELECT count(*) AS n FROM board_call_idempotency WHERE run_id=?').get(run.runId)?.n,0);
    const events = engine.getChangesSince(revision).map(change=>change.delta);
    assert.equal(events.filter(event=>event.type==='RunDeleted').length,2);
    assert.equal(events.at(-1)?.type,'WorkspacesUpdated');
    engine.close();
    engine = new BoardEngine({dbPath,offeredProjects:[created.workspace]});
    assert.equal(engine.listWorkflows().offeredProjects.length,0);
  } finally { engine.close(); rmSync(dir,{recursive:true,force:true}); }
});

it('archives pending decisions, rejects late actions and restores the previous status', () => {
  const engine = new BoardEngine();
  installLegacyPresets(engine);
  try {
    const run = engine.startRun({title:'Task',requirement:'Do it',presetId:'quick-fix'}).run;
    const card = engine.askUser({runId:run.runId,asRoleId:'backend',question:'Choose',whyAsking:'Test',options:[{id:'yes',label:'Yes'}]});
    assert.equal(engine.store.getRun(run.runId)?.unread,true);
    const archived = engine.updateRun(run.runId,{archived:true,pinned:true}).run;
    assert.equal(archived.status,'archived');
    assert.equal(engine.store.listOutboxRecords({runId:run.runId}).some(record=>record.status==='pending'||record.status==='leased'),false);
    assert.throws(()=>engine.answerCard({decisionId:card.decisionId,selectedOptionIds:['yes'],surface:'hud'}));
    assert.throws(()=>engine.post({runId:run.runId,text:'late',asRoleId:'backend'}));
    assert.equal(engine.updateRun(run.runId,{archived:false}).run.status,'waiting_decision');
    engine.answerCard({decisionId:card.decisionId,selectedOptionIds:['yes'],surface:'hud'});
    assert.equal(engine.store.getRun(run.runId)?.unread,false);
    assert.equal(engine.listRuns().runs.find(r=>r.runId===run.runId)?.unread,false);
  } finally { engine.close(); }
});

it('keeps the run workflow snapshot after its preset changes or is deleted', () => {
  const engine = new BoardEngine();
  installLegacyPresets(engine);
  try {
    const run = engine.startRun({title:'Task',requirement:'Do it',presetId:'quick-fix'}).run;
    const original = engine.getRunDetail(run.runId)!.preset;
    engine.store.db.prepare('DELETE FROM board_workflow_presets WHERE preset_id=?').run(run.presetId);
    assert.deepEqual(engine.getRunDetail(run.runId)!.preset,original);
    assert.equal(engine.listRuns().runs.find(r=>r.runId===run.runId)?.presetName,original.name);
  } finally { engine.close(); }
});

it('validates management input and emits updates for children detached by deletion', () => {
  const engine = new BoardEngine();
  installLegacyPresets(engine);
  try {
    const parent = engine.startRun({title:'Parent',requirement:'Do it',presetId:'quick-fix'}).run;
    const child = engine.startRun({title:'Child',requirement:'Do it',presetId:'quick-fix',parentRunId:parent.runId}).run;
    for (const req of [{title:42},{pinned:'false'},{unread:0},{archived:null}]) {
      assert.throws(()=>engine.updateRun(parent.runId,req as never), /Invalid run update/);
    }
    assert.throws(()=>engine.createWorkspace({workspaceCwd:42} as never),/workspaceCwd/);
    assert.throws(()=>engine.updateWorkspace(parent.projectId,{name:42} as never),/Invalid workspace/);
    assert.throws(()=>engine.updateWorkspace(parent.projectId,{archived:'false'} as never),/Invalid workspace/);
    const revision = engine.getLatestChangeRevision();
    engine.deleteRun(parent.runId);
    assert.equal(engine.store.getRun(child.runId)?.parentRunId,null);
    assert.ok(engine.getChangesSince(revision).some(c=>c.delta.type==='RunUpdated' && c.delta.runId===child.runId && c.delta.run.parentRunId===null));
  } finally { engine.close(); }
});

it('ignores a delivery acknowledgement arriving after archive', async () => {
  let resolve!: () => void;
  const transport = {spawnSession: () => {throw new Error('unexpected spawn');}, enqueueDoorbell: () => new Promise<void>(r=>{resolve=r;})};
  const engine = new BoardEngine({transport,now:()=>1000});
  installLegacyPresets(engine);
  try {
    const run = engine.startRun({title:'Task',requirement:'Do it',presetId:'quick-fix',bindCallerAs:'backend'},
      {participantKey:'codex:test',roleId:'backend',client:'codex'}).run;
    engine.observeSession({participantKey:'codex:test',client:'codex',state:'idle',openRequestCount:0,activeSubagentCount:0});
    const before = engine.store.getMember(run.runId,'backend')!.doorbellSeq;
    const source = engine.post({ runId: run.runId, text: 'transport fixture', asRoleId: 'reviewer', mentions: [] });
    assert.ok(source.posted);
    const record = engine.store.enqueueOutbox({runId:run.runId,roleId:'backend',targetSeq:source.post.seq,kind:'doorbell',payloadText:'',nowMs:1000});
    engine.doorbell.dispatchOutboxRecord(record);
    assert.equal(engine.store.getOutboxRecord(record.eventId)?.status,'leased');
    engine.updateRun(run.runId,{archived:true});
    resolve();
    await engine.doorbell.drain();
    assert.equal(engine.store.getRun(run.runId)?.status,'archived');
    assert.equal(engine.store.getRun(run.runId)?.autonomousWakesSinceUser,0);
    assert.equal(engine.store.getMember(run.runId,'backend')?.doorbellSeq,before);
  } finally { engine.close(); }
});

it('populates RunSummaryCard.workingRoleIds strictly from working or spawning members', () => {
  const engine = new BoardEngine({ transport: null });
  installLegacyPresets(engine);
  try {
    const { run } = engine.startRun({ title: 'Working check', requirement: 'Check summary', presetId: 'quick-fix' });
    // Before anyone is spawning or working, activeRoleIds is populated from current stage while workingRoleIds is empty.
    const initial = engine.listRuns().runs.find((r) => r.runId === run.runId)!;
    assert.ok(initial.activeRoleIds.length > 0);
    assert.deepEqual(initial.workingRoleIds, []);

    // Spawning counts as working.
    engine.store.updateMember(run.runId, 'backend', { materialization: 'spawning', sessionState: 'offline' });
    let card = engine.listRuns().runs.find((r) => r.runId === run.runId)!;
    assert.deepEqual(card.workingRoleIds, ['backend']);

    // Bound + working counts; bound + idle does not.
    engine.store.updateMember(run.runId, 'backend', { materialization: 'bound', sessionState: 'working' });
    engine.store.updateMember(run.runId, 'reviewer', { materialization: 'bound', sessionState: 'idle' });
    card = engine.listRuns().runs.find((r) => r.runId === run.runId)!;
    assert.deepEqual(card.workingRoleIds, ['backend']);

    // Settled back to idle clears workingRoleIds.
    engine.store.updateMember(run.runId, 'backend', { sessionState: 'idle' });
    card = engine.listRuns().runs.find((r) => r.runId === run.runId)!;
    assert.deepEqual(card.workingRoleIds, []);
  } finally {
    engine.close();
  }
});

it('reads a stable board under a WAL writer and invalidates cached views on commit and TTL', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whiteboard-views-'));
  const dbPath = path.join(dir, 'board.sqlite');
  let now = 1_000;
  const options = { dbPath, now: () => now, transport: null };
  const writer = new BoardEngine(options);
  const reader = new BoardEngine(options);
  try {
    const { run: { runId } } = writer.startRun({ requirement: 'spec', presetId: 'swarm-auto' });
    const read = () => reader.read({runId, asRoleId: 'backend', relevantOnly:true});
    read();
    writer.post({runId, asRoleId:'frontend', text:'private', mentions:['reviewer']});
    writer.store.withWriteTransaction(() => {
      assert.equal(read().posts.length, 0);
      assert.equal(reader.getSnapshotWithRevision(runId).runs[0].summaryNote, 'private');
      writer.post({runId, asRoleId:'frontend', text:'temporary', mentions:['backend'], ttlMs:50});
      assert.equal(read().posts.length, 0);
    });
    assert.deepEqual(read().posts.map(p => p.body), ['temporary']);
    assert.deepEqual(reader.store.getMember(runId, 'backend')!.pointPulledSeqs,[3]);
    assert.equal(reader.listRuns().runs[0].summaryNote, 'temporary');
    assert.equal(reader.getSnapshotWithRevision(runId).runs[0].summaryNote, 'temporary');
    now += 50;
    assert.equal(reader.getSnapshotWithRevision(runId).runs[0].summaryNote, 'private');
    assert.equal(reader.listRuns().runs[0].summaryNote, 'private');
    assert.equal(reader.read({runId, asRoleId:'backend', seqs:[2]}).posts[0].body, 'private');
  } finally {
    reader.close();
    writer.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
