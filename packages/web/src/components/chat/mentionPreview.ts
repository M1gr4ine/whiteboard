import { extractMentions, type BoardRunMember } from '@whiteboard/protocol';

/** Preview only protocol-recognized mentions; final routing also depends on run state and workflow. */
export function resolveMentionPreview(text: string, members: readonly BoardRunMember[],
  context?: { defaults: readonly string[]; replyTo?: number; replyAuthor?: string }) {
  const mentions = extractMentions(text);
  const broadcast = mentions.includes('at-all');
  const addressed = new Set(mentions.filter((token) => token.startsWith('@')).map((token) => token.slice(1)));
  const implicit = mentions.length === 0 && context;
  if (implicit) {
    if (implicit.replyAuthor && members.some(m => m.roleId === implicit.replyAuthor)) addressed.add(implicit.replyAuthor);
    else if (implicit.replyTo === undefined || implicit.replyAuthor) for (const role of implicit.defaults) addressed.add(role);
  }
  return {
    implicit: Boolean(implicit), broadcast,
    mentionsUser: addressed.has('user'),
    members: broadcast ? [...members] : members.filter((member) => addressed.has(member.roleId.toLowerCase())),
  };
}

/** Report only the member's currently known values; never infer permissions or a model. */
export function describeMentionedMember(member: Pick<BoardRunMember, 'effectiveModel' | 'effectiveSandboxMode'>): string {
  const model = member.effectiveModel?.trim() || '未确定';
  const permission = member.effectiveSandboxMode === 'read-only' ? '只读'
    : member.effectiveSandboxMode === 'workspace-write' ? '可写工作区' : '未确定';
  return `模型：${model}，权限：${permission}`;
}
