import * as THREE from 'three';
import { OneEuroFilter } from '../geometry/OneEuroFilter';

export class OneEuroFilter3D {
  private readonly x = new OneEuroFilter();
  private readonly y = new OneEuroFilter();
  private readonly z = new OneEuroFilter();

  constructor(minCutoff = 1.2, beta = 0.05, dCutoff = 1.0) {
    this.configure(minCutoff, beta, dCutoff);
  }

  configure(minCutoff: number, beta: number, dCutoff = 1.0): void {
    this.x.configure(minCutoff, beta, dCutoff);
    this.y.configure(minCutoff, beta, dCutoff);
    this.z.configure(minCutoff, beta, dCutoff);
  }

  reset(): void {
    this.x.reset();
    this.y.reset();
    this.z.reset();
  }

  filter(p: THREE.Vector3, timestampSeconds: number): THREE.Vector3 {
    return new THREE.Vector3(
      this.x.filter(p.x, timestampSeconds),
      this.y.filter(p.y, timestampSeconds),
      this.z.filter(p.z, timestampSeconds)
    );
  }
}

function pointToSegmentDistance3D(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  const ab = new THREE.Vector3().subVectors(b, a);
  const lenSq = ab.lengthSq();
  if (lenSq < 1e-12) return p.distanceTo(a);
  const t = Math.max(0, Math.min(1, new THREE.Vector3().subVectors(p, a).dot(ab) / lenSq));
  return p.distanceTo(a.clone().addScaledVector(ab, t));
}

/** 3D Ramer-Douglas-Peucker simplification preserving endpoints. */
export function rdp3d(points: readonly THREE.Vector3[], epsilon: number): THREE.Vector3[] {
  if (points.length <= 2) return points.map((p) => p.clone());
  let maxDist = 0;
  let index = 0;
  const first = points[0];
  const last = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = pointToSegmentDistance3D(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdp3d(points.slice(0, index + 1), epsilon);
    const right = rdp3d(points.slice(index), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first.clone(), last.clone()];
}

/** Centripetal 3D Catmull-Rom sampling. */
export function catmullRom3d(
  points: readonly THREE.Vector3[],
  samplesPerSegment = 6,
  closed = false
): THREE.Vector3[] {
  if (points.length < 2) return points.map((p) => p.clone());
  const curve = new THREE.CatmullRomCurve3(points.map((p) => p.clone()), closed, 'centripetal');
  const segments = Math.max(2, (points.length - (closed ? 0 : 1)) * samplesPerSegment);
  return curve.getSpacedPoints(segments);
}

/** Uniform arc-length resampling so tube segments stay even. */
export function resampleByArcLength3d(
  points: readonly THREE.Vector3[],
  stepMm: number
): THREE.Vector3[] {
  if (points.length < 2) return points.map((p) => p.clone());
  const step = Math.max(0.2, stepMm);
  const out: THREE.Vector3[] = [points[0].clone()];
  let accumulated = 0;
  let nextDist = step;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const segLen = a.distanceTo(b);
    if (segLen < 1e-9) continue;
    while (accumulated + segLen >= nextDist) {
      const t = (nextDist - accumulated) / segLen;
      out.push(a.clone().lerp(b, t));
      nextDist += step;
    }
    accumulated += segLen;
  }
  return out;
}

export interface SpatialSmoothingOptions {
  /** 0 = preserve shape, 100 = maximum smoothing. */
  level: number;
  minCutoff?: number;
  beta?: number;
  rdpEpsilonMm?: number;
  arcStepMm?: number;
  closed?: boolean;
}

export interface SpatialSmoothingResult {
  filtered: THREE.Vector3[];
  simplified: THREE.Vector3[];
  smoothed: THREE.Vector3[];
}

/** 3D filtering -> 3D RDP -> 3D Catmull-Rom -> arc-length resampling. */
export function smoothSpatialStroke(
  points: readonly THREE.Vector3[],
  options: SpatialSmoothingOptions
): SpatialSmoothingResult {
  const level = Math.max(0, Math.min(100, options.level));
  const filter = new OneEuroFilter3D(options.minCutoff ?? 1.2, options.beta ?? 0.05);
  const filtered = points.map((p, i) => filter.filter(p, i / 60));
  const epsilon = (options.rdpEpsilonMm ?? 0.8) * (1 - level / 140);
  const simplified = rdp3d(filtered, epsilon);
  const samples = level === 0 ? 2 : Math.round(2 + (level / 100) * 5);
  const curve = catmullRom3d(simplified, samples, options.closed ?? false);
  const smoothed = resampleByArcLength3d(curve, options.arcStepMm ?? 3);
  return { filtered, simplified, smoothed };
}
