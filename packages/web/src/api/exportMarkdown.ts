import type { BoardPost } from '@whiteboard/protocol';
import { exportDesktopPlan, isTauriDesktop } from './tauriHud.ts';

export function proposalMarkdown(post: BoardPost) {
  const d = post.decision;
  const parts = ['# 白板记录 #' + post.seq + ' · @' + post.authorRole];
  if (d) {
    parts.push('## 待确认的问题', d.question, '## 原因', d.whyAsking, '## 选项');
    for (const option of d.options) {
      parts.push('- ' + option.label + (option.recommended ? '（推荐）' : '')
        + (option.description ? '\n\n' + option.description : ''));
    }
  }
  if (post.body && post.body !== d?.question && post.body !== d?.whyAsking) parts.push('## 原文', post.body);
  return parts.join('\n\n') + '\n';
}

export async function exportMarkdown(post: BoardPost | undefined, open: boolean, embedded = false) {
  if (!post || post.status === 'retracted' || post.status === 'expired') throw new Error('原文不可用');
  const markdown = proposalMarkdown(post);
  if (!embedded && isTauriDesktop()) {
    return '已保存到 ' + await exportDesktopPlan(post.seq, markdown, open);
  }
  const link = document.createElement('a');
  link.download = 'Whiteboard-' + post.seq + '.md';
  link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 1500); }
  return open ? '已请求下载，浏览器中请用本地编辑器打开文件' : '已请求下载 ' + link.download;
}
