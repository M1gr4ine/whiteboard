import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { BoardDeltaEvent } from '@whiteboard/protocol';
import {
  buildCrossPaneRoute,
  ENVELOPE,
  HUB_STORY,
  planHubFlight,
  planStillStory,
  PLANE_CREASES,
  PLANE_POINTS,
  type HubFlightStory,
  type Point,
} from './flightMath';

export type FlightDeltaEvent = Extract<BoardDeltaEvent, { type: 'FlightTriggered' }>;

interface Tone {
  ink: string;
  edge: string;
  shade: string;
  dash: string;
  paper: string;
  flapFill: string;
}

const CRAFT_SIZE = { width: 30, height: 21 } as const;
const FLIGHT_FRESHNESS_MS = 2500;
const MAX_GLOBAL_SEEN_FLIGHTS = 250;

/**
 * Module-scoped set of already-handled flightIds so unmounting & remounting
 * RunWorkspace (e.g. visiting DispatcherView and returning) never replays old flights.
 */
const GLOBAL_SEEN_FLIGHT_IDS = new Set<string>();

function markFlightSeen(flightId: string) {
  if (GLOBAL_SEEN_FLIGHT_IDS.size >= MAX_GLOBAL_SEEN_FLIGHTS) {
    const oldest = GLOBAL_SEEN_FLIGHT_IDS.values().next().value;
    if (oldest !== undefined) GLOBAL_SEEN_FLIGHT_IDS.delete(oldest);
  }
  GLOBAL_SEEN_FLIGHT_IDS.add(flightId);
}

interface ActiveFlight {
  id: string;
  event: FlightDeltaEvent;
}

export interface HubFlightLayerProps {
  /** Split workspace container hosting both Kanban and Group Chat. */
  containerRef: RefObject<HTMLDivElement | null>;
  /** FlightTriggered events (oldest first); deduplicated internally by flightId. */
  flights: readonly FlightDeltaEvent[];
  reducedMotion: boolean;
  theme: 'dark' | 'light';
  /** Called right before arrival so a standby Kanban role card tightens from dashed -> solid. */
  onCatchStart?: (roleId: string, arrivesLazySpawn: boolean) => void;
  /** Called after landing completes to release catch state. */
  onCatchEnd?: (roleId: string) => void;
}

export function HubFlightLayer({
  containerRef,
  flights,
  reducedMotion,
  theme,
  onCatchStart,
  onCatchEnd,
}: HubFlightLayerProps) {
  const isInitialMountRef = useRef(true);
  const [activeFlights, setActiveFlights] = useState<ActiveFlight[]>([]);

  useEffect(() => {
    const now = Date.now();
    const isInitial = isInitialMountRef.current;
    isInitialMountRef.current = false;

    const incoming: ActiveFlight[] = [];
    for (const ev of flights) {
      if (GLOBAL_SEEN_FLIGHT_IDS.has(ev.flightId)) continue;
      markFlightSeen(ev.flightId);

      // Guard on mount: never replay historical flights older than ~2.5s when remounting
      if (isInitial && Math.abs(now - ev.timestampMs) > FLIGHT_FRESHNESS_MS) {
        continue;
      }
      incoming.push({ id: ev.flightId, event: ev });
    }
    if (incoming.length > 0) {
      setActiveFlights((prev) => [...prev, ...incoming].slice(-4));
    }
  }, [flights]);

  if (activeFlights.length === 0) return null;

  return (
    <div
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
      aria-hidden="true"
    >
      {activeFlights.map((item) => (
        <HubFlightRun
          key={item.id}
          event={item.event}
          containerRef={containerRef}
          reducedMotion={reducedMotion}
          theme={theme}
          onCatchStart={onCatchStart}
          onCatchEnd={onCatchEnd}
          onDone={() => {
            setActiveFlights((prev) => prev.filter((f) => f.id !== item.id));
          }}
        />
      ))}
    </div>
  );
}

interface MeasuredEndpoints {
  from: Point;
  to: Point;
  start: Point;
  end: Point;
  senderEl: HTMLElement | null;
  receiverEl: HTMLElement | null;
  bounds: { width: number; height: number };
}

function measureEndpoints(
  container: HTMLElement,
  event: FlightDeltaEvent,
): MeasuredEndpoints {
  const box = container.getBoundingClientRect();
  const bounds = { width: Math.max(320, box.width), height: Math.max(240, box.height) };

  const senderEl =
    container.querySelector<HTMLElement>(
      `[data-flight-post-seq="${event.fromPostSeq}"]`,
    ) ??
    container.querySelector<HTMLElement>('[data-flight-chat-anchor]');

  const receiverEl =
    container.querySelector<HTMLElement>(
      `[data-flight-role-id="${event.toRoleId}"]`,
    ) ??
    container.querySelector<HTMLElement>('[data-flight-kanban-anchor]');

  const centerOf = (el: HTMLElement | null, fallback: Point): Point => {
    if (!el) return fallback;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return fallback;
    const cx = r.left - box.left + r.width / 2;
    const cy = r.top - box.top + r.height / 2;
    return {
      x: Math.max(24, Math.min(bounds.width - 24, cx)),
      y: Math.max(24, Math.min(bounds.height - 24, cy)),
    };
  };

  const from = centerOf(senderEl, {
    x: bounds.width * 0.72,
    y: bounds.height * 0.42,
  });
  const to = centerOf(receiverEl, {
    x: bounds.width * 0.26,
    y: bounds.height * 0.36,
  });

  // Slightly offset start/end beside the anchor so envelope visibly packs & unpacks
  const dirX = to.x >= from.x ? 1 : -1;
  const start: Point = {
    x: Math.max(24, Math.min(bounds.width - 24, from.x + dirX * 16)),
    y: Math.max(24, Math.min(bounds.height - 24, from.y - 6)),
  };
  const end: Point = {
    x: Math.max(24, Math.min(bounds.width - 24, to.x - dirX * 14)),
    y: Math.max(24, Math.min(bounds.height - 24, to.y - 4)),
  };

  return { from, to, start, end, senderEl, receiverEl, bounds };
}

function HubFlightRun({
  event,
  containerRef,
  reducedMotion,
  theme,
  onCatchStart,
  onCatchEnd,
  onDone,
}: {
  event: FlightDeltaEvent;
  containerRef: RefObject<HTMLDivElement | null>;
  reducedMotion: boolean;
  theme: 'dark' | 'light';
  onCatchStart?: (roleId: string, arrivesLazySpawn: boolean) => void;
  onCatchEnd?: (roleId: string) => void;
  onDone: () => void;
}) {
  const craftRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const turnRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const shadeRef = useRef<HTMLDivElement>(null);
  const edgeRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const pocketRef = useRef<SVGSVGElement>(null);
  const flapRef = useRef<SVGSVGElement>(null);
  const foldsRef = useRef<SVGSVGElement>(null);
  const letterRef = useRef<HTMLDivElement>(null);
  const secondRef = useRef<HTMLDivElement>(null);
  const trailRef = useRef<HTMLDivElement>(null);

  const [plan, setPlan] = useState<{
    endpoints: MeasuredEndpoints;
    story: HubFlightStory | null;
  } | null>(null);

  // Step 1: measure DOM anchors inside container and plan pure WAAPI story
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) {
      onDone();
      return;
    }
    const endpoints = measureEndpoints(container, event);
    const route = buildCrossPaneRoute(
      endpoints.start,
      endpoints.end,
      endpoints.bounds,
    );
    const story = reducedMotion
      ? null
      : planHubFlight({
          route,
          from: endpoints.from,
          to: endpoints.to,
        });
    setPlan({ endpoints, story });
  }, []);

  // Step 2: launch synchronized WAAPI animations on GPU compositor properties
  useLayoutEffect(() => {
    if (!plan) return;
    const animations: Animation[] = [];
    const timers: number[] = [];
    const keep: KeyframeAnimationOptions = { fill: 'both', easing: 'linear' };

    const run = (
      el: Element | null | undefined,
      frames: Keyframe[],
      options: KeyframeAnimationOptions,
    ) => {
      if (el && typeof el.animate === 'function') {
        animations.push(el.animate(frames, { ...keep, ...options }));
      }
    };

    const { endpoints, story } = plan;
    let totalDuration: number = HUB_STORY.still;

    if (!story) {
      // Reduced motion: still envelope fades in beside sender, then opens beside receiver
      const still = planStillStory();
      run(craftRef.current, still.first, { duration: HUB_STORY.still });
      run(secondRef.current, still.second, { duration: HUB_STORY.still });
      onCatchStart?.(event.toRoleId, event.arrivesLazySpawn);
      timers.push(
        window.setTimeout(() => {
          onCatchEnd?.(event.toRoleId);
        }, HUB_STORY.still),
      );
    } else {
      totalDuration = story.length;
      run(craftRef.current, story.move, { duration: story.length });
      run(popRef.current, story.pop, { duration: story.length });
      run(turnRef.current, story.turn, { duration: story.length });
      run(mirrorRef.current, story.mirror, { duration: story.length });
      run(shadeRef.current, story.shape, { duration: story.length });
      run(edgeRef.current, story.shape, { duration: story.length });
      run(bodyRef.current, story.shape, { duration: story.length });
      run(flapRef.current, story.flap, { duration: story.length });
      run(pocketRef.current, story.pocket, { duration: story.length });
      run(foldsRef.current, story.folds, { duration: story.length });
      run(
        sheetRef.current,
        story.folds.map((f) => ({
          offset: f.offset,
          opacity: 1 - Number(f.opacity),
        })),
        { duration: story.length },
      );
      run(letterRef.current, story.letter, { duration: story.length });

      trailRef.current
        ?.querySelectorAll('[data-flight-dash]')
        .forEach((dash, idx) => {
          const frames = story.dashes[idx]?.frames;
          if (frames) run(dash, frames, { duration: story.length });
        });

      // Subtle sender push on `#seq` badge (transform-only)
      run(
        endpoints.senderEl,
        [
          { scale: '1' },
          { scale: '0.92', offset: 0.4 },
          { scale: '1.08', offset: 0.78 },
          { scale: '1' },
        ],
        { duration: 220, delay: 20, easing: 'ease-out', fill: 'none' },
      );

      // Tighten standby card border right before arrival
      timers.push(
        window.setTimeout(() => {
          onCatchStart?.(event.toRoleId, event.arrivesLazySpawn);
        }, Math.max(0, story.catchMoment)),
      );

      // Crisp receiver catch bounce on `@role` Kanban card (transform-only)
      run(
        endpoints.receiverEl,
        [
          { scale: '1', translate: '0 0' },
          { scale: '1.035', translate: '0 -2px', offset: 0.42 },
          { scale: '1', translate: '0 0' },
        ],
        {
          duration: 260,
          delay: story.landing + HUB_STORY.unfold * 0.65,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'none',
        },
      );

      timers.push(
        window.setTimeout(() => {
          onCatchEnd?.(event.toRoleId);
        }, story.length + 280),
      );
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      onDone();
    };

    void Promise.allSettled(animations.map((a) => a.finished)).then(finish);
    const safetyTimer = window.setTimeout(finish, totalDuration + 450);

    return () => {
      finished = true;
      window.clearTimeout(safetyTimer);
      timers.forEach((t) => window.clearTimeout(t));
      animations.forEach((a) => a.cancel());
    };
  }, [plan]);

  const light = theme === 'light';
  const tone: Tone = light
    ? {
        ink: 'rgba(15, 23, 42, 0.72)',
        edge: 'rgba(15, 23, 42, 0.78)',
        shade: 'rgba(15, 23, 42, 0.14)',
        dash: 'rgba(37, 99, 235, 0.62)',
        paper: '#FFFFFF',
        flapFill: '#EEF2F7',
      }
    : {
        ink: 'rgba(15, 23, 42, 0.66)',
        edge: 'rgba(59, 130, 246, 0.92)',
        shade: 'rgba(2, 6, 23, 0.46)',
        dash: 'rgba(96, 165, 250, 0.72)',
        paper: '#F8FAFC',
        flapFill: '#E2E8F0',
      };

  const line = Math.max(1.25, CRAFT_SIZE.width / 19);
  const dashes = plan?.story?.dashes ?? [];
  const endpoints = plan?.endpoints;

  return (
    <div className="pointer-events-none absolute inset-0">
      {/* Dashed flight trail behind the plane */}
      <div ref={trailRef}>
        {dashes.map((dash, idx) => (
          <span
            key={idx}
            data-flight-dash=""
            style={{
              position: 'absolute',
              left: -2.5,
              top: -0.9,
              width: 5,
              height: 1.8,
              borderRadius: 1,
              background: tone.dash,
              translate: dash.translate,
              rotate: dash.rotate,
              opacity: 0,
            }}
          />
        ))}
      </div>

      {/* Miniature letter sliding into / out of the envelope */}
      {!reducedMotion && (
        <div
          ref={letterRef}
          style={{
            position: 'absolute',
            left: -CRAFT_SIZE.width * 0.31,
            top: -CRAFT_SIZE.height * 0.38,
            width: CRAFT_SIZE.width * 0.62,
            height: CRAFT_SIZE.height * 0.76,
            opacity: 0,
          }}
        >
          <div
            style={{
              position: 'absolute',
              inset: 0,
              background: tone.paper,
              borderRadius: 1.5,
              border: `1px solid ${tone.edge}`,
              backgroundImage: `repeating-linear-gradient(to bottom, transparent 0 22%, ${tone.ink} 22% 27%)`,
              backgroundSize: '70% 100%',
              backgroundPosition: '50% 60%',
              backgroundRepeat: 'no-repeat',
            }}
          />
        </div>
      )}

      {reducedMotion && endpoints ? (
        <>
          <StillEnvelope
            at={endpoints.start}
            refTo={craftRef}
            open={false}
            tone={tone}
          />
          <StillEnvelope
            at={endpoints.end}
            refTo={secondRef}
            open
            tone={tone}
          />
        </>
      ) : (
        <div ref={craftRef} style={{ position: 'absolute', left: 0, top: 0 }}>
          <div ref={popRef} style={{ opacity: 0 }}>
            <div
              ref={turnRef}
              style={{
                position: 'absolute',
                left: -CRAFT_SIZE.width / 2,
                top: -CRAFT_SIZE.height / 2,
                width: CRAFT_SIZE.width,
                height: CRAFT_SIZE.height,
              }}
            >
              <div ref={mirrorRef} style={{ position: 'absolute', inset: 0 }}>
                <div ref={sheetRef} style={{ position: 'absolute', inset: 0 }}>
                  {/* Shadow cut (layered geometry, zero CSS filter!) */}
                  <div
                    ref={shadeRef}
                    style={{
                      position: 'absolute',
                      inset: 0,
                      clipPath: ENVELOPE,
                      translate: '0 1.5px',
                      background: tone.shade,
                    }}
                  />
                  {/* Edge outline cut */}
                  <div
                    ref={edgeRef}
                    style={{
                      position: 'absolute',
                      inset: 0,
                      clipPath: ENVELOPE,
                      background: tone.edge,
                    }}
                  />
                  {/* Crisp paper body + pocket seams */}
                  <div
                    ref={bodyRef}
                    style={{
                      position: 'absolute',
                      inset: 1,
                      clipPath: ENVELOPE,
                      background: tone.paper,
                    }}
                  >
                    <EnvelopePocket ink={tone.ink} refTo={pocketRef} />
                  </div>
                </div>
                <EnvelopeFlap tone={tone} open refTo={flapRef} />
                <PlaneFolds
                  tone={tone}
                  line={line}
                  height={CRAFT_SIZE.height}
                  refTo={foldsRef}
                />
              </div>
            </div>
            {event.badge ? (
              <span
                style={{
                  position: 'absolute',
                  left: 10,
                  top: -20,
                  padding: '0 5px',
                  height: 15,
                  borderRadius: 7,
                  background: '#10B981',
                  color: '#FFFFFF',
                  fontSize: 9.5,
                  fontWeight: 700,
                  lineHeight: '15px',
                  whiteSpace: 'nowrap',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                }}
              >
                {event.badge}
              </span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function StillEnvelope({
  at,
  refTo,
  open,
  tone,
}: {
  at: Point;
  refTo: RefObject<HTMLDivElement | null>;
  open: boolean;
  tone: Tone;
}) {
  return (
    <div
      ref={refTo}
      style={{
        position: 'absolute',
        left: at.x - CRAFT_SIZE.width / 2,
        top: at.y - CRAFT_SIZE.height / 2,
        width: CRAFT_SIZE.width,
        height: CRAFT_SIZE.height,
        opacity: 0,
      }}
    >
      <div
        style={{
          position: 'absolute',
          inset: 0,
          clipPath: ENVELOPE,
          translate: '0 1.5px',
          background: tone.shade,
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          clipPath: ENVELOPE,
          background: tone.edge,
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 1,
          clipPath: ENVELOPE,
          background: tone.paper,
        }}
      >
        <EnvelopePocket ink={tone.ink} />
      </div>
      <EnvelopeFlap tone={tone} open={open} />
    </div>
  );
}

function EnvelopePocket({
  ink,
  refTo,
}: {
  ink: string;
  refTo?: RefObject<SVGSVGElement | null>;
}) {
  return (
    <svg
      ref={refTo}
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        overflow: 'visible',
      }}
    >
      <path
        d="M0 0L50 60L100 0M0 100L38 46M100 100L62 46"
        fill="none"
        stroke={ink}
        strokeWidth={1}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function EnvelopeFlap({
  tone,
  open,
  refTo,
}: {
  tone: Tone;
  open: boolean;
  refTo?: RefObject<SVGSVGElement | null>;
}) {
  return (
    <svg
      ref={refTo}
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: '100%',
        height: '62%',
        overflow: 'visible',
        transformOrigin: '50% 0%',
        scale: open ? '1 -1' : '1 1',
      }}
    >
      <path
        d="M0 0L100 0L50 100Z"
        fill={tone.flapFill}
        stroke={tone.ink}
        strokeWidth={1}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PlaneFolds({
  tone,
  line,
  height,
  refTo,
}: {
  tone: Tone;
  line: number;
  height: number;
  refTo?: RefObject<SVGSVGElement | null>;
}) {
  return (
    <svg
      ref={refTo}
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        overflow: 'visible',
        opacity: 0,
      }}
    >
      <polygon
        points={PLANE_POINTS}
        fill={tone.shade}
        stroke={tone.shade}
        strokeWidth={line}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        transform={`translate(0 ${(150 / height).toFixed(2)})`}
      />
      <polygon
        points={PLANE_POINTS}
        fill={tone.paper}
        stroke={tone.edge}
        strokeWidth={line}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d={PLANE_CREASES}
        fill="none"
        stroke={tone.edge}
        strokeWidth={line * 0.85}
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
