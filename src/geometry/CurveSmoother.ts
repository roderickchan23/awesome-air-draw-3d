import type { Point2D, SmoothingMode } from '../utils/Constants';
import { clamp, computeBounds, lerp } from '../utils/MathUtils';
import { stripClosingPoint } from './PointSimplifier';

export interface CurveSmootherOptions {
  /** 0..100, controls the strength of curvature and residual jitter removal. */
  intensity?: number;
  mode?: SmoothingMode;
  closed?: boolean;
  /** Optional target distance between resampled vertices in normalized units. */
  step?: number;
}

const MODE_STRENGTH: Record<SmoothingMode, number> = {
  low: 0.45,
  medium: 0.75,
  high: 1.0
};

const MODE_TAUBIN_PASSES: Record<SmoothingMode, number> = {
  low: 0,
  medium: 1,
  high: 3
};

function catmullRomCentripetal(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number
): Point2D {
  const alpha = 0.5;
  const d01 = Math.pow(Math.max(Math.hypot(p1.x - p0.x, p1.y - p0.y), 1e-8), alpha);
  const d12 = Math.pow(Math.max(Math.hypot(p2.x - p1.x, p2.y - p1.y), 1e-8), alpha);
  const d23 = Math.pow(Math.max(Math.hypot(p3.x - p2.x, p3.y - p2.y), 1e-8), alpha);

  const t0 = 0;
  const t1 = d01;
  const t2 = t1 + d12;
  const t3 = t2 + d23;
  const u = t1 + t * (t2 - t1);

  const mix = (a: Point2D, b: Point2D, wa: number, wb: number): Point2D => ({
    x: a.x * wa + b.x * wb,
    y: a.y * wa + b.y * wb
  });

  const a1 = mix(p0, p1, (t1 - u) / (t1 - t0), (u - t0) / (t1 - t0));
  const a2 = mix(p1, p2, (t2 - u) / (t2 - t1), (u - t1) / (t2 - t1));
  const a3 = mix(p2, p3, (t3 - u) / (t3 - t2), (u - t2) / (t3 - t2));
  const b1 = mix(a1, a2, (t2 - u) / (t2 - t0), (u - t0) / (t2 - t0));
  const b2 = mix(a2, a3, (t3 - u) / (t3 - t1), (u - t1) / (t3 - t1));
  return mix(b1, b2, (t2 - u) / (t2 - t1), (u - t1) / (t2 - t1));
}

function taubinSmooth(
  points: Point2D[],
  closed: boolean,
  passes: number,
  strength: number
): Point2D[] {
  if (passes <= 0 || points.length < 4 || strength <= 0) return points;
  const lambda = clamp(0.35 * strength, 0, 0.5);
  const mu = -lambda * 1.04;
  let current = points.map((p) => ({ ...p }));

  for (let pass = 0; pass < passes; pass++) {
    const factor = pass % 2 === 0 ? lambda : mu;
    const next = current.map((p) => ({ ...p }));
    const start = closed ? 0 : 1;
    const end = closed ? current.length : current.length - 1;
    for (let i = start; i < end; i++) {
      const prev = current[(i - 1 + current.length) % current.length];
      const curr = current[i];
      const nxt = current[(i + 1) % current.length];
      next[i] = {
        x: curr.x + factor * ((prev.x + nxt.x) / 2 - curr.x),
        y: curr.y + factor * ((prev.y + nxt.y) / 2 - curr.y)
      };
    }
    current = next;
  }
  return current;
}

/**
 * Resamples a polyline with centripetal Catmull-Rom splines, blends toward the
 * piecewise-linear path according to intensity, then applies Taubin smoothing.
 * The returned geometry is what feeds the 3D extrusion, not merely a display style.
 */
export function smoothCurve(
  input: readonly Point2D[],
  options: CurveSmootherOptions = {}
): Point2D[] {
  const closed = options.closed ?? false;
  const points = closed ? stripClosingPoint(input) : input.map((p) => ({ ...p }));
  if (points.length < 3) return points;

  const intensity = clamp(options.intensity ?? 45, 0, 100) / 100;
  const mode = options.mode ?? 'medium';
  const curvature = intensity * MODE_STRENGTH[mode];
  const bounds = computeBounds(points);
  const referenceSize = Math.max(bounds.width, bounds.height, 1e-4);
  const step = options.step ?? clamp(referenceSize / 200, 0.001, 0.02);

  const get = (index: number): Point2D => {
    if (closed) {
      return points[((index % points.length) + points.length) % points.length];
    }
    return points[clamp(index, 0, points.length - 1)];
  };

  const segmentCount = closed ? points.length : points.length - 1;
  const out: Point2D[] = [];
  for (let i = 0; i < segmentCount; i++) {
    const p0 = get(i - 1);
    const p1 = get(i);
    const p2 = get(i + 1);
    const p3 = get(i + 2);
    const segLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const samples = clamp(Math.ceil(segLen / step), 2, 32);
    for (let s = 0; s < samples; s++) {
      const t = s / samples;
      const linear = { x: lerp(p1.x, p2.x, t), y: lerp(p1.y, p2.y, t) };
      const spline = catmullRomCentripetal(p0, p1, p2, p3, t);
      out.push({
        x: lerp(linear.x, spline.x, curvature),
        y: lerp(linear.y, spline.y, curvature)
      });
    }
  }
  if (!closed) out.push({ ...points[points.length - 1] });

  const passes = Math.round(MODE_TAUBIN_PASSES[mode] * intensity);
  const smoothed = taubinSmooth(out, closed, passes, intensity);
  return smoothed;
}
