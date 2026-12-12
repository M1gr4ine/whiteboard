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
  buildEdgeArcSampler,
  buildHiveEdgePath,
  compactHexTitle,
  createGraphMotionTracker,
  evaluateSilkyArrowSweep,
  flatHexPoints,
  generateAxialRingOffsets,
  HEX_LOGICAL_HEIGHT,
  HEX_LOGICAL_WIDTH,
  HEX_R,
  HEX_SAFE_BOX,
  HIVE_DOT_DURATION_MS,
  makeStableHiveEdgeIdentity,
  mapHiveTaskRoots,
  mergeHiveGroupOrder,
  MENTIONS_DOT_DURATION_MS,
  MENTIONS_HIGHLIGHT_DURATION_MS,
  resolveHiveCellDensity,
  resolveHiveRoleCell,
  resolvePlanSnapshot,
  resolvePostTaskIds,
  resolvePostDirectedTargets,
  SQRT3,
  stepLiveGraphDeliveries,
  stepReplaySeqTrigger,
  type EdgeArcSampler,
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

export interface SwarmGraphViewState {
  mode: 'hive' | 'mentions';
  seq: number | null;
  selectedCellId: string | null;
  speed: 1 | 2;
  scrollTop: number;
  zoom?: number;
  canvasLeft?: number;
  canvasTop?: number;
  cellOrder?: string[];
}

export interface SwarmGraphTabProps {
  initialView?: SwarmGraphViewState;
  onViewChange?: (view: SwarmGraphViewState) => void;
  runDetail: RunDetail;
  roles: RoleProfile[];
  flightEvents: FlightDeltaEvent[];
  isReconnecting?: boolean;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onOpenThreadInBoard?: (group: DerivedThreadGroup, cutoffSeq?: number) => void;
  onOpenPairInBoard?: (pair: [string, string], cutoffSeq?: number) => void;
  onOpenPostInBoard?: (seq: number) => void;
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

type SilkyEdgeAnimationMode =
  | 'loop_active'
  | 'loop_waiting'
  | 'oneshot_draw'
  | 'static';

interface SilkyDirectedEdgeProps {
  domId: string;
  d: string;
  sampler: EdgeArcSampler;
  strokeColor: string;
  strokeWidth: number;
  mode: SilkyEdgeAnimationMode;
  animToken: string | null;
  phaseOffsetFrac?: number;
  oneShotDurMs?: number;
  dimmed?: boolean;
  dashedWhenStatic?: boolean;
  hasBurstAura?: boolean;
  tipTestId?: string;
}

const ARROW_HEAD_CHEVRON_PATH = 'M -7.8 -4.0 L 2.2 0 L -7.8 4.0 L -5.0 0 Z';

type SilkyEdgeFrameSubscriber = (ts: number) => boolean;

const silkyEdgeRafScheduler = (() => {
  const subscribers = new Set<SilkyEdgeFrameSubscriber>();
  let rafId = 0;
  let listeningVisibility = false;

  const isHidden = (): boolean =>
    typeof document !== 'undefined' &&
    (document.visibilityState === 'hidden' || document.hidden === true);

  const cancelLoop = () => {
    if (
      rafId !== 0 &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(rafId);
    }
    rafId = 0;
  };

  const detachVisibilityIfIdle = () => {
    if (
      subscribers.size === 0 &&
      listeningVisibility &&
      typeof document !== 'undefined'
    ) {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      listeningVisibility = false;
    }
  };

  const tick = (ts: number) => {
    rafId = 0;
    if (subscribers.size === 0 || isHidden()) {
      detachVisibilityIfIdle();
      return;
    }
    for (const fn of Array.from(subscribers)) {
      if (!subscribers.has(fn)) continue;
      if (!fn(ts)) {
        subscribers.delete(fn);
      }
    }
    if (subscribers.size > 0 && !isHidden()) {
      scheduleLoop();
    } else {
      detachVisibilityIfIdle();
    }
  };

  const scheduleLoop = () => {
    if (
      rafId !== 0 ||
      subscribers.size === 0 ||
      isHidden() ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      return;
    }
    rafId = window.requestAnimationFrame(tick);
  };

  function onVisibilityChange() {
    if (isHidden()) {
      cancelLoop();
    } else if (subscribers.size > 0) {
      scheduleLoop();
    }
  }

  return {
    subscribe(fn: SilkyEdgeFrameSubscriber): () => void {
      subscribers.add(fn);
      if (
        !listeningVisibility &&
        typeof document !== 'undefined' &&
        typeof document.addEventListener === 'function'
      ) {
        document.addEventListener('visibilitychange', onVisibilityChange);
        listeningVisibility = true;
      }
      scheduleLoop();
      return () => {
        subscribers.delete(fn);
        if (subscribers.size === 0) {
          cancelLoop();
          detachVisibilityIfIdle();
        }
      };
    },
  };
})();

/**
 * Renders a silky source-to-target extending arrow (`从这头指向那头`) driven by a single
 * visibility-aware shared rAF scheduler, updating ONLY GPU-composited `stroke-dashoffset`,
 * `transform`, and `opacity` — zero CSS blur filters and zero `<path d>` re-tessellation.
 */
function SilkyDirectedEdge({
  domId,
  d,
  sampler,
  strokeColor,
  strokeWidth,
  mode,
  animToken,
  phaseOffsetFrac = 0,
  oneShotDurMs = 760,
  dimmed = false,
  dashedWhenStatic = false,
  hasBurstAura = false,
  tipTestId,
}: SilkyDirectedEdgeProps) {
  const shaftRef = useRef<SVGPathElement | null>(null);
  const headRef = useRef<SVGGElement | null>(null);
  const ringRef = useRef<SVGCircleElement | null>(null);
  const startedAtRef = useRef<number | null>(null);
  const lastTokenRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (mode === 'static') {
      startedAtRef.current = null;
      lastTokenRef.current = animToken;
      return;
    }

    const now =
      typeof performance !== 'undefined' ? performance.now() : Date.now();

    if (animToken !== null && animToken !== lastTokenRef.current) {
      startedAtRef.current = now;
      lastTokenRef.current = animToken;
    } else {
      if (animToken === null) {
        lastTokenRef.current = null;
      }
      if (startedAtRef.current === null) {
        const cycleMs = mode === 'loop_waiting' ? 2050 : 1720;
        startedAtRef.current =
          mode === 'oneshot_draw' ? now : now - phaseOffsetFrac * cycleMs;
      }
    }

    const isLoop = mode === 'loop_active' || mode === 'loop_waiting';
    const durationMs =
      mode === 'oneshot_draw'
        ? Math.max(240, oneShotDurMs)
        : mode === 'loop_waiting'
          ? 2050
          : 1720;

    const applyFrame = (ts: number): boolean => {
      const anchor = startedAtRef.current ?? ts;
      const rawProgress = Math.max(0, (ts - anchor) / durationMs);
      const frame = evaluateSilkyArrowSweep(
        rawProgress,
        isLoop,
        sampler.totalLength,
      );
      const tip = sampler.sampleAt(frame.headFrac);

      const shaftEl = shaftRef.current;
      if (shaftEl) {
        shaftEl.style.strokeDashoffset = frame.dashOffset.toFixed(2);
        shaftEl.style.opacity = frame.shaftOpacity.toFixed(3);
      }

      const headEl = headRef.current;
      if (headEl) {
        headEl.setAttribute(
          'transform',
          `translate(${tip.x.toFixed(2)} ${tip.y.toFixed(2)}) rotate(${tip.angleDeg.toFixed(2)})`,
        );
        headEl.style.opacity = frame.headOpacity.toFixed(3);
      }

      const ringEl = ringRef.current;
      if (ringEl) {
        if (frame.arrivalRingProgress !== null) {
          const rp = Math.min(1, Math.max(0, frame.arrivalRingProgress));
          const ringScale = 0.55 + 1.45 * rp;
          const ringOpacity = 0.72 * (1 - rp) * (1 - rp);
          ringEl.style.opacity = ringOpacity.toFixed(3);
          ringEl.style.transform = `scale(${ringScale.toFixed(3)})`;
        } else {
          ringEl.style.opacity = '0';
        }
      }

      // Unsubscribe from shared rAF once a one-shot draw and its arrival ring settle completely
      return isLoop || rawProgress < 1.65;
    };

    const shouldContinue = applyFrame(now);
    if (!shouldContinue) {
      return;
    }
    return silkyEdgeRafScheduler.subscribe(applyFrame);
  }, [mode, animToken, sampler, phaseOffsetFrac, oneShotDurMs]);

  const { end } = sampler;

  if (mode === 'static') {
    const restOpacity = dimmed ? 0.34 : 0.88;
    return (
      <g>
        <path
          id={domId}
          d={d}
          fill="none"
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={dashedWhenStatic ? '4 4' : undefined}
          opacity={restOpacity}
        />
        <g
          transform={`translate(${end.x.toFixed(2)} ${end.y.toFixed(2)}) rotate(${end.angleDeg.toFixed(2)})`}
          opacity={dimmed ? 0.36 : 0.95}
          className="pointer-events-none"
        >
          <path d={ARROW_HEAD_CHEVRON_PATH} fill={strokeColor} />
        </g>
      </g>
    );
  }

  return (
    <g>
      {/* Subtle grounded guide rail + soft destination target cue */}
      <path
        id={domId}
        d={d}
        fill="none"
        stroke={strokeColor}
        strokeWidth={Math.max(1.25, strokeWidth - 0.3)}
        strokeLinecap="round"
        opacity={0.18}
      />
      <g
        transform={`translate(${end.x.toFixed(2)} ${end.y.toFixed(2)}) rotate(${end.angleDeg.toFixed(2)})`}
        opacity={0.22}
        className="pointer-events-none"
      >
        <path d={ARROW_HEAD_CHEVRON_PATH} fill={strokeColor} />
      </g>

      {/* Silky extending solid arrow shaft (`pathLength=100`, `stroke-dasharray=100 200`) */}
      <path
        ref={shaftRef}
        d={d}
        fill="none"
        stroke={strokeColor}
        strokeWidth={strokeWidth + (hasBurstAura ? 0.45 : 0.25)}
        strokeLinecap="round"
        pathLength={100}
        strokeDasharray="100 200"
        style={{ strokeDashoffset: 100, opacity: 0 }}
        className="pointer-events-none"
      />

      {/* Synchronized destination arrival pulse ring (fires right when tip touches Target) */}
      <circle
        ref={ringRef}
        cx={end.x}
        cy={end.y}
        r={5}
        fill="none"
        stroke={strokeColor}
        strokeWidth={1.45}
        style={{
          transformBox: 'fill-box',
          transformOrigin: 'center',
          opacity: 0,
        }}
        className="pointer-events-none"
      />

      {/* Leading tip arrowhead riding smoothly from Source (`这头`) to Target (`那头`) */}
      <g
        ref={headRef}
        data-testid={tipTestId}
        style={{ opacity: 0 }}
        className="pointer-events-none"
      >
        <circle
          cx={-1.6}
          cy={0}
          r={5.4}
          fill={strokeColor}
          opacity={hasBurstAura ? 0.22 : 0.13}
        />
        <path d={ARROW_HEAD_CHEVRON_PATH} fill={strokeColor} />
      </g>
    </g>
  );
}

export function SwarmGraphTab({
  runDetail,
  roles,
  flightEvents,
  isReconnecting = false,
  theme,
  reducedMotion,
  onOpenThreadInBoard,
  onOpenPairInBoard,
  onOpenPostInBoard,
  onSelectSeq,
  initialView,
  onViewChange,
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

  const [documentVisible, setDocumentVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const effectiveReducedMotion = reducedMotion || osReducedMotion || !documentVisible;

  const [graphMode, setGraphMode] = useState<GraphMode>(initialView?.mode ?? 'hive');
  const [scrubSeq, setScrubSeq] = useState<number | null>(initialView?.seq ?? null);
  const scrollTopRef = useRef(initialView?.scrollTop ?? 0);
  const [playing, setPlaying] = useState(false);
  const cellOrderRef = useRef<string[]>(initialView?.cellOrder ?? []);
  useEffect(() => {
    const onVisibility = () => {
      const visible = document.visibilityState !== 'hidden';
      setDocumentVisible(visible);
      if (!visible) setPlaying(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const [zoom, setZoom] = useState(initialView?.zoom ?? 1);
  const canvasScrollRef = useRef<HTMLDivElement>(null);
  const canvasPositionRef = useRef({ left: initialView?.canvasLeft ?? 0, top: initialView?.canvasTop ?? 0 });
  const [speed, setSpeed] = useState<1 | 2>(initialView?.speed ?? 1);
  const [selectedCellId, setSelectedCellId] = useState<string | null>(initialView?.selectedCellId ?? null);

  const hiveStageRef = useRef<HTMLDivElement | null>(null);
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

  const taskBySeq = useMemo(() => resolvePostTaskIds(posts), [posts]);

  const totalPosts = validPosts.length;
  const maxIndex = Math.max(0, totalPosts - 1);
  const isLive = scrubSeq === null;
  const exactIndex = scrubSeq === null ? -1 : validPosts.findIndex((p) => p.seq === scrubSeq);
  // A removed frame falls back to the closest preceding valid post, or the first.
  const currentIndex = isLive ? maxIndex : exactIndex >= 0 ? exactIndex
    : Math.max(0, validPosts.findLastIndex((p) => p.seq < scrubSeq));
  const currentPost = validPosts[currentIndex] ?? null;
  const cutoffSeq = isLive ? undefined : (currentPost?.seq ?? 1);
  const setScrubIndex = (next: number | null | ((prev: number | null) => number | null)) => {
    setScrubSeq((previous) => {
      const previousIndex = previous === null ? null : validPosts.findIndex((p) => p.seq === previous);
      const index = typeof next === 'function' ? next(previousIndex) : next;
      return index === null ? null : (validPosts[Math.max(0, Math.min(maxIndex, index))]?.seq ?? null);
    });
  };

  useEffect(() => {
    onViewChange?.({ mode: graphMode, seq: scrubSeq, selectedCellId, speed, scrollTop: scrollTopRef.current, zoom,
      canvasLeft: canvasPositionRef.current.left, canvasTop: canvasPositionRef.current.top,
      cellOrder: cellOrderRef.current });
  }, [graphMode, scrubSeq, selectedCellId, speed, zoom, onViewChange]);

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
    setPlaying(false);
    setLiveHiveRoleFlights([]);
    setLiveMentionHighlights({});
    setActiveReplayMotion(null);
  }, [run.runId]);

  useEffect(() => {
    if (effectiveReducedMotion) {
      if (!documentVisible) {
        for (const id of motionTimersRef.current) window.clearTimeout(id);
        motionTimersRef.current.clear();
      }
      setLiveHiveRoleFlights([]);
      setLiveMentionHighlights({});
      setActiveReplayMotion(null);
    }
  }, [effectiveReducedMotion, documentVisible]);

  // Playback timer when scrubbing timeline
  useEffect(() => {
    if (!playing || !documentVisible || totalPosts <= 1) return;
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
  }, [playing, speed, totalPosts, maxIndex, validPosts, documentVisible]);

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

  const coordinatorMember =
    memberMap.get(coordinatorRoleId) ?? members[0] ?? null;

  const threads = useMemo(
    () => deriveThreadGroups(runDetail, roles, cutoffSeq),
    [runDetail, roles, cutoffSeq],
  );

  const doneThreads = useMemo(
    () => threads.filter((t) => t.source !== 'member' && t.status === 'done').length,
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
    return threads.map((group) => ({
      id: group.id,
      familyKey: group.id,
      familyTitle: group.title,
      cellTitle: compactHexTitle(group.title),
      subtitle: group.source === 'member' ? '成员动态' : `${group.doneCount}/${group.totalCount}`,
      status: group.status,
      baseRoleIds: group.ownerRoleIds,
      ownerRoleIds: group.ownerRoleIds,
      doneCount: group.doneCount,
      totalCount: group.totalCount,
      subGroups: [group],
    }));
  }, [threads]);

  const cellOrder = useMemo(() => mergeHiveGroupOrder(
    cellOrderRef.current,
    validPosts.filter((post) => post.planSnapshot).map((post) => ({
      seq: post.seq, ids: post.planSnapshot!.groups.map((group) => group.id),
    })),
    threads.map((thread) => thread.id),
  ), [validPosts, threads]);
  cellOrderRef.current = cellOrder;
  useEffect(() => {
    onViewChange?.({ mode: graphMode, seq: scrubSeq, selectedCellId, speed,
      scrollTop: scrollTopRef.current, zoom, canvasLeft: canvasPositionRef.current.left,
      canvasTop: canvasPositionRef.current.top, cellOrder });
  }, [cellOrder, graphMode, scrubSeq, selectedCellId, speed, zoom, onViewChange]);

  const activeClusterId = selectedCellId;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedCellId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
      showProgress: boolean;
      status: 'done' | 'in_progress' | 'blocked' | 'pending';
      roleIds: string[];
      cluster?: HiveClusterGroup<DerivedThreadGroup>;
    }

    const cells: HexCell[] = [];
    const plannedCount = threads.filter((thread) => thread.source !== 'member').length;
    const coordDone =
      (plannedCount > 0 && doneThreads === plannedCount) ||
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
        plannedCount > 0
          ? `${doneThreads}/${plannedCount} 已完成`
          : coordWorking
            ? '正在编排'
            : '统筹主导',
      doneRatio:
        plannedCount > 0 ? doneThreads / plannedCount : 0,
      showProgress: plannedCount > 0,
      status: coordDone
        ? 'done'
        : coordWorking
          ? 'in_progress'
          : 'pending',
      roleIds: [coordinatorRoleId],
    });

    const planAtFrame = isLive ? run.swarmPlan : resolvePlanSnapshot(validPosts, cutoffSeq ?? 0);
    const ringOffsets = generateAxialRingOffsets(cellOrder.length);
    hiveClusters.forEach((cluster) => {
      const [q, r] = ringOffsets[cellOrder.indexOf(cluster.id)];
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
        showProgress: cluster.subGroups[0]?.source !== 'member',
        status: cluster.status,
        roleIds: [...new Set([
          ...cluster.ownerRoleIds,
          ...(planAtFrame?.groups.filter((group) => group.id === cluster.id || group.mergedInto === cluster.id) ?? [])
            .flatMap((group) => [...group.ownerRoleIds, ...(group.children ?? []).flatMap((child) => child.ownerRoleIds)]),
        ])],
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

    const pad = 14;
    minX -= pad;
    maxX += pad;
    minY -= pad;
    maxY += pad;

    const coordCell = cells[0];
    const groupCells = cells.filter((cell) => cell.kind === 'group');
    const rootByTask = mapHiveTaskRoots(planAtFrame?.groups ?? []);
    const cellByRole = {
      get: (roleId: string, taskId?: string | null) =>
        roleId === coordinatorRoleId
          ? coordCell
          : resolveHiveRoleCell(groupCells, roleId, taskId ? (rootByTask.get(taskId) ?? taskId) : undefined),
    };

    const busyCellIds = new Set<string>();
    if (isLive) {
      for (const m of members) {
        const isBusy =
          getMemberBotActivity(m, runDetail) === 'working' ||
          getAwaitingExternalSeq(m) !== null;
        if (!isBusy) continue;
        const c = cellByRole.get(m.roleId);
        if (c) busyCellIds.add(c.id);
      }
    }

    interface PlannedHexEdge {
      fromCell: HexCell;
      toCell: HexCell;
      seqForIdentity: number;
      kind: 'just_sent' | 'waiting' | 'done';
      animToken: string | null;
      isContinuousFlow: boolean;
    }

    interface HexEdge {
      key: string;
      domId: string;
      pairKey: string;
      d: string;
      sampler: EdgeArcSampler;
      kind: 'just_sent' | 'waiting' | 'done';
      animToken: string | null;
      isContinuousFlow: boolean;
    }

    const planned: PlannedHexEdge[] = [];
    const seenPairs = new Set<string>();

    // Map live in-flight role pairs to stable cell-pair identities (#47 P1-3)
    const liveCellPairToken = new Map<string, string>();
    if (isLive && !effectiveReducedMotion) {
      for (const fl of liveHiveRoleFlights) {
        const fc = cellByRole.get(fl.fromRoleId, taskBySeq.get(fl.seq));
        const tc = cellByRole.get(fl.toRoleId, taskBySeq.get(fl.seq));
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

    const tryPlanEdge = (
      fromCell: HexCell | undefined,
      toCell: HexCell | undefined,
      seqForIdentity: number,
      kind: HexEdge['kind'],
      animToken: string | null,
      allowBidirectional = false,
    ): boolean => {
      if (!fromCell || !toCell || fromCell.id === toCell.id) return false;
      const pairKey = `${fromCell.id}->${toCell.id}`;
      const reverseKey = `${toCell.id}->${fromCell.id}`;
      if (
        seenPairs.has(pairKey) ||
        (!allowBidirectional && seenPairs.has(reverseKey))
      ) {
        return false;
      }
      const targetBusy = busyCellIds.has(toCell.id);
      const isContinuousFlow =
        !effectiveReducedMotion &&
        isLive &&
        (kind === 'waiting' ||
          (kind === 'just_sent' &&
            (targetBusy || run.status === 'running')));

      seenPairs.add(pairKey);
      planned.push({
        fromCell,
        toCell,
        seqForIdentity,
        kind,
        animToken,
        isContinuousFlow,
      });
      return true;
    };

    // 1. Current post directed message edges (supports multi-recipient, `at-all`, & replyToSeq fallback)
    if (currentPost && currentPost.seq > 1) {
      const fromCell = cellByRole.get(currentPost.authorRole, taskBySeq.get(currentPost.seq));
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
        const toCell = cellByRole.get(targetRole, taskBySeq.get(currentPost.seq));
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

        tryPlanEdge(
          fromCell,
          toCell,
          currentPost.seq,
          edgeKind,
          animToken,
          true,
        );
      }
    }

    // 1b. In Live mode, also surface any SSE FlightTriggered edge whose post hasn't arrived in `posts` yet.
    // Uses the EXACT same `key`, `domId`, and `liveAnimToken` as Step 1 so the live shuttle continues uninterrupted
    // when the post snapshot lands (#47 P1-3).
    if (isLive) {
      for (const fl of liveHiveRoleFlights) {
        const fromCell = cellByRole.get(fl.fromRoleId, taskBySeq.get(fl.seq));
        const toCell = cellByRole.get(fl.toRoleId, taskBySeq.get(fl.seq));
        if (!fromCell || !toCell || fromCell.id === toCell.id) continue;
        const identity = makeStableHiveEdgeIdentity(
          svgScopeId,
          run.runId,
          fromCell.id,
          toCell.id,
          fl.seq,
        );
        if (seenPairs.has(identity.pairKey)) continue;
        tryPlanEdge(
          fromCell,
          toCell,
          fl.seq,
          'just_sent',
          effectiveReducedMotion ? null : identity.liveAnimToken,
          true,
        );
      }
    }

    // 2. Evidence-backed active waiting / execution stream edges when live
    if (isLive) {
      // 3. Surface recent completed deliverables (`done` / `approved`) from finished outer cells
      // so parallel wave completions remain legible alongside active flowing branches.
      let doneAdded = 0;
      for (let i = validPosts.length - 1; i >= 0 && doneAdded < 3; i--) {
        const p = validPosts[i];
        if (
          p.seq <= 1 ||
          (p.statusTag !== 'done' && p.statusTag !== 'approved')
        ) {
          continue;
        }
        const fromCell = cellByRole.get(p.authorRole, taskBySeq.get(p.seq));
        if (!fromCell || fromCell.kind !== 'group' || fromCell.status !== 'done') {
          continue;
        }
        for (const targetRole of resolvePostDirectedTargets(
          p,
          validGraphRoles,
          authorBySeq,
        )) {
          const toCell = cellByRole.get(targetRole, taskBySeq.get(p.seq));
          if (tryPlanEdge(fromCell, toCell, p.seq, 'done', null, false)) {
            doneAdded += 1;
            break;
          }
        }
      }
    }

    const edges: HexEdge[] = [];
    for (const item of planned) {
      const identity = makeStableHiveEdgeIdentity(
        svgScopeId,
        run.runId,
        item.fromCell.id,
        item.toCell.id,
        item.seqForIdentity,
      );
      const hasReverse = seenPairs.has(
        `${item.toCell.id}->${item.fromCell.id}`,
      );
      const geom = buildHiveEdgePath(
        item.fromCell,
        item.toCell,
        cells,
        HEX_R + 2.5,
        {
          endTrimRadius: HEX_R + 6.2,
          initialBend: hasReverse ? 16 : 0,
        },
      );
      if (geom.occluded) continue;
      edges.push({
        key: identity.key,
        domId: identity.domId,
        pairKey: identity.pairKey,
        d: geom.d,
        sampler: buildEdgeArcSampler(geom),
        kind: item.kind,
        animToken: item.animToken,
        isContinuousFlow: item.isContinuousFlow,
      });
    }

    return {
      cells,
      busyCellIds,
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
    cellOrder,
    currentPost,
    validPosts,
    taskBySeq,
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

    const ringR = ringRoles.length <= 2 ? 112 : 130;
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
      sampler: EdgeArcSampler;
      kind: 'done' | 'just_sent' | 'waiting';
      count: number;
      isCurrentReplayEdge: boolean;
      replayAnimToken: string | null;
      liveHighlightToken: string | null;
      isContinuousFlow: boolean;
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

    const currentReplayTargets = new Set<string>(
      !isLive && currentPost && currentPost.seq > 1
        ? resolvePostDirectedTargets(currentPost, validGraphRoles, authorBySeq)
        : [],
    );

    const buildMentionArc = (
      a: MentionNode,
      b: MentionNode,
      hasReverse: boolean,
    ): { d: string; sampler: EdgeArcSampler } => {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      const bend = hasReverse ? 24 : 0;
      const curved = bend !== 0;
      const cx = (a.x + b.x) / 2 + nx * bend;
      const cy = (a.y + b.y) / 2 + ny * bend;

      const trimA = a.isCoord ? 31 : 27;
      const trimB = b.isCoord ? 35 : 31;
      const sAng = curved ? Math.atan2(cy - a.y, cx - a.x) : Math.atan2(dy, dx);
      const eAng = curved
        ? Math.atan2(cy - b.y, cx - b.x)
        : Math.atan2(-dy, -dx);
      const sx = a.x + Math.cos(sAng) * trimA;
      const sy = a.y + Math.sin(sAng) * trimA;
      const ex = b.x + Math.cos(eAng) * trimB;
      const ey = b.y + Math.sin(eAng) * trimB;
      const d = curved
        ? `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`
        : `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}`;
      return {
        d,
        sampler: buildEdgeArcSampler({
          x1: sx,
          y1: sy,
          cx,
          cy,
          x2: ex,
          y2: ey,
          curved,
        }),
      };
    };

    const edges: MentionEdge[] = [];
    for (const [k, info] of pairMap.entries()) {
      const a = nodeMap.get(info.from)!;
      const b = nodeMap.get(info.to)!;
      const hasReverse = pairMap.has(`${info.to}->${info.from}`);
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

      const isLatestPostEdge = Boolean(
        currentPost && info.lastSeq === currentPost.seq,
      );
      const isDoneTag =
        info.lastTag === 'done' || info.lastTag === 'approved';
      const kind: MentionEdge['kind'] = isDoneTag && isLatestPostEdge
        ? 'done'
        : isLatestPostEdge
            ? 'just_sent'
            : isDoneTag
              ? 'done'
              : 'just_sent';

      const isContinuousFlow =
        !effectiveReducedMotion &&
        isLive &&
        (Boolean(liveHighlightToken) ||
          (isLatestPostEdge && !isDoneTag && run.status === 'running'));

      const safePairId = k.replace(/[^a-zA-Z0-9_-]/g, '_');
      edges.push({
        key: k,
        domId: `${svgScopeId}_me_${safePairId}`,
        d: arc.d,
        sampler: arc.sampler,
        count: info.count,
        isCurrentReplayEdge,
        replayAnimToken,
        liveHighlightToken,
        isContinuousFlow,
        kind,
      });
    }

    const extent = ringRoles.length > 0 ? ringR + 56 : 88;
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
    }, cutoffSeq);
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
    }, cutoffSeq);
  };

  return (
    <div
      data-testid="swarm-graph-tab"
      ref={(el) => { if (el && el.scrollTop === 0 && scrollTopRef.current) el.scrollTop = scrollTopRef.current; }}
      onScroll={(event) => {
        scrollTopRef.current = event.currentTarget.scrollTop;
        onViewChange?.({ mode: graphMode, seq: scrubSeq, selectedCellId, speed, scrollTop: scrollTopRef.current, zoom,
      canvasLeft: canvasPositionRef.current.left, canvasTop: canvasPositionRef.current.top,
      cellOrder: cellOrderRef.current });
      }}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-5 pt-3"
    >
      {!isLive && exactIndex < 0 && scrubSeq !== null && (
        <p role="status" className="mb-2 text-xs">消息 #{scrubSeq} 已不可用，显示相邻记录。</p>
      )}
      {!isLive && !runDetail.posts.some((p) => p.seq <= (cutoffSeq ?? 0) && p.planSnapshot) && (
        <p className="mb-2 text-xs">此时没有保存的计划快照，无法还原工作组状态。</p>
      )}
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
                setScrubIndex(val);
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
        <div className="w-full">            <div className="flex flex-wrap items-center gap-2 text-xs" aria-label="画布操作">
              <button type="button" onClick={() => setZoom((value) => Math.min(2, value + 0.25))}>放大</button>
              <button type="button" onClick={() => setZoom((value) => Math.max(1, value - 0.25))}>缩小</button>
              <button type="button" onClick={() => { setZoom(1); canvasScrollRef.current?.scrollTo(0, 0); }}>复位</button>
              <span>{Math.round(zoom * 100)}%</span>
              {zoom > 1 && <><span>平移</span>{([['←', -100, 0], ['→', 100, 0], ['↑', 0, -100], ['↓', 0, 100]] as const).map(([label, left, top]) =>
                <button key={label} type="button" onClick={() => canvasScrollRef.current?.scrollBy({ left, top })} aria-label={`平移画布${label}`}>{label}</button>)}</>}
            </div>
        </div>
        {graphMode === 'hive' ? (
          <div className="w-full space-y-3">
            <div ref={(element) => {
              canvasScrollRef.current = element;
              if (element && (canvasPositionRef.current.left || canvasPositionRef.current.top)) {
                element.scrollLeft = canvasPositionRef.current.left;
                element.scrollTop = canvasPositionRef.current.top;
              }
            }} onScroll={(event) => {
              canvasPositionRef.current = { left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop };
              onViewChange?.({ mode: graphMode, seq: scrubSeq, selectedCellId, speed, scrollTop: scrollTopRef.current,
                zoom, canvasLeft: canvasPositionRef.current.left, canvasTop: canvasPositionRef.current.top,
      cellOrder: cellOrderRef.current });
            }} tabIndex={0} aria-label="蜂巢画布，可滚动平移" className="w-full overflow-auto" style={{ maxHeight: 'min(60vh, 520px)' }}>
            <div
              ref={hiveStageRef}
              data-testid="swarm-hive-stage"
              data-density={cellDensity}
              className="relative mx-auto select-none overflow-hidden"
              style={{
                width: `${zoom * 100}%`,
                aspectRatio: `${hiveLayout.vbW} / ${hiveLayout.vbH}`,
              }}
            >
              <svg
                viewBox={`${hiveLayout.minX} ${hiveLayout.minY} ${hiveLayout.vbW} ${hiveLayout.vbH}`}
                className="h-full w-full"
              >
                {/* Hexagon Cells */}
                {hiveLayout.cells.map((cell) => {
                  const pts = flatHexPoints(cell.cx, cell.cy, HEX_R);
                  const isSelected =
                    cell.kind === 'group' && cell.id === activeClusterId;
                  const isCellWorking = hiveLayout.busyCellIds.has(cell.id);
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
                            : isCellWorking
                              ? 'color-mix(in srgb, var(--md-sys-color-primary) 5%, var(--md-sys-color-surface-container))'
                              : 'var(--md-sys-color-surface-container)'
                        }
                        stroke={
                          isSelected
                            ? 'var(--md-sys-color-primary)'
                            : isCellWorking ||
                                (cell.status === 'in_progress' &&
                                  progressPct === 0)
                              ? 'color-mix(in srgb, var(--md-sys-color-primary) 52%, var(--md-sys-color-outline-variant))'
                              : 'var(--md-sys-color-outline-variant)'
                        }
                        strokeWidth={isSelected ? 2.2 : 1.5}
                        strokeLinejoin="round"
                      />

                      {cell.showProgress && (progressPct > 0 || cell.status === 'done') && (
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

                      {/* Pure-GPU SVG stroke-dashoffset orbiting energy runner on actively working cells */}
                      {isCellWorking &&
                        cell.status !== 'done' &&
                        !effectiveReducedMotion && (
                          <polygon
                            points={pts}
                            fill="none"
                            stroke="var(--md-sys-color-primary)"
                            strokeWidth={2.2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            pathLength={100}
                            strokeDasharray="18 82"
                            className="wb-hex-active-orbit pointer-events-none"
                            opacity={0.92}
                          />
                        )}
                    </g>
                  );
                })}

                {/* Silky Source-to-Target Extending Directional Arrows (`从这头指向那头`) */}
                {hiveLayout.edges.map((edge, idx) => {
                  const strokeColor =
                    edge.kind === 'done'
                      ? 'var(--m3-status-done)'
                      : edge.kind === 'waiting'
                        ? 'var(--m3-status-waiting)'
                        : 'var(--md-sys-color-primary)';
                  const hasBurst = Boolean(
                    edge.animToken && !effectiveReducedMotion,
                  );

                  let mode: SilkyEdgeAnimationMode = 'static';
                  if (!effectiveReducedMotion) {
                    if (!isLive) {
                      mode = hasBurst ? 'oneshot_draw' : 'static';
                    } else if (edge.kind === 'waiting') {
                      mode = 'loop_waiting';
                    } else if (edge.kind === 'done') {
                      mode = hasBurst ? 'oneshot_draw' : 'static';
                    } else if (edge.isContinuousFlow || hasBurst) {
                      mode = 'loop_active';
                    }
                  }

                  return (
                    <SilkyDirectedEdge
                      key={edge.key}
                      domId={edge.domId}
                      d={edge.d}
                      sampler={edge.sampler}
                      strokeColor={strokeColor}
                      strokeWidth={1.85}
                      mode={mode}
                      animToken={edge.animToken}
                      phaseOffsetFrac={(idx * 0.23) % 1}
                      oneShotDurMs={
                        !isLive ? (speed === 2 ? 440 : 720) : 780
                      }
                      dashedWhenStatic={
                        edge.kind === 'waiting' && effectiveReducedMotion
                      }
                      hasBurstAura={hasBurst}
                      tipTestId={hasBurst ? 'swarm-hive-msg-dot' : undefined}
                    />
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
                      setSelectedCellId((prev) =>
                        prev === cell.id ? null : cell.id,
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

                {(() => {
                  const plan = isLive ? run.swarmPlan : resolvePlanSnapshot(validPosts, cutoffSeq ?? 0);
                  const group = plan?.groups.find((g) => g.id === inspectedCluster.id);
                  const merged = plan?.groups.filter((item) => item.mergedInto === inspectedCluster.id) ?? [];
                  const taskIds = new Set([inspectedCluster.id, ...(group?.children ?? []).map((child) => child.id),
                    ...merged.flatMap((item) => [item.id, ...(item.children ?? []).map((child) => child.id)])]);
                  const linked = validPosts.filter((p) => p.seq <= (cutoffSeq ?? Infinity) && taskBySeq.has(p.seq) && taskIds.has(taskBySeq.get(p.seq)!));
                  const latestBlocker = [...linked].reverse().find((p) => p.statusTag === 'blocked' || p.statusTag === 'changes-requested');
                  const latestDelivery = [...linked].reverse().find((p) => p.statusTag === 'done' || p.statusTag === 'approved');
                  const memberReasons = isLive ? inspectedCluster.ownerRoleIds.map((id) => memberMap.get(id)).filter((member) => member?.statusReason?.trim()) : [];
                  return <div className="mt-2 space-y-1 text-xs">
                    {group?.summary && <p>{group.summary}</p>}
                    {merged.map((item) => <div key={item.id}>
                      <p>已合并的历史组：{item.title} · {getGroupStatusLabel(item.status)}</p>
                      {(item.children ?? []).map((child) => <p key={child.id}>
                        {child.title} · {getGroupStatusLabel(child.status)} · {child.ownerRoleIds.map((id) => getRoleDisplayName(id, roles)).join('、') || '未指定负责人'}{child.summary ? ` · ${child.summary}` : ''}
                      </p>)}
                    </div>)}
                    {(group?.children ?? []).map((child) => <p key={child.id}>
                      {child.title} · {getGroupStatusLabel(child.status)} · {child.ownerRoleIds.map((id) => getRoleDisplayName(id, roles)).join('、') || '未指定负责人'}{child.summary ? ` · ${child.summary}` : ''}
                    </p>)}
                    {memberReasons.map((member) => <p key={member!.roleId}>成员当前受阻：{getRoleDisplayName(member!.roleId, roles)} · {member!.statusReason}</p>)}
                    {latestBlocker && <p>最近阻塞或返工 #{latestBlocker.seq}：{summarizePostBody(latestBlocker, 120)}</p>}
                    {latestDelivery && <p>最近交付 #{latestDelivery.seq}：{summarizePostBody(latestDelivery, 120)}</p>}
                    {linked.length ? linked.slice(-3).map((p) => <p key={p.seq}>#{p.seq} {summarizePostBody(p, 100)}</p>)
                      : <p>没有明确关联的任务记录；看板可按相关成员查看。</p>}
                  </div>;
                })()}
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
          /* Flow / Mentions Network Mode: silky source-to-target extending arrows (`从这头指向那头`) */
          <div ref={(element) => {
            canvasScrollRef.current = element;
            if (element && (canvasPositionRef.current.left || canvasPositionRef.current.top)) {
              element.scrollLeft = canvasPositionRef.current.left;
              element.scrollTop = canvasPositionRef.current.top;
            }
          }} onScroll={(event) => {
            canvasPositionRef.current = { left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop };
            onViewChange?.({ mode: graphMode, seq: scrubSeq, selectedCellId, speed, scrollTop: scrollTopRef.current,
              zoom, canvasLeft: canvasPositionRef.current.left, canvasTop: canvasPositionRef.current.top,
              cellOrder: cellOrderRef.current });
          }} tabIndex={0} aria-label="流转画布，可滚动平移" className="w-full overflow-auto" style={{ maxHeight: 'min(60vh, 520px)' }}>
          <div
            className="relative mx-auto select-none"
            style={{
              width: `${zoom * 100}%`,
              aspectRatio: `${mentionsLayout.vbW} / ${mentionsLayout.vbH}`,
            }}
          >
            <svg
              viewBox={`${mentionsLayout.minX} ${mentionsLayout.minY} ${mentionsLayout.vbW} ${mentionsLayout.vbH}`}
              className="h-full w-full"
            >
              {mentionsLayout.edges.map((edge, idx) => {
                const strokeColor =
                  edge.kind === 'done'
                    ? 'var(--m3-status-done)'
                    : edge.kind === 'waiting'
                      ? 'var(--m3-status-waiting)'
                      : 'var(--md-sys-color-primary)';
                const baseWidth = Math.min(2.4, 1.45 + edge.count * 0.2);
                const activeShuttleToken = !effectiveReducedMotion
                  ? (edge.liveHighlightToken ?? edge.replayAnimToken)
                  : null;
                const hasBurst = Boolean(activeShuttleToken);

                let mode: SilkyEdgeAnimationMode = 'static';
                if (!effectiveReducedMotion) {
                  if (!isLive) {
                    mode =
                      edge.isCurrentReplayEdge && hasBurst
                        ? 'oneshot_draw'
                        : 'static';
                  } else if (edge.kind === 'waiting') {
                    mode = 'loop_waiting';
                  } else if (edge.kind === 'done') {
                    mode = hasBurst ? 'oneshot_draw' : 'static';
                  } else if (edge.isContinuousFlow || hasBurst) {
                    mode = 'loop_active';
                  }
                }

                return (
                  <SilkyDirectedEdge
                    key={edge.key}
                    domId={edge.domId}
                    d={edge.d}
                    sampler={edge.sampler}
                    strokeColor={strokeColor}
                    strokeWidth={baseWidth}
                    mode={mode}
                    animToken={activeShuttleToken}
                    phaseOffsetFrac={(idx * 0.21) % 1}
                    oneShotDurMs={
                      !isLive ? (speed === 2 ? 450 : 740) : 780
                    }
                    dimmed={!isLive && !edge.isCurrentReplayEdge}
                    dashedWhenStatic={
                      edge.kind === 'waiting' && effectiveReducedMotion
                    }
                    hasBurstAura={hasBurst}
                    tipTestId={hasBurst ? 'swarm-mention-msg-dot' : undefined}
                  />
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
              const avatarSize = node.isCoord ? 42 : 34;
              const orbitSize = avatarSize + 8;

              return (
                <div
                  key={node.roleId}
                  style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                  className="absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1"
                >
                  <div className="relative inline-flex items-center justify-center">
                    {act === 'working' && !effectiveReducedMotion && (
                      <svg
                        width={orbitSize}
                        height={orbitSize}
                        viewBox={`0 0 ${orbitSize} ${orbitSize}`}
                        aria-hidden="true"
                        className="pointer-events-none absolute -inset-1"
                      >
                        <rect
                          x={1}
                          y={1}
                          width={orbitSize - 2}
                          height={orbitSize - 2}
                          rx={13}
                          fill="none"
                          stroke="var(--md-sys-color-primary)"
                          strokeWidth={1.6}
                          strokeLinecap="round"
                          pathLength={100}
                          strokeDasharray="24 76"
                          className="wb-node-active-orbit"
                          opacity={0.9}
                        />
                      </svg>
                    )}

                    <SquareBotAvatar
                      client={m?.effectiveClient ?? 'antigravity'}
                      avatarUrl={getRoleAvatarUrl(
                        node.roleId,
                        roles,
                        m?.templateRoleId,
                      )}
                      name={rName}
                      size={avatarSize}
                      botSize={node.isCoord ? 26 : 20}
                      radius={10}
                      activity={act}
                      isLight={isLight}
                      reducedMotion={effectiveReducedMotion}
                      selected={node.isCoord}
                    />
                  </div>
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
          </div>
        )}

        {graphMode === 'mentions' && onOpenPairInBoard && (
          <div className="mt-3 flex flex-wrap gap-2" aria-label="成员间消息往来">
            {Array.from(new Set(mentionsLayout.edges.map((edge) =>
              edge.key.split('->').sort().join('↔'),
            ))).map((key) => {
              const [a, b] = key.split('↔');
              const forward = mentionsLayout.edges.find((edge) => edge.key === `${a}->${b}`)?.count ?? 0;
              const reverse = mentionsLayout.edges.find((edge) => edge.key === `${b}->${a}`)?.count ?? 0;
              return <button key={key} type="button" className="m3-interactive rounded-lg border px-2 py-1 text-xs"
                onClick={() => onOpenPairInBoard([a, b], cutoffSeq)}>
                {getRoleDisplayName(a, roles)} ↔ {getRoleDisplayName(b, roles)}：{forward} / {reverse}
              </button>;
            })}
          </div>
        )}
        {/* Scrubbed Post Preview Pill (when scrubbing history) */}
        {currentPost && (
          <button
            type="button"
            onClick={() => onOpenPostInBoard ? onOpenPostInBoard(currentPost.seq) : onSelectSeq?.(currentPost.seq)}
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
          <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true">
            <line
              x1="0"
              y1="4"
              x2="13"
              y2="4"
              stroke="var(--md-sys-color-primary)"
              strokeWidth="1.7"
              strokeLinecap="round"
            />
            <path
              d="M 10.5 1.2 L 16.5 4 L 10.5 6.8 L 12.2 4 Z"
              fill="var(--md-sys-color-primary)"
            />
          </svg>
          <span>消息流转</span>
        </span>


      </div>
    </div>
  );
}
