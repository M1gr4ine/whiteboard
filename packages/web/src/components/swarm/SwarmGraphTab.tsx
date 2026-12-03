import { useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  SkipBack,
} from 'lucide-react';
import type { RoleProfile, RunDetail } from '@whiteboard/protocol';
import { AgentBotAvatar } from '../../hud-bots';
import { getRoleDisplayName } from '../../api/format';
import { getMemberBotActivity, getRoleAvatarUrl } from '../chat/chatUtils';
import {
  deriveThreadGroups,
  formatDurationSpan,
  SquareBotAvatar,
  summarizePostBody,
  type DerivedThreadGroup,
  type FlightDeltaEvent,
} from './swarmTypes';

export interface SwarmGraphTabProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  flightEvents: FlightDeltaEvent[];
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onOpenThreadInBoard?: (group: DerivedThreadGroup) => void;
  onSelectSeq?: (seq: number) => void;
}

type GraphMode = 'hive' | 'mentions';

const HEX_R = 74;
const SQRT3 = Math.sqrt(3);
const HEX_STEP_R = HEX_R + 4; // Clean ~7px gap between adjacent honeycomb cells

/** Axial honeycomb neighbor offsets around Coordinator at (0, 0):
 *  0: upper-left, 1: upper-right (gives exact V-trio when 2 groups!),
 *  2: top, 3: lower-left, 4: lower-right, 5: bottom, 6+: outer ring.
 */
const AXIAL_RING_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0], // upper-left
  [1, -1], // upper-right
  [0, -1], // top
  [-1, 1], // lower-left
  [1, 0], // lower-right
  [0, 1], // bottom
  [-2, 1],
  [2, -1],
  [-1, -1],
  [1, -2],
];

function axialToPixel(q: number, r: number): { x: number; y: number } {
  return {
    x: 1.5 * HEX_STEP_R * q,
    y: SQRT3 * HEX_STEP_R * (r + q / 2),
  };
}

function flatHexPoints(cx: number, cy: number, radius: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return pts.join(' ');
}

export function SwarmGraphTab({
  runDetail,
  roles,
  flightEvents,
  theme,
  reducedMotion,
  onOpenThreadInBoard,
  onSelectSeq,
}: SwarmGraphTabProps) {
  const isLight = theme === 'light';
  const { run, preset, members, posts } = runDetail;

  const [graphMode, setGraphMode] = useState<GraphMode>('hive');
  const [scrubIndex, setScrubIndex] = useState<number | null>(null); // null => Live
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 2>(1);

  const validPosts = useMemo(
    () =>
      [...posts]
        .filter((p) => p.status !== 'retracted' && !p.isDeadChain)
        .sort((a, b) => a.seq - b.seq),
    [posts],
  );

  const totalPosts = validPosts.length;
  const maxIndex = Math.max(0, totalPosts - 1);
  const isLive = scrubIndex === null || scrubIndex >= maxIndex;
  const currentIndex = isLive
    ? maxIndex
    : Math.min(maxIndex, Math.max(0, scrubIndex));
  const currentPost = validPosts[currentIndex] ?? null;
  const cutoffSeq = isLive ? undefined : (currentPost?.seq ?? 1);

  // Reset scrub state when switching runs
  useEffect(() => {
    setScrubIndex(null);
    setPlaying(false);
  }, [run.runId]);

  // Playback timer when scrubbing timeline
  useEffect(() => {
    if (!playing || totalPosts <= 1) return;
    const intervalMs = speed === 2 ? 600 : 1150;
    const id = window.setInterval(() => {
      setScrubIndex((prev) => {
        const cur = prev === null ? 0 : prev;
        if (cur >= maxIndex) {
          setPlaying(false);
          return null;
        }
        return cur + 1;
      });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [playing, speed, totalPosts, maxIndex]);

  const coordinatorRoleId =
    preset?.coordinatorRoleId ?? members[0]?.roleId ?? 'tech-lead';

  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.roleId, m])),
    [members],
  );

  const coordinatorMember =
    memberMap.get(coordinatorRoleId) ?? members[0] ?? null;

  const threads = useMemo(
    () => deriveThreadGroups(runDetail, roles, cutoffSeq),
    [runDetail, roles, cutoffSeq],
  );

  const doneThreads = useMemo(
    () => threads.filter((t) => t.status === 'done').length,
    [threads],
  );

  const endTimestamp =
    currentPost?.createdAtMs ?? run.updatedAtMs ?? Date.now();
  const durationLabel = formatDurationSpan(
    run.createdAtMs,
    Math.max(run.createdAtMs + 1000, endTimestamp),
  );

  // Compute Hive Hexagon layout + auto-centered viewBox
  const hiveLayout = useMemo(() => {
    interface HexCell {
      id: string;
      kind: 'coordinator' | 'group';
      cx: number;
      cy: number;
      title: string;
      subtitle: string;
      doneRatio: number;
      status: 'done' | 'in_progress' | 'blocked' | 'pending';
      roleIds: string[];
      group?: DerivedThreadGroup;
    }

    const cells: HexCell[] = [];
    const coordDone =
      (threads.length > 0 && doneThreads === threads.length) ||
      (isLive && run.status === 'completed');
    const coordWorking =
      isLive &&
      coordinatorMember &&
      getMemberBotActivity(coordinatorMember, runDetail) === 'working';

    cells.push({
      id: '__coordinator__',
      kind: 'coordinator',
      cx: 0,
      cy: 0,
      title: getRoleDisplayName(coordinatorRoleId, roles),
      subtitle:
        threads.length > 0
          ? `${doneThreads} / ${threads.length} 已完成`
          : coordWorking
            ? '正在编排'
            : '统筹主导',
      doneRatio:
        threads.length > 0
          ? doneThreads / threads.length
          : coordDone
            ? 1
            : 0,
      status: coordDone
        ? 'done'
        : coordWorking
          ? 'in_progress'
          : 'pending',
      roleIds: [coordinatorRoleId],
    });

    threads.slice(0, AXIAL_RING_OFFSETS.length).forEach((group, idx) => {
      const [q, r] = AXIAL_RING_OFFSETS[idx];
      const { x, y } = axialToPixel(q, r);
      const ratio =
        group.totalCount > 0 ? group.doneCount / group.totalCount : 0;
      cells.push({
        id: group.id,
        kind: 'group',
        cx: x,
        cy: y,
        title: group.title,
        subtitle: `${group.doneCount}/${group.totalCount}`,
        doneRatio: ratio,
        status: group.status,
        roleIds: group.ownerRoleIds,
        group,
      });
    });

    const halfH = (SQRT3 / 2) * HEX_R;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const c of cells) {
      minX = Math.min(minX, c.cx - HEX_R);
      maxX = Math.max(maxX, c.cx + HEX_R);
      minY = Math.min(minY, c.cy - halfH);
      maxY = Math.max(maxY, c.cy + halfH);
    }

    const pad = 18;
    minX -= pad;
    maxX += pad;
    minY -= pad;
    maxY += pad;

    // Derive edges between Coordinator cell and Group cells
    const cellByRole = new Map<string, HexCell>();
    for (const c of cells) {
      if (c.kind === 'group') {
        for (const rid of c.roleIds) {
          if (!cellByRole.has(rid)) cellByRole.set(rid, c);
        }
      }
    }
    const coordCell = cells[0];

    interface HexEdge {
      key: string;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      kind: 'just_sent' | 'waiting' | 'done';
    }

    const edges: HexEdge[] = [];
    const seenPairs = new Set<string>();

    // Highlight edge for current scrubbed post (or latest live flight)
    if (currentPost && currentPost.seq > 1) {
      const fromCell =
        currentPost.authorRole === coordinatorRoleId
          ? coordCell
          : cellByRole.get(currentPost.authorRole);
      for (const m of currentPost.mentions) {
        if (!m.startsWith('@')) continue;
        const targetRole = m.slice(1).toLowerCase();
        const toCell =
          targetRole === coordinatorRoleId
            ? coordCell
            : cellByRole.get(targetRole);
        if (fromCell && toCell && fromCell.id !== toCell.id) {
          const dx = toCell.cx - fromCell.cx;
          const dy = toCell.cy - fromCell.cy;
          const len = Math.hypot(dx, dy) || 1;
          const trim = HEX_R * 0.56;
          const pairKey = `${fromCell.id}->${toCell.id}`;
          seenPairs.add(pairKey);
          edges.push({
            key: `msg-${currentPost.seq}-${targetRole}`,
            x1: fromCell.cx + (dx / len) * trim,
            y1: fromCell.cy + (dy / len) * trim,
            x2: toCell.cx - (dx / len) * trim,
            y2: toCell.cy - (dy / len) * trim,
            kind:
              currentPost.statusTag === 'done' ||
              currentPost.statusTag === 'approved'
                ? 'done'
                : 'just_sent',
          });
        }
      }
    }

    // Add waiting-on edges for in-progress groups when live
    if (isLive) {
      for (const c of cells) {
        if (c.kind === 'group' && c.status === 'in_progress') {
          const pairKey = `${coordCell.id}->${c.id}`;
          if (seenPairs.has(pairKey)) continue;
          const dx = c.cx - coordCell.cx;
          const dy = c.cy - coordCell.cy;
          const len = Math.hypot(dx, dy) || 1;
          const trim = HEX_R * 0.56;
          edges.push({
            key: `wait-${c.id}`,
            x1: coordCell.cx + (dx / len) * trim,
            y1: coordCell.cy + (dy / len) * trim,
            x2: c.cx - (dx / len) * trim,
            y2: c.cy - (dy / len) * trim,
            kind: 'waiting',
          });
        }
      }
    }

    return {
      cells,
      edges,
      minX,
      minY,
      vbW: Math.max(220, maxX - minX),
      vbH: Math.max(190, maxY - minY),
    };
  }, [
    threads,
    doneThreads,
    isLive,
    run.status,
    coordinatorMember,
    runDetail,
    coordinatorRoleId,
    roles,
    currentPost,
  ]);

  // Compute Mentions Network layout (Coordinator centered, active roles on ring)
  const mentionsLayout = useMemo(() => {
    const visiblePosts =
      cutoffSeq !== undefined
        ? validPosts.filter((p) => p.seq <= cutoffSeq)
        : validPosts;

    const involvedRoles = new Set<string>([coordinatorRoleId]);
    for (const m of members) {
      if (m.materialization !== 'standby') involvedRoles.add(m.roleId);
    }
    for (const p of visiblePosts) {
      if (p.authorRole !== 'user' && p.authorRole !== 'system') {
        involvedRoles.add(p.authorRole);
      }
      for (const men of p.mentions) {
        if (!men.startsWith('@')) continue;
        const r = men.slice(1).toLowerCase();
        if (memberMap.has(r)) involvedRoles.add(r);
      }
    }

    const ringRoles = Array.from(involvedRoles).filter(
      (r) => r !== coordinatorRoleId,
    );

    interface MentionNode {
      roleId: string;
      x: number;
      y: number;
      isCoord: boolean;
    }

    const nodes: MentionNode[] = [
      { roleId: coordinatorRoleId, x: 0, y: 0, isCoord: true },
    ];

    const ringR = ringRoles.length <= 2 ? 96 : 112;
    ringRoles.forEach((rid, idx) => {
      const angle =
        -Math.PI / 2 + (2 * Math.PI * idx) / Math.max(1, ringRoles.length);
      nodes.push({
        roleId: rid,
        x: ringR * Math.cos(angle),
        y: ringR * Math.sin(angle),
        isCoord: false,
      });
    });

    const nodeMap = new Map(nodes.map((n) => [n.roleId, n]));

    interface MentionEdge {
      key: string;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      kind: 'done' | 'just_sent' | 'waiting';
      count: number;
    }

    const pairMap = new Map<
      string,
      { from: string; to: string; count: number; lastSeq: number; lastTag: string | null }
    >();

    for (const p of visiblePosts) {
      if (p.seq <= 1) continue;
      if (!nodeMap.has(p.authorRole)) continue;
      for (const men of p.mentions) {
        if (!men.startsWith('@')) continue;
        const to = men.slice(1).toLowerCase();
        if (!nodeMap.has(to) || to === p.authorRole) continue;
        const k = `${p.authorRole}->${to}`;
        const prev = pairMap.get(k);
        pairMap.set(k, {
          from: p.authorRole,
          to,
          count: (prev?.count ?? 0) + 1,
          lastSeq: p.seq,
          lastTag: p.statusTag,
        });
      }
    }

    const edges: MentionEdge[] = [];
    for (const [k, info] of pairMap.entries()) {
      const a = nodeMap.get(info.from)!;
      const b = nodeMap.get(info.to)!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const trim = 28;
      const targetMember = memberMap.get(info.to);
      const isWaiting =
        isLive &&
        targetMember &&
        getMemberBotActivity(targetMember, runDetail) === 'working';

      edges.push({
        key: k,
        x1: a.x + (dx / len) * trim,
        y1: a.y + (dy / len) * trim,
        x2: b.x - (dx / len) * trim,
        y2: b.y - (dy / len) * trim,
        count: info.count,
        kind:
          currentPost && info.lastSeq === currentPost.seq
            ? 'just_sent'
            : isWaiting
              ? 'waiting'
              : info.lastTag === 'done' || info.lastTag === 'approved'
                ? 'done'
                : 'just_sent',
      });
    }

    // Include live SSE flight events if not yet in posts
    if (isLive) {
      for (const fl of flightEvents.slice(-2)) {
        const a = nodeMap.get(fl.fromRoleId);
        const b = nodeMap.get(fl.toRoleId);
        const k = `${fl.fromRoleId}->${fl.toRoleId}`;
        if (a && b && !pairMap.has(k)) {
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy) || 1;
          edges.push({
            key: `fl-${fl.flightId}`,
            x1: a.x + (dx / len) * 28,
            y1: a.y + (dy / len) * 28,
            x2: b.x - (dx / len) * 28,
            y2: b.y - (dy / len) * 28,
            count: 1,
            kind: 'waiting',
          });
        }
      }
    }

    const extent = ringRoles.length > 0 ? ringR + 48 : 80;
    return {
      nodes,
      edges,
      minX: -extent,
      minY: -extent,
      vbW: extent * 2,
      vbH: extent * 2,
    };
  }, [
    cutoffSeq,
    validPosts,
    coordinatorRoleId,
    members,
    memberMap,
    isLive,
    runDetail,
    currentPost,
    flightEvents,
  ]);

  const sliderPct =
    maxIndex > 0 ? (currentIndex / maxIndex) * 100 : 100;

  return (
    <div
      data-testid="swarm-graph-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-5 pt-3"
    >
      {/* 1. Timeline Transport & Scrubber */}
      <div className="shrink-0 space-y-2">
        <div className="flex items-center gap-2">
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={totalPosts <= 1}
              onClick={() => {
                setPlaying(false);
                setScrubIndex(0);
              }}
              className="m3-interactive flex h-6 w-6 items-center justify-center rounded-[6px] disabled:opacity-35"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              aria-label="回到第一条消息"
            >
              <SkipBack size={12} />
            </button>

            <button
              type="button"
              disabled={totalPosts <= 1 || currentIndex <= 0}
              onClick={() => {
                setPlaying(false);
                setScrubIndex(Math.max(0, currentIndex - 1));
              }}
              className="m3-interactive flex h-6 w-6 items-center justify-center rounded-[6px] disabled:opacity-35"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              aria-label="上一条消息"
            >
              <ChevronLeft size={14} />
            </button>

            <button
              type="button"
              disabled={totalPosts <= 1}
              onClick={() => {
                if (playing) {
                  setPlaying(false);
                } else {
                  if (isLive) setScrubIndex(0);
                  setPlaying(true);
                }
              }}
              className="m3-interactive flex h-6 w-6 items-center justify-center rounded-[6px] disabled:opacity-35"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
              aria-label={playing ? '暂停回放' : '回放协作时间轴'}
            >
              {playing ? (
                <Pause size={12} fill="currentColor" />
              ) : (
                <Play size={12} fill="currentColor" />
              )}
            </button>

            <button
              type="button"
              disabled={isLive}
              onClick={() => {
                setPlaying(false);
                if (currentIndex + 1 >= maxIndex) {
                  setScrubIndex(null);
                } else {
                  setScrubIndex(currentIndex + 1);
                }
              }}
              className="m3-interactive flex h-6 w-6 items-center justify-center rounded-[6px] disabled:opacity-35"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              aria-label="下一条消息"
            >
              <ChevronRight size={14} />
            </button>
          </div>

          {/* Scrubber Track */}
          <div className="relative flex flex-1 items-center py-2">
            <div
              className="h-[3px] w-full overflow-hidden rounded-full"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container-highest)',
              }}
            >
              <div
                className="h-full origin-left rounded-full"
                style={{
                  backgroundColor: 'var(--md-sys-color-on-surface)',
                  transform: `scaleX(${sliderPct / 100})`,
                }}
              />
            </div>
            <input
              type="range"
              min={0}
              max={maxIndex}
              value={currentIndex}
              disabled={totalPosts <= 1}
              onChange={(e) => {
                setPlaying(false);
                const val = Number(e.target.value);
                setScrubIndex(val >= maxIndex ? null : val);
              }}
              aria-label="时间轴进度"
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 rounded-full"
              style={{
                left: `${sliderPct}%`,
                backgroundColor: 'var(--md-sys-color-on-surface)',
              }}
            />
          </div>

          {/* Live Indicator Button */}
          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              setScrubIndex(null);
            }}
            className="m3-interactive inline-flex shrink-0 items-center gap-1.5 rounded-[8px] px-2 py-0.5 text-[11.5px] font-medium"
            style={{
              color: isLive
                ? 'var(--m3-status-done)'
                : 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{
                backgroundColor: isLive
                  ? 'var(--m3-status-done)'
                  : 'var(--md-sys-color-outline)',
              }}
            />
            <span>实时</span>
          </button>
        </div>

        {/* Sub-bar: Post count + duration | Hive / Mentions toggle + speed */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            <strong
              className="wb-tnum font-semibold"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            >
              {isLive ? totalPosts : currentIndex + 1}
            </strong>{' '}
            条消息 · 历时 {durationLabel}
          </span>

          <div className="flex items-center gap-1.5">
            <div
              className="inline-flex rounded-[8px] border p-0.5"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container)',
                borderColor: 'var(--md-sys-color-outline-variant)',
              }}
            >
              <button
                type="button"
                onClick={() => setGraphMode('hive')}
                className="rounded-[6px] px-2.5 py-0.5 text-[11px] font-medium transition-colors"
                style={{
                  backgroundColor:
                    graphMode === 'hive'
                      ? 'var(--md-sys-color-surface-container-highest)'
                      : 'transparent',
                  color:
                    graphMode === 'hive'
                      ? 'var(--md-sys-color-on-surface)'
                      : 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                蜂巢
              </button>
              <button
                type="button"
                onClick={() => setGraphMode('mentions')}
                className="rounded-[6px] px-2.5 py-0.5 text-[11px] font-medium transition-colors"
                style={{
                  backgroundColor:
                    graphMode === 'mentions'
                      ? 'var(--md-sys-color-surface-container-highest)'
                      : 'transparent',
                  color:
                    graphMode === 'mentions'
                      ? 'var(--md-sys-color-on-surface)'
                      : 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                流转
              </button>
            </div>

            <button
              type="button"
              onClick={() => setSpeed((s) => (s === 1 ? 2 : 1))}
              className="m3-interactive wb-tnum rounded-[6px] px-1.5 py-0.5 text-[11px]"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              title="切换回放倍速"
            >
              {speed}x
            </button>
          </div>
        </div>
      </div>

      {/* 2. Main Graph Stage */}
      <div className="my-auto flex flex-1 flex-col items-center justify-center py-4">
        {graphMode === 'hive' ? (
          <div
            className="relative mx-auto w-full max-w-[430px] select-none"
            style={{
              aspectRatio: `${hiveLayout.vbW} / ${hiveLayout.vbH}`,
            }}
          >
            <svg
              viewBox={`${hiveLayout.minX} ${hiveLayout.minY} ${hiveLayout.vbW} ${hiveLayout.vbH}`}
              className="h-full w-full overflow-visible"
            >
              <defs>
                <marker
                  id="wb-hive-arrow-wait"
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 0 1 L 7 4 L 0 7 z"
                    fill="var(--m3-status-waiting)"
                  />
                </marker>
              </defs>

              {/* Hexagon Cells */}
              {hiveLayout.cells.map((cell) => {
                const pts = flatHexPoints(cell.cx, cell.cy, HEX_R);
                const progressPct = Math.round(
                  Math.min(1, Math.max(0, cell.doneRatio)) * 100,
                );
                const activeStroke =
                  cell.status === 'done'
                    ? 'var(--m3-status-done)'
                    : cell.status === 'blocked'
                      ? 'var(--md-sys-color-error)'
                      : 'var(--md-sys-color-primary)';

                return (
                  <g key={cell.id}>
                    {/* Base Hexagon Fill + Track Border */}
                    <polygon
                      points={pts}
                      fill="var(--md-sys-color-surface-container)"
                      stroke={
                        cell.status === 'in_progress' && progressPct === 0
                          ? 'color-mix(in srgb, var(--md-sys-color-primary) 65%, var(--md-sys-color-outline-variant))'
                          : 'var(--md-sys-color-outline-variant)'
                      }
                      strokeWidth={1.5}
                      strokeLinejoin="round"
                    />

                    {/* Partial / Complete Progress Perimeter Ring */}
                    {(progressPct > 0 || cell.status === 'done') && (
                      <polygon
                        points={pts}
                        fill="none"
                        stroke={activeStroke}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        pathLength={100}
                        strokeDasharray={`${
                          cell.status === 'done' ? 100 : progressPct
                        } 100`}
                      />
                    )}
                  </g>
                );
              })}

              {/* Inter-Hexagon Activity Edges */}
              {hiveLayout.edges.map((edge) => (
                <line
                  key={edge.key}
                  x1={edge.x1}
                  y1={edge.y1}
                  x2={edge.x2}
                  y2={edge.y2}
                  stroke={
                    edge.kind === 'done'
                      ? 'var(--m3-status-done)'
                      : edge.kind === 'waiting'
                        ? 'var(--m3-status-waiting)'
                        : 'var(--md-sys-color-primary)'
                  }
                  strokeWidth={1.6}
                  strokeDasharray={edge.kind === 'waiting' ? '4 4' : undefined}
                  markerEnd={
                    edge.kind === 'waiting'
                      ? 'url(#wb-hive-arrow-wait)'
                      : undefined
                  }
                  opacity={0.85}
                />
              ))}
            </svg>

            {/* HTML Overlay for Crisp Bot Canvases & CJK Typography */}
            {hiveLayout.cells.map((cell) => {
              const leftPct =
                ((cell.cx - hiveLayout.minX) / hiveLayout.vbW) * 100;
              const topPct =
                ((cell.cy - hiveLayout.minY) / hiveLayout.vbH) * 100;
              const widthPct = ((HEX_R * 1.56) / hiveLayout.vbW) * 100;
              const shownRoles = cell.roleIds.slice(0, 3);
              const extraCount = cell.roleIds.length - shownRoles.length;

              return (
                <button
                  key={cell.id}
                  type="button"
                  onClick={() => {
                    if (cell.group && onOpenThreadInBoard) {
                      onOpenThreadInBoard(cell.group);
                    }
                  }}
                  style={{
                    left: `${leftPct}%`,
                    top: `${topPct}%`,
                    width: `${widthPct}%`,
                  }}
                  className={`absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center gap-1.5 text-center ${
                    cell.group ? 'cursor-pointer' : 'cursor-default'
                  }`}
                  title={`${cell.title} (${cell.subtitle})`}
                >
                  <div className="w-full px-1">
                    <div
                      className="line-clamp-2 text-[11px] font-semibold leading-tight"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      {cell.title}
                    </div>
                    <div
                      className="wb-tnum mt-0.5 text-[10px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {cell.subtitle}
                    </div>
                  </div>

                  <div className="flex items-center justify-center gap-2 pt-0.5">
                    {shownRoles.map((rid) => {
                      const m = memberMap.get(rid);
                      const act =
                        isLive && m
                          ? getMemberBotActivity(m, runDetail)
                          : 'idle';
                      const rName = getRoleDisplayName(
                        rid,
                        roles,
                        m?.templateRoleId,
                      );
                      return (
                        <div
                          key={rid}
                          className="flex max-w-[44px] flex-col items-center gap-0.5"
                        >
                          <AgentBotAvatar
                            client={m?.effectiveClient ?? 'antigravity'}
                            size={cell.kind === 'coordinator' ? 28 : 22}
                            activity={act}
                            light={isLight}
                            reducedMotion={
                              reducedMotion || act !== 'working'
                            }
                          />
                          {cell.kind === 'group' && (
                            <span
                              className="w-full truncate text-[9.5px]"
                              style={{
                                color: 'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              {rName}
                            </span>
                          )}
                        </div>
                      );
                    })}
                    {extraCount > 0 && (
                      <span
                        className="wb-tnum text-[10px] font-medium"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        +{extraCount}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          /* Mentions Network Mode */
          <div
            className="relative mx-auto w-full max-w-[380px] select-none"
            style={{
              aspectRatio: `${mentionsLayout.vbW} / ${mentionsLayout.vbH}`,
            }}
          >
            <svg
              viewBox={`${mentionsLayout.minX} ${mentionsLayout.minY} ${mentionsLayout.vbW} ${mentionsLayout.vbH}`}
              className="h-full w-full overflow-visible"
            >
              <defs>
                <marker
                  id="wb-mention-arrow-wait"
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 0 1 L 7 4 L 0 7 z"
                    fill="var(--m3-status-waiting)"
                  />
                </marker>
                <marker
                  id="wb-mention-arrow-msg"
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 0 1 L 7 4 L 0 7 z"
                    fill="var(--md-sys-color-primary)"
                  />
                </marker>
              </defs>

              {mentionsLayout.edges.map((edge) => (
                <line
                  key={edge.key}
                  x1={edge.x1}
                  y1={edge.y1}
                  x2={edge.x2}
                  y2={edge.y2}
                  stroke={
                    edge.kind === 'done'
                      ? 'var(--m3-status-done)'
                      : edge.kind === 'waiting'
                        ? 'var(--m3-status-waiting)'
                        : 'var(--md-sys-color-primary)'
                  }
                  strokeWidth={Math.min(2.6, 1.2 + edge.count * 0.25)}
                  strokeDasharray={edge.kind === 'waiting' ? '4 4' : undefined}
                  markerEnd={
                    edge.kind === 'waiting'
                      ? 'url(#wb-mention-arrow-wait)'
                      : edge.kind === 'just_sent'
                        ? 'url(#wb-mention-arrow-msg)'
                        : undefined
                  }
                  opacity={0.85}
                />
              ))}
            </svg>

            {mentionsLayout.nodes.map((node) => {
              const m = memberMap.get(node.roleId);
              const act =
                isLive && m ? getMemberBotActivity(m, runDetail) : 'idle';
              const rName = getRoleDisplayName(
                node.roleId,
                roles,
                m?.templateRoleId,
              );
              const leftPct =
                ((node.x - mentionsLayout.minX) / mentionsLayout.vbW) * 100;
              const topPct =
                ((node.y - mentionsLayout.minY) / mentionsLayout.vbH) * 100;

              return (
                <div
                  key={node.roleId}
                  style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                  className="absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1"
                >
                  <SquareBotAvatar
                    client={m?.effectiveClient ?? 'antigravity'}
                    avatarUrl={getRoleAvatarUrl(
                      node.roleId,
                      roles,
                      m?.templateRoleId,
                    )}
                    name={rName}
                    size={node.isCoord ? 42 : 36}
                    botSize={node.isCoord ? 26 : 22}
                    radius={10}
                    activity={act}
                    isLight={isLight}
                    reducedMotion={reducedMotion}
                    selected={node.isCoord}
                  />
                  <span
                    className="max-w-[68px] truncate text-[10.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  >
                    {rName}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* Scrubbed Post Preview Pill (when scrubbing history) */}
        {!isLive && currentPost && (
          <button
            type="button"
            onClick={() => onSelectSeq?.(currentPost.seq)}
            className="m3-interactive mt-3 flex w-full items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-left text-[11.5px]"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
            }}
          >
            <span className="min-w-0 flex-1 truncate">
              <strong
                className="wb-mono mr-1.5"
                style={{ color: 'var(--md-sys-color-primary)' }}
              >
                #{currentPost.seq}
              </strong>
              <span className="font-medium">
                {getRoleDisplayName(currentPost.authorRole, roles)}:
              </span>{' '}
              <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                {summarizePostBody(currentPost, 60)}
              </span>
            </span>
          </button>
        )}
      </div>

      {/* 3. Legend (matching AGY Graph Legend) */}
      <div
        className="flex shrink-0 flex-wrap items-center gap-4 pt-2 text-[11px]"
        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
      >
        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-block h-[2px] w-3.5 rounded-full"
            style={{ backgroundColor: 'var(--m3-status-done)' }}
          />
          <span>任务完成</span>
        </span>

        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-block h-[2px] w-3.5 rounded-full"
            style={{ backgroundColor: 'var(--md-sys-color-primary)' }}
          />
          <span>最新消息</span>
        </span>

        <span className="inline-flex items-center gap-1.5">
          <svg width="16" height="8" viewBox="0 0 16 8" aria-hidden="true">
            <line
              x1="0"
              y1="4"
              x2="11"
              y2="4"
              stroke="var(--m3-status-waiting)"
              strokeWidth="1.6"
              strokeDasharray="2.5 2.5"
            />
            <path d="M10 1.5 L15 4 L10 6.5 Z" fill="var(--m3-status-waiting)" />
          </svg>
          <span>等待响应</span>
        </span>
      </div>
    </div>
  );
}
