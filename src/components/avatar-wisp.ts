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
// Zero React/DOM imports; coordinates live in the same -8..108 (center 50, 50) box as Avatar.tsx
// and mirror 1-to-1 in SwiftUI Canvas.

export type WispPoint = readonly [number, number];

export interface WispStroke {
  points: WispPoint[];
  width: number;
  opacity: number;
  dashed?: boolean;
  dash?: readonly [number, number];
  taper?: boolean;
  closed?: boolean;
  back?: boolean;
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
  strokeStyle?: WispStrokeStyle;
  vibe?: AvatarVibe;
  boopAge?: number;
}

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

/** Unit left-normal at vertex `i` of a polyline. */
function polylineNormal(points: readonly WispPoint[], index: number): [number, number] {
  const prev = points[Math.max(0, index - 1)];
  const next = points[Math.min(points.length - 1, index + 1)];
  const tx = next[0] - prev[0];
  const ty = next[1] - prev[1];
  const len = Math.hypot(tx, ty);
  if (len < 1e-6) return [0, -1];
  return [-ty / len, tx / len];
}

/**
 * Generates an exact closed calligraphic polygon tapering smoothly from tip to tip with
 * `sin(pi * u)^0.7`. Both SVG `<path>` and SwiftUI `Path` can fill these vertices identically.
 */
export function taperedRibbonPolygon(points: readonly WispPoint[], maxWidth: number): WispPoint[] {
  const n = points.length;
  if (n < 2 || !Number.isFinite(maxWidth) || maxWidth <= 0) return [];
  const dists: number[] = [0];
  let total = 0;
  for (let i = 1; i < n; i++) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    dists.push(total);
  }
  const left: WispPoint[] = [];
  const right: WispPoint[] = [];
  for (let i = 0; i < n; i++) {
    const u = total > 1e-6 ? dists[i] / total : i / (n - 1);
    const [nx, ny] = polylineNormal(points, i);
    const profile = i === 0 || i === n - 1 ? 0 : Math.pow(Math.max(0, Math.sin(Math.PI * u)), 0.7);
    const hw = maxWidth * 0.5 * profile;
    const [x, y] = points[i];
    left.push([x + nx * hw, y + ny * hw]);
    right.push([x - nx * hw, y - ny * hw]);
  }
  right.reverse();
  return [...left, ...right];
}

/** Converts a list of points to a compact SVG path string with 2-decimal coordinates. */
export function pointsToSvgPath(points: readonly WispPoint[], closed = false): string {
  if (points.length === 0) return "";
  const fmt = (v: number) => v.toFixed(2);
  let out = `M${fmt(points[0][0])} ${fmt(points[0][1])}`;
  for (let i = 1; i < points.length; i++) {
    out += ` L${fmt(points[i][0])} ${fmt(points[i][1])}`;
  }
  return closed ? `${out} Z` : out;
}

/**
 * Builds a subtle hand-drawn secondary pass offset perpendicular to a spine polyline,
 * tapering back to zero at the endpoints for `strokeStyle === "sketch"`.
 */
export function sketchEchoPoints(points: readonly WispPoint[], seed: number): WispPoint[] {
  const n = points.length;
  if (n === 0) return [];
  if (n === 1) return [[points[0][0], points[0][1]]];
  const phase = wispHash(seed, 19) * TAU;
  const out: WispPoint[] = [];
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const [nx, ny] = polylineNormal(points, i);
    const env = Math.sin(Math.PI * u);
    const offset =
      (1.15 * Math.sin(u * Math.PI * 3.5 + phase) +
        0.55 * Math.cos(u * Math.PI * 7 + phase * 1.7)) *
      env;
    out.push([points[i][0] + nx * offset, points[i][1] + ny * offset]);
  }
  return out;
}

/** Extracts a continuous sub-polyline over `[startFrac, endFrac]` (in `[0, 1]`). */
function slicePolyline(
  points: readonly WispPoint[],
  startFrac: number,
  endFrac: number,
): WispPoint[] {
  const n = points.length;
  if (n < 2) return [...points];
  const a = clamp(startFrac, 0, 1);
  const b = clamp(endFrac, a, 1);
  const maxIndex = n - 1;
  const fStart = a * maxIndex;
  const fEnd = b * maxIndex;
  const sampleAt = (pos: number): WispPoint => {
    const i0 = Math.min(maxIndex, Math.floor(pos));
    const i1 = Math.min(maxIndex, i0 + 1);
    const frac = pos - i0;
    return [
      points[i0][0] + (points[i1][0] - points[i0][0]) * frac,
      points[i0][1] + (points[i1][1] - points[i0][1]) * frac,
    ];
  };
  const result: WispPoint[] = [sampleAt(fStart)];
  for (let i = Math.floor(fStart) + 1; i <= Math.ceil(fEnd) - 1; i++) {
    result.push(points[i]);
  }
  result.push(sampleAt(fEnd));
  return result;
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

interface StateParams {
  speed: number;
  breath: number;
  bloom: number;
  tighten: number;
  sparkBoost: number;
  jitter: number;
  retrace: boolean;
  coreOpacity: number;
  strokeOpacity: number;
  eyeScale: number;
  eyeHappy: number;
}

function stateParams(state: ActivityState, safeT: number, frozen: boolean): StateParams {
  switch (state) {
    case "thinking":
      return {
        speed: 1.4,
        breath: 0.025,
        bloom: 0.94,
        tighten: 0.89,
        sparkBoost: 0.72,
        jitter: 0,
        retrace: !frozen,
        coreOpacity: 1,
        strokeOpacity: 0.96,
        eyeScale: 0.86,
        eyeHappy: 0,
      };
    case "working":
      return {
        speed: 2.05,
        breath: 0.04,
        bloom: 1.05,
        tighten: 1,
        sparkBoost: 1,
        jitter: 0,
        retrace: false,
        coreOpacity: 1,
        strokeOpacity: 1,
        eyeScale: 0.94,
        eyeHappy: 0,
      };
    case "waiting":
      return {
        speed: 0.55,
        breath: 0.055,
        bloom: 1.03,
        tighten: 1.04,
        sparkBoost: 0.4,
        jitter: 0,
        retrace: false,
        coreOpacity: 0.96,
        strokeOpacity: 0.9,
        eyeScale: 0.88,
        eyeHappy: 0,
      };
    case "blocked":
      return {
        speed: 2.4,
        breath: 0.02,
        bloom: 0.9,
        tighten: 0.84,
        sparkBoost: 0.9,
        jitter: frozen ? 0 : 1.35,
        retrace: false,
        coreOpacity: 1,
        strokeOpacity: 1,
        eyeScale: 1.12,
        eyeHappy: 0,
      };
    case "done": {
      const celebratePop = frozen
        ? 0
        : 0.07 * Math.sin(Math.PI * Math.min(1, safeT / 0.85)) * Math.exp(-safeT * 1.3);
      return {
        speed: 1.15,
        breath: 0.036,
        bloom: 1.08 + celebratePop,
        tighten: 1.06,
        sparkBoost: 1.15,
        jitter: 0,
        retrace: false,
        coreOpacity: 1,
        strokeOpacity: 1,
        eyeScale: 1.05,
        eyeHappy: 1,
      };
    }
    case "failed":
      return {
        speed: 0.35,
        breath: 0.012,
        bloom: 0.92,
        tighten: 0.96,
        sparkBoost: 0.15,
        jitter: 0,
        retrace: false,
        coreOpacity: 0.86,
        strokeOpacity: 0.82,
        eyeScale: 0.85,
        eyeHappy: 0,
      };
    case "disconnected":
      return {
        speed: 0,
        breath: 0,
        bloom: 0.96,
        tighten: 1,
        sparkBoost: 0.2,
        jitter: 0,
        retrace: false,
        coreOpacity: 0.62,
        strokeOpacity: 0.68,
        eyeScale: 0.86,
        eyeHappy: 0,
      };
    case "interrupted":
      return {
        speed: 0,
        breath: 0,
        bloom: 0.98,
        tighten: 1,
        sparkBoost: 0.25,
        jitter: 0,
        retrace: false,
        coreOpacity: 0.8,
        strokeOpacity: 0.82,
        eyeScale: 0.82,
        eyeHappy: 0,
      };
    case "idle":
    default:
      return {
        speed: 1,
        breath: 0.03,
        bloom: 1,
        tighten: 1,
        sparkBoost: 0.55,
        jitter: 0,
        retrace: false,
        coreOpacity: 1,
        strokeOpacity: 0.96,
        eyeScale: 1,
        eyeHappy: 0,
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
        dash: [1.5, 5.2],
      });
    } else if (style === "sketch") {
      out.push({
        ...stroke,
        opacity: baseOpacity,
        taper: false,
      });
      out.push({
        ...stroke,
        points: sketchEchoPoints(stroke.points, seed + i * 17),
        width: stroke.width * 0.56,
        opacity: clamp(baseOpacity * 0.46, 0, 1),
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

/** Computes one deterministic animation frame for any of the 6 whimsical wisp variants. */
export function wispFrame(options: WispFrameOptions): WispFrame {
  const { variant, state, still, strokeStyle = "smooth", vibe, boopAge } = options;
  const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : 0;
  const safeT = Number.isFinite(options.t) && options.t > 0 ? options.t : 0;
  const vc = vibeConfig(vibe);
  const frozen = still || vc.still || state === "disconnected" || state === "interrupted";
  const params = stateParams(state, safeT, frozen);

  // Failure damps smoothly into subdued stillness after 0.5 s.
  const failDamp = state === "failed" ? Math.max(0, 1 - safeT / 0.65) : 1;
  const motionT = frozen ? 0 : safeT * vc.tempoScale * params.speed * failDamp;
  const amp = frozen ? 0 : vc.amplitude * failDamp;

  const seedPhase = wispHash(seed, 1) * TAU;
  const tiltSign = wispHash(seed, 2) < 0.5 ? -1 : 1;
  const tiltJitter = (wispHash(seed, 3) - 0.5) * 0.24;
  const scaleJitter = 0.94 + wispHash(seed, 4) * 0.12;
  const aspectJitter = (wispHash(seed, 5) - 0.5) * 0.06;

  const boop = frozen ? { scaleX: 1, scaleY: 1, lift: 0 } : boopScale(boopAge);
  const boopBurst =
    !frozen && boopAge !== undefined && Number.isFinite(boopAge) && boopAge >= 0 && boopAge < 0.55
      ? Math.sin((Math.PI * boopAge) / 0.55) * Math.exp(-boopAge * 2.2)
      : 0;

  const shakeX =
    !frozen && state === "failed" && safeT < 0.5
      ? 4.2 * Math.sin(safeT * 44) * (1 - safeT / 0.5)
      : 0;

  const breathWave = Math.sin(motionT * 1.9);
  const floatY = -1.6 * Math.sin(motionT * 1.35) * amp + boop.lift;
  const floatX = 0.9 * Math.cos(motionT * 0.95) * amp;
  const knotJitter = (index: number) =>
    params.jitter > 0 ? params.jitter * Math.sin(motionT * 14 + index * 2.1) : 0;

  // Retrace window used during `thinking` to smoothly trace along primary curves.
  const retraceStart = params.retrace ? 0.38 * (0.5 - 0.5 * Math.cos(motionT * 2.1)) : 0;
  const retraceEnd = params.retrace ? retraceStart + 0.62 : 1;
  const maybeRetrace = (pts: WispPoint[]) =>
    params.retrace ? slicePolyline(pts, retraceStart, retraceEnd) : pts;

  let coreCx = 50 + floatX;
  let coreCy = 50 + floatY;
  let coreRx = 24 * scaleJitter * params.bloom;
  let coreRy = 24 * scaleJitter * params.bloom;
  let coreRotation = tiltJitter * (180 / Math.PI) * 0.5 + 3.5 * Math.sin(motionT * 0.8) * amp;

  const rawBack: WispStroke[] = [];
  const rawFront: WispStroke[] = [];
  const sparks: WispSpark[] = [];

  switch (variant) {
    case "loop": {
      // Claude Duet flagship: warm circle crossed by a sweeping cursive double-loop ribbon.
      coreRx =
        25 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX;
      coreRy =
        25 *
        scaleJitter *
        params.bloom *
        (1 - params.breath * 0.8 * breathWave * amp + aspectJitter) *
        boop.scaleY;

      const steps = 48;
      const samples: { point: WispPoint; front: boolean }[] = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const phi = (u - 0.5) * TAU * 2 + Math.PI;
        const env = Math.sin(u * Math.PI);
        const ripple = 2.6 * amp * Math.sin(u * Math.PI * 2 - motionT * 2.2);
        const lx =
          50 +
          (u - 0.5) * 84 * params.tighten -
          11.2 * Math.sin(phi) * env * params.tighten +
          knotJitter(i);
        const ly =
          50 +
          floatY -
          13.8 * Math.cos(phi) * env * params.tighten +
          5 * (u - 0.5) * -tiltSign +
          ripple;
        const pt = rotatePoint(lx, ly, tiltJitter * 0.6, 50, 50 + floatY);
        const front = -Math.cos(phi) >= -0.05;
        samples.push({ point: pt, front });
      }
      const trimmed = params.retrace
        ? samples.slice(
            Math.floor(retraceStart * steps),
            Math.max(Math.floor(retraceStart * steps) + 2, Math.ceil(retraceEnd * steps) + 1),
          )
        : samples;
      const split = splitByDepth(trimmed, { width: 4.8, opacity: 0.96 });
      rawBack.push(...split.back);
      rawFront.push(...split.front);

      for (let k = 0; k < 2; k++) {
        const a = seedPhase + k * Math.PI + motionT * 0.75 * (k === 0 ? 1 : -1);
        const rOrbit = (35 + k * 5) * params.bloom;
        sparks.push({
          x: 50 + Math.cos(a) * rOrbit,
          y: 50 + floatY + Math.sin(a) * (rOrbit * 0.62) - 4,
          r: 1.7 + 0.5 * Math.sin(motionT * 3 + k * 2),
          opacity: clamp(0.55 * params.sparkBoost, 0, 1),
          kind: k === 0 ? "star" : "dot",
        });
      }
      break;
    }

    case "orbit": {
      // Soft core orbited by 2-3 tilted calligraphic elliptical ribbons cleanly split by depth.
      coreRx =
        20.5 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX;
      coreRy =
        20.5 *
        scaleJitter *
        params.bloom *
        (1 - params.breath * 0.7 * breathWave * amp) *
        boop.scaleY;

      const ringCount = wispHash(seed, 6) > 0.45 ? 3 : 2;
      const steps = 36;
      for (let k = 0; k < ringCount; k++) {
        const dir = k % 2 === 0 ? 1 : -1;
        const rx = (37 + k * 2.5) * params.tighten * params.bloom;
        const ry = (13.5 + k * 2.2) * params.tighten * params.bloom;
        const tilt =
          ((k * Math.PI) / ringCount - 0.35) * tiltSign +
          tiltJitter +
          0.08 * amp * Math.sin(motionT + k);
        const head = seedPhase + k * 2.1 + motionT * dir * (1.25 + k * 0.25);
        const arcSpan = params.retrace ? TAU * 0.58 : TAU * 0.82;
        const samples: { point: WispPoint; front: boolean }[] = [];
        for (let i = 0; i <= steps; i++) {
          const psi = head - arcSpan + (arcSpan * i) / steps;
          const lx = rx * Math.cos(psi);
          const ly = ry * Math.sin(psi);
          const pt = rotatePoint(50 + lx, 50 + floatY + ly, tilt, 50, 50 + floatY);
          samples.push({
            point: [pt[0] + knotJitter(i + k), pt[1]],
            front: Math.sin(psi) >= 0,
          });
        }
        const split = splitByDepth(samples, {
          width: k === 0 ? 4.4 : 3.4,
          opacity: k === 0 ? 0.96 : 0.78,
        });
        rawBack.push(...split.back);
        rawFront.push(...split.front);

        const tip = samples[steps].point;
        sparks.push({
          x: tip[0],
          y: tip[1],
          r: k === 0 ? 2.4 : 1.7,
          opacity: clamp(0.85 * params.sparkBoost, 0, 1),
          kind: k === 0 ? "star" : "dot",
        });
      }
      break;
    }

    case "ribbon": {
      // Flowing S-curve kite-tail ribbon weaving around the core with a travelling harmonic wave.
      coreCx = 48 + floatX;
      coreCy = 48 + floatY;
      coreRx =
        21.5 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX;
      coreRy =
        21.5 *
        scaleJitter *
        params.bloom *
        (1 - params.breath * 0.7 * breathWave * amp) *
        boop.scaleY;

      const steps = 44;
      const samples: { point: WispPoint; front: boolean }[] = [];
      const echoPts: WispPoint[] = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const wave = 4.6 * Math.sin(u * Math.PI * 3 - motionT * 2.6) * amp;
        const sCurve = Math.sin((u - 0.5) * Math.PI * 2.2) * 20 * params.tighten;
        const lx = 10 + u * 80 + Math.sin(u * Math.PI * 2) * 5 * tiltSign + knotJitter(i);
        const ly = 72 - u * 44 + floatY + sCurve * tiltSign + wave;
        const pt = rotatePoint(lx, ly, tiltJitter * 0.5, 50, 50 + floatY);
        samples.push({ point: pt, front: u >= 0.36 });
        echoPts.push([pt[0] - 4.5 * tiltSign, pt[1] + 5.5]);
      }
      const trimmedSamples = params.retrace
        ? samples.slice(
            Math.floor(retraceStart * steps),
            Math.max(Math.floor(retraceStart * steps) + 2, Math.ceil(retraceEnd * steps) + 1),
          )
        : samples;
      const split = splitByDepth(trimmedSamples, { width: 5.2, opacity: 0.96 });
      rawBack.push(...split.back);
      rawFront.push(...split.front);
      rawBack.push({
        points: maybeRetrace(echoPts.slice(0, Math.floor(steps * 0.72))),
        width: 2.6,
        opacity: 0.5,
        back: true,
      });

      for (let k = 0; k < 3; k++) {
        const u = clamp(0.14 + k * 0.36 + 0.04 * Math.sin(motionT * 2 + k), 0.05, 0.95);
        const idx = Math.min(steps, Math.round(u * steps));
        const p = samples[idx].point;
        sparks.push({
          x: p[0] + (k - 1) * 5,
          y: p[1] - 7 - k * 1.5,
          r: k === 1 ? 2.3 : 1.6,
          opacity: clamp(0.75 * params.sparkBoost, 0, 1),
          kind: k === 1 ? "star" : "dot",
        });
      }
      break;
    }

    case "scribble": {
      // Loose hand-drawn continuous yarn loop that tightens on thinking and blooms on done.
      coreRx =
        21 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX;
      coreRy =
        21 *
        scaleJitter *
        params.bloom *
        (1 - params.breath * 0.7 * breathWave * amp) *
        boop.scaleY;

      const steps = 64;
      const p1 = wispHash(seed, 7) * TAU;
      const p2 = wispHash(seed, 8) * TAU;
      const samples: { point: WispPoint; front: boolean }[] = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const theta = u * TAU * 2.2 + seedPhase * 0.4 + motionT * 0.65 * tiltSign;
        const radial =
          (31 +
            7.5 * Math.cos(2 * theta + p1 + motionT * 1.2 * amp) +
            4.5 * Math.sin(3 * theta + p2 - motionT * 1.5 * amp)) *
          params.tighten *
          params.bloom;
        const x = 50 + Math.cos(theta) * radial + knotJitter(i);
        const y = 50 + floatY + Math.sin(theta) * radial * 0.88;
        const front = Math.sin(theta * 1.5 + p1) >= 0;
        samples.push({ point: [x, y], front });
      }
      const trimmed = params.retrace
        ? samples.slice(
            Math.floor(retraceStart * steps),
            Math.max(Math.floor(retraceStart * steps) + 2, Math.ceil(retraceEnd * steps) + 1),
          )
        : samples;
      const split = splitByDepth(trimmed, { width: 3.8, opacity: 0.94 });
      rawBack.push(...split.back);
      rawFront.push(...split.front);

      for (let k = 0; k < 2; k++) {
        const a = p2 + k * 2.8 + motionT * 1.1;
        sparks.push({
          x: 50 + Math.cos(a) * 39 * params.bloom,
          y: 50 + floatY + Math.sin(a) * 34 * params.bloom,
          r: 1.9,
          opacity: clamp(0.65 * params.sparkBoost, 0, 1),
          kind: k === 0 ? "dot" : "star",
        });
      }
      break;
    }

    case "spirit": {
      // Ghibli-inspired tapered will-o'-the-wisp rising teardrop flame with drifting ember sparks.
      coreCy = 55 + floatY;
      coreRx =
        18 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX;
      coreRy =
        21.5 *
        scaleJitter *
        params.bloom *
        (1 - params.breath * 0.6 * breathWave * amp) *
        boop.scaleY;
      coreRotation = 4 * Math.sin(motionT * 1.6) * amp;

      const steps = 32;
      const tipSway = (6 * tiltSign + 5.5 * Math.sin(motionT * 2.3) * amp) * params.tighten;
      const leftFlame: WispPoint[] = [];
      const rightFlame: WispPoint[] = [];
      const innerCurl: WispPoint[] = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const belly = Math.sin(Math.pow(u, 0.72) * Math.PI);
        const sway = tipSway * u * u + 2.4 * Math.sin(u * Math.PI * 2.5 - motionT * 3.1) * amp * u;
        const y = 84 - u * 72 + floatY * 0.6;
        const width = 26 * belly * params.tighten * params.bloom;
        leftFlame.push([50 - width + sway + knotJitter(i), y]);
        rightFlame.push([50 + width + sway - knotJitter(i), y]);
        const curlX =
          50 +
          sway * 0.85 +
          Math.sin(u * Math.PI * 2.2 - motionT * 2.4) * (10 * (1 - u * 0.5)) * tiltSign;
        innerCurl.push([curlX, 78 - u * 56 + floatY * 0.7]);
      }
      rawBack.push({
        points: maybeRetrace(leftFlame),
        width: 4.5,
        opacity: 0.92,
        back: true,
      });
      rawFront.push({
        points: maybeRetrace(rightFlame),
        width: 4.5,
        opacity: 0.96,
        back: false,
      });
      rawFront.push({
        points: maybeRetrace(innerCurl),
        width: 3.1,
        opacity: 0.76,
        back: false,
      });

      // 4 drifting rising ember sparks that wrap smoothly without popping.
      for (let k = 0; k < 4; k++) {
        const base = wispHash(seed, 20 + k);
        const progress = (base + motionT * (0.28 + k * 0.06)) % 1;
        const fade = Math.sin(Math.PI * progress);
        const angle = (wispHash(seed, 30 + k) - 0.5) * 1.4;
        sparks.push({
          x: 50 + Math.sin(angle + motionT * 1.2 + k) * (14 + progress * 16),
          y: 74 - progress * 64 + floatY * 0.4,
          r: (1.5 + (k % 2) * 0.8) * (0.6 + 0.5 * fade),
          opacity: clamp(fade * 0.95 * params.sparkBoost, 0, 1),
          kind: k % 2 === 0 ? "dot" : "star",
        });
      }
      break;
    }

    case "thread": {
      // Minimalist warm dot orbited by a whimsical dotted arc thread with travelling beads.
      coreRx =
        16.5 * scaleJitter * params.bloom * (1 + params.breath * breathWave * amp) * boop.scaleX;
      coreRy =
        16.5 *
        scaleJitter *
        params.bloom *
        (1 - params.breath * 0.7 * breathWave * amp) *
        boop.scaleY;

      const steps = 40;
      const arcPts: WispPoint[] = [];
      const backPts: WispPoint[] = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const angle =
          -Math.PI * 0.82 + u * Math.PI * 1.65 + tiltJitter + 0.14 * Math.sin(motionT) * amp;
        const radius =
          (33 + 6 * Math.sin(u * Math.PI * 2 + seedPhase * 0.5)) * params.tighten * params.bloom;
        const x = 50 + Math.cos(angle) * radius + knotJitter(i);
        const y = 50 + floatY + Math.sin(angle) * radius * 0.84;
        arcPts.push([x, y]);
        if (i <= steps / 2) {
          backPts.push([
            50 - Math.cos(angle) * (radius * 0.72),
            50 + floatY - Math.sin(angle) * (radius * 0.62),
          ]);
        }
      }
      const trimmedArc = maybeRetrace(arcPts);
      rawFront.push({
        points: trimmedArc,
        width: 3.1,
        opacity: 0.92,
        dashed: true,
        dash: [3.2, 5.4],
        back: false,
      });
      rawBack.push({
        points: maybeRetrace(backPts),
        width: 2.2,
        opacity: 0.48,
        dashed: true,
        dash: [2.2, 5.8],
        back: true,
      });

      // 3 travelling beads gliding along the arc thread.
      for (let k = 0; k < 3; k++) {
        const pos = (0.16 + k * 0.33 + motionT * 0.22) % 1;
        const idx = Math.min(steps, Math.floor(pos * steps));
        const nextIdx = Math.min(steps, idx + 1);
        const frac = pos * steps - idx;
        const bx = arcPts[idx][0] + (arcPts[nextIdx][0] - arcPts[idx][0]) * frac;
        const by = arcPts[idx][1] + (arcPts[nextIdx][1] - arcPts[idx][1]) * frac;
        sparks.push({
          x: bx,
          y: by,
          r: k === 1 ? 3.5 : 2.5,
          opacity: clamp(0.95 * Math.max(params.sparkBoost, 0.55), 0, 1),
          kind: "dot",
        });
      }
      break;
    }
  }

  // Celebratory extra sparks on `done` state.
  if (state === "done") {
    for (let k = 0; k < 4; k++) {
      const a = -Math.PI * 0.85 + k * (Math.PI * 0.56) + 0.12 * Math.sin(motionT * 2 + k);
      const dist = 36 + (k % 2) * 5 + 2 * Math.sin(motionT * 3 + k) * amp;
      sparks.push({
        x: 50 + Math.cos(a) * dist,
        y: 48 + floatY + Math.sin(a) * dist * 0.85,
        r: k % 2 === 0 ? 2.6 : 1.9,
        opacity: 0.92,
        kind: "star",
      });
    }
  }

  // Exclamation-style pulse spark on `blocked` state.
  if (state === "blocked") {
    const pulse = frozen ? 1 : 0.72 + 0.28 * Math.sin(motionT * 6);
    sparks.push({
      x: 50,
      y: 12 + floatY * 0.5,
      r: 3.1 * pulse,
      opacity: 0.98,
      kind: "star",
    });
  }

  // Radial spark burst on tap-to-boop!
  if (boopBurst > 0.02) {
    const progress = boopAge! / 0.55;
    for (let k = 0; k < 4; k++) {
      const a = k * (Math.PI / 2) + Math.PI / 4;
      const dist = 24 + progress * 20;
      sparks.push({
        x: coreCx + Math.cos(a) * dist,
        y: coreCy + Math.sin(a) * dist,
        r: 2.4 * boopBurst,
        opacity: clamp(boopBurst, 0, 1),
        kind: k % 2 === 0 ? "star" : "dot",
      });
    }
  }

  const backStrokes = styleStrokes(rawBack, strokeStyle, seed, params.strokeOpacity);
  const frontStrokes = styleStrokes(rawFront, strokeStyle, seed + 101, params.strokeOpacity);

  const eyeClock = frozen ? 0 : safeT * vc.tempoScale + seedPhase;
  const eyeOffset = {
    x: 2.2 * Math.sin(motionT * 0.85) * amp,
    y:
      (state === "thinking" ? -2.2 : state === "waiting" ? 1.8 : 0) +
      1.1 * Math.cos(motionT * 1.1) * amp,
    scale: params.eyeScale * (1 + 0.12 * boopBurst),
    blink: frozen ? 1 : blinkAt(eyeClock),
    happy: params.eyeHappy,
  };

  return {
    core: {
      cx: coreCx,
      cy: coreCy,
      rx: Math.max(1, coreRx),
      ry: Math.max(1, coreRy),
      rotation: coreRotation,
      opacity: params.coreOpacity,
    },
    backStrokes,
    frontStrokes,
    sparks,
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
    const tip = samples[steps].point;
    return {
      back: split.back,
      front: split.front,
      sparks: [{ x: tip[0], y: tip[1], r: 2.1, opacity: 0.9, kind: "star" }],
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
