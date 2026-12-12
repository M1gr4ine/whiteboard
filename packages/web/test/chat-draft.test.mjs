import assert from 'node:assert/strict';
import test from 'node:test';
import { getRunDraft, subscribeDrafts, updateRunDraft } from '../src/components/chat/draftStore.ts';
import { clearDecisionDraft, clearEditDraft, getDecisionDraft, getEditDraft, setDecisionDraft, setEditDraftValue } from '../src/components/chat/ephemeralState.ts';

test('late attachment completion stays with its original run', () => {
  const item = { localId: 'one', status: 'uploading', kind: 'file', label: 'test' };
  let notifications = 0;
  const unsubscribe = subscribeDrafts(() => notifications++);
  updateRunDraft('draft-a', () => ({ text: 'first', attachments: [item] }));
  updateRunDraft('draft-b', () => ({ text: 'second', attachments: [] }));
  updateRunDraft('draft-a', (draft) => ({ ...draft, attachments: draft.attachments.map((entry) => ({ ...entry, status: 'ready' })) }));
  assert.equal(getRunDraft('draft-a').attachments[0].status, 'ready');
  assert.deepEqual(getRunDraft('draft-b'), { text: 'second', attachments: [] });
  assert.equal(notifications, 3);
  unsubscribe();
  updateRunDraft('draft-a', () => ({ text: '', attachments: [] }));
  updateRunDraft('draft-b', () => ({ text: '', attachments: [] }));
  assert.equal(notifications, 3);
});

test('decision and edit drafts remain isolated by run and survive component replacement', () => {
  setDecisionDraft('run-a:7', { selectedIds: ['yes'], freeform: '保留' });
  setDecisionDraft('run-b:7', { selectedIds: ['no'], freeform: '' });
  setEditDraftValue('run-a:7', '未提交修改');
  assert.deepEqual(getDecisionDraft('run-a:7'), { selectedIds: ['yes'], freeform: '保留' });
  assert.equal(getDecisionDraft('run-b:7').selectedIds[0], 'no');
  assert.equal(getEditDraft('run-a:7'), '未提交修改');
  assert.equal(getEditDraft('run-b:7'), undefined);
  clearDecisionDraft('run-a:7');
  clearDecisionDraft('run-b:7');
  clearEditDraft('run-a:7');
  assert.equal(getDecisionDraft('run-a:7'), undefined);
  assert.equal(getEditDraft('run-a:7'), undefined);
});
