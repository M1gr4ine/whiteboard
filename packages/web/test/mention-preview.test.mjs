import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMentionPreview, describeMentionedMember } from '../src/components/chat/mentionPreview.ts';

const members = [
  { roleId: 'backend', effectiveModel: 'gpt-test', effectiveSandboxMode: 'workspace-write' },
  { roleId: 'reviewer', effectiveModel: null, effectiveSandboxMode: null },
];
const roles = text => resolveMentionPreview(text, members).members.map(member => member.roleId);

test('preview follows protocol mention parsing for parentheses, case and punctuation', () => {
  assert.deepEqual(roles('请交给 (@BACKEND)，并请 @reviewer。'), ['backend', 'reviewer']);
  assert.deepEqual(roles('@backend-extra'), []);
});

test('preview ignores fenced and inline code just as actual post routing does', () => {
  assert.deepEqual(roles('示例：\n```text\n@backend\n```\n请看 `@reviewer`'), []);
  assert.deepEqual(roles('请 @reviewer 检查\n```\n@backend\n```'), ['reviewer']);
});

test('broadcast and @user are recognized without claiming actual delivery', () => {
  const broadcast = resolveMentionPreview('(@all)', members);
  assert.equal(broadcast.broadcast, true);
  assert.deepEqual(broadcast.members.map(member => member.roleId), ['backend', 'reviewer']);
  const user = resolveMentionPreview('@user', members);
  assert.equal(user.mentionsUser, true);
  assert.deepEqual(user.members, []);
  assert.deepEqual(roles('@unknown'), []);
});

test('a reply falls back to the known author, then the coordinator unless explicitly overridden', () => {
  const defaults = ['backend'];
  const context = { defaults, replyTo: 5, replyAuthor: 'reviewer' };
  assert.deepEqual(resolveMentionPreview('hello', members, { defaults }).members, [members[0]]);
  assert.deepEqual(resolveMentionPreview('hello', members, context).members, [members[1]]);
  assert.deepEqual(resolveMentionPreview('@backend', members, context).members, [members[0]]);
  assert.deepEqual(resolveMentionPreview('@user', members, context).members, []);
  assert.deepEqual(resolveMentionPreview('hello', members, { defaults, replyTo: 5 }).members, []);
});

test('model and permissions use only known effective values', () => {
  assert.equal(describeMentionedMember(members[0]), '模型：gpt-test，权限：可写工作区');
  assert.equal(describeMentionedMember(members[1]), '模型：未确定，权限：未确定');
  assert.equal(describeMentionedMember({ effectiveModel: 'x', effectiveSandboxMode: 'read-only' }), '模型：x，权限：只读');
});
