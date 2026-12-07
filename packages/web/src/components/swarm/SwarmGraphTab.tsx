import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Pause,
  Play,
  SkipBack,
} from 'lucide-react';
import type { RoleProfile, RunDetail } from '@whiteboard/protocol';
import { AgentBotAvatar } from '../../hud-bots';
import { getRoleDisplayName } from '../../api/format';
import {
  getAwaitingExternalSeq,
  getMemberBotActivity,
  getRoleAvatarUrl,
} from '../chat/chatUtils';
import {
  axialToPixel,
  buildHiveEdgePath,
  clusterHiveThreadGroups,
  compactHexTitle,
  createGraphMotionTracker,
  flatHexPoints,
  generateAxialRingOffsets,
  HEX_LOGICAL_HEIGHT,
  HEX_LOGICAL_WIDTH,
  HEX_R,
  HEX_SAFE_BOX,
  HIVE_DOT_DURATION_MS,
  makeStableHiveEdgeIdentity,
  MENTIONS_DOT_DURATION_MS,
  MENTIONS_HIGHLIGHT_DURATION_MS,
  resolveHiveCellDensity,
  resolvePostDirectedTargets,
  SQRT3,
  stepLiveGraphDeliveries,
  stepReplaySeqTrigger,
  type HiveClusterGroup,
} from './hiveCluster';
import {
  deriveThreadGroups,
  formatDurationSpan,
  getGroupStatusLabel,
  SquareBotAvatar,
  summarizePostBody,
  type DerivedThreadGroup,
  type FlightDeltaEvent,
} from './swarmTypes';

export interface SwarmGraphTabProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  flightEvents: FlightDeltaEvent[];
  isReconnecting?: boolean;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onOpenThreadInBoard?: (group: DerivedThreadGroup) => void;
  onSelectSeq?: (seq: number) => void;
}

type GraphMode = 'hive' | 'mentions';

const HEX_CELL_CLIP_POLYGON =
  'polygon(26.5% 4%, 73.5% 4%, 96% 50%, 73.5% 96%, 26.5% 96%, 4% 50%)';

interface LiveRoleEdgeFlight {
  fromRoleId: string;
  toRoleId: string;
  token: string;
  seq: number;
}

export function SwarmGraphTab({
  runDetail,
  roles,
  flightEvents,
  isReconnecting = false,
  theme,
  reducedMotion,
  onOpenThreadInBoard,
  onSelectSeq,
}: SwarmGraphTabProps) {
  const isLight = theme === 'light';
  const { run, preset, members, posts } = runDetail;
  const isSwarm = preset?.mode === 'swarm';
  const rawScopeId = useId();
  const svgScopeId = useMemo(
    () => `wbg_${rawScopeId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [rawScopeId],
  );

  // Subscribe to OS prefers-reduced-motion in addition to in-app setting (#42)
  const [osReducedMotion, setOsReducedMotion] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setOsReducedMotion(mq.matches);
    onChange();
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  const effectiveReducedMotion = reducedMotion || osReducedMotion;

  const [graphMode, setGraphMode] = useState<GraphMode>('hive');
  const [scrubIndex, setScrubIndex] = useState<number | null>(null); // null => Live
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 2>(1);
  const [selectedCellId, setSelectedCellId] = useState<string | null>(null);

  const hiveStageRef = useRef<HTMLDivElement | null>(null);
  const graphSvgRef = useRef<SVGSVGElement | null>(null);
  const startedAnimNodesRef = useRef<WeakSet<Element>>(new WeakSet());
  const motionTrackerRef = useRef(createGraphMotionTracker());
  const motionTimersRef = useRef<Set<number>>(new Set());
  const replayNonceRef = useRef(0);

  const [stageWidthPx, setStageWidthPx] = useState<number>(376);
  const [liveHiveRoleFlights, setLiveHiveRoleFlights] = useState<
    LiveRoleEdgeFlight[]
  >([]);
  const [liveMentionHighlights, setLiveMentionHighlights] = useState<
    Record<string, string>
  >({});
  const [activeReplayMotion, setActiveReplayMotion] = useState<{
    mode: GraphMode;
    seq: number;
    nonce: number;
  } | null>(null);

  useEffect(() => {
    const timers = motionTimersRef.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
    };
  }, []);

  useLayoutEffect(() => {
    const el = hiveStageRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      if (Number.isFinite(w) && w > 80) {
        setStageWidthPx(w);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [graphMode]);

  const validPosts = useMemo(
    () =>
      [...posts]
        .filter((p) => p.status !== 'retracted' && !p.isDeadChain)
        .sort((a, b) => a.seq - b.seq),
    [posts],
  );

  const authorBySeq = useMemo(
    () => new Map(posts.map((p) => [p.seq, p.authorRole])),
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

  const coordinatorRoleId =
    preset?.coordinatorRoleId ?? members[0]?.roleId ?? 'tech-lead';

  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.roleId, m])),
    [members],
  );

  const validGraphRoles = useMemo(() => {
    const set = new Set<string>([coordinatorRoleId]);
    for (const m of members) set.add(m.roleId);
    return set;
  }, [coordinatorRoleId, members]);

  // Reset scrub, selection & transient animations when switching runs or enabling reduced motion
  useEffect(() => {
    setScrubIndex(null);
    setPlaying(false);
    setSelectedCellId(null);
    setLiveHiveRoleFlights([]);
    setLiveMentionHighlights({});
    setActiveReplayMotion(null);
    startedAnimNodesRef.current = new WeakSet();
  }, [run.runId]);

  useEffect(() => {
    if (effectiveReducedMotion) {
      setLiveHiveRoleFlights([]);
      setLiveMentionHighlights({});
      setActiveReplayMotion(null);
    }
  }, [effectiveReducedMotion]);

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

  // Live directional flow ingestion (`FlightTriggered` + new `posts`, deduplicated) (#39 / #42)
  useEffect(() => {
    const deliveries = stepLiveGraphDeliveries(motionTrackerRef.current, {
      runId: run.runId,
      posts: validPosts,
      flightEvents,
      validGraphRoles,
      authorBySeq,
      reducedMotion: effectiveReducedMotion,
      isReconnecting,
    });

    if (
      deliveries.length === 0 ||
      !isLive ||
      isReconnecting ||
      effectiveReducedMotion
    ) {
      return;
    }

    // 1. Hive: 0.7s travelling dot per newly delivered role-to-role edge
    setLiveHiveRoleFlights((prev) => [
      ...prev,
      ...deliveries.map((d) => ({
        fromRoleId: d.fromRoleId,
        toRoleId: d.toRoleId,
        token: d.token,
        seq: d.seq,
      })),
    ]);
    const hiveTimer = window.setTimeout(() => {
      motionTimersRef.current.delete(hiveTimer);
      const expired = new Set(deliveries.map((d) => d.token));
      setLiveHiveRoleFlights((prev) =>
        prev.filter((item) => !expired.has(item.token)),
      );
    }, HIVE_DOT_DURATION_MS + 40);
    motionTimersRef.current.add(hiveTimer);

    // 2. Mentions: 1.6s transient edge highlight across all target edges in batch
    setLiveMentionHighlights((prev) => {
      const next = { ...prev };
      for (const d of deliveries) {
        next[`${d.fromRoleId}->${d.toRoleId}`] = d.token;
      }
      return next;
    });
    const mentionTimer = window.setTimeout(() => {
      motionTimersRef.current.delete(mentionTimer);
      setLiveMentionHighlights((prev) => {
        const next = { ...prev };
        for (const d of deliveries) {
          const k = `${d.fromRoleId}->${d.toRoleId}`;
          if (next[k] === d.token) delete next[k];
        }
        return next;
      });
    }, MENTIONS_HIGHLIGHT_DURATION_MS + 40);
    motionTimersRef.current.add(mentionTimer);
  }, [
    run.runId,
    validPosts,
    flightEvents,
    validGraphRoles,
    authorBySeq,
    effectiveReducedMotion,
    isLive,
    isReconnecting,
  ]);

  // Timeline scrub/replay single-shot travelling dot trigger (0.7s Hive / 0.9s Mentions)
  useEffect(() => {
    const shouldTrigger = stepReplaySeqTrigger(
      motionTrackerRef.current,
      graphMode,
      currentPost?.seq ?? null,
      isLive,
      effectiveReducedMotion,
    );
    if (!shouldTrigger || !currentPost) {
      if (isLive) setActiveReplayMotion(null);
      return;
    }

    const nonce = ++replayNonceRef.current;
    const mode = graphMode;
    const seq = currentPost.seq;
    setActiveReplayMotion({ mode, seq, nonce });

    const dur =
      mode === 'hive' ? HIVE_DOT_DURATION_MS : MENTIONS_DOT_DURATION_MS;
    const timer = window.setTimeout(() => {
      motionTimersRef.current.delete(timer);
      setActiveReplayMotion((prev) =>
        prev && prev.nonce === nonce ? null : prev,
      );
    }, dur + 40);
    motionTimersRef.current.add(timer);
  }, [graphMode, currentPost, isLive, effectiveReducedMotion]);

  // Explicitly start newly mounted SVG `<animateMotion begin="indefinite">` elements
  // on the current document clock (tracking actual DOM nodes via WeakSet so stable edges
  // play once without restarting, while any genuinely new DOM node never gets stuck) (#47 P1-3)
  useLayoutEffect(() => {
    if (effectiveReducedMotion) return;
    const svg = graphSvgRef.current;
    if (!svg) return;
    const animNodes = svg.querySelectorAll<
      SVGAnimationElement & { beginElement?: () => void }
    >('animateMotion[data-anim-token]');
    animNodes.forEach((node) => {
      if (startedAnimNodesRef.current.has(node)) return;
      startedAnimNodesRef.current.add(node);
      try {
        node.beginElement?.();
      } catch {
        // Ignore in non-SMIL test stubs
      }
    });
  });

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

  const taskCountByRole = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of threads) {
      for (const rid of t.ownerRoleIds) {
        counts.set(rid, (counts.get(rid) ?? 0) + 1);
      }
    }
    return counts;
  }, [threads]);

  const hiveClusters = useMemo<HiveClusterGroup<DerivedThreadGroup>[]>(() => {
    if (isSwarm) {
      return clusterHiveThreadGroups(threads, roles, members);
    }
    return threads.map((group) => ({
      id: group.id,
      familyKey: group.id,
      familyTitle: group.title,
      cellTitle: compactHexTitle(group.title),
      subtitle: `${group.doneCount}/${group.totalCount}`,
      status: group.status,
      baseRoleIds: group.ownerRoleIds,
      ownerRoleIds: group.ownerRoleIds,
      doneCount: group.doneCount,
      totalCount: group.totalCount,
      subGroups: [group],
    }));
  }, [isSwarm, threads, roles, members]);

  const defaultInspectedClusterId = useMemo(() => {
    const multiActive = hiveClusters.find(
      (c) => c.subGroups.length > 1 && c.status !== 'done',
    );
    if (multiActive) return multiActive.id;
    const multiAny = hiveClusters.find((c) => c.subGroups.length > 1);
    return multiAny?.id ?? null;
  }, [hiveClusters]);

  const activeClusterId = useMemo(() => {
    if (
      selectedCellId &&
      hiveClusters.some((c) => c.id === selectedCellId)
    ) {
      return selectedCellId;
    }
    return defaultInspectedClusterId;
  }, [selectedCellId, hiveClusters, defaultInspectedClusterId]);

  const inspectedCluster = useMemo(
    () => hiveClusters.find((c) => c.id === activeClusterId) ?? null,
    [hiveClusters, activeClusterId],
  );

  const endTimestamp =
    currentPost?.createdAtMs ?? run.updatedAtMs ?? Date.now();
  const durationLabel = formatDurationSpan(
    run.createdAtMs,
    Math.max(run.createdAtMs + 1000, endTimestamp),
  );

  // Compute Hive Hexagon layout + collision-free directional edges
  const hiveLayout = useMemo(() => {
    interface HexCell {
      id: string;
      kind: 'coordinator' | 'group';
      cx: number;
      cy: number;
      title: string;
      fullTitle: string;
      subtitle: string;
      doneRatio: number;
      status: 'done' | 'in_progress' | 'blocked' | 'pending';
      roleIds: string[];
      cluster?: HiveClusterGroup<DerivedThreadGroup>;
    }

    const cells: HexCell[] = [];
    const coordDone =
      (threads.length > 0 && doneThreads === threads.length) ||
      (isLive && run.status === 'completed');
    const coordWorking =
      isLive &&
      coordinatorMember &&
      getMemberBotActivity(coordinatorMember, runDetail) === 'working';
    const coordTitle = getRoleDisplayName(coordinatorRoleId, roles);

    cells.push({
      id: '__coordinator__',
      kind: 'coordinator',
      cx: 0,
      cy: 0,
      title: coordTitle,
      fullTitle: coordTitle,
      subtitle:
        threads.length > 0
          ? `${doneThreads}/${threads.length} 已完成`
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

    const ringOffsets = generateAxialRingOffsets(hiveClusters.length);
    hiveClusters.forEach((cluster, idx) => {
      const [q, r] = ringOffsets[idx];
      const { x, y } = axialToPixel(q, r);
      const ratio =
        cluster.totalCount > 0 ? cluster.doneCount / cluster.totalCount : 0;
      const fullTitle =
        cluster.subGroups.length === 1
          ? cluster.subGroups[0].title
          : `${cluster.familyTitle}（${cluster.subGroups.length} 项子任务）`;
      cells.push({
        id: cluster.id,
        kind: 'group',
        cx: x,
        cy: y,
        title: cluster.cellTitle,
        fullTitle,
        subtitle: cluster.subtitle,
        doneRatio: ratio,
        status: cluster.status,
        roleIds: cluster.ownerRoleIds,
        cluster,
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

    const pad = 10;
    minX -= pad;
    maxX += pad;
    minY -= pad;
    maxY += pad;

    const cellByRole = new Map<string, HexCell>();
    for (const c of cells) {
      if (c.kind === 'group') {
        for (const rid of c.roleIds) {
          if (!cellByRole.has(rid)) cellByRole.set(rid, c);
        }
      }
    }
    const coordCell = cells[0];
    cellByRole.set(coordinatorRoleId, coordCell);

    interface HexEdge {
      key: string;
      domId: string;
      pairKey: string;
      d: string;
      x2: number;
      y2: number;
      kind: 'just_sent' | 'waiting' | 'done';
      animToken: string | null;
    }

    const edges: HexEdge[] = [];
    const seenPairs = new Set<string>();

    // Map live in-flight role pairs to stable cell-pair identities (#47 P1-3)
    const liveCellPairToken = new Map<string, string>();
    if (isLive && !effectiveReducedMotion) {
      for (const fl of liveHiveRoleFlights) {
        const fc = cellByRole.get(fl.fromRoleId);
        const tc = cellByRole.get(fl.toRoleId);
        if (fc && tc && fc.id !== tc.id) {
          const identity = makeStableHiveEdgeIdentity(
            svgScopeId,
            run.runId,
            fc.id,
            tc.id,
            fl.seq,
          );
          liveCellPairToken.set(identity.pairKey, identity.liveAnimToken);
        }
      }
    }

    const tryPushEdge = (
      fromCell: HexCell | undefined,
      toCell: HexCell | undefined,
      seqForIdentity: number,
      kind: HexEdge['kind'],
      animToken: string | null,
    ) => {
      if (!fromCell || !toCell || fromCell.id === toCell.id) return;
      const identity = makeStableHiveEdgeIdentity(
        svgScopeId,
        run.runId,
        fromCell.id,
        toCell.id,
        seqForIdentity,
      );
      const { pairKey } = identity;
      const reverseKey = `${toCell.id}->${fromCell.id}`;
      if (
        seenPairs.has(pairKey) ||
        (kind === 'waiting' && seenPairs.has(reverseKey))
      ) {
        return;
      }
      const geom = buildHiveEdgePath(fromCell, toCell, cells, HEX_R + 3);
      if (geom.occluded) return;
      seenPairs.add(pairKey);
      edges.push({
        key: identity.key,
        domId: identity.domId,
        pairKey,
        d: geom.d,
        x2: geom.x2,
        y2: geom.y2,
        kind,
        animToken,
      });
    };

    // 1. Current post directed message edges (supports multi-recipient, `at-all`, & replyToSeq fallback)
    if (currentPost && currentPost.seq > 1) {
      const fromCell = cellByRole.get(currentPost.authorRole);
      const targets = resolvePostDirectedTargets(
        currentPost,
        validGraphRoles,
        authorBySeq,
      );
      const edgeKind: HexEdge['kind'] =
        currentPost.statusTag === 'done' ||
        currentPost.statusTag === 'approved'
          ? 'done'
          : 'just_sent';

      for (const targetRole of targets) {
        const toCell = cellByRole.get(targetRole);
        if (!fromCell || !toCell || fromCell.id === toCell.id) continue;
        const identity = makeStableHiveEdgeIdentity(
          svgScopeId,
          run.runId,
          fromCell.id,
          toCell.id,
          currentPost.seq,
        );
        const animToken = effectiveReducedMotion
          ? null
          : isLive
            ? (liveCellPairToken.get(identity.pairKey) ?? null)
            : activeReplayMotion?.mode === 'hive' &&
                activeReplayMotion.seq === currentPost.seq
              ? `replay-hive-${currentPost.seq}-${activeReplayMotion.nonce}-${identity.pairKey}`
              : null;

        tryPushEdge(fromCell, toCell, currentPost.seq, edgeKind, animToken);
      }
    }

    // 1b. In Live mode, also surface any SSE FlightTriggered edge whose post hasn't arrived in `posts` yet.
    // Uses the EXACT same `key`, `domId`, and `liveAnimToken` as Step 1 so the 0.7s dot continues uninterrupted
    // when the post snapshot lands (#47 P1-3).
    if (isLive) {
      for (const fl of liveHiveRoleFlights) {
        const fromCell = cellByRole.get(fl.fromRoleId);
        const toCell = cellByRole.get(fl.toRoleId);
        if (!fromCell || !toCell || fromCell.id === toCell.id) continue;
        const identity = makeStableHiveEdgeIdentity(
          svgScopeId,
          run.runId,
          fromCell.id,
          toCell.id,
          fl.seq,
        );
        if (seenPairs.has(identity.pairKey)) continue;
        tryPushEdge(
          fromCell,
          toCell,
          fl.seq,
          'just_sent',
          effectiveReducedMotion ? null : identity.liveAnimToken,
        );
      }
    }

    // 2. Evidence-backed waiting edges when live
    if (isLive) {
      const lastAddresserByRole = new Map<string, string>();
      for (const p of validPosts) {
        if (p.seq <= 1) continue;
        for (const target of resolvePostDirectedTargets(
          p,
          validGraphRoles,
          authorBySeq,
        )) {
          lastAddresserByRole.set(target, p.authorRole);
        }
      }

      const crowdLimit =
        cells.length >= 9 && !selectedCellId ? 3 : cells.length;
      let waitingAdded = 0;

      for (const m of members) {
        if (waitingAdded >= crowdLimit) break;
        const targetCell = cellByRole.get(m.roleId);
        if (!targetCell) continue;
        const isActivelyBusy =
          getMemberBotActivity(m, runDetail) === 'working' ||
          getAwaitingExternalSeq(m) !== null;
        if (!isActivelyBusy) continue;

        const senderRole =
          lastAddresserByRole.get(m.roleId) ??
          (m.roleId !== coordinatorRoleId ? coordinatorRoleId : null);
        if (!senderRole) continue;
        const fromCell = cellByRole.get(senderRole);
        const beforeLen = edges.length;
        tryPushEdge(fromCell, targetCell, 0, 'waiting', null);
        if (edges.length > beforeLen) {
          waitingAdded += 1;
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
    threads.length,
    doneThreads,
    isLive,
    run.status,
    coordinatorMember,
    runDetail,
    coordinatorRoleId,
    roles,
    hiveClusters,
    currentPost,
    validPosts,
    validGraphRoles,
    authorBySeq,
    members,
    selectedCellId,
    liveHiveRoleFlights,
    activeReplayMotion,
    effectiveReducedMotion,
    svgScopeId,
  ]);

  const hiveUnitScale = useMemo(() => {
    if (!hiveLayout.vbW || hiveLayout.vbW <= 0) return 0.8;
    return Math.max(0.32, Math.min(1.25, stageWidthPx / hiveLayout.vbW));
  }, [stageWidthPx, hiveLayout.vbW]);

  const cellDensity = useMemo(
    () => resolveHiveCellDensity(HEX_R * hiveUnitScale),
    [hiveUnitScale],
  );

  // Compute Mentions Network layout (1.6s live directional highlight + 0.9s replay travelling dots)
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
      if (validGraphRoles.has(p.authorRole)) {
        involvedRoles.add(p.authorRole);
      }
      for (const target of resolvePostDirectedTargets(
        p,
        validGraphRoles,
        authorBySeq,
      )) {
        involvedRoles.add(target);
      }
    }
    if (isLive) {
      for (const fl of flightEvents) {
        if (fl.runId !== run.runId) continue;
        if (
          validGraphRoles.has(fl.fromRoleId) &&
          validGraphRoles.has(fl.toRoleId)
        ) {
          involvedRoles.add(fl.fromRoleId);
          involvedRoles.add(fl.toRoleId);
        }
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

    const ringR = ringRoles.length <= 2 ? 98 : 116;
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
      domId: string;
      d: string;
      x2: number;
      y2: number;
      kind: 'done' | 'just_sent' | 'waiting';
      count: number;
      isCurrentReplayEdge: boolean;
      replayAnimToken: string | null;
      liveHighlightToken: string | null;
    }

    const pairMap = new Map<
      string,
      {
        from: string;
        to: string;
        count: number;
        lastSeq: number;
        lastTag: string | null;
      }
    >();

    for (const p of visiblePosts) {
      if (p.seq <= 1 || !nodeMap.has(p.authorRole)) continue;
      for (const to of resolvePostDirectedTargets(
        p,
        validGraphRoles,
        authorBySeq,
      )) {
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

    // Include ALL live flightEvents for this run if their post has not landed in visiblePosts yet
    if (isLive) {
      for (const fl of flightEvents) {
        if (fl.runId !== run.runId) continue;
        const a = nodeMap.get(fl.fromRoleId);
        const b = nodeMap.get(fl.toRoleId);
        const k = `${fl.fromRoleId}->${fl.toRoleId}`;
        if (a && b && fl.fromRoleId !== fl.toRoleId && !pairMap.has(k)) {
          pairMap.set(k, {
            from: fl.fromRoleId,
            to: fl.toRoleId,
            count: 1,
            lastSeq: fl.fromPostSeq,
            lastTag: null,
          });
        }
      }
    }

    const currentReplayTargets = new Set<string>(
      !isLive && currentPost && currentPost.seq > 1
        ? resolvePostDirectedTargets(currentPost, validGraphRoles, authorBySeq)
        : [],
    );

    const buildMentionArc = (
      a: MentionNode,
      b: MentionNode,
      hasReverse: boolean,
    ): { d: string; x2: number; y2: number } => {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      const bend = hasReverse ? 16 : 0;
      const cx = (a.x + b.x) / 2 + nx * bend;
      const cy = (a.y + b.y) / 2 + ny * bend;

      const trimA = a.isCoord ? 30 : 27;
      const trimB = b.isCoord ? 30 : 27;
      const sAng = bend ? Math.atan2(cy - a.y, cx - a.x) : Math.atan2(dy, dx);
      const eAng = bend ? Math.atan2(cy - b.y, cx - b.x) : Math.atan2(-dy, -dx);
      const sx = a.x + Math.cos(sAng) * trimA;
      const sy = a.y + Math.sin(sAng) * trimA;
      const ex = b.x + Math.cos(eAng) * trimB;
      const ey = b.y + Math.sin(eAng) * trimB;
      const d = bend
        ? `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`
        : `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}`;
      return { d, x2: ex, y2: ey };
    };

    const edges: MentionEdge[] = [];
    for (const [k, info] of pairMap.entries()) {
      const a = nodeMap.get(info.from)!;
      const b = nodeMap.get(info.to)!;
      const hasReverse = pairMap.has(`${info.to}->${info.from}`);
      const targetMember = memberMap.get(info.to);
      const isWaiting =
        isLive &&
        targetMember &&
        getMemberBotActivity(targetMember, runDetail) === 'working';
      const arc = buildMentionArc(a, b, hasReverse);
      const isCurrentReplayEdge =
        !isLive &&
        Boolean(currentPost) &&
        info.from === currentPost!.authorRole &&
        currentReplayTargets.has(info.to);

      const replayAnimToken =
        isCurrentReplayEdge &&
        !effectiveReducedMotion &&
        activeReplayMotion?.mode === 'mentions' &&
        activeReplayMotion.seq === currentPost?.seq
          ? `replay-mention-${currentPost.seq}-${activeReplayMotion.nonce}-${k}`
          : null;

      const liveHighlightToken =
        isLive && !effectiveReducedMotion
          ? (liveMentionHighlights[k] ?? null)
          : null;

      const safePairId = k.replace(/[^a-zA-Z0-9_-]/g, '_');
      edges.push({
        key: k,
        domId: `${svgScopeId}_me_${safePairId}`,
        d: arc.d,
        x2: arc.x2,
        y2: arc.y2,
        count: info.count,
        isCurrentReplayEdge,
        replayAnimToken,
        liveHighlightToken,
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

    const extent = ringRoles.length > 0 ? ringR + 54 : 84;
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
    validGraphRoles,
    authorBySeq,
    coordinatorRoleId,
    members,
    memberMap,
    isLive,
    run.runId,
    runDetail,
    currentPost,
    flightEvents,
    activeReplayMotion,
    liveMentionHighlights,
    effectiveReducedMotion,
    svgScopeId,
  ]);

  const sliderPct =
    maxIndex > 0 ? (currentIndex / maxIndex) * 100 : 100;

  const openSubGroupInBoard = (sg: DerivedThreadGroup) => {
    if (!onOpenThreadInBoard) return;
    const hasSharedOwner = sg.ownerRoleIds.some(
      (rid) => (taskCountByRole.get(rid) ?? 0) > 1,
    );
    const ownersLabel = sg.ownerRoleIds
      .map((rid) =>
        getRoleDisplayName(rid, roles, memberMap.get(rid)?.templateRoleId),
      )
      .join('、');
    onOpenThreadInBoard({
      ...sg,
      filterLabel: hasSharedOwner
        ? `相关成员：${ownersLabel}`
        : `工作组：${sg.title}`,
    });
  };

  const openClusterInBoard = (cluster: HiveClusterGroup<DerivedThreadGroup>) => {
    if (!onOpenThreadInBoard) return;
    if (cluster.subGroups.length === 1) {
      openSubGroupInBoard(cluster.subGroups[0]);
      return;
    }
    const membersLabel = cluster.ownerRoleIds
      .map((rid) =>
        getRoleDisplayName(rid, roles, memberMap.get(rid)?.templateRoleId),
      )
      .join('、');
    onOpenThreadInBoard({
      id: cluster.id,
      title: cluster.familyTitle,
      summary: `${cluster.subGroups.length} 项子任务`,
      status: cluster.status,
      ownerRoleIds: cluster.ownerRoleIds,
      doneCount: cluster.doneCount,
      totalCount: cluster.totalCount,
      filterLabel: `岗位成员：${membersLabel}`,
    });
  };

  const hiveWaitMarkerId = `${svgScopeId}_hive_wait`;
  const hiveMsgMarkerId = `${svgScopeId}_hive_msg`;
  const hiveDoneMarkerId = `${svgScopeId}_hive_done`;
  const mentionWaitMarkerId = `${svgScopeId}_mention_wait`;
  const mentionMsgMarkerId = `${svgScopeId}_mention_msg`;
  const mentionDoneMarkerId = `${svgScopeId}_mention_done`;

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
      <div className="my-auto flex flex-1 flex-col items-center justify-center py-3">
        {graphMode === 'hive' ? (
          <div className="w-full space-y-3">
            <div
              ref={hiveStageRef}
              data-testid="swarm-hive-stage"
              data-density={cellDensity}
              className="relative mx-auto w-full max-w-[440px] select-none overflow-hidden"
              style={{
                aspectRatio: `${hiveLayout.vbW} / ${hiveLayout.vbH}`,
              }}
            >
              <svg
                ref={graphSvgRef}
                viewBox={`${hiveLayout.minX} ${hiveLayout.minY} ${hiveLayout.vbW} ${hiveLayout.vbH}`}
                className="h-full w-full"
              >
                <defs>
                  <marker
                    id={hiveWaitMarkerId}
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
                    id={hiveMsgMarkerId}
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
                  <marker
                    id={hiveDoneMarkerId}
                    viewBox="0 0 8 8"
                    refX="6.5"
                    refY="4"
                    markerWidth="5"
                    markerHeight="5"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 0 1 L 7 4 L 0 7 z"
                      fill="var(--m3-status-done)"
                    />
                  </marker>
                </defs>

                {/* Hexagon Cells */}
                {hiveLayout.cells.map((cell) => {
                  const pts = flatHexPoints(cell.cx, cell.cy, HEX_R);
                  const isSelected =
                    cell.kind === 'group' && cell.id === activeClusterId;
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
                      <polygon
                        points={pts}
                        fill={
                          isSelected
                            ? 'var(--md-sys-color-surface-container-high)'
                            : 'var(--md-sys-color-surface-container)'
                        }
                        stroke={
                          isSelected
                            ? 'var(--md-sys-color-primary)'
                            : cell.status === 'in_progress' && progressPct === 0
                              ? 'color-mix(in srgb, var(--md-sys-color-primary) 65%, var(--md-sys-color-outline-variant))'
                              : 'var(--md-sys-color-outline-variant)'
                        }
                        strokeWidth={isSelected ? 2.2 : 1.5}
                        strokeLinejoin="round"
                      />

                      {(progressPct > 0 || cell.status === 'done') && (
                        <polygon
                          points={pts}
                          fill="none"
                          stroke={activeStroke}
                          strokeWidth={isSelected ? 2.5 : 2}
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

                {/* Collision-Free Directional Edges + 0.7s Travelling Message Dots (#23 / #39 / #42) */}
                {hiveLayout.edges.map((edge) => {
                  const strokeColor =
                    edge.kind === 'done'
                      ? 'var(--m3-status-done)'
                      : edge.kind === 'waiting'
                        ? 'var(--m3-status-waiting)'
                        : 'var(--md-sys-color-primary)';
                  const isWaiting = edge.kind === 'waiting';

                  return (
                    <g key={edge.key}>
                      <path
                        id={edge.domId}
                        d={edge.d}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={1.7}
                        strokeDasharray={isWaiting ? '4 4' : undefined}
                        className={
                          isWaiting && !effectiveReducedMotion
                            ? 'wb-hive-wait-flow'
                            : undefined
                        }
                        markerEnd={
                          isWaiting
                            ? `url(#${hiveWaitMarkerId})`
                            : edge.kind === 'done'
                              ? `url(#${hiveDoneMarkerId})`
                              : `url(#${hiveMsgMarkerId})`
                        }
                        opacity={0.92}
                      />

                      {/* Message direction dot: travels 0.7s along path, then rests at destination */}
                      {!isWaiting &&
                        (edge.animToken && !effectiveReducedMotion ? (
                          <circle
                            key={edge.animToken}
                            r={3.8}
                            fill={strokeColor}
                            data-testid="swarm-hive-msg-dot"
                          >
                            <animateMotion
                              data-anim-token={edge.animToken}
                              dur="0.7s"
                              begin="indefinite"
                              fill="freeze"
                            >
                              <mpath href={`#${edge.domId}`} />
                            </animateMotion>
                          </circle>
                        ) : (
                          <circle
                            cx={edge.x2}
                            cy={edge.y2}
                            r={3.3}
                            fill={strokeColor}
                            data-testid="swarm-hive-msg-dot-rest"
                          />
                        ))}
                    </g>
                  );
                })}
              </svg>

              {/* Coordinate-Locked Scaled HTML Overlay (scales 1:1 with SVG viewBox; zero border overflow) */}
              {hiveLayout.cells.map((cell) => {
                const leftPct =
                  ((cell.cx - hiveLayout.minX) / hiveLayout.vbW) * 100;
                const topPct =
                  ((cell.cy - hiveLayout.minY) / hiveLayout.vbH) * 100;
                const subGroups = cell.cluster?.subGroups ?? [];
                const isMultiTask = subGroups.length > 1;
                const roleCount = cell.roleIds.length;
                const shownRoles = cell.roleIds.slice(
                  0,
                  cellDensity === 'minimal' ? 2 : 3,
                );
                const extraCount = roleCount - shownRoles.length;
                const isShortTitle = cell.title.length <= 6;

                return (
                  <button
                    key={cell.id}
                    type="button"
                    data-testid={`swarm-hive-cell-${cell.id}`}
                    onClick={() => {
                      if (!cell.cluster) return;
                      if (
                        cell.cluster.subGroups.length === 1 &&
                        activeClusterId === cell.id
                      ) {
                        openClusterInBoard(cell.cluster);
                        return;
                      }
                      setSelectedCellId((prev) =>
                        prev === cell.id ? prev : cell.id,
                      );
                    }}
                    onDoubleClick={() => {
                      if (cell.cluster) {
                        openClusterInBoard(cell.cluster);
                      }
                    }}
                    style={{
                      left: `${leftPct}%`,
                      top: `${topPct}%`,
                      width: `${HEX_LOGICAL_WIDTH}px`,
                      height: `${HEX_LOGICAL_HEIGHT}px`,
                      transform: `translate(-50%, -50%) scale(${hiveUnitScale})`,
                      clipPath: HEX_CELL_CLIP_POLYGON,
                    }}
                    className={`absolute flex origin-center flex-col items-center justify-center overflow-hidden text-center ${
                      cell.cluster ? 'cursor-pointer' : 'cursor-default'
                    }`}
                    title={`${cell.fullTitle} (${cell.subtitle})`}
                  >
                    <div
                      style={{
                        maxHeight: `${HEX_SAFE_BOX.maxStackHeight}px`,
                      }}
                      className="flex flex-col items-center justify-center gap-1"
                    >
                      <div
                        style={{ width: `${HEX_SAFE_BOX.maxTopWidth}px` }}
                        className="flex flex-col items-center"
                      >
                        {cellDensity !== 'minimal' && (
                          <div
                            className={`w-full overflow-hidden break-all font-semibold ${
                              cellDensity === 'compact' || isShortTitle
                                ? 'truncate text-[12px] leading-[15px]'
                                : 'line-clamp-2 text-[11px] leading-[13.5px]'
                            }`}
                            style={{ color: 'var(--md-sys-color-on-surface)' }}
                          >
                            {cell.title}
                          </div>
                        )}

                        <div
                          className={`wb-tnum truncate ${
                            cellDensity === 'minimal'
                              ? 'text-[13px] font-semibold leading-[16px]'
                              : 'mt-0.5 text-[10.5px] leading-[13px]'
                          }`}
                          style={{
                            color:
                              cellDensity === 'minimal'
                                ? 'var(--md-sys-color-on-surface)'
                                : 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {cell.subtitle}
                        </div>

                        {isMultiTask && (
                          <div
                            className="mt-1 flex items-center justify-center gap-[3.5px]"
                            aria-label={`${subGroups.length} 项子任务状态`}
                          >
                            {subGroups.slice(0, 6).map((sg) => {
                              const pipColor =
                                sg.status === 'done'
                                  ? 'var(--m3-status-done)'
                                  : sg.status === 'blocked'
                                    ? 'var(--md-sys-color-error)'
                                    : sg.status === 'in_progress'
                                      ? 'var(--md-sys-color-primary)'
                                      : 'var(--md-sys-color-outline)';
                              return (
                                <span
                                  key={sg.id}
                                  title={`${sg.title} (${getGroupStatusLabel(sg.status)})`}
                                  className="h-[5px] w-[10px] rounded-full"
                                  style={{
                                    backgroundColor: pipColor,
                                    opacity: sg.status === 'pending' ? 0.45 : 1,
                                  }}
                                />
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {cell.kind === 'coordinator' ? (
                        <div className="pt-0.5">
                          {(() => {
                            const act =
                              isLive && coordinatorMember
                                ? getMemberBotActivity(
                                    coordinatorMember,
                                    runDetail,
                                  )
                                : 'idle';
                            return (
                              <AgentBotAvatar
                                client={
                                  coordinatorMember?.effectiveClient ??
                                  'antigravity'
                                }
                                size={26}
                                activity={act}
                                light={isLight}
                                reducedMotion={
                                  effectiveReducedMotion || act !== 'working'
                                }
                              />
                            );
                          })()}
                        </div>
                      ) : cellDensity !== 'full' ? (
                        <div
                          style={{ maxWidth: `${HEX_SAFE_BOX.maxBottomWidth}px` }}
                          className="flex items-center justify-center gap-1.5 pt-1"
                        >
                          {shownRoles.map((rid) => {
                            const m = memberMap.get(rid);
                            const act =
                              isLive && m
                                ? getMemberBotActivity(m, runDetail)
                                : 'idle';
                            return (
                              <AgentBotAvatar
                                key={rid}
                                client={m?.effectiveClient ?? 'antigravity'}
                                size={cellDensity === 'minimal' ? 24 : 21}
                                activity={act}
                                light={isLight}
                                reducedMotion={
                                  effectiveReducedMotion || act !== 'working'
                                }
                              />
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
                      ) : roleCount <= 2 ? (
                        <div
                          style={{ maxWidth: `${HEX_SAFE_BOX.maxBottomWidth}px` }}
                          className="flex items-center justify-center gap-1.5 pt-0.5"
                        >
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
                                style={{
                                  width: roleCount === 1 ? '76px' : '45px',
                                }}
                                className="flex flex-col items-center gap-0.5"
                              >
                                <AgentBotAvatar
                                  client={m?.effectiveClient ?? 'antigravity'}
                                  size={roleCount === 1 ? 22 : 19}
                                  activity={act}
                                  light={isLight}
                                  reducedMotion={
                                    effectiveReducedMotion || act !== 'working'
                                  }
                                />
                                <span
                                  className="w-full truncate text-[9.5px] leading-[12px]"
                                  style={{
                                    color:
                                      'var(--md-sys-color-on-surface-variant)',
                                  }}
                                >
                                  {rName}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div
                          style={{ maxWidth: `${HEX_SAFE_BOX.maxBottomWidth}px` }}
                          className="flex flex-col items-center gap-0.5 pt-0.5"
                        >
                          <div className="flex items-center justify-center gap-1">
                            {shownRoles.map((rid) => {
                              const m = memberMap.get(rid);
                              const act =
                                isLive && m
                                  ? getMemberBotActivity(m, runDetail)
                                  : 'idle';
                              return (
                                <AgentBotAvatar
                                  key={rid}
                                  client={m?.effectiveClient ?? 'antigravity'}
                                  size={18}
                                  activity={act}
                                  light={isLight}
                                  reducedMotion={
                                    effectiveReducedMotion || act !== 'working'
                                  }
                                />
                              );
                            })}
                            {extraCount > 0 && (
                              <span
                                className="wb-tnum text-[9.5px] font-medium"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                +{extraCount}
                              </span>
                            )}
                          </div>
                          <span
                            className="max-w-[92px] truncate text-[9.5px] leading-[12px]"
                            style={{
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            {cell.cluster?.familyTitle} · {roleCount}人
                          </span>
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Sub-Task Breakdown Card for Clustered / Selected Hive Cell */}
            {inspectedCluster && (
              <div
                data-testid="swarm-hive-cluster-detail"
                className="mx-auto w-full max-w-[440px] rounded-[12px] border px-3 py-2.5"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 text-[12px]">
                    <span
                      className="truncate font-semibold"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      {inspectedCluster.familyTitle}
                    </span>
                    <span
                      className="wb-tnum shrink-0 text-[11px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      · {inspectedCluster.subtitle}
                    </span>
                  </div>

                  {onOpenThreadInBoard && (
                    <button
                      type="button"
                      onClick={() => openClusterInBoard(inspectedCluster)}
                      className="m3-interactive inline-flex shrink-0 items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                    >
                      <span>查看看板</span>
                      <ArrowUpRight size={12} />
                    </button>
                  )}
                </div>

                <div className="mt-2 space-y-1.5">
                  {inspectedCluster.subGroups.map((sg) => {
                    const ownersLabel = sg.ownerRoleIds
                      .map((rid) =>
                        getRoleDisplayName(
                          rid,
                          roles,
                          memberMap.get(rid)?.templateRoleId,
                        ),
                      )
                      .join('、');

                    return (
                      <button
                        key={sg.id}
                        type="button"
                        onClick={() => openSubGroupInBoard(sg)}
                        className="m3-interactive flex w-full items-center justify-between gap-2 rounded-[8px] px-2 py-1 text-left text-[11.5px]"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-surface-container-low)',
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          {sg.status === 'done' ? (
                            <CheckCircle2
                              size={13}
                              className="shrink-0"
                              style={{ color: 'var(--m3-status-done)' }}
                            />
                          ) : sg.status === 'blocked' ? (
                            <AlertTriangle
                              size={13}
                              className="shrink-0"
                              style={{ color: 'var(--md-sys-color-error)' }}
                            />
                          ) : (
                            <CircleDashed
                              size={13}
                              className="shrink-0"
                              style={{
                                color:
                                  sg.status === 'in_progress'
                                    ? 'var(--md-sys-color-primary)'
                                    : 'var(--md-sys-color-on-surface-variant)',
                              }}
                            />
                          )}
                          <span
                            className="truncate"
                            style={{ color: 'var(--md-sys-color-on-surface)' }}
                            title={sg.title}
                          >
                            {sg.title}
                          </span>
                        </span>

                        <span
                          className="shrink-0 text-[10.5px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {ownersLabel} · {getGroupStatusLabel(sg.status)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Mentions Network Mode: 1.6s live directional highlight + 0.9s replay travelling dots (#42) */
          <div
            className="relative mx-auto w-full max-w-[380px] select-none"
            style={{
              aspectRatio: `${mentionsLayout.vbW} / ${mentionsLayout.vbH}`,
            }}
          >
            <svg
              ref={graphSvgRef}
              viewBox={`${mentionsLayout.minX} ${mentionsLayout.minY} ${mentionsLayout.vbW} ${mentionsLayout.vbH}`}
              className="h-full w-full"
            >
              <defs>
                <marker
                  id={mentionWaitMarkerId}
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
                  id={mentionMsgMarkerId}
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
                <marker
                  id={mentionDoneMarkerId}
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 0 1 L 7 4 L 0 7 z"
                    fill="var(--m3-status-done)"
                  />
                </marker>
              </defs>

              {mentionsLayout.edges.map((edge) => {
                const strokeColor =
                  edge.kind === 'done'
                    ? 'var(--m3-status-done)'
                    : edge.kind === 'waiting'
                      ? 'var(--m3-status-waiting)'
                      : 'var(--md-sys-color-primary)';
                const baseWidth = Math.min(2.6, 1.2 + edge.count * 0.25);
                const isWaiting = edge.kind === 'waiting';

                return (
                  <g key={edge.key}>
                    <path
                      id={edge.domId}
                      d={edge.d}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={baseWidth}
                      strokeDasharray={isWaiting ? '4 4' : undefined}
                      className={
                        isWaiting && !effectiveReducedMotion
                          ? 'wb-hive-wait-flow'
                          : undefined
                      }
                      markerEnd={
                        isWaiting
                          ? `url(#${mentionWaitMarkerId})`
                          : edge.kind === 'done'
                            ? `url(#${mentionDoneMarkerId})`
                            : `url(#${mentionMsgMarkerId})`
                      }
                      opacity={!isLive && !edge.isCurrentReplayEdge ? 0.36 : 0.85}
                    />

                    {/* Live 1.6s transient directional highlight on newly arrived message/flight */}
                    {edge.liveHighlightToken && !effectiveReducedMotion && (
                      <path
                        key={edge.liveHighlightToken}
                        d={edge.d}
                        fill="none"
                        stroke="var(--md-sys-color-primary)"
                        strokeWidth={baseWidth + 1.3}
                        markerEnd={`url(#${mentionMsgMarkerId})`}
                        className="wb-mention-edge-highlight pointer-events-none"
                      />
                    )}

                    {/* Timeline replay 0.9s directional travelling dot (parallel across recipients) */}
                    {edge.isCurrentReplayEdge &&
                      (edge.replayAnimToken && !effectiveReducedMotion ? (
                        <circle
                          key={edge.replayAnimToken}
                          r={4}
                          fill={strokeColor}
                          data-testid="swarm-mention-msg-dot"
                        >
                          <animateMotion
                            data-anim-token={edge.replayAnimToken}
                            dur="0.9s"
                            begin="indefinite"
                            fill="freeze"
                          >
                            <mpath href={`#${edge.domId}`} />
                          </animateMotion>
                        </circle>
                      ) : (
                        <circle
                          cx={edge.x2}
                          cy={edge.y2}
                          r={3.5}
                          fill={strokeColor}
                          data-testid="swarm-mention-msg-dot-rest"
                        />
                      ))}
                  </g>
                );
              })}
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
                    size={node.isCoord ? 42 : 34}
                    botSize={node.isCoord ? 26 : 20}
                    radius={10}
                    activity={act}
                    isLight={isLight}
                    reducedMotion={effectiveReducedMotion}
                    selected={node.isCoord}
                  />
                  <span
                    className="max-w-[66px] truncate text-[10px] font-medium"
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
            className="m3-interactive mt-3 flex w-full max-w-[440px] items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-left text-[11.5px]"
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
                {getRoleDisplayName(
                  currentPost.authorRole,
                  roles,
                  memberMap.get(currentPost.authorRole)?.templateRoleId,
                )}
                :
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
          <svg width="16" height="8" viewBox="0 0 16 8" aria-hidden="true">
            <line
              x1="0"
              y1="4"
              x2="12"
              y2="4"
              stroke="var(--md-sys-color-primary)"
              strokeWidth="1.6"
            />
            <circle cx="12" cy="4" r="2.5" fill="var(--md-sys-color-primary)" />
          </svg>
          <span>消息流向</span>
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
