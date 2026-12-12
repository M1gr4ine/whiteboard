import type {
  BoardRunMember,
  RoleProfile,
  SwarmGroupStatus,
} from '@whiteboard/protocol';
import { getRoleDisplayName, parseRoleInstance } from '../../api/format.ts';

export const HEX_R = 88;
export const SQRT3 = Math.sqrt(3);
export const HEX_STEP_R = HEX_R + 24; // Spacious ~41.6-unit channel so inter-hex arrows & streams never squish
export const HEX_LOGICAL_WIDTH = HEX_R * 2;
export const HEX_LOGICAL_HEIGHT = SQRT3 * HEX_R;

/**
 * Inscribed safe content dimensions inside `HEX_LOGICAL_WIDTH x HEX_LOGICAL_HEIGHT`.
 * Guarantees >= 11.5 SVG units of perpendicular clearance from all 6 flat-top hex edges.
 */
export const HEX_SAFE_BOX = {
  maxTopWidth: 100,
  maxBottomWidth: 98,
  maxStackHeight: 86,
} as const;

export type HiveCellDensity = 'full' | 'compact' | 'minimal';

export function resolveHiveCellDensity(
  renderedHexRadiusPx: number,
): HiveCellDensity {
  if (renderedHexRadiusPx >= 50) return 'full';
  if (renderedHexRadiusPx >= 36) return 'compact';
  return 'minimal';
}

/**
 * Curated inner honeycomb slots around Coordinator at `(0, 0)`:
 * - Slots 0..5: 1st ring (all 6 immediate neighbors, 3 columns wide `q in [-1, 1]`).
 * - Slots 6..11: 2nd ring prioritizing vertical slots (`q in [-1, 1]`) so narrow
 *   sidebars stay 3 columns wide instead of shrinking horizontally to 5 columns.
 */
export const AXIAL_RING_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0], // upper-left
  [1, -1], // upper-right
  [0, -1], // top
  [-1, 1], // lower-left
  [1, 0], // lower-right
  [0, 1], // bottom
  [-1, -1], // upper-left-2 (stays within 3 columns)
  [1, -2], // upper-right-2 (stays within 3 columns)
  [-1, 2], // lower-left-2 (stays within 3 columns)
  [1, 1], // lower-right-2 (stays within 3 columns)
  [0, -2], // top-2
  [0, 2], // bottom-2
];

function axialDistance(q: number, r: number): number {
  const s = -q - r;
  return Math.max(Math.abs(q), Math.abs(r), Math.abs(s));
}

/**
 * Generates collision-free axial honeycomb coordinates for ANY number of outer
 * clusters without silently dropping overflow groups beyond a fixed constant.
 */
export function generateAxialRingOffsets(
  count: number,
): Array<readonly [number, number]> {
  if (count <= 0) return [];
  // Retain the public geometric ring ordering while laying out the first
  // three groups as a balanced triangle around the coordinator.
  const placement = [
    AXIAL_RING_OFFSETS[0], AXIAL_RING_OFFSETS[1], AXIAL_RING_OFFSETS[5],
    AXIAL_RING_OFFSETS[2], AXIAL_RING_OFFSETS[3], AXIAL_RING_OFFSETS[4],
    ...AXIAL_RING_OFFSETS.slice(6),
  ];
  if (count <= placement.length) {
    return placement.slice(0, count);
  }

  const out: Array<readonly [number, number]> = [...placement];
  const seen = new Set<string>(['0,0']);
  for (const [q, r] of out) {
    seen.add(`${q},${r}`);
  }

  let maxRing = 2;
  while (out.length < count) {
    const ringCandidates: Array<readonly [number, number]> = [];
    for (let q = -maxRing; q <= maxRing; q++) {
      for (let r = -maxRing; r <= maxRing; r++) {
        if (axialDistance(q, r) !== maxRing) continue;
        const key = `${q},${r}`;
        if (seen.has(key)) continue;
        ringCandidates.push([q, r]);
      }
    }
    // Prefer narrower column spread (`|q|`) first so vertical sidebars stay readable
    ringCandidates.sort((a, b) => {
      const colDiff = Math.abs(a[0]) - Math.abs(b[0]);
      if (colDiff !== 0) return colDiff;
      const ay = Math.abs(a[1] + a[0] / 2);
      const by = Math.abs(b[1] + b[0] / 2);
      return ay - by;
    });

    for (const coord of ringCandidates) {
      seen.add(`${coord[0]},${coord[1]}`);
      out.push(coord);
      if (out.length >= count) break;
    }
    maxRing += 1;
  }

  return out;
}

export interface HiveThreadInput {
  id: string;
  title: string;
  summary: string;
  status: SwarmGroupStatus;
  ownerRoleIds: string[];
  doneCount: number;
  totalCount: number;
}

export interface HiveClusterGroup<
  T extends HiveThreadInput = HiveThreadInput,
> {
  id: string;
  familyKey: string;
  familyTitle: string;
  cellTitle: string;
  subtitle: string;
  status: SwarmGroupStatus;
  baseRoleIds: string[];
  ownerRoleIds: string[];
  /** Completed task count in this Hive cell (always counts tasks, never member count) */
  doneCount: number;
  /** Total task count in this Hive cell (sum across outer cells === threads.length) */
  totalCount: number;
  subGroups: T[];
}

/**
 * A member can participate in several workgroups. A role-only association is
 * usable only when it uniquely identifies one cell; explicit task IDs win.
 */
export function resolveHiveRoleCell<T extends { id: string; roleIds: string[] }>(
  cells: readonly T[], roleId: string, taskId?: string | null,
): T | undefined {
  if (taskId) {
    const exact = cells.find((cell) => cell.id === taskId && cell.roleIds.includes(roleId));
    if (exact) return exact;
    // An explicit but unknown task is not evidence for a different task.
    return undefined;
  }
  const candidates = cells.filter((cell) => cell.roleIds.includes(roleId));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * Resolve a task only from an explicit task ID or an unambiguous reply /
 * supersede ancestry. Missing references, cycles and conflicting ancestors
 * deliberately remain unassociated.
 */
export function resolvePostTaskIds(posts: readonly {
  seq: number; taskId?: string | null; replyToSeq?: number | null; supersedesSeq?: number | null;
  status?: string; isDeadChain?: boolean;
}[]): Map<number, string> {
  type Post = typeof posts[number];
  const bySeq = new Map<number, Post | null>();
  for (const post of posts) {
    if (post.status === 'retracted' || post.isDeadChain) {
      bySeq.set(post.seq, null);
      continue;
    }
    const prior = bySeq.get(post.seq);
    if (prior === undefined) bySeq.set(post.seq, post);
    else if (!prior || prior.taskId !== post.taskId || prior.replyToSeq !== post.replyToSeq || prior.supersedesSeq !== post.supersedesSeq) {
      bySeq.set(post.seq, null);
    }
  }
  const cache = new Map<number, string | null>();
  const resolve = (root: number) => {
    const active = new Set<number>();
    const stack: Array<{ seq: number; parents?: number[] }> = [{ seq: root }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (cache.has(frame.seq)) { active.delete(frame.seq); stack.pop(); continue; }
      const post = bySeq.get(frame.seq);
      if (!post) { cache.set(frame.seq, null); stack.pop(); continue; }
      if (post.taskId) { cache.set(frame.seq, post.taskId); stack.pop(); continue; }
      if (!frame.parents) {
        frame.parents = [...new Set([post.replyToSeq, post.supersedesSeq].filter((value): value is number => value != null))];
        if (!frame.parents.length) { cache.set(frame.seq, null); stack.pop(); continue; }
        active.add(frame.seq);
        for (const parent of frame.parents) {
          if (active.has(parent)) cache.set(parent, null);
          else if (!cache.has(parent)) stack.push({ seq: parent });
        }
      } else {
        const ids = frame.parents.map((parent) => cache.get(parent) ?? null);
        cache.set(frame.seq, ids.every((id) => id && id === ids[0]) ? ids[0] : null);
        active.delete(frame.seq);
        stack.pop();
      }
    }
  };
  const result = new Map<number, string>();
  for (const seq of bySeq.keys()) {
    resolve(seq);
    const task = cache.get(seq);
    if (task) result.set(seq, task);
  }
  return result;
}

/** Keep each workgroup's slot based on its first recorded plan appearance. */
export function mergeHiveGroupOrder(
  prior: readonly string[],
  snapshots: readonly { seq: number; ids: readonly string[] }[],
  current: readonly string[],
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const append = (values: readonly string[]) => {
    for (const id of values) if (!seen.has(id)) { seen.add(id); ids.push(id); }
  };
  if (snapshots.length) {
    for (const snapshot of [...snapshots].sort((a, b) => a.seq - b.seq)) append(snapshot.ids);
    append(prior);
  } else append(prior);
  append(current);
  return ids;
}

/** Map retained and merged group/child IDs to the visible root workgroup. */
export function mapHiveTaskRoots(groups: readonly {
  id: string; mergedInto?: string; children?: readonly { id: string }[];
}[]): Map<string, string> {
  const roots = new Map<string, string>();
  for (const group of groups) {
    const root = group.mergedInto ?? group.id;
    roots.set(group.id, root);
    for (const child of group.children ?? []) roots.set(child.id, root);
  }
  return roots;
}

/** Latest recorded snapshot at or before a frame; array order is immaterial. */
export function resolvePlanSnapshot<T>(
  posts: readonly { seq: number; planSnapshot?: T | null; status?: string; isDeadChain?: boolean }[], maxSeq: number,
): T | undefined {
  let selected: { seq: number; planSnapshot?: T | null } | undefined;
  for (const post of posts) {
    if (post.seq <= maxSeq && post.status !== 'retracted' && !post.isDeadChain
      && post.planSnapshot && (!selected || post.seq > selected.seq)) selected = post;
  }
  return selected?.planSnapshot ?? undefined;
}

export interface HiveEdgeGeometry {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx: number;
  cy: number;
  curved: boolean;
  /** True when no non-crossing path exists without slicing through an unrelated hex cell */
  occluded: boolean;
  d: string;
}

export function axialToPixel(q: number, r: number): { x: number; y: number } {
  return {
    x: 1.5 * HEX_STEP_R * q,
    y: SQRT3 * HEX_STEP_R * (r + q / 2),
  };
}

export function flatHexPoints(cx: number, cy: number, radius: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return pts.join(' ');
}

/**
 * Exact distance from a flat-top hexagon's center to its perimeter along `angleRad`.
 * Minimum is `(sqrt(3)/2) * radius` (at 30 deg + k*60 deg); maximum is `radius` (at k*60 deg).
 */
export function hexRayRadius(angleRad: number, radius = HEX_R): number {
  const apothem = (SQRT3 / 2) * radius;
  let maxProj = 0;
  for (let k = 0; k < 6; k++) {
    const normalAngle = Math.PI / 6 + (Math.PI / 3) * k;
    const proj = Math.cos(angleRad - normalAngle);
    if (proj > maxProj) maxProj = proj;
  }
  return maxProj > 1e-6 ? apothem / maxProj : radius;
}

/**
 * Verifies whether `(dx, dy)` relative to a flat-top hexagon's center lies strictly
 * inside all 6 edges with at least `insetMargin` perpendicular clearance.
 */
export function isPointInsideFlatHex(
  dx: number,
  dy: number,
  radius = HEX_R,
  insetMargin = 0,
): boolean {
  const apothem = (SQRT3 / 2) * radius - insetMargin;
  if (apothem <= 0) return false;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absY > apothem + 1e-6) return false;
  if ((SQRT3 / 2) * absX + 0.5 * absY > apothem + 1e-6) return false;
  return true;
}

const CURVE_SAMPLE_TS = [
  0.08, 0.16, 0.25, 0.34, 0.42, 0.5, 0.58, 0.66, 0.75, 0.84, 0.92,
] as const;

/**
 * Routes an inter-cell connector so endpoints stop strictly outside source/target hex
 * borders (`trimRadius >= HEX_R`) and genuinely avoids crossing unrelated hex cells.
 * If every candidate detour still intersects another cell, sets `occluded: true` so the
 * UI omits the cross-cell line rather than drawing over (or hiding behind) unrelated cells.
 */
export function buildHiveEdgePath(
  from: { cx: number; cy: number; id: string },
  to: { cx: number; cy: number; id: string },
  obstacles: ReadonlyArray<{ cx: number; cy: number; id: string }>,
  trimRadius = HEX_R + 3,
  options?: {
    endTrimRadius?: number;
    initialBend?: number;
  },
): HiveEdgeGeometry {
  const dx = to.cx - from.cx;
  const dy = to.cy - from.cy;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;

  const midX = (from.cx + to.cx) / 2;
  const midY = (from.cy + to.cy) / 2;

  const otherCells = obstacles.filter(
    (o) => o.id !== from.id && o.id !== to.id,
  );

  // Seal each unrelated cell's honeycomb slot territory (`HEX_STEP_R - 2`) so cross-hive
  // detours route cleanly around the outer perimeter instead of threading internal alleys.
  const obstacleTerritoryRadius = Math.max(HEX_R + 1.5, HEX_STEP_R - 2);
  const resolvedEndTrimRadius = options?.endTrimRadius ?? trimRadius;
  const firstBend = options?.initialBend ?? 0;

  const candidateBends = [
    firstBend,
    ...(firstBend !== 0 ? [0] : []),
    HEX_STEP_R * 1.45,
    -HEX_STEP_R * 1.45,
    HEX_STEP_R * 2.25,
    -HEX_STEP_R * 2.25,
    HEX_STEP_R * 3.1,
    -HEX_STEP_R * 3.1,
  ];

  const evaluateCandidate = (bend: number) => {
    const curved = Math.abs(bend) > 1;
    const cx = midX + nx * bend;
    const cy = midY + ny * bend;

    const startAngle = curved
      ? Math.atan2(cy - from.cy, cx - from.cx)
      : Math.atan2(dy, dx);
    const endAngle = curved
      ? Math.atan2(cy - to.cy, cx - to.cx)
      : Math.atan2(-dy, -dx);

    const startTrim = hexRayRadius(startAngle, trimRadius);
    const endTrim = hexRayRadius(endAngle, resolvedEndTrimRadius);

    const x1 = from.cx + Math.cos(startAngle) * startTrim;
    const y1 = from.cy + Math.sin(startAngle) * startTrim;
    const x2 = to.cx + Math.cos(endAngle) * endTrim;
    const y2 = to.cy + Math.sin(endAngle) * endTrim;

    let collides = false;
    for (const t of CURVE_SAMPLE_TS) {
      const bx = curved
        ? (1 - t) * (1 - t) * x1 + 2 * (1 - t) * t * cx + t * t * x2
        : x1 + (x2 - x1) * t;
      const by = curved
        ? (1 - t) * (1 - t) * y1 + 2 * (1 - t) * t * cy + t * t * y2
        : y1 + (y2 - y1) * t;

      for (const obs of otherCells) {
        if (
          isPointInsideFlatHex(
            bx - obs.cx,
            by - obs.cy,
            obstacleTerritoryRadius,
            0,
          )
        ) {
          collides = true;
          break;
        }
      }
      if (collides) break;
    }

    const d = curved
      ? `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
      : `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`;

    return { x1, y1, x2, y2, cx, cy, curved, occluded: collides, d };
  };

  let fallback: HiveEdgeGeometry | null = null;
  for (const bend of candidateBends) {
    const res = evaluateCandidate(bend);
    if (!fallback) fallback = res;
    if (!res.occluded) {
      return res;
    }
  }

  return fallback!;
}

/**
 * Strips repetitive wave/phase prefixes for inside-hexagon compact display
 * while keeping full titles intact in sub-task lists and tooltips.
 */
export function compactHexTitle(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/^(?:Wave|Phase|Stage)\s*\d+[A-Za-z]?\s*[:：\-—·]\s*/i, '')
    .replace(/^(?:第?[一二三四五六七八九十\d]+[波轮阶段步])\s*[:：\-—·]\s*/, '')
    .trim();
  return cleaned || rawTitle.trim();
}

export function resolveHiveBaseRoleId(
  roleId: string,
  roles?: readonly RoleProfile[],
  memberMap?: ReadonlyMap<string, Pick<BoardRunMember, 'templateRoleId'>>,
): string {
  const normalized = roleId.trim().toLowerCase();
  if (memberMap && memberMap.has(roleId)) {
    const tpl = memberMap.get(roleId)?.templateRoleId?.trim().toLowerCase();
    return tpl || normalized;
  }
  if (memberMap && memberMap.has(normalized)) {
    const tpl = memberMap.get(normalized)?.templateRoleId?.trim().toLowerCase();
    return tpl || normalized;
  }
  return parseRoleInstance(normalized, roles, null).baseRoleId;
}

/**
 * Clusters fine-grained `swarmPlan.groups` into role-family Hive cells so multiple
 * waves or clones of the same role family (e.g. `@backend-1` Wave 4A, `@backend-2`
 * Wave 4A, `@backend-1` Wave 4B) share ONE honeycomb cell while retaining per-task
 * progress in `subGroups`.
 *
 * Every outer Hive cell counts **tasks** (`doneTasks / totalTasks`), never member count,
 * so the sum of outer cell task totals equals the center Coordinator's total task count.
 */
export function clusterHiveThreadGroups<T extends HiveThreadInput>(
  threads: readonly T[],
  roles: readonly RoleProfile[] = [],
  members: ReadonlyArray<Pick<BoardRunMember, 'roleId' | 'templateRoleId'>> = [],
): HiveClusterGroup<T>[] {
  if (threads.length === 0) return [];

  const memberMap = new Map(members.map((m) => [m.roleId, m]));

  interface MutableBucket {
    familyKey: string;
    baseRoleIds: string[];
    ownerRoleIds: string[];
    subGroups: T[];
  }

  const buckets = new Map<string, MutableBucket>();

  for (const group of threads) {
    const orderedBases: string[] = [];
    for (const rid of group.ownerRoleIds) {
      const base = resolveHiveBaseRoleId(rid, roles, memberMap);
      if (!orderedBases.includes(base)) {
        orderedBases.push(base);
      }
    }
    if (orderedBases.length === 0) {
      orderedBases.push('worker');
    }

    const familyKey = [...orderedBases].sort().join('+');
    let bucket = buckets.get(familyKey);
    if (!bucket) {
      bucket = {
        familyKey,
        baseRoleIds: orderedBases,
        ownerRoleIds: [],
        subGroups: [],
      };
      buckets.set(familyKey, bucket);
    } else {
      for (const b of orderedBases) {
        if (!bucket.baseRoleIds.includes(b)) {
          bucket.baseRoleIds.push(b);
        }
      }
    }

    for (const rid of group.ownerRoleIds) {
      if (!bucket.ownerRoleIds.includes(rid)) {
        bucket.ownerRoleIds.push(rid);
      }
    }
    bucket.subGroups.push(group);
  }

  const result: HiveClusterGroup<T>[] = [];

  for (const bucket of buckets.values()) {
    const { familyKey, baseRoleIds, ownerRoleIds, subGroups } = bucket;
    const familyTitle = baseRoleIds
      .map((b) => getRoleDisplayName(b, roles))
      .join(' · ');

    const totalTasks = subGroups.length;
    const doneTasks = subGroups.filter((g) => g.status === 'done').length;
    const hasBlocked = subGroups.some((g) => g.status === 'blocked');
    const hasActive = subGroups.some((g) => g.status === 'in_progress');

    const status: SwarmGroupStatus =
      subGroups.length === 1
        ? subGroups[0].status
        : hasBlocked
          ? 'blocked'
          : doneTasks >= totalTasks
            ? 'done'
            : hasActive || doneTasks > 0
              ? 'in_progress'
              : 'pending';

    if (subGroups.length === 1) {
      const single = subGroups[0];
      result.push({
        id: single.id,
        familyKey,
        familyTitle,
        cellTitle: compactHexTitle(single.title),
        subtitle: `${doneTasks}/${totalTasks} 项`,
        status,
        baseRoleIds,
        ownerRoleIds,
        doneCount: doneTasks,
        totalCount: totalTasks,
        subGroups,
      });
      continue;
    }

    result.push({
      id: `hive-family-${familyKey}`,
      familyKey,
      familyTitle,
      cellTitle: familyTitle,
      subtitle: `${doneTasks}/${totalTasks} 项`,
      status,
      baseRoleIds,
      ownerRoleIds,
      doneCount: doneTasks,
      totalCount: totalTasks,
      subGroups,
    });
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* Directional Message Flow & Flight Deduplication (#39 / #42 / #47)          */
/* -------------------------------------------------------------------------- */

export const HIVE_DOT_DURATION_MS = 1800;
export const MENTIONS_DOT_DURATION_MS = 900;
export const MENTIONS_HIGHLIGHT_DURATION_MS = 1800;
export const LIVE_BURST_SKIP_THRESHOLD = 3;
export const STALE_LIVE_EVENT_MAX_AGE_MS = 30_000;
const CLOCK_SKEW_TOLERANCE_MS = 20;

export interface GraphPostLike {
  seq: number;
  authorRole: string;
  mentions: readonly string[];
  explicitMentions?: boolean;
  replyToSeq?: number | null;
  createdAtMs?: number;
  isReconnectCatchup?: boolean;
}

export interface GraphFlightLike {
  flightId: string;
  runId: string;
  fromPostSeq: number;
  fromRoleId: string;
  toRoleId: string;
  timestampMs?: number;
  revision?: number;
  isReconnectCatchup?: boolean;
}

export interface GraphDirectedDelivery {
  seq: number;
  fromRoleId: string;
  toRoleId: string;
  token: string;
}

export interface StableHiveEdgeIdentity {
  pairKey: string;
  key: string;
  domId: string;
  liveAnimToken: string;
}

/**
 * Produces deterministic React `key`, SVG `<path id>`, and single-shot `animToken`
 * for a directed Hive cell pair `(fromCellId -> toCellId)` so an SSE `FlightTriggered`
 * event followed 30-100ms later by its `BoardPost` snapshot NEVER remounts the SVG
 * `<animateMotion>` node or interrupts the 0.7s travelling dot (#47 P1-3).
 */
export function makeStableHiveEdgeIdentity(
  svgScopeId: string,
  runId: string,
  fromCellId: string,
  toCellId: string,
  seq: number,
): StableHiveEdgeIdentity {
  const pairKey = `${fromCellId}->${toCellId}`;
  const safePairId = pairKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  return {
    pairKey,
    key: `hive-edge-${pairKey}`,
    domId: `${svgScopeId}_he_${safePairId}`,
    liveAnimToken: `${runId}:hive:${seq}:${pairKey}`,
  };
}

export interface GraphMotionTracker {
  runId: string | null;
  initialized: boolean;
  /** Initial snapshot watermark at mount / last reconnect boundary */
  boundarySeq: number;
  /** Timestamp watermark (`ms`) separating pre-mount / reconnect history from live arrivals */
  liveSinceMs: number;
  highWaterSeq: number;
  wasReconnecting: boolean;
  seenFlightKeys: Set<string>;
  animatedPostEdgeKeys: Set<string>;
  lastReplayHiveSeq: number | null;
  lastReplayMentionsSeq: number | null;
}

export function createGraphMotionTracker(): GraphMotionTracker {
  return {
    runId: null,
    initialized: false,
    boundarySeq: 0,
    liveSinceMs: 0,
    highWaterSeq: 0,
    wasReconnecting: false,
    seenFlightKeys: new Set(),
    animatedPostEdgeKeys: new Set(),
    lastReplayHiveSeq: null,
    lastReplayMentionsSeq: null,
  };
}

function addBounded(set: Set<string>, key: string, max = 320): void {
  set.add(key);
  if (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

/**
 * Resolves directed recipient roles on the graph for a board post.
 * - Ignores non-graph authors (`user`, `system`) so phantom nodes are never invented (#42).
 * - Recognizes both raw `@all` and protocol-normalized `at-all` (`defaults.ts:508`, #47 P1-1).
 * - Matches `engine/src/timeliness.ts:364` (`isPostAddressedToRole`): ONLY a valid enrolled
 *   target role mention (`role !== post.authorRole && validGraphRoles.has(role)`, or `at-all`)
 *   overrides `replyToSeq`; non-role mentions like `@user`, self-mentions, or unknown `@foo`
 *   still preserve `replyToSeq` routing (#47 P1-1).
 */
export function resolvePostDirectedTargets(
  post: GraphPostLike,
  validGraphRoles: ReadonlySet<string>,
  authorBySeq?: ReadonlyMap<number, string>,
): string[] {
  if (!validGraphRoles.has(post.authorRole)) return [];

  const targets: string[] = [];
  let hasValidTargetRoleMention = false;

  for (const raw of post.mentions) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;

    if (trimmed === 'at-all' || trimmed === '@all') {
      hasValidTargetRoleMention = true;
      for (const candidate of validGraphRoles) {
        if (candidate !== post.authorRole && !targets.includes(candidate)) {
          targets.push(candidate);
        }
      }
      continue;
    }

    if (!trimmed.startsWith('@')) continue;
    const tag = trimmed.slice(1);
    if (!tag || tag === post.authorRole || !validGraphRoles.has(tag)) {
      continue;
    }

    hasValidTargetRoleMention = true;
    if (!targets.includes(tag)) {
      targets.push(tag);
    }
  }

  if (
    !hasValidTargetRoleMention &&
    !post.explicitMentions &&
    post.replyToSeq !== null &&
    post.replyToSeq !== undefined &&
    authorBySeq
  ) {
    const replyAuthor = authorBySeq.get(post.replyToSeq);
    if (
      replyAuthor &&
      replyAuthor !== post.authorRole &&
      validGraphRoles.has(replyAuthor) &&
      !targets.includes(replyAuthor)
    ) {
      targets.push(replyAuthor);
    }
  }

  return targets;
}

function isFreshLiveEvent(
  eventTimestampMs: number | undefined,
  eventSeq: number,
  tracker: GraphMotionTracker,
  nowMs: number,
): boolean {
  if (typeof eventTimestampMs === 'number' && Number.isFinite(eventTimestampMs)) {
    // Reject events created before the live mount/reconnect boundary or older than 4.5s
    if (eventTimestampMs + CLOCK_SKEW_TOLERANCE_MS < tracker.liveSinceMs) {
      return false;
    }
    if (nowMs - eventTimestampMs > STALE_LIVE_EVENT_MAX_AGE_MS) {
      return false;
    }
    return true;
  }
  // When unit-test stubs omit timestamps, reject events whose post seq predates
  // the mount/reconnect boundary while allowing post-mount out-of-order seqs (#47 P1-2).
  return eventSeq > tracker.boundarySeq;
}

/**
 * Advances live graph motion state and returns newly arrived role-to-role deliveries:
 * - Pre-seeds mount & reconnect boundaries (`boundarySeq` + `liveSinceMs`) so tab switches
 *   and SSE / `changes` reconnect history catch-ups never replay old flights (#42 / #47 P1-2),
 *   while genuinely fresh delayed doorbells (`fromPostSeq < highWaterSeq` with fresh
 *   `timestampMs >= liveSinceMs`) DO animate!
 * - Deduplicates `FlightTriggered` (`runId + flightId`) against `BoardPost` (`fromPostSeq`)
 *   so doorbell-backed messages never double-play while non-flight posts still animate.
 * - Handles multi-recipient batches without slicing to 2, caps reconnect bursts, and suppresses
 *   motion completely when `reducedMotion` is active.
 */
export function stepLiveGraphDeliveries(
  tracker: GraphMotionTracker,
  input: {
    runId: string;
    posts: readonly GraphPostLike[];
    flightEvents: readonly GraphFlightLike[];
    validGraphRoles: ReadonlySet<string>;
    authorBySeq: ReadonlyMap<number, string>;
    reducedMotion: boolean;
    nowMs?: number;
    isReconnecting?: boolean;
    isReconnectCatchup?: boolean;
  },
): GraphDirectedDelivery[] {
  const {
    runId,
    posts,
    flightEvents,
    validGraphRoles,
    authorBySeq,
    reducedMotion,
    isReconnecting = false,
    isReconnectCatchup = false,
  } = input;
  const catchingUp = Boolean(isReconnecting || isReconnectCatchup);
  const nowMs = input.nowMs ?? Date.now();

  let maxSeq = 0;
  let maxKnownTs = nowMs;
  for (const p of posts) {
    if (p.seq > maxSeq) maxSeq = p.seq;
    if (typeof p.createdAtMs === 'number' && p.createdAtMs > maxKnownTs) {
      maxKnownTs = p.createdAtMs;
    }
  }
  for (const fl of flightEvents) {
    if (
      fl.runId === runId &&
      typeof fl.timestampMs === 'number' &&
      fl.timestampMs > maxKnownTs
    ) {
      maxKnownTs = fl.timestampMs;
    }
  }

  const seedBoundary = () => {
    tracker.runId = runId;
    tracker.initialized = true;
    tracker.boundarySeq = maxSeq;
    tracker.liveSinceMs = maxKnownTs;
    tracker.highWaterSeq = maxSeq;
    tracker.wasReconnecting = catchingUp;
    for (const fl of flightEvents) {
      if (fl.runId !== runId) continue;
      addBounded(tracker.seenFlightKeys, `${runId}:${fl.flightId}`);
      addBounded(
        tracker.animatedPostEdgeKeys,
        `${runId}:seq:${fl.fromPostSeq}:${fl.fromRoleId}->${fl.toRoleId}`,
      );
    }
    const latestPost = posts.find((p) => p.seq === maxSeq);
    if (latestPost && latestPost.seq > 1) {
      for (const toRoleId of resolvePostDirectedTargets(
        latestPost,
        validGraphRoles,
        authorBySeq,
      )) {
        addBounded(
          tracker.animatedPostEdgeKeys,
          `${runId}:seq:${latestPost.seq}:${latestPost.authorRole}->${toRoleId}`,
        );
      }
    }
  };

  if (!tracker.initialized || tracker.runId !== runId) {
    tracker.seenFlightKeys.clear();
    tracker.animatedPostEdgeKeys.clear();
    tracker.lastReplayHiveSeq = null;
    tracker.lastReplayMentionsSeq = null;
    seedBoundary();
    return [];
  }

  // Deterministic reconnect catch-up boundary (#61 / #62): spans `reconnecting -> connecting ->
  // onopen -> initial replay batch` until `event: synced` (or first MCP `changes` batch) clears it.
  if (catchingUp) {
    tracker.wasReconnecting = true;
    if (maxSeq > tracker.highWaterSeq) tracker.highWaterSeq = maxSeq;
    if (maxSeq > tracker.boundarySeq) tracker.boundarySeq = maxSeq;
    tracker.liveSinceMs = Math.max(tracker.liveSinceMs, nowMs);
    for (const fl of flightEvents) {
      if (fl.runId === runId) {
        addBounded(tracker.seenFlightKeys, `${runId}:${fl.flightId}`);
        addBounded(
          tracker.animatedPostEdgeKeys,
          `${runId}:seq:${fl.fromPostSeq}:${fl.fromRoleId}->${fl.toRoleId}`,
        );
      }
    }
    return [];
  }

  if (tracker.wasReconnecting) {
    tracker.wasReconnecting = false;
    tracker.liveSinceMs = Math.max(tracker.liveSinceMs, nowMs);
  }

  const deliveries: GraphDirectedDelivery[] = [];

  // 1. Process unseen FlightTriggered events for this run, filtering historical catch-up
  for (const fl of flightEvents) {
    if (fl.runId !== runId) continue;
    const fKey = `${runId}:${fl.flightId}`;
    if (tracker.seenFlightKeys.has(fKey)) continue;
    addBounded(tracker.seenFlightKeys, fKey);

    if (fl.isReconnectCatchup) {
      addBounded(
        tracker.animatedPostEdgeKeys,
        `${runId}:seq:${fl.fromPostSeq}:${fl.fromRoleId}->${fl.toRoleId}`,
      );
      continue;
    }

    if (
      !validGraphRoles.has(fl.fromRoleId) ||
      !validGraphRoles.has(fl.toRoleId) ||
      fl.fromRoleId === fl.toRoleId
    ) {
      continue;
    }

    if (!isFreshLiveEvent(fl.timestampMs, fl.fromPostSeq, tracker, nowMs)) {
      continue;
    }

    const peKey = `${runId}:seq:${fl.fromPostSeq}:${fl.fromRoleId}->${fl.toRoleId}`;
    if (tracker.animatedPostEdgeKeys.has(peKey)) continue;
    addBounded(tracker.animatedPostEdgeKeys, peKey);

    if (!reducedMotion) {
      deliveries.push({
        seq: fl.fromPostSeq,
        fromRoleId: fl.fromRoleId,
        toRoleId: fl.toRoleId,
        token: peKey,
      });
    }
  }

  // 2. Process newly arrived posts beyond highWaterSeq (filtering catch-up + burst cap)
  const newPosts = posts.filter(
    (p) => p.seq > tracker.highWaterSeq && p.seq > 1,
  );
  if (newPosts.length > 0) {
    const freshNewPosts = newPosts.filter(
      (p) =>
        !p.isReconnectCatchup &&
        isFreshLiveEvent(p.createdAtMs, p.seq, tracker, nowMs),
    );
    const candidates =
      freshNewPosts.length > LIVE_BURST_SKIP_THRESHOLD
        ? [freshNewPosts[freshNewPosts.length - 1]]
        : freshNewPosts;

    for (const p of candidates) {
      const targets = resolvePostDirectedTargets(
        p,
        validGraphRoles,
        authorBySeq,
      );
      for (const toRoleId of targets) {
        const peKey = `${runId}:seq:${p.seq}:${p.authorRole}->${toRoleId}`;
        if (tracker.animatedPostEdgeKeys.has(peKey)) continue;
        addBounded(tracker.animatedPostEdgeKeys, peKey);
        if (!reducedMotion) {
          deliveries.push({
            seq: p.seq,
            fromRoleId: p.authorRole,
            toRoleId,
            token: peKey,
          });
        }
      }
    }

    tracker.highWaterSeq = maxSeq;
  }

  return deliveries;
}

/**
 * Determines whether timeline scrub/replay should trigger a single-shot travelling dot
 * for `currentSeq` without re-triggering on polls, resizes, or unrelated re-renders.
 */
export function stepReplaySeqTrigger(
  tracker: GraphMotionTracker,
  mode: 'hive' | 'mentions',
  currentSeq: number | null,
  isLive: boolean,
  reducedMotion: boolean,
): boolean {
  if (isLive) {
    tracker.lastReplayHiveSeq = null;
    tracker.lastReplayMentionsSeq = null;
    return false;
  }
  const prev =
    mode === 'hive'
      ? tracker.lastReplayHiveSeq
      : tracker.lastReplayMentionsSeq;
  if (mode === 'hive') {
    tracker.lastReplayHiveSeq = currentSeq;
  } else {
    tracker.lastReplayMentionsSeq = currentSeq;
  }
  if (reducedMotion || currentSeq === null || currentSeq <= 1) {
    return false;
  }
  return prev !== currentSeq;
}

/* -------------------------------------------------------------------------- */
/* Silky Source-to-Target Sweeping Arrow Geometry & Easing                    */
/* -------------------------------------------------------------------------- */

export interface EdgeCurveControlPoints {
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  x2: number;
  y2: number;
  curved: boolean;
}

export interface EdgeArcSample {
  x: number;
  y: number;
  angleDeg: number;
}

export interface EdgeArcSampler {
  totalLength: number;
  start: EdgeArcSample;
  end: EdgeArcSample;
  sampleAt: (arcFrac: number) => EdgeArcSample;
}

/**
 * Builds an arc-length parameterized sampler for a straight or quadratic Bezier edge
 * so a moving tip arrowhead stays sub-pixel locked to SVG `pathLength="100"` `stroke-dashoffset`.
 */
export function buildEdgeArcSampler(
  geom: EdgeCurveControlPoints,
): EdgeArcSampler {
  const { x1, y1, cx, cy, x2, y2, curved } = geom;

  if (!curved) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const totalLength = Math.hypot(dx, dy) || 1;
    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    const start: EdgeArcSample = { x: x1, y: y1, angleDeg };
    const end: EdgeArcSample = { x: x2, y: y2, angleDeg };
    return {
      totalLength,
      start,
      end,
      sampleAt(rawFrac: number): EdgeArcSample {
        const f = rawFrac <= 0 ? 0 : rawFrac >= 1 ? 1 : rawFrac;
        return {
          x: x1 + dx * f,
          y: y1 + dy * f,
          angleDeg,
        };
      },
    };
  }

  const STEPS = 36;
  const ts = new Float64Array(STEPS + 1);
  const cum = new Float64Array(STEPS + 1);
  let prevX = x1;
  let prevY = y1;
  let acc = 0;

  for (let i = 1; i <= STEPS; i++) {
    const t = i / STEPS;
    const mt = 1 - t;
    const bx = mt * mt * x1 + 2 * mt * t * cx + t * t * x2;
    const by = mt * mt * y1 + 2 * mt * t * cy + t * t * y2;
    acc += Math.hypot(bx - prevX, by - prevY);
    ts[i] = t;
    cum[i] = acc;
    prevX = bx;
    prevY = by;
  }

  const totalLength = acc || 1;
  const evalAtT = (t: number): EdgeArcSample => {
    const mt = 1 - t;
    const x = mt * mt * x1 + 2 * mt * t * cx + t * t * x2;
    const y = mt * mt * y1 + 2 * mt * t * cy + t * t * y2;
    const tx = 2 * mt * (cx - x1) + 2 * t * (x2 - cx);
    const ty = 2 * mt * (cy - y1) + 2 * t * (y2 - cy);
    const angleDeg =
      Math.abs(tx) + Math.abs(ty) > 1e-6
        ? (Math.atan2(ty, tx) * 180) / Math.PI
        : (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
    return { x, y, angleDeg };
  };

  const start = evalAtT(0);
  const end = evalAtT(1);

  return {
    totalLength,
    start,
    end,
    sampleAt(rawFrac: number): EdgeArcSample {
      if (rawFrac <= 0) return start;
      if (rawFrac >= 1) return end;
      const target = rawFrac * totalLength;
      let lo = 0;
      let hi = STEPS;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] <= target) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const segStart = cum[lo];
      const segSpan = cum[hi] - segStart;
      const local = segSpan > 1e-6 ? (target - segStart) / segSpan : 0;
      const t = ts[lo] + (ts[hi] - ts[lo]) * local;
      return evalAtT(t);
    },
  };
}

export function solveCubicBezier(
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  x: number,
): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  const cx = 3 * p1x;
  const bx = 3 * (p2x - p1x) - cx;
  const ax = 1 - cx - bx;

  const cy = 3 * p1y;
  const by = 3 * (p2y - p1y) - cy;
  const ay = 1 - cy - by;

  const sampleX = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sampleSlopeX = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  const sampleY = (t: number) => ((ay * t + by) * t + cy) * t;

  let t = x;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(t) - x;
    if (Math.abs(err) < 1e-6) break;
    const slope = sampleSlopeX(t);
    if (Math.abs(slope) < 1e-6) break;
    t -= err / slope;
  }

  if (t < 0 || t > 1 || Math.abs(sampleX(t) - x) > 1e-4) {
    let lo = 0;
    let hi = 1;
    t = x;
    for (let i = 0; i < 10; i++) {
      const cur = sampleX(t);
      if (Math.abs(cur - x) < 1e-6) break;
      if (cur < x) lo = t;
      else hi = t;
      t = 0.5 * (lo + hi);
    }
  }

  return sampleY(t);
}

export interface SilkyArrowSweepFrame {
  headFrac: number;
  tailFrac: number;
  /** SVG `stroke-dashoffset` for `<path pathLength="100" strokeDasharray="100 200">` */
  dashOffset: number;
  shaftOpacity: number;
  headOpacity: number;
  /** `[0..1]` arrival ring progress right when the arrowhead tip lands at Target, or `null` */
  arrivalRingProgress: number | null;
}

/**
 * Evaluates a silky source-to-target extending arrow frame:
 * - `loop === false` (one-shot live completion or timeline replay): draws smoothly from
 *   Source (`0%`) to Target (`100%`) with the arrowhead riding at the leading tip, then freezes at `100%`.
 * - `loop === true` (active live flow / awaiting response): smoothly extends from Source (`0%`)
 *   to Target (`100%`), holds the full arrow briefly so direction reads effortlessly, then
 *   glides the tail smoothly into Target before starting the next sweep.
 */
export function evaluateSilkyArrowSweep(
  progress: number,
  loop: boolean,
  totalLength = 40,
): SilkyArrowSweepFrame {
  const safeLen = Math.max(12, totalLength);

  if (!loop) {
    if (progress <= 0) {
      return {
        headFrac: 0,
        tailFrac: 0,
        dashOffset: 100,
        shaftOpacity: 0,
        headOpacity: 0,
        arrivalRingProgress: null,
      };
    }
    const clamped = progress >= 1 ? 1 : progress;
    const u =
      clamped >= 1 ? 1 : solveCubicBezier(0.26, 0.08, 0.16, 1.0, clamped);
    const drawnUnits = u * safeLen;
    const headOpacity = Math.min(1, drawnUnits / 6.5);
    const shaftOpacity = Math.min(0.95, 0.22 + (drawnUnits / 5) * 0.73);
    const arrivalRingProgress =
      progress >= 0.9 && progress <= 1.62 ? (progress - 0.9) / 0.72 : null;

    return {
      headFrac: u,
      tailFrac: 0,
      dashOffset: 100 * (1 - u),
      shaftOpacity,
      headOpacity,
      arrivalRingProgress,
    };
  }

  const tau = ((progress % 1) + 1) % 1;

  // Phase 1 (0.00 -> 0.52): Silky extension from Source (`这头`) to Target (`那头`)
  if (tau <= 0.52) {
    const p1 = tau / 0.52;
    const u = solveCubicBezier(0.28, 0.06, 0.16, 1.0, p1);
    const drawnUnits = u * safeLen;
    return {
      headFrac: u,
      tailFrac: 0,
      dashOffset: 100 * (1 - u),
      shaftOpacity: Math.min(0.95, 0.2 + (drawnUnits / 5) * 0.75),
      headOpacity: Math.min(1, drawnUnits / 6.5),
      arrivalRingProgress: tau >= 0.48 ? (tau - 0.48) / 0.26 : null,
    };
  }

  // Phase 2 (0.52 -> 0.65): Full-span arrow hold connecting Source directly to Target
  if (tau <= 0.65) {
    return {
      headFrac: 1,
      tailFrac: 0,
      dashOffset: 0,
      shaftOpacity: 0.95,
      headOpacity: 1,
      arrivalRingProgress: (tau - 0.48) / 0.26,
    };
  }

  // Phase 3 (0.65 -> 0.96): Silky tail absorption into Target while head holds at Target
  if (tau < 0.96) {
    const p3 = (tau - 0.65) / 0.31;
    const v = solveCubicBezier(0.4, 0.0, 0.2, 1.0, p3);
    const rawFade = p3 <= 0.42 ? 1 : 1 - (p3 - 0.42) / 0.58;
    const fade = rawFade * rawFade * (3 - 2 * rawFade);
    return {
      headFrac: 1,
      tailFrac: v,
      dashOffset: -100 * v,
      shaftOpacity: 0.95 * fade,
      headOpacity: fade,
      arrivalRingProgress: tau <= 0.74 ? (tau - 0.48) / 0.26 : null,
    };
  }

  // Phase 4 (0.96 -> 1.00): Calm breath before next sweep emerges from Source
  return {
    headFrac: 0,
    tailFrac: 0,
    dashOffset: 100,
    shaftOpacity: 0,
    headOpacity: 0,
    arrivalRingProgress: null,
  };
}
