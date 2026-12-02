import { useMemo, useState } from 'react';
import {
  ArrowRight,
  ExternalLink,
  ListFilter,
  Search,
  X,
} from 'lucide-react';
import type { BoardPost, RoleProfile, RunDetail } from '@whiteboard/protocol';
import { getRoleDisplayName } from '../../api/format';
import {
  cleanHumanBriefText,
  getRoleAvatarUrl,
  renderCleanBriefBody,
} from '../chat/chatUtils';
import {
  formatBoardTimestamp,
  SquareBotAvatar,
  type BoardFilterState,
} from './swarmTypes';

export interface SwarmBoardTabProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  userAvatarUrl?: string | null;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  filter: BoardFilterState;
  onFilterChange: (next: BoardFilterState) => void;
  onSelectSeq?: (seq: number) => void;
}

const STATUS_FILTERS: Array<{
  id: BoardFilterState['status'];
  label: string;
}> = [
  { id: 'all', label: '全部' },
  { id: 'done', label: '已交付' },
  { id: 'attention', label: '待调整 / 受阻' },
  { id: 'decision', label: '待决策' },
];

export function SwarmBoardTab({
  runDetail,
  roles,
  userAvatarUrl,
  theme,
  reducedMotion,
  filter,
  onFilterChange,
  onSelectSeq,
}: SwarmBoardTabProps) {
  const isLight = theme === 'light';
  const { members, posts } = runDetail;
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false);
  const [expandedSeqs, setExpandedSeqs] = useState<Set<number>>(
    () => new Set(),
  );

  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.roleId, m])),
    [members],
  );

  const liveBoardPosts = useMemo(
    () =>
      [...posts]
        .filter((p) => p.status !== 'retracted' && !p.isDeadChain)
        .sort((a, b) => a.seq - b.seq),
    [posts],
  );

  const filteredPosts = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const roleSet =
      filter.roleIds.length > 0 ? new Set(filter.roleIds) : null;

    return liveBoardPosts.filter((post) => {
      if (roleSet) {
        const mentionsRole = post.mentions.some((m) => {
          const rid = m.startsWith('@') ? m.slice(1).toLowerCase() : m;
          return roleSet.has(rid);
        });
        if (!roleSet.has(post.authorRole) && !mentionsRole) {
          return false;
        }
      }

      if (filter.status === 'done') {
        if (post.statusTag !== 'done' && post.statusTag !== 'approved') {
          return false;
        }
      } else if (filter.status === 'attention') {
        if (
          post.statusTag !== 'blocked' &&
          post.statusTag !== 'changes-requested'
        ) {
          return false;
        }
      } else if (filter.status === 'decision') {
        if (post.kind !== 'decision') return false;
      }

      if (!q) return true;

      const seqMatch = `#${post.seq}` === q || String(post.seq) === q;
      if (seqMatch) return true;

      const speakerName = getRoleDisplayName(post.authorRole, roles).toLowerCase();
      if (
        post.authorRole.toLowerCase().includes(q) ||
        speakerName.includes(q) ||
        post.body.toLowerCase().includes(q) ||
        post.mentions.some((m) => m.toLowerCase().includes(q))
      ) {
        return true;
      }
      return false;
    });
  }, [liveBoardPosts, filter, roles]);

  const toggleExpanded = (seq: number) => {
    setExpandedSeqs((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  };

  const renderTargetMentions = (post: BoardPost) => {
    const targets = post.mentions
      .map((m) => (m.startsWith('@') ? m.slice(1).toLowerCase() : m.toLowerCase()))
      .filter((r) => r && r !== post.authorRole);
    if (targets.length === 0) {
      if (post.kind === 'spec' || post.seq === 1) return '@全体';
      return null;
    }
    return targets
      .slice(0, 3)
      .map((r) =>
        r === 'all' || r === 'at-all'
          ? '@全体'
          : `@${getRoleDisplayName(r, roles)}`,
      )
      .join(' ');
  };

  const getStatusPrefix = (post: BoardPost) => {
    if (post.kind === 'spec' || post.seq === 1) {
      return { text: '[目标]', color: 'var(--md-sys-color-primary)' };
    }
    if (post.kind === 'decision') {
      const resolved = Boolean(post.decision?.resolution);
      return {
        text: resolved ? '[已拍板]' : '[待决策]',
        color: resolved
          ? 'var(--m3-status-done)'
          : 'var(--m3-status-waiting)',
      };
    }
    if (post.statusTag === 'done') {
      return { text: '[done]', color: 'var(--m3-status-done)' };
    }
    if (post.statusTag === 'approved') {
      return { text: '[approved]', color: 'var(--m3-status-done)' };
    }
    if (post.statusTag === 'changes-requested') {
      return { text: '[修订]', color: 'var(--m3-status-waiting)' };
    }
    if (post.statusTag === 'blocked') {
      return { text: '[blocked]', color: 'var(--md-sys-color-error)' };
    }
    return null;
  };

  const hasActiveFilter =
    filter.roleIds.length > 0 || filter.status !== 'all';

  return (
    <div
      data-testid="swarm-board-tab"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Top Search & Filter Bar */}
      <div className="shrink-0 space-y-2 px-4 pb-2.5 pt-3">
        <div className="flex items-center gap-2">
          <div
            className="flex h-9 flex-1 items-center gap-2 rounded-[10px] border px-3"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
            }}
          >
            <Search
              size={14}
              className="shrink-0"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            />
            <input
              type="text"
              value={filter.query}
              onChange={(e) =>
                onFilterChange({ ...filter, query: e.target.value })
              }
              placeholder="搜索消息、@成员或 #序号…"
              className="wb-plain-input min-w-0 flex-1 bg-transparent text-[12.5px]"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            />
            {filter.query && (
              <button
                type="button"
                onClick={() => onFilterChange({ ...filter, query: '' })}
                className="rounded p-0.5 opacity-70 hover:opacity-100"
                aria-label="清空搜索"
              >
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setFilterDrawerOpen((v) => !v)}
            aria-label="筛选看板"
            aria-expanded={filterDrawerOpen}
            className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border"
            style={{
              backgroundColor:
                filterDrawerOpen || filter.status !== 'all'
                  ? 'var(--md-sys-color-secondary-container)'
                  : 'var(--md-sys-color-surface-container)',
              borderColor:
                filterDrawerOpen || filter.status !== 'all'
                  ? 'var(--md-sys-color-primary)'
                  : 'var(--md-sys-color-outline-variant)',
              color:
                filterDrawerOpen || filter.status !== 'all'
                  ? 'var(--md-sys-color-on-secondary-container)'
                  : 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            <ListFilter size={15} />
          </button>
        </div>

        {/* Status Filter Pills Drawer */}
        {filterDrawerOpen && (
          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_FILTERS.map((sf) => {
              const active = filter.status === sf.id;
              return (
                <button
                  key={sf.id}
                  type="button"
                  onClick={() =>
                    onFilterChange({ ...filter, status: sf.id })
                  }
                  className="m3-interactive rounded-[8px] border px-2.5 py-1 text-[11.5px] font-medium"
                  style={{
                    backgroundColor: active
                      ? 'var(--md-sys-color-secondary-container)'
                      : 'var(--md-sys-color-surface-container-low)',
                    borderColor: active
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                    color: active
                      ? 'var(--md-sys-color-on-secondary-container)'
                      : 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  {sf.label}
                </button>
              );
            })}
          </div>
        )}

        {/* Active Context Filter Chip (e.g. drilled down from Overview Thread or Member) */}
        {hasActiveFilter && (
          <div className="flex flex-wrap items-center gap-1.5">
            {filter.roleIds.length > 0 && (
              <span
                className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                  color: 'var(--md-sys-color-on-primary-container)',
                }}
              >
                <span className="max-w-[240px] truncate">
                  {filter.label ||
                    filter.roleIds
                      .map((r) => getRoleDisplayName(r, roles))
                      .join('、')}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onFilterChange({ ...filter, roleIds: [], label: null })
                  }
                  className="hover:opacity-80"
                  aria-label="清除成员筛选"
                >
                  <X size={12} />
                </button>
              </span>
            )}

            {filter.status !== 'all' && !filterDrawerOpen && (
              <span
                className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--md-sys-color-secondary-container)',
                  color: 'var(--md-sys-color-on-secondary-container)',
                }}
              >
                <span>
                  {STATUS_FILTERS.find((s) => s.id === filter.status)?.label}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onFilterChange({ ...filter, status: 'all' })
                  }
                  className="hover:opacity-80"
                  aria-label="清除状态筛选"
                >
                  <X size={12} />
                </button>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Flat Hairline-Divided Board Feed */}
      <div className="flex-1 overflow-y-auto px-4 pb-6">
        {filteredPosts.length === 0 ? (
          <div
            className="py-12 text-center text-[12.5px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            暂无匹配的看板记录
          </div>
        ) : (
          <div
            className="divide-y"
            style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
          >
            {filteredPosts.map((post) => {
              const member = memberMap.get(post.authorRole);
              const isUser = post.authorRole === 'user';
              const isSystem = post.authorRole === 'system';
              const authorLabel = isUser
                ? '@你'
                : isSystem
                  ? '系统'
                  : `@${getRoleDisplayName(post.authorRole, roles)}`;
              const targetStr = renderTargetMentions(post);
              const prefix = getStatusPrefix(post);
              const cleaned = cleanHumanBriefText(post.body);
              const isExpanded = expandedSeqs.has(post.seq);
              const isLong =
                cleaned.length > 180 || cleaned.split('\n').length > 4;

              return (
                <article
                  key={post.seq}
                  className="group py-3.5"
                  style={{
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    opacity: post.supersededBySeq !== null ? 0.6 : 1,
                  }}
                >
                  <div className="flex items-start gap-2.5">
                    <SquareBotAvatar
                      client={member?.effectiveClient ?? 'antigravity'}
                      avatarUrl={
                        isUser
                          ? userAvatarUrl
                          : getRoleAvatarUrl(post.authorRole, roles)
                      }
                      monogram={isUser ? '你' : isSystem ? '系' : undefined}
                      name={authorLabel}
                      size={28}
                      botSize={17}
                      radius={8}
                      activity="idle"
                      isLight={isLight}
                      reducedMotion={reducedMotion}
                      className="mt-0.5"
                    />

                    <div className="min-w-0 flex-1">
                      {/* Header Row: @sender -> @targets   #seq · timestamp */}
                      <div className="flex items-center justify-between gap-2 text-[12px]">
                        <div className="flex min-w-0 items-center gap-1 truncate">
                          <span
                            className="truncate font-semibold"
                            style={{ color: 'var(--md-sys-color-on-surface)' }}
                          >
                            {authorLabel}
                          </span>
                          {targetStr && (
                            <>
                              <ArrowRight
                                size={11}
                                className="shrink-0 opacity-65"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              />
                              <span
                                className="truncate"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                {targetStr}
                              </span>
                            </>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onSelectSeq?.(post.seq)}
                            className="wb-mono inline-flex items-center gap-1 text-[11px] hover:underline"
                            style={{
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                            title="在左侧对话中定位此条消息"
                          >
                            <span>#{post.seq}</span>
                            <span>·</span>
                            <span>{formatBoardTimestamp(post.createdAtMs)}</span>
                            <ExternalLink
                              size={10}
                              className="opacity-0 transition-opacity group-hover:opacity-80"
                            />
                          </button>
                        </div>
                      </div>

                      {/* Body Preview / Full Text */}
                      <div
                        onClick={
                          isLong ? () => toggleExpanded(post.seq) : undefined
                        }
                        className={`mt-1 break-words text-[12.5px] leading-[1.55] ${
                          !isExpanded ? 'line-clamp-4' : ''
                        } ${isLong ? 'cursor-pointer' : ''}`}
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {prefix && (
                          <span
                            className="wb-mono mr-1.5 font-semibold"
                            style={{ color: prefix.color }}
                          >
                            {prefix.text}
                          </span>
                        )}
                        {post.kind === 'decision' && post.decision ? (
                          <span>
                            <strong
                              style={{ color: 'var(--md-sys-color-on-surface)' }}
                            >
                              {post.decision.question}
                            </strong>
                            {post.decision.whyAsking
                              ? ` — ${post.decision.whyAsking}`
                              : ''}
                          </span>
                        ) : (
                          renderCleanBriefBody(post.body, roles, false)
                        )}
                      </div>

                      {isLong && (
                        <button
                          type="button"
                          onClick={() => toggleExpanded(post.seq)}
                          className="mt-1 text-[11px] font-medium"
                          style={{ color: 'var(--md-sys-color-primary)' }}
                        >
                          {isExpanded ? '收起' : '展开全文'}
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
