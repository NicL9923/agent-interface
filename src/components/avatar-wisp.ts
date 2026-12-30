import type {
  ActivityState,
  AvatarFlair,
  AvatarVibe,
  WispStrokeStyle,
  WispVariant,
} from "../shared/types";
import { TAU, blinkAt, boopScale } from "./avatar-motion";
import { vibeConfig } from "./avatar-style";

// Pure deterministic vector engine for Claude Duet-style wispy avatars and character flairs.
// Zero React/DOM imports; wisp coordinates live in a 0..100 box and mirror 1-to-1 in SwiftUI Canvas.
// Character flairs (`flairStrokes`) remain in geometric avatar coordinates (-8..108, center 50, 50).

export type WispPoint = readonly [number, number];

export interface WispCubic {
  c1: WispPoint;
  c2: WispPoint;
  to: WispPoint;
}

export interface WispCubicPath {
  start: WispPoint;
  segments: WispCubic[];
  closed: boolean;
}

export interface WispStroke {
  points: WispPoint[];
  cubic?: WispCubicPath | undefined;
  width: number;
  opacity: number;
  dashed?: boolean | undefined;
  dash?: readonly [number, number] | undefined;
  taper?: boolean | undefined;
  closed?: boolean | undefined;
  back?: boolean | undefined;
}

export interface WispSpark {
  x: number;
  y: number;
  r: number;
  opacity: number;
  kind?: "dot" | "star";
}

export interface WispFrame {
  core: {
    cx: number;
    cy: number;
    rx: number;
    ry: number;
    rotation: number;
    opacity: number;
    contour: WispCubicPath;
  };
  backStrokes: WispStroke[];
  frontStrokes: WispStroke[];
  sparks: WispSpark[];
  eyeOffset: {
    x: number;
    y: number;
    scale: number;
    blink: number;
    happy: number;
  };
  shakeX: number;
}

export interface WispFrameOptions {
  variant: WispVariant;
  seed: number;
  state: ActivityState;
  t: number;
  still: boolean;
  strokeStyle?: WispStrokeStyle | undefined;
  vibe?: AvatarVibe | undefined;
  boopAge?: number | undefined;
  hasEyes?: boolean | undefined;
}

const PEBBLE_CX = 50.5;
const PEBBLE_CY = 50.5;
const PEBBLE_BASE_RX = 33.5;
const PEBBLE_BASE_RY = 34.0;
const BASE_STROKE_WIDTH = 5.0;
const TAPER_TIP_FRACTION = 0.12;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/** Deterministic hash in [0, 1) keyed by integer seed and feature index. */
export function wispHash(seed: number, index: number): number {
  const s = Number.isFinite(seed) ? Math.floor(seed) : 0;
  const x = Math.sin(s * 12.9898 + index * 78.233 + 37.719) * 43758.5453;
  return x - Math.floor(x);
}

/** Rotates a point `(x, y)` around `(cx, cy)` by `angle` radians. */
function rotatePoint(x: number, y: number, angle: number, cx = 50, cy = 50): [number, number] {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = x - cx;
  const dy = y - cy;
  return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
}

/** Unit left-normal from a tangent vector with optional chord fallback. */
function tangentNormal(tx: number, ty: number, fallbackTx = 0, fallbackTy = 0): [number, number] {
  const len = Math.hypot(tx, ty);
  if (len >= 1e-6) return [-ty / len, tx / len];
  const fLen = Math.hypot(fallbackTx, fallbackTy);
  if (fLen >= 1e-6) return [-fallbackTy / fLen, fallbackTx / fLen];
  return [0, -1];
}

/** Unit left-normal at vertex `i` of a polyline. */
function polylineNormal(points: readonly WispPoint[], index: number): [number, number] {
  const prev = points[Math.max(0, index - 1)];
  const next = points[Math.min(points.length - 1, index + 1)];
  if (!prev || !next) return [0, -1];
  return tangentNormal(next[0] - prev[0], next[1] - prev[1]);
}

/** Applies a point transform uniformly to a cubic Bezier path. */
function transformCubicPath(
  path: WispCubicPath,
  fn: (point: WispPoint) => WispPoint,
): WispCubicPath {
  return {
    start: fn(path.start),
    segments: path.segments.map((seg) => ({
      c1: fn(seg.c1),
      c2: fn(seg.c2),
      to: fn(seg.to),
    })),
    closed: path.closed,
  };
}

/** Samples points evenly in parameter `u` along each segment of a cubic Bezier path. */
export function sampleCubicPath(path: WispCubicPath, samplesPerSegment = 12): WispPoint[] {
  const steps = Math.max(1, Math.floor(samplesPerSegment));
  const out: WispPoint[] = [path.start];
  let prev = path.start;
  for (const seg of path.segments) {
    const [x0, y0] = prev;
    const [c1x, c1y] = seg.c1;
    const [c2x, c2y] = seg.c2;
    const [x3, y3] = seg.to;
    for (let s = 1; s <= steps; s++) {
      const u = s / steps;
      const v = 1 - u;
      const a = v * v * v;
      const b = 3 * v * v * u;
      const c = 3 * v * u * u;
      const d = u * u * u;
      out.push([a * x0 + b * c1x + c * c2x + d * x3, a * y0 + b * c1y + c * c2y + d * y3]);
    }
    prev = seg.to;
  }
  return out;
}

/** Converts a cubic Bezier path to a compact SVG path string with 2-decimal coordinates. */
export function cubicPathToSvgPath(path: WispCubicPath): string {
  const fmt = (v: number) => v.toFixed(2);
  let out = `M${fmt(path.start[0])} ${fmt(path.start[1])}`;
  for (const seg of path.segments) {
    out += ` C${fmt(seg.c1[0])} ${fmt(seg.c1[1])} ${fmt(seg.c2[0])} ${fmt(seg.c2[1])} ${fmt(seg.to[0])} ${fmt(seg.to[1])}`;
  }
  return path.closed ? `${out} Z` : out;
}

/**
 * Generates an exact closed calligraphic polygon that keeps full confident width through the
 * middle 76% of total arc length and tapers smoothly only on the outermost 12% at each tip,
 * clamping inside offsets by local curvature radius so tight cursive loops never bowtie.
 */
export function taperedRibbonPolygon(points: readonly WispPoint[], maxWidth: number): WispPoint[] {
  const n = points.length;
  if (n < 2 || !Number.isFinite(maxWidth) || maxWidth <= 0) return [];
  const dists: number[] = [0];
  let total = 0;
  for (let i = 1; i < n; i++) {
    const curr = points[i];
    const prev = points[i - 1];
    if (!curr || !prev) continue;
    total += Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
    dists.push(total);
  }
  const left: WispPoint[] = [];
  const right: WispPoint[] = [];
  for (let i = 0; i < n; i++) {
    const curr = points[i];
    const dist = dists[i];
    if (!curr || dist === undefined) continue;
    const u = total > 1e-6 ? dist / total : i / (n - 1);
    const [nx, ny] = polylineNormal(points, i);
    let profile: number;
    if (i === 0 || i === n - 1) {
      profile = 0;
    } else {
      const edge = Math.min(u, 1 - u);
      profile =
        edge >= TAPER_TIP_FRACTION ? 1 : Math.sin((Math.PI * 0.5 * edge) / TAPER_TIP_FRACTION);
    }
    const hw = maxWidth * 0.5 * profile;
    let hwLeft = hw;
    let hwRight = hw;
    if (i > 0 && i < n - 1 && hw > 0) {
      const prev = points[i - 1];
      const next = points[i + 1];
      if (prev && next) {
        const v1x = curr[0] - prev[0];
        const v1y = curr[1] - prev[1];
        const v2x = next[0] - curr[0];
        const v2y = next[1] - curr[1];
        const l1 = Math.hypot(v1x, v1y);
        const l2 = Math.hypot(v2x, v2y);
        const ds = 0.5 * (l1 + l2);
        if (l1 >= 1e-6 && l2 >= 1e-6) {
          const cross = v1x * v2y - v1y * v2x;
          const dot = v1x * v2x + v1y * v2y;
          const turn = Math.atan2(cross, dot);
          const absTurn = Math.abs(turn);
          if (absTurn > 1e-4) {
            const maxInside = (ds / absTurn) * 0.85;
            if (cross > 0) {
              hwLeft = Math.min(hw, maxInside);
            } else if (cross < 0) {
              hwRight = Math.min(hw, maxInside);
            }
          }
        }
      }
    }
    const [x, y] = curr;
    left.push([x + nx * hwLeft, y + ny * hwLeft]);
    right.push([x - nx * hwRight, y - ny * hwRight]);
  }
  right.reverse();
  return [...left, ...right];
}

/** Converts a list of points to a compact SVG path string with 2-decimal coordinates. */
export function pointsToSvgPath(points: readonly WispPoint[], closed = false): string {
  const first = points[0];
  if (!first) return "";
  const fmt = (v: number) => v.toFixed(2);
  let out = `M${fmt(first[0])} ${fmt(first[1])}`;
  for (let i = 1; i < points.length; i++) {
    const pt = points[i];
    if (!pt) continue;
    out += ` L${fmt(pt[0])} ${fmt(pt[1])}`;
  }
  return closed ? `${out} Z` : out;
}

/** Gentle ±0.9u organic drift envelope tapering to zero at endpoints. */
function sketchDrift(u: number, phase: number): number {
  const env = Math.sin(Math.PI * u);
  return (
    (0.65 * Math.sin(u * Math.PI * 3.5 + phase) + 0.25 * Math.cos(u * Math.PI * 7 + phase * 1.7)) *
    env
  );
}

/**
 * Builds a subtle hand-drawn secondary pass offset perpendicular to a spine polyline,
 * tapering back to zero at the endpoints for `strokeStyle === "sketch"`.
 */
export function sketchEchoPoints(points: readonly WispPoint[], seed: number): WispPoint[] {
  const first = points[0];
  if (!first) return [];
  const n = points.length;
  if (n === 1) return [[first[0], first[1]]];
  const phase = wispHash(seed, 19) * TAU;
  const out: WispPoint[] = [];
  for (let i = 0; i < n; i++) {
    const pt = points[i];
    if (!pt) continue;
    const u = i / (n - 1);
    const [nx, ny] = polylineNormal(points, i);
    const offset = sketchDrift(u, phase);
    out.push([pt[0] + nx * offset, pt[1] + ny * offset]);
  }
  return out;
}

/**
 * Builds a subtle hand-drawn secondary cubic Bezier pass for `strokeStyle === "sketch"`,
 * keeping endpoints anchored and drifting gently (±0.9u) through the interior.
 */
function sketchEchoCubic(path: WispCubicPath, seed: number): WispCubicPath {
  const m = path.segments.length;
  if (m === 0) return path;
  const phase = wispHash(seed, 19) * TAU;
  const anchors: WispPoint[] = [path.start, ...path.segments.map((seg) => seg.to)];
  const anchorShifts: [number, number][] = [];
  for (let k = 0; k <= m; k++) {
    if (k === 0 || k === m) {
      anchorShifts.push([0, 0]);
    } else {
      const [nx, ny] = polylineNormal(anchors, k);
      const d = sketchDrift(k / m, phase);
      anchorShifts.push([nx * d, ny * d]);
    }
  }
  const segments: WispCubic[] = path.segments.map((seg, k) => {
    const p0 = anchors[k];
    const p1 = anchors[k + 1];
    const nextShift = anchorShifts[k + 1];
    if (!p0 || !p1 || !nextShift) return seg;
    const chordX = p1[0] - p0[0];
    const chordY = p1[1] - p0[1];
    const [n1x, n1y] = tangentNormal(seg.c1[0] - p0[0], seg.c1[1] - p0[1], chordX, chordY);
    const [n2x, n2y] = tangentNormal(p1[0] - seg.c2[0], p1[1] - seg.c2[1], chordX, chordY);
    const d1 = sketchDrift((k + 1 / 3) / m, phase);
    const d2 = sketchDrift((k + 2 / 3) / m, phase);
    return {
      c1: [seg.c1[0] + n1x * d1, seg.c1[1] + n1y * d1],
      c2: [seg.c2[0] + n2x * d2, seg.c2[1] + n2y * d2],
      to: [seg.to[0] + nextShift[0], seg.to[1] + nextShift[1]],
    };
  });
  return {
    start: [path.start[0], path.start[1]],
    segments,
    closed: path.closed,
  };
}

/** Splits a depth-tagged polyline into back (`isFront === false`) and front (`isFront === true`) runs. */
function splitByDepth(
  samples: readonly { point: WispPoint; front: boolean }[],
  template: Omit<WispStroke, "points" | "back">,
): { back: WispStroke[]; front: WispStroke[] } {
  const back: WispStroke[] = [];
  const front: WispStroke[] = [];
  let run: WispPoint[] = [];
  let runFront: boolean | null = null;
  const flush = () => {
    if (run.length > 1) {
      const stroke: WispStroke = { ...template, points: run, back: !runFront };
      if (runFront) front.push(stroke);
      else back.push(stroke);
    }
    run = [];
  };
  for (const sample of samples) {
    if (runFront !== null && sample.front !== runFront) {
      const last = run.at(-1);
      flush();
      if (last) run.push(last);
    }
    runFront = sample.front;
    run.push(sample.point);
  }
  flush();
  return { back, front };
}

/** Base organic hand-cut gouache pebble contour (5 smooth closed cubic segments). */
const PEBBLE_BASE: WispCubicPath = {
  start: [45, 17.5],
  segments: [
    { c1: [63, 17], c2: [75, 25], to: [82, 40] },
    { c1: [89, 55], c2: [83, 68], to: [69, 77] },
    { c1: [57, 85], c2: [45, 86], to: [32, 78] },
    { c1: [20, 71], c2: [15, 59], to: [17, 43] },
    { c1: [18, 27], c2: [28, 18], to: [45, 17.5] },
  ],
  closed: true,
};

/** Applies subtle seeded per-anchor variation (±1.2u) while keeping C1 tangents smooth. */
function seededPebble(seed: number): WispCubicPath {
  const shifts: [number, number][] = [];
  for (let k = 0; k < 5; k++) {
    shifts.push([
      (wispHash(seed, 40 + k * 2) - 0.5) * 2.4,
      (wispHash(seed, 41 + k * 2) - 0.5) * 2.4,
    ]);
  }
  const add = (p: WispPoint, s: [number, number]): WispPoint => [p[0] + s[0], p[1] + s[1]];
  const shiftAt = (k: number): [number, number] => shifts[k] ?? [0, 0];
  return {
    start: add(PEBBLE_BASE.start, shiftAt(0)),
    segments: PEBBLE_BASE.segments.map((seg, k) => {
      const next = (k + 1) % 5;
      return {
        c1: add(seg.c1, shiftAt(k)),
        c2: add(seg.c2, shiftAt(next)),
        to: add(seg.to, shiftAt(next)),
      };
    }),
    closed: true,
  };
}

/** Authored resting cursive spines for all 6 wisp variants in 0..100 space. */
const RESTING_SPINES: Record<WispVariant, WispCubicPath> = {
  loop: {
    start: [11.7, 60.4],
    segments: [
      { c1: [18, 65], c2: [26.8, 62], to: [33, 56.4] },
      { c1: [41, 49.2], c2: [43.5, 39], to: [37, 39] },
      { c1: [31.3, 39], c2: [28.5, 51.9], to: [33, 56.4] },
      { c1: [38.2, 61.6], c2: [48.8, 66.6], to: [55.5, 60.4] },
      { c1: [62.4, 54.0], c2: [74.2, 38.5], to: [60.0, 37.8] },
      { c1: [51.0, 37.4], c2: [46.2, 54.0], to: [55.5, 60.4] },
      { c1: [64.1, 66.2], c2: [78.5, 68.9], to: [89.9, 52.8] },
    ],
    closed: false,
  },
  orbit: {
    start: [9.5, 64.5],
    segments: [
      { c1: [19, 67], c2: [34, 62], to: [46, 53.5] },
      { c1: [58, 45], c2: [64, 36], to: [53, 35.5] },
      { c1: [42, 35], c2: [37, 49], to: [46, 57.5] },
      { c1: [55, 66], c2: [74, 63], to: [90.5, 41.5] },
    ],
    closed: false,
  },
  ribbon: {
    start: [10.5, 65.5],
    segments: [
      { c1: [19, 64], c2: [29, 56], to: [36, 45.5] },
      { c1: [43, 35], c2: [45, 27], to: [38, 28.5] },
      { c1: [31, 30], c2: [30, 46], to: [39, 55] },
      { c1: [48, 64], c2: [60, 66], to: [67, 57] },
      { c1: [73, 49], c2: [67, 43], to: [60, 47.5] },
      { c1: [53, 52], c2: [60, 67], to: [73, 66] },
      { c1: [81, 65.5], c2: [87, 60], to: [91, 53.5] },
    ],
    closed: false,
  },
  scribble: {
    start: [9.5, 61.5],
    segments: [
      { c1: [16, 65], c2: [23, 61], to: [27.5, 55] },
      { c1: [32, 49], c2: [33, 41.5], to: [28, 42] },
      { c1: [23, 42.5], c2: [22, 52], to: [27.5, 57] },
      { c1: [33, 62], c2: [42, 63], to: [48, 55] },
      { c1: [54, 47], c2: [56, 35], to: [49, 35.5] },
      { c1: [42.5, 36], c2: [40.5, 49], to: [47, 57] },
      { c1: [53.5, 65], c2: [65, 64], to: [71, 56] },
      { c1: [76, 49], c2: [77, 41.5], to: [71.5, 42] },
      { c1: [66, 42.5], c2: [64.5, 53], to: [71, 58.5] },
      { c1: [77, 63.5], c2: [85, 62.5], to: [91.5, 54] },
    ],
    closed: false,
  },
  spirit: {
    start: [11, 63.5],
    segments: [
      { c1: [21, 67], c2: [35, 64], to: [45, 55] },
      { c1: [56, 45], c2: [60, 28], to: [50, 26.5] },
      { c1: [40, 25], c2: [36, 43], to: [44, 54.5] },
      { c1: [52, 66], c2: [67, 66], to: [77, 58] },
      { c1: [84, 52.5], c2: [87, 43], to: [82, 37.5] },
    ],
    closed: false,
  },
  thread: {
    start: [9, 59.5],
    segments: [
      { c1: [22, 65.5], c2: [38, 64], to: [51, 58.5] },
      { c1: [62, 53.8], c2: [68, 44.5], to: [61, 43.5] },
      { c1: [54, 42.5], c2: [51, 52], to: [57.5, 57.5] },
      { c1: [64, 63], c2: [78, 63], to: [91.5, 55.5] },
    ],
    closed: false,
  },
};

interface TrochoidConfig {
  P: number;
  A: number;
  H: number;
  T: number;
  baseline: number;
  lean: number;
  tiltDeg: number;
}

const TROCHOID_WORKING: Record<WispVariant, TrochoidConfig> = {
  loop: { P: 44, A: 15.5, H: 28, T: 0.95, baseline: 63, lean: 2.8, tiltDeg: 0 },
  orbit: { P: 54, A: 17, H: 24, T: 0.95, baseline: 62, lean: 5.5, tiltDeg: -8 },
  ribbon: { P: 42, A: 15, H: 32, T: 0.95, baseline: 65, lean: 2.0, tiltDeg: 0 },
  scribble: { P: 30, A: 11.5, H: 23, T: 0.95, baseline: 62, lean: 2.2, tiltDeg: 0 },
  spirit: { P: 58, A: 17.5, H: 34, T: 0.95, baseline: 66, lean: 3.5, tiltDeg: 0 },
  thread: { P: 52, A: 10.5, H: 16.5, T: 0.95, baseline: 62, lean: 2.0, tiltDeg: 0 },
};

const TROCHOID_THINKING: Record<WispVariant, TrochoidConfig> = {
  loop: { P: 36, A: 13.2, H: 23.5, T: 1.35, baseline: 63, lean: 2.4, tiltDeg: 0 },
  orbit: { P: 45, A: 14.5, H: 20, T: 1.35, baseline: 62, lean: 4.6, tiltDeg: -8 },
  ribbon: { P: 35, A: 12.8, H: 26.8, T: 1.35, baseline: 65, lean: 1.7, tiltDeg: 0 },
  scribble: { P: 25, A: 9.8, H: 19.5, T: 1.35, baseline: 62, lean: 1.8, tiltDeg: 0 },
  spirit: { P: 48, A: 14.8, H: 28.5, T: 1.35, baseline: 66, lean: 2.9, tiltDeg: 0 },
  thread: { P: 44, A: 8.8, H: 14.0, T: 1.35, baseline: 62, lean: 1.6, tiltDeg: 0 },
};

/**
 * Generates a smooth 28-segment rolling cursive trochoid cubic Bezier curve over `u ∈ [9, 91]`
 * using exact analytic derivatives `dx/du, dy/du` converted via Hermite-to-cubic control handles.
 */
function buildTrochoidCubic(
  cfg: TrochoidConfig,
  phase: number,
  seedTiltRad: number,
  hasEyes: boolean,
): WispCubicPath {
  const uStart = 9;
  const uEnd = 91;
  const segCount = 28;
  const du = (uEnd - uStart) / segCount;
  const baseline = hasEyes ? cfg.baseline + 4 : cfg.baseline;
  const H = hasEyes ? cfg.H * 0.72 : cfg.H;
  const dTheta = TAU / cfg.P;

  const evalAt = (u: number): { x: number; y: number; dx: number; dy: number } => {
    const leftDist = u - uStart;
    const rightDist = uEnd - u;
    let q: number;
    let dq: number;
    if (leftDist <= rightDist) {
      if (leftDist < 26) {
        q = clamp(leftDist / 26, 0, 1);
        dq = leftDist > 0 ? 1 / 26 : 0;
      } else {
        q = 1;
        dq = 0;
      }
    } else if (rightDist < 26) {
      q = clamp(rightDist / 26, 0, 1);
      dq = rightDist > 0 ? -1 / 26 : 0;
    } else {
      q = 1;
      dq = 0;
    }
    const E = q * q * (3 - 2 * q);
    const dE = 6 * q * (1 - q) * dq;
    const theta = TAU * ((u - 50) / cfg.P - phase);
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    const W = E * (1 + cosT) * 0.5;
    const dW = 0.5 * dE * (1 + cosT) - 0.5 * E * sinT * dTheta;
    const x = u - cfg.A * (E * E) * sinT + cfg.lean * W;
    const dx = 1 - cfg.A * (2 * E * dE * sinT + E * E * cosT * dTheta) + cfg.lean * dW;
    const y = baseline - H * W;
    const dy = -H * dW;
    return { x, y, dx, dy };
  };

  const samples: { x: number; y: number; dx: number; dy: number }[] = [];
  for (let i = 0; i <= segCount; i++) {
    samples.push(evalAt(uStart + i * du));
  }
  const segments: WispCubic[] = [];
  for (let i = 0; i < segCount; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    if (!a || !b) continue;
    segments.push({
      c1: [a.x + (du / 3) * a.dx, a.y + (du / 3) * a.dy],
      c2: [b.x - (du / 3) * b.dx, b.y - (du / 3) * b.dy],
      to: [b.x, b.y],
    });
  }
  const firstSample = samples[0] ?? { x: uStart, y: baseline };
  const raw: WispCubicPath = {
    start: [firstSample.x, firstSample.y],
    segments,
    closed: false,
  };
  const totalTilt = (cfg.tiltDeg * Math.PI) / 180 + seedTiltRad;
  if (Math.abs(totalTilt) < 1e-6) return raw;
  const pivotY = baseline - H * 0.35;
  return transformCubicPath(raw, (p) => rotatePoint(p[0], p[1], totalTilt, 50, pivotY));
}

interface StateParams {
  breathTempo: number;
  breathY: number;
  bloom: number;
  coreOpacity: number;
  strokeOpacity: number;
  eyeScale: number;
  eyeHappy: number;
  rolling: "working" | "thinking" | null;
}

function stateParams(state: ActivityState, safeT: number, frozen: boolean): StateParams {
  switch (state) {
    case "thinking":
      return {
        breathTempo: 1.15,
        breathY: 0.018,
        bloom: frozen ? 1 : 0.97,
        coreOpacity: 1,
        strokeOpacity: 0.96,
        eyeScale: 0.88,
        eyeHappy: 0,
        rolling: frozen ? null : "thinking",
      };
    case "working":
      return {
        breathTempo: 1.45,
        breathY: 0.022,
        bloom: frozen ? 1 : 1.03,
        coreOpacity: 1,
        strokeOpacity: 1,
        eyeScale: 0.96,
        eyeHappy: 0,
        rolling: frozen ? null : "working",
      };
    case "waiting":
      return {
        breathTempo: 4.8 / 3.6,
        breathY: 0.024,
        bloom: 1,
        coreOpacity: 0.96,
        strokeOpacity: 0.92,
        eyeScale: 0.88,
        eyeHappy: 0,
        rolling: null,
      };
    case "blocked":
      return {
        breathTempo: 1.2,
        breathY: 0.012,
        bloom: 0.95,
        coreOpacity: 1,
        strokeOpacity: 1,
        eyeScale: 1.12,
        eyeHappy: 0,
        rolling: null,
      };
    case "done": {
      const celebratePop =
        frozen || safeT >= 0.65 ? 0 : 0.07 * Math.sin(Math.PI * Math.pow(safeT / 0.65, 0.75));
      return {
        breathTempo: 1,
        breathY: 0.014,
        bloom: 1 + celebratePop,
        coreOpacity: 1,
        strokeOpacity: 1,
        eyeScale: 1.05,
        eyeHappy: 1,
        rolling: null,
      };
    }
    case "failed":
      return {
        breathTempo: 0.5,
        breathY: 0.008,
        bloom: 0.96,
        coreOpacity: 0.86,
        strokeOpacity: 0.86,
        eyeScale: 0.85,
        eyeHappy: 0,
        rolling: null,
      };
    case "disconnected":
      return {
        breathTempo: 0,
        breathY: 0,
        bloom: 0.98,
        coreOpacity: 0.62,
        strokeOpacity: 0.68,
        eyeScale: 0.86,
        eyeHappy: 0,
        rolling: null,
      };
    case "interrupted":
      return {
        breathTempo: 0,
        breathY: 0,
        bloom: 0.98,
        coreOpacity: 0.8,
        strokeOpacity: 0.82,
        eyeScale: 0.82,
        eyeHappy: 0,
        rolling: null,
      };
    case "idle":
    default:
      return {
        breathTempo: 1,
        breathY: 0.014,
        bloom: 1,
        coreOpacity: 1,
        strokeOpacity: 1,
        eyeScale: 1,
        eyeHappy: 0,
        rolling: null,
      };
  }
}

/** Applies the chosen `strokeStyle` (smooth, tapered, sketch, dotted) to a stroke list. */
function styleStrokes(
  strokes: WispStroke[],
  style: WispStrokeStyle,
  seed: number,
  opacityScale: number,
): WispStroke[] {
  const out: WispStroke[] = [];
  for (let i = 0; i < strokes.length; i++) {
    const stroke = strokes[i];
    if (!stroke) continue;
    const baseOpacity = clamp(stroke.opacity * opacityScale, 0, 1);
    if (style === "tapered") {
      out.push({
        ...stroke,
        opacity: baseOpacity,
        taper: true,
        dashed: false,
        dash: undefined,
      });
    } else if (style === "dotted") {
      out.push({
        ...stroke,
        opacity: baseOpacity,
        taper: false,
        dashed: true,
        dash: [0.1, 8.8],
      });
    } else if (style === "sketch") {
      out.push({
        ...stroke,
        opacity: baseOpacity,
        taper: false,
      });
      const echoCubic = stroke.cubic ? sketchEchoCubic(stroke.cubic, seed + i * 17) : undefined;
      const echoPoints = echoCubic
        ? sampleCubicPath(echoCubic, echoCubic.segments.length > 14 ? 4 : 12)
        : sketchEchoPoints(stroke.points, seed + i * 17);
      out.push({
        ...stroke,
        points: echoPoints,
        cubic: echoCubic,
        width: stroke.width * 0.48,
        opacity: clamp(baseOpacity * 0.42, 0, 1),
        taper: false,
      });
    } else {
      out.push({
        ...stroke,
        opacity: baseOpacity,
        taper: false,
      });
    }
  }
  return out;
}

/** Computes one deterministic animation frame for any of the 6 Claude Duet wisp variants. */
export function wispFrame(options: WispFrameOptions): WispFrame {
  const { variant, state, still, strokeStyle = "smooth", vibe, boopAge, hasEyes = false } = options;
  const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : 0;
  const safeT = Number.isFinite(options.t) && options.t > 0 ? options.t : 0;
  const vc = vibeConfig(vibe);
  const frozen = still || vc.still || state === "disconnected" || state === "interrupted";
  const params = stateParams(state, safeT, frozen);

  const failDamp = state === "failed" ? Math.max(0, 1 - safeT / 0.65) : 1;
  const amp = frozen ? 0 : vc.amplitude * failDamp;
  const breathT = frozen ? 0 : safeT * vc.tempoScale * params.breathTempo * failDamp;
  const breathAngle = (TAU / 4.8) * breathT;
  const breathWave = Math.sin(breathAngle);

  const seedPhase = wispHash(seed, 1);
  const seedRotDeg = (wispHash(seed, 3) - 0.5) * 10; // ±5°
  const spineTiltRad = ((wispHash(seed, 10) - 0.5) * 8 * Math.PI) / 180; // ±4°
  const spineScaleX = 1 + (wispHash(seed, 11) - 0.5) * 0.06; // ±3%
  const spineScaleY = 1 + (wispHash(seed, 12) - 0.5) * 0.06; // ±3%

  const boop = frozen ? { scaleX: 1, scaleY: 1, lift: 0 } : boopScale(boopAge);
  const boopBurst =
    !frozen && boopAge !== undefined && Number.isFinite(boopAge) && boopAge >= 0 && boopAge < 0.55
      ? Math.sin((Math.PI * boopAge) / 0.55) * Math.exp(-boopAge * 2.2)
      : 0;

  const shakeX =
    !frozen && state === "failed" && safeT < 0.5
      ? 4.2 * Math.sin(safeT * 44) * (1 - safeT / 0.5)
      : 0;
  const quiverX =
    !frozen && state === "blocked" && safeT < 0.75
      ? 0.8 * Math.sin(safeT * 38) * (1 - safeT / 0.75) * amp
      : 0;

  const floatX = 0.45 * Math.cos(breathAngle * 0.7) * amp;
  const floatY =
    (state === "waiting" ? -1.6 * breathWave * amp : -0.55 * breathWave * amp) + boop.lift;

  // Organic hand-cut pebble core with seeded anchor variation, ±5° rotation, breathing & boop.
  const coreScaleX = params.bloom * (1 - params.breathY * 0.5 * breathWave * amp) * boop.scaleX;
  const coreScaleY = params.bloom * (1 + params.breathY * breathWave * amp) * boop.scaleY;
  const coreRotation = seedRotDeg + 1.2 * Math.sin(breathAngle * 0.7) * amp;
  const coreRotRad = (coreRotation * Math.PI) / 180;
  const coreCx = PEBBLE_CX + floatX;
  const coreCy = PEBBLE_CY + floatY;
  const coreRx = Math.max(1, PEBBLE_BASE_RX * coreScaleX);
  const coreRy = Math.max(1, PEBBLE_BASE_RY * coreScaleY);

  const coreContour = transformCubicPath(seededPebble(seed), (p) => {
    const sx = PEBBLE_CX + (p[0] - PEBBLE_CX) * coreScaleX;
    const sy = PEBBLE_CY + (p[1] - PEBBLE_CY) * coreScaleY;
    const [rx, ry] = rotatePoint(sx, sy, coreRotRad, PEBBLE_CX, PEBBLE_CY);
    return [rx + floatX, ry + floatY];
  });

  // Single continuous bold cursive pen stroke cleanly on top of the pebble.
  const safeVariant: WispVariant = Object.hasOwn(RESTING_SPINES, variant) ? variant : "loop";
  let strokeCubic: WispCubicPath;
  if (params.rolling !== null) {
    const cfg =
      params.rolling === "thinking"
        ? TROCHOID_THINKING[safeVariant]
        : TROCHOID_WORKING[safeVariant];
    const phase = seedPhase + (safeT * vc.tempoScale) / cfg.T;
    const rawTrochoid = buildTrochoidCubic(cfg, phase, spineTiltRad * 0.5, hasEyes);
    strokeCubic = transformCubicPath(rawTrochoid, (p) => [
      PEBBLE_CX + (p[0] - PEBBLE_CX) * boop.scaleX + floatX,
      PEBBLE_CY + (p[1] - PEBBLE_CY) * boop.scaleY + floatY,
    ]);
  } else {
    const baseSpine = RESTING_SPINES[safeVariant];
    const swayX = (state === "idle" ? 0.8 * Math.sin(breathAngle * 0.85) * amp : 0) + quiverX;
    const swayY = state === "idle" ? -0.65 * breathWave * amp : 0;
    const blockedCompress = state === "blocked" ? 0.88 : 1;
    const strokeScaleX = params.bloom * boop.scaleX;
    const strokeScaleY = params.bloom * boop.scaleY;
    strokeCubic = transformCubicPath(baseSpine, (p) => {
      // Seeded personality around (50.5, 52)
      const px = PEBBLE_CX + (p[0] - PEBBLE_CX) * spineScaleX;
      const py = 52 + (p[1] - 52) * spineScaleY;
      const [rtx, rty] = rotatePoint(px, py, spineTiltRad, PEBBLE_CX, 52);
      // Blocked loop compression & eyes clearance below forehead
      let y = 60 + (rty - 60) * blockedCompress;
      if (hasEyes) {
        y = 64 + (y - 60) * 0.72;
      }
      const fx = PEBBLE_CX + (rtx - PEBBLE_CX) * strokeScaleX + floatX + swayX;
      const fy = PEBBLE_CY + (y - PEBBLE_CY) * strokeScaleY + floatY + swayY;
      return [fx, fy];
    });
  }

  const samplesPerSegment = strokeCubic.segments.length > 14 ? 4 : 12;
  const strokePoints = sampleCubicPath(strokeCubic, samplesPerSegment);
  const rawFront: WispStroke[] = [
    {
      points: strokePoints,
      cubic: strokeCubic,
      width: BASE_STROKE_WIDTH,
      opacity: 1,
      back: false,
    },
  ];

  const frontStrokes = styleStrokes(rawFront, strokeStyle, seed + 101, params.strokeOpacity);

  const eyeClock = frozen ? 0 : safeT * vc.tempoScale + seedPhase * TAU;
  const stateEyeY = state === "thinking" ? -1.0 : state === "waiting" ? 1.2 : 0;
  const eyeOffset = {
    x: 1.2 * Math.sin(breathAngle * 0.85) * amp,
    y: -19.5 + stateEyeY + 0.6 * Math.cos(breathAngle * 1.1) * amp,
    scale: params.eyeScale * (1 + 0.12 * boopBurst),
    blink: frozen ? 1 : blinkAt(eyeClock),
    happy: params.eyeHappy,
  };

  return {
    core: {
      cx: coreCx,
      cy: coreCy,
      rx: coreRx,
      ry: coreRy,
      rotation: coreRotation,
      opacity: params.coreOpacity,
      contour: coreContour,
    },
    backStrokes: [],
    frontStrokes,
    sparks: [],
    eyeOffset,
    shakeX,
  };
}

/**
 * Generates Duet-style ambient flair strokes and sparks worn around geometric characters.
 */
export function flairStrokes(
  flair: AvatarFlair,
  t: number,
  still: boolean,
): { back: WispStroke[]; front: WispStroke[]; sparks: WispSpark[] } {
  if (flair === "none") return { back: [], front: [], sparks: [] };
  const safeT = !still && Number.isFinite(t) && t > 0 ? t : 0;

  if (flair === "loop") {
    const steps = 36;
    const tilt = -0.26 + 0.08 * Math.sin(safeT * 1.2);
    const rx = 45;
    const ry = 15;
    const head = 0.65 + safeT * 1.15;
    const arcSpan = TAU * 0.82;
    const samples: { point: WispPoint; front: boolean }[] = [];
    for (let i = 0; i <= steps; i++) {
      const psi = head - arcSpan + (arcSpan * i) / steps;
      const pt = rotatePoint(50 + rx * Math.cos(psi), 54 + ry * Math.sin(psi), tilt, 50, 54);
      samples.push({ point: pt, front: Math.sin(psi) >= 0 });
    }
    const split = splitByDepth(samples, { width: 3.4, opacity: 0.88, taper: true });
    const tip = samples[steps]?.point;
    return {
      back: split.back,
      front: split.front,
      sparks: tip ? [{ x: tip[0], y: tip[1], r: 2.1, opacity: 0.9, kind: "star" }] : [],
    };
  }

  if (flair === "sparkles") {
    const anchors: readonly [number, number, number][] = [
      [14, 22, 0],
      [86, 20, 1.5],
      [12, 72, 3.1],
      [88, 68, 4.4],
      [50, 8, 2.2],
    ];
    const sparks: WispSpark[] = anchors.map(([ax, ay, phase], i) => {
      const twinkle = 0.68 + 0.32 * Math.sin(safeT * 2.6 + phase);
      const bob = Math.sin(safeT * 1.8 + phase) * 2.2;
      return {
        x: ax,
        y: ay + bob,
        r: (i < 2 ? 2.8 : 2.0) * twinkle,
        opacity: clamp(0.48 + 0.48 * twinkle, 0, 1),
        kind: i % 2 === 0 ? "star" : "dot",
      };
    });
    return { back: [], front: [], sparks };
  }

  // "halo-ring": delicate tilted halo floating above the character's head.
  const steps = 28;
  const cy = 9 + Math.sin(safeT * 1.7) * 1.5;
  const tilt = 0.06 * Math.sin(safeT * 1.1);
  const samples: { point: WispPoint; front: boolean }[] = [];
  for (let i = 0; i <= steps; i++) {
    const psi = (i / steps) * TAU;
    const pt = rotatePoint(50 + 23 * Math.cos(psi), cy + 6.2 * Math.sin(psi), tilt, 50, cy);
    samples.push({ point: pt, front: Math.sin(psi) >= 0 });
  }
  const split = splitByDepth(samples, { width: 3.0, opacity: 0.9 });
  return {
    back: split.back,
    front: split.front,
    sparks: [
      { x: 24, y: cy - 1, r: 1.7, opacity: 0.78, kind: "star" },
      { x: 76, y: cy + 1, r: 1.4, opacity: 0.65, kind: "dot" },
    ],
  };
}
