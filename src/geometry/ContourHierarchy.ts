import type { Point2D } from '../utils/Constants';
import { centroid, pointSegmentDistance } from '../utils/MathUtils';
import type { ContourItem, ContourRole } from './ContourSet';

export type PointLocation = 'inside' | 'outside' | 'boundary';

function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function onSegment(p: Point2D, a: Point2D, b: Point2D, eps: number): boolean {
  return (
    Math.abs(cross(a, b, p)) <= eps &&
    p.x >= Math.min(a.x, b.x) - eps &&
    p.x <= Math.max(a.x, b.x) + eps &&
    p.y >= Math.min(a.y, b.y) - eps &&
    p.y <= Math.max(a.y, b.y) + eps
  );
}

/** Even-odd ray casting with a boundary tolerance. */
export function pointInPolygon(p: Point2D, polygon: readonly Point2D[], eps = 1e-9): PointLocation {
  const n = polygon.length;
  if (n < 3) return 'outside';
  for (let i = 0; i < n; i++) {
    if (pointSegmentDistance(p, polygon[i], polygon[(i + 1) % n]) <= eps) return 'boundary';
  }
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    const intersects = (a.y > p.y) !== (b.y > p.y) &&
      p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x;
    if (intersects) inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}

/**
 * Segment intersection that treats two contours merely touching at a shared
 * corner point as NOT intersecting (common after boolean-union repair), while
 * real crossings, collinear overlaps and T-junctions still count.
 */
function segmentsIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D, eps: number): boolean {
  const o1 = cross(a, b, c);
  const o2 = cross(a, b, d);
  const o3 = cross(c, d, a);
  const o4 = cross(c, d, b);
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
      ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  // Collinear overlap with positive length is a genuine intersection.
  const collinearAB = Math.abs(cross(a, b, c)) <= eps && Math.abs(cross(a, b, d)) <= eps;
  if (collinearAB && onSegment(c, a, b, eps) && onSegment(d, a, b, eps)) {
    const lo = Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
    const hi = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x));
    if (hi - lo > eps) return true;
    const loY = Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
    const hiY = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y));
    if (hiY - loY > eps) return true;
  }
  // T-junction: an endpoint strictly inside the interior of the other segment.
  const interior = (p: Point2D, u: Point2D, v: Point2D): boolean =>
    onSegment(p, u, v, eps) &&
    pointSegmentDistance(p, u, u) > eps &&
    pointSegmentDistance(p, v, v) > eps;
  return interior(c, a, b) || interior(d, a, b) ||
    interior(a, c, d) || interior(b, c, d);
}

/** True when any edge of two contours touches or crosses. */
export function contoursIntersect(a: readonly Point2D[], b: readonly Point2D[], eps = 1e-9): boolean {
  const scale = Math.max(1, ...a.map((p) => Math.abs(p.x)), ...b.map((p) => Math.abs(p.x)));
  const tol = Math.max(eps, scale * 1e-10);
  for (let i = 0; i < a.length; i++) {
    const a1 = a[i];
    const a2 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j++) {
      if (segmentsIntersect(a1, a2, b[j], b[(j + 1) % b.length], tol)) return true;
    }
  }
  return false;
}

/** Representative interior samples robust to concave polygons. */
function interiorSamples(polygon: readonly Point2D[]): Point2D[] {
  const c = centroid(polygon);
  const samples: Point2D[] = [c];
  const n = polygon.length;
  for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 12))) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    samples.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    samples.push({ x: (c.x + a.x) / 2, y: (c.y + a.y) / 2 });
  }
  return samples;
}

/**
 * Builds the polygon containment tree using point-in-polygon (even-odd rule),
 * not drawing order or bounding-box size alone. Size is only a pruning hint.
 * Returns the parent id, depth and role for every contour.
 */
export function classifyContainment(
  items: readonly ContourItem[]
): Map<string, { parentId: string | null; children: string[]; depth: number; role: ContourRole }> {
  const result = new Map<string, { parentId: string | null; children: string[]; depth: number; role: ContourRole }>();
  const areaAbs = new Map(items.map((c) => [c.id, Math.abs(c.area)]));
  const parents = new Map<string, string | null>();

  for (const child of items) {
    if (child.points.length < 3) {
      parents.set(child.id, null);
      continue;
    }
    const samples = interiorSamples(child.points);
    let best: string | null = null;
    let bestArea = Infinity;
    for (const candidate of items) {
      if (candidate.id === child.id || candidate.points.length < 3) continue;
      const candidateArea = areaAbs.get(candidate.id) ?? 0;
      if (candidateArea <= (areaAbs.get(child.id) ?? 0) + 1e-12) continue;
      if (candidateArea >= bestArea) continue;
      if (contoursIntersect(child.points, candidate.points)) continue;
      // A containment relationship requires at least one interior sample of the
      // child to lie strictly inside the candidate (never on its boundary).
      const inside = samples.some((p) => pointInPolygon(p, candidate.points) === 'inside');
      if (inside) {
        best = candidate.id;
        bestArea = candidateArea;
      }
    }
    parents.set(child.id, best);
  }

  const depths = new Map<string, number>();
  const resolveDepth = (id: string, visiting: Set<string>): number => {
    if (depths.has(id)) return depths.get(id)!;
    if (visiting.has(id)) return -1; // cycle in containment -> invalid
    visiting.add(id);
    const parent = parents.get(id) ?? null;
    const depth = parent === null ? 0 : resolveDepth(parent, visiting) + 1;
    visiting.delete(id);
    if (depth >= 0) depths.set(id, depth);
    return depth;
  };

  for (const item of items) {
    const depth = resolveDepth(item.id, new Set());
    const role: ContourRole = item.manualRole ??
      (depth < 0 ? 'outer' : depth === 0 ? 'outer' : depth % 2 === 1 ? 'hole' : 'island');
    result.set(item.id, { parentId: parents.get(item.id) ?? null, children: [], depth, role });
  }
  for (const [id, node] of result) {
    if (node.parentId !== null) result.get(node.parentId)?.children.push(id);
  }
  return result;
}

/** Role implied by nesting depth under the even-odd rule. */
export function roleForDepth(depth: number): ContourRole {
  if (depth < 0) return 'outer';
  if (depth === 0) return 'outer';
  return depth % 2 === 1 ? 'hole' : 'island';
}
