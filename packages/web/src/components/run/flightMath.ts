/**
 * Pure mathematical flight planner for Split-Pane Paper Plane handoffs
 * (adapted from agent-hud-open's flight-plan.ts & flight-route.ts).
 *
 * All animations output Web Animations API keyframes operating strictly on
 * GPU-composited properties: `translate`, `rotate`, `scale`, `opacity`, `clipPath`.
 * Zero per-frame JS loops, zero CSS `filter` / `backdrop-filter` / animated `box-shadow`.
 */

export interface Point {
  x: number;
  y: number;
}

/** One cubic Bézier curve: start, control 1, control 2, end. */
export type Cubic = readonly [Point, Point, Point, Point];

/**
 * Fast, crisp in-window cross-pane handoff timings (~950ms total).
 */
export const HUB_STORY = {
  /** Open envelope pops up beside `#seq`; letter slides in. */
  pack: 110,
  /** Flap closes and 6-vertex clip-path morphs ENVELOPE -> PLANE. */
  fold: 160,
  /** Cross-pane cubic Bézier arc with trailing dashes. */
  fly: 460,
  /** Rotates upright beside `@role` card and unfolds PLANE -> ENVELOPE. */
  unfold: 120,
  /** Letter slides into `@role` card; envelope fades cleanly. */
  deliver: 100,
  /** Reduced-motion fallback: still envelope fades at sender then receiver. */
  still: 860,
} as const;

/**
 * Classic three-quarter paper plane outline (nose to the right, 0..100 box).
 * Six vertices match ENVELOPE's six vertices 1-to-1 so `clip-path: polygon(...)`
 * interpolates smoothly without self-intersection.
 */
const PLANE_OUTLINE = [
  [22.5, 37.8],
  [0, 0],
  [100, 50],
  [23.8, 100],
  [23.3, 77.1],
  [4, 76.3],
] as const;

export const ENVELOPE =
  'polygon(0% 0%, 50% 0%, 100% 0%, 100% 100%, 50% 100%, 0% 100%)';

export const PLANE = `polygon(${PLANE_OUTLINE.map(([x, y]) => `${x}% ${y}%`).join(', ')})`;

export const PLANE_POINTS = PLANE_OUTLINE.map(([x, y]) => `${x},${y}`).join(' ');

export const PLANE_CREASES = 'M22.5 37.8L100 50M22.5 37.8L23.3 77.1';

/** CSS cubic-bezier(0.42, 0, 0.58, 1) ease-in-out evaluated at normalized time. */
export function easeInOut(time: number): number {
  const curve = (s: number, p1: number, p2: number) =>
    3 * (1 - s) * (1 - s) * s * p1 + 3 * (1 - s) * s * s * p2 + s * s * s;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 28; i++) {
    const s = (low + high) / 2;
    if (curve(s, 0.42, 0.58) < time) low = s;
    else high = s;
  }
  return curve((low + high) / 2, 0, 1);
}

/** Inverse of easeInOut: time at which progress reaches `progress`. */
export function easeInOutInverse(progress: number): number {
  let low = 0;
  let high = 1;
  for (let i = 0; i < 28; i++) {
    const t = (low + high) / 2;
    if (easeInOut(t) < progress) low = t;
    else high = t;
  }
  return (low + high) / 2;
}

const round = (v: number) => Math.round(v * 10) / 10;
const fix = (v: number) => Math.round(v * 10000) / 10000;
const px = (p: Point) => `${round(p.x)}px ${round(p.y)}px`;
const unwrap = (angle: number, near: number) =>
  angle + 360 * Math.round((near - angle) / 360);
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function cubicAt([a, b, c, d]: Cubic, t: number): Point {
  const u = 1 - t;
  return {
    x:
      u * u * u * a.x +
      3 * u * u * t * b.x +
      3 * u * t * t * c.x +
      t * t * t * d.x,
    y:
      u * u * u * a.y +
      3 * u * u * t * b.y +
      3 * u * t * t * c.y +
      t * t * t * d.y,
  };
}

function tangentAt([a, b, c, d]: Cubic, t: number): Point {
  const u = 1 - t;
  return {
    x:
      3 * u * u * (b.x - a.x) +
      6 * u * t * (c.x - b.x) +
      3 * t * t * (d.x - c.x),
    y:
      3 * u * u * (b.y - a.y) +
      6 * u * t * (c.y - b.y) +
      3 * t * t * (d.y - c.y),
  };
}

function heading(dir: Point): number {
  return (Math.atan2(dir.y, dir.x) * 180) / Math.PI;
}

export interface MeasuredRoute {
  length: number;
  at(fraction: number): { point: Point; angle: number };
}

const STEPS = 64;

export function measureRoute(route: readonly Cubic[]): MeasuredRoute {
  const table: { length: number; segment: number; t: number }[] = [
    { length: 0, segment: 0, t: 0 },
  ];
  let length = 0;
  route.forEach((segment, segIdx) => {
    let prev = segment[0];
    for (let step = 1; step <= STEPS; step++) {
      const t = step / STEPS;
      const point = cubicAt(segment, t);
      length += distance(prev, point);
      prev = point;
      table.push({ length, segment: segIdx, t });
    }
  });

  return {
    length,
    at(fraction: number) {
      const goal = Math.min(1, Math.max(0, fraction)) * length;
      let low = 0;
      let high = table.length - 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (table[mid].length < goal) low = mid;
        else high = mid;
      }
      const a = table[low];
      const b = table[high];
      const share =
        b.length > a.length ? (goal - a.length) / (b.length - a.length) : 0;
      const segment = b.segment;
      const t = (a.segment === b.segment ? a.t : 0) * (1 - share) + b.t * share;
      return {
        point: cubicAt(route[segment], t),
        angle: heading(tangentAt(route[segment], t)),
      };
    },
  };
}

/**
 * Builds a clean, graceful cubic Bézier arc across the split divider while
 * guaranteeing the apex stays inside the workspace bounds.
 */
export function buildCrossPaneRoute(
  start: Point,
  end: Point,
  bounds: { width: number; height: number },
): Cubic[] {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.max(40, Math.hypot(dx, dy));

  // Arch gracefully upward unless both endpoints sit very close to the top edge
  const minEndpointY = Math.min(start.y, end.y);
  const rawLift = Math.min(126, Math.max(52, dist * 0.24));
  const liftDir = minEndpointY < 68 ? 1 : -1;
  const clampedLift =
    liftDir < 0
      ? Math.min(rawLift, Math.max(28, minEndpointY - 22))
      : Math.min(rawLift, Math.max(28, bounds.height - Math.max(start.y, end.y) - 22));

  const c1: Point = {
    x: start.x + dx * 0.3,
    y: start.y + dy * 0.22 + liftDir * clampedLift,
  };
  const c2: Point = {
    x: start.x + dx * 0.72,
    y: start.y + dy * 0.78 + liftDir * clampedLift,
  };

  return [[start, c1, c2, end]];
}

export interface HubFlightStory {
  length: number;
  takeoff: number;
  landing: number;
  catchMoment: number;
  move: Keyframe[];
  turn: Keyframe[];
  mirror: Keyframe[];
  shape: Keyframe[];
  pop: Keyframe[];
  flap: Keyframe[];
  folds: Keyframe[];
  pocket: Keyframe[];
  letter: Keyframe[];
  dashes: { translate: string; rotate: string; frames: Keyframe[] }[];
}

export function planHubFlight({
  route,
  from,
  to,
}: {
  route: readonly Cubic[];
  from: Point;
  to: Point;
}): HubFlightStory {
  const samples = 26;
  const measured = measureRoute(route);
  const start = measured.at(0);
  const finish = measured.at(1);

  const packed = HUB_STORY.pack;
  const takeoff = packed + HUB_STORY.fold;
  const landing = takeoff + HUB_STORY.fly;
  const unfolded = landing + HUB_STORY.unfold;
  const length = unfolded + HUB_STORY.deliver;
  const o = (ms: number) => fix(ms / length);

  const takeoffAngle = unwrap(start.angle, 0);
  const mirrored = Math.cos((takeoffAngle * Math.PI) / 180) < 0;
  const lift = unwrap(takeoffAngle - (mirrored ? 180 : 0), 0) - takeoffAngle;
  const shown = (angle: number) => angle + lift;

  const air: { offset: number; point: Point; angle: number }[] = [];
  let last = takeoffAngle;
  for (let idx = 0; idx <= samples; idx++) {
    const t = idx / samples;
    const { point, angle } = measured.at(easeInOut(t));
    last = unwrap(angle, last);
    air.push({
      offset: o(takeoff + HUB_STORY.fly * t),
      point,
      angle: last,
    });
  }
  const rest = air[air.length - 1];
  const endAngle = unwrap(0, shown(rest.angle));

  const move: Keyframe[] = [
    { offset: 0, translate: px(start.point) },
    { offset: o(takeoff), translate: px(start.point) },
    ...air.slice(1).map(({ offset, point }) => ({ offset, translate: px(point) })),
    { offset: 1, translate: px(finish.point) },
  ];

  const turn: Keyframe[] = [
    { offset: 0, rotate: '0deg' },
    { offset: o(packed), rotate: '0deg' },
    { offset: o(takeoff), rotate: `${round(shown(takeoffAngle))}deg` },
    ...air.slice(1).map(({ offset, angle }) => ({
      offset,
      rotate: `${round(shown(angle))}deg`,
    })),
    { offset: o(landing + HUB_STORY.unfold * 0.55), rotate: `${round(endAngle)}deg` },
    { offset: 1, rotate: `${round(endAngle)}deg` },
  ];

  const mirrorScale = mirrored ? '-1 1' : '1 1';
  const mirror: Keyframe[] = [
    { offset: 0, scale: mirrorScale },
    { offset: 1, scale: mirrorScale },
  ];

  const handover = 55;

  const shape: Keyframe[] = [
    { offset: 0, clipPath: ENVELOPE },
    { offset: o(packed + HUB_STORY.fold * 0.25), clipPath: ENVELOPE },
    { offset: o(takeoff), clipPath: PLANE },
    { offset: o(landing + handover), clipPath: PLANE },
    { offset: o(landing + HUB_STORY.unfold * 0.65), clipPath: ENVELOPE },
    { offset: 1, clipPath: ENVELOPE },
  ];

  const flap: Keyframe[] = [
    { offset: 0, scale: '1 -1', opacity: 1 },
    { offset: o(packed * 0.72), scale: '1 -1', opacity: 1 },
    { offset: o(packed + HUB_STORY.fold * 0.3), scale: '1 1', opacity: 1 },
    { offset: o(packed + HUB_STORY.fold * 0.6), scale: '1 1', opacity: 0 },
    { offset: o(landing + HUB_STORY.unfold * 0.45), scale: '1 1', opacity: 0 },
    { offset: o(landing + HUB_STORY.unfold * 0.72), scale: '1 1', opacity: 1 },
    { offset: o(unfolded), scale: '1 -1', opacity: 1 },
    { offset: 1, scale: '1 -1', opacity: 1 },
  ];

  const folds: Keyframe[] = [
    { offset: 0, opacity: 0 },
    { offset: o(takeoff - handover), opacity: 0 },
    { offset: o(takeoff), opacity: 1 },
    { offset: o(landing), opacity: 1 },
    { offset: o(landing + handover), opacity: 0 },
    { offset: 1, opacity: 0 },
  ];

  const pocket: Keyframe[] = [
    { offset: 0, opacity: 1 },
    { offset: o(packed + HUB_STORY.fold * 0.22), opacity: 1 },
    { offset: o(packed + HUB_STORY.fold * 0.52), opacity: 0 },
    { offset: o(landing + HUB_STORY.unfold * 0.5), opacity: 0 },
    { offset: o(landing + HUB_STORY.unfold * 0.8), opacity: 1 },
    { offset: 1, opacity: 1 },
  ];

  const pop: Keyframe[] = [
    { offset: 0, scale: '0.35', opacity: 0 },
    { offset: o(packed * 0.65), scale: '1.08', opacity: 1 },
    { offset: o(packed), scale: '1', opacity: 1 },
    { offset: o(unfolded + HUB_STORY.deliver * 0.55), scale: '1', opacity: 1 },
    { offset: 1, scale: '0.84', opacity: 0 },
  ];

  const letter: Keyframe[] = [
    { offset: 0, translate: px(from), scale: '0.42', opacity: 0 },
    { offset: o(packed * 0.4), translate: px(from), scale: '0.6', opacity: 1 },
    { offset: o(packed * 0.88), translate: px(start.point), scale: '0.78', opacity: 1 },
    { offset: o(packed), translate: px(start.point), scale: '0.78', opacity: 0 },
    { offset: o(unfolded), translate: px(finish.point), scale: '0.78', opacity: 0 },
    { offset: o(unfolded + 25), translate: px(finish.point), scale: '0.78', opacity: 1 },
    { offset: o(unfolded + HUB_STORY.deliver * 0.72), translate: px(to), scale: '0.45', opacity: 1 },
    { offset: 1, translate: px(to), scale: '0.3', opacity: 0 },
  ];

  const dashes: HubFlightStory['dashes'] = [];
  const dashCount = Math.min(34, Math.max(8, Math.floor(measured.length / 13)));
  for (let idx = 1; idx < dashCount; idx++) {
    const fraction = idx / dashCount;
    const { point, angle } = measured.at(fraction);
    const passes = takeoff + HUB_STORY.fly * easeInOutInverse(fraction);
    dashes.push({
      translate: px(point),
      rotate: `${round(angle)}deg`,
      frames: [
        { offset: 0, opacity: 0 },
        { offset: o(passes), opacity: 0 },
        { offset: o(Math.min(length, passes + 35)), opacity: 0.78 },
        { offset: o(Math.min(length, passes + 320)), opacity: 0 },
        { offset: 1, opacity: 0 },
      ],
    });
  }

  return {
    length,
    takeoff,
    landing,
    catchMoment: takeoff + HUB_STORY.fly * 0.72,
    move,
    turn,
    mirror,
    shape,
    pop,
    flap,
    folds,
    pocket,
    letter,
    dashes,
  };
}

export function planStillStory(): { first: Keyframe[]; second: Keyframe[] } {
  const show = (from: number, to: number): Keyframe[] => [
    { offset: 0, opacity: 0 },
    { offset: from, opacity: 0 },
    { offset: from + 0.1, opacity: 1 },
    { offset: to - 0.1, opacity: 1 },
    { offset: to, opacity: 0 },
    { offset: 1, opacity: 0 },
  ];
  return {
    first: show(0, 0.52),
    second: show(0.44, 0.96),
  };
}
