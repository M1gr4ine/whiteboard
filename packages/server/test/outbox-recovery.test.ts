import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BoardEngine, type DoorbellTransport } from '@whiteboard/engine';
import { LEGACY_QUICK_FIX_PRESET } from './fixtures/legacy-presets.js';

for (const boundary of ['after-command-commit', 'after-host-ack']) {
  test('recovers the committed wake after process exit ' + boundary, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-recovery-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const board = path.join(dir, 'board.sqlite');
    const host = path.join(dir, 'host.sqlite');
    const receiver = new DatabaseSync(host);
    receiver.exec('CREATE TABLE acknowledgements(event_id TEXT NOT NULL PRIMARY KEY)');
    const worker = `
      import { BoardEngine } from '@whiteboard/engine';
      import { DatabaseSync } from 'node:sqlite';
      const [dbPath, hostPath, boundary] = process.argv.slice(1);
      const engine = new BoardEngine({dbPath,now:()=>1000,transport:{
        spawnSession(){throw Error('unexpected spawn')},
        enqueueDoorbell(payload){
          const receiver = new DatabaseSync(hostPath);
          receiver.prepare('INSERT INTO acknowledgements VALUES(?)').run(payload.eventId);
          process.exit(73);
        }
      }});
      engine.store.saveWorkflowPreset(${JSON.stringify(LEGACY_QUICK_FIX_PRESET)});
      const {run} = engine.startRun({title:'recover',requirement:'deliver',presetId:'quick-fix',bindCallerAs:'backend'},{participantKey:'codex:recovery'});
      engine.post({runId:run.runId,text:'persisted trigger',asRoleId:'reviewer',mentions:[]});
      engine.store.withWriteTransaction(()=>engine.store.enqueueOutbox({eventId:'wake',runId:run.runId,roleId:'backend',kind:'doorbell',targetSeq:2,payloadText:'',nowMs:1000}));
      if(boundary==='after-command-commit') process.exit(72);
      engine.observeSession({participantKey:'codex:recovery',client:'codex',state:'idle',openRequestCount:0,activeSubagentCount:0});
    `;
    const serverPkgDir = fileURLToPath(new URL('..', import.meta.url));
    const child = spawnSync(process.execPath,['--input-type=module','-e',worker,board,host,boundary],{cwd:serverPkgDir,encoding:'utf8',timeout:20000});
    assert.equal(child.status,boundary==='after-host-ack'?73:72,child.stderr);
    const crashedBoard = new DatabaseSync(board);
    const crashedIntent = crashedBoard.prepare('SELECT status, lease_until_ms FROM board_doorbell_outbox WHERE event_id = ?').get('wake')!;
    assert.equal(crashedIntent.status, boundary === 'after-host-ack' ? 'leased' : 'pending');
    if (boundary === 'after-host-ack') assert.equal(crashedIntent.lease_until_ms, 61000);
    crashedBoard.close();
    assert.equal(receiver.prepare('SELECT count(*) AS n FROM acknowledgements').get()!.n, boundary === 'after-host-ack' ? 1 : 0);
    const transport:DoorbellTransport = {
      spawnSession(){throw Error('unexpected spawn')},
      enqueueDoorbell(payload){receiver.prepare('INSERT OR IGNORE INTO acknowledgements VALUES(?)').run(payload.eventId!);},
    };
    const engine=new BoardEngine({dbPath:board,now:()=>61001,transport});
    try {
      engine.observeSession({participantKey:'codex:recovery',client:'codex',state:'idle',openRequestCount:0,activeSubagentCount:0});
      engine.doorbell.recover();
      const intent=engine.store.getOutboxRecord('wake')!;
      assert.equal(intent.status,'delivered');
      assert.equal(engine.store.getMember(intent.runId,'backend')!.doorbellSeq,2);
      assert.equal(engine.store.getRun(intent.runId)!.autonomousWakesSinceUser,1);
      assert.equal(engine.getChangesSince(0).filter(c=>c.delta.type==='DoorbellFired').length,1);
      assert.equal(receiver.prepare('SELECT count(*) AS n FROM acknowledgements').get()!.n,1);
    } finally {engine.close();receiver.close();}
  });
}
