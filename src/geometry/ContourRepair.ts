import polygonClipping from 'polygon-clipping';
import type { Polygon } from 'polygon-clipping';
import type { Point2D } from '../utils/Constants';
import { pointInPolygon } from './ContourHierarchy';

export interface RepairedPolygon {
  outer: Point2D[];
  /** Each hole is a full closed ring. */
  holes: Point2D[][];
}

export interface RepairReport {
  polygons: RepairedPolygon[];
  /** True when the union changed the geometry (merged or split regions). */
  changed: boolean;
}

function toRing(points: readonly Point2D[]): number[][] {
  const ring: number[][] = [];
  for (const p of points) {
    const last = ring[ring.length - 1];
    if (!last || last[0] !== p.x || last[1] !== p.y) ring.push([p.x, p.y]);
  }
  if (ring.length >= 2) {
    const [fx, fy] = ring[0];
    const [lx, ly] = ring[ring.length - 1];
    if (fx === lx && fy === ly) ring.pop();
  }
  return ring;
}

function toPoint2DRing(ring: readonly (readonly number[])[]): Point2D[] {
  const out = ring.map((c) => ({ x: c[0], y: c[1] }));
  if (out.length >= 2) {
    const f = out[0];
    const l = out[out.length - 1];
    if (f.x !== l.x || f.y !== l.y) out.push({ ...f });
  }
  return out;
}

function ringArea(points: readonly Point2D[]): number {
  let a = 0;
  for (let i = 0; i < points.length - 1; i++) {
    a += points[i].x * points[i + 1].y - points[i + 1].x * points[i].y;
  }
  return Math.abs(a / 2);
}

/**
 * Groups rings into Polygon operands (shell + holes) before the union so that
 * a user-drawn ring inside another survives as a real hole, while overlapping
 * / self-intersecting rings still merge under even-odd union semantics.
 */
function groupIntoPolygons(rings: readonly Point2D[][]): Polygon[] {
  const areas = rings.map((r) => ringArea(r));
  const order = rings.map((_, i) => i).sort((a, b) => areas[b] - areas[a]);
  const parent = new Map<number, number | null>();
  for (const i of order) {
    let best: number | null = null;
    let bestArea = Infinity;
    for (const j of order) {
      if (j === i || areas[j] <= areas[i]) continue;
      if (areas[j] >= bestArea) continue;
      const sample = rings[i][0];
      const loc = pointInPolygon(sample, rings[j]);
      if (loc !== 'outside') {
        best = j;
        bestArea = areas[j];
      }
    }
    parent.set(i, best);
  }
  const depth = (i: number, seen: Set<number> = new Set()): number => {
    const p = parent.get(i) ?? null;
    if (p === null || seen.has(i)) return 0;
    seen.add(i);
    return depth(p, seen) + 1;
  };
  const polygons: Polygon[] = [];
  const holesOf = new Map<number, number[][][]>();
  for (const i of order) {
    if (depth(i) % 2 === 1) {
      // Odd depth = hole of its parent shell.
      const p = parent.get(i)!;
      if (!holesOf.has(p)) holesOf.set(p, []);
      holesOf.get(p)!.push(toRing(rings[i]));
    }
  }
  for (const i of order) {
    if (depth(i) % 2 === 0) {
      const poly: number[][][] = [toRing(rings[i])];
      for (const h of holesOf.get(i) ?? []) poly.push(h);
      polygons.push(poly as unknown as Polygon);
    }
  }
  return polygons;
}

/**
 * Boolean-union repair for overlapping / self-intersecting contours
 * (even-odd semantics): overlapping strokes merge into one region,
 * self-intersections split into valid simple polygons, and a ring drawn
 * inside another keeps its hole. Returns null when the input cannot
 * be repaired.
 */
export function repairOverlappingContours(rings: readonly Point2D[][]): RepairReport | null {
  const validRings = rings.filter((r) => r.length >= 3);
  if (validRings.length === 0) return null;
  try {
    const polys = groupIntoPolygons(validRings);
    if (polys.length === 0) return null;
    const result = polys.length === 1
      ? polygonClipping.union(polys[0])
      : polygonClipping.union(polys[0], ...polys.slice(1));
    if (!result || result.length === 0) return null;
    const polygons: RepairedPolygon[] = [];
    for (const poly of result) {
      if (!poly || poly.length === 0) continue;
      const outer = toPoint2DRing(poly[0]);
      if (outer.length < 3) continue;
      const holes = poly.slice(1)
        .map((h) => toPoint2DRing(h))
        .filter((h) => h.length >= 3);
      polygons.push({ outer, holes });
    }
    if (polygons.length === 0) return null;
    // Union of a crossing stroke can split into polygons that share a boundary
    // edge; merged into one mesh that yields non-manifold edges. Shrink each
    // such polygon a hair about its centroid so the solids separate cleanly.
    if (polygons.length > 1 && polygonsShareVertices(polygons)) {
      for (const poly of polygons) {
        scaleRing(poly.outer, 0.9999);
        for (const h of poly.holes) scaleRing(h, 0.9999);
      }
    }
    const changed = polygons.length !== validRings.length ||
      polygons.some((p) => p.holes.length > 0);
    return { polygons, changed };
  } catch {
    return null;
  }
}

function vertexKeySet(polys: readonly RepairedPolygon[]): Set<string>[] {
  return polys.map((p) => {
    const keys = new Set<string>();
    for (const pt of p.outer) keys.add(`${Math.round(pt.x * 1e5)},${Math.round(pt.y * 1e5)}`);
    return keys;
  });
}

function polygonsShareVertices(polys: readonly RepairedPolygon[]): boolean {
  const sets = vertexKeySet(polys);
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      for (const k of sets[i]) {
        if (sets[j].has(k)) return true;
      }
    }
  }
  return false;
}

function scaleRing(ring: Point2D[], factor: number): void {
  let cx = 0;
  let cy = 0;
  for (const p of ring) {
    cx += p.x;
    cy += p.y;
  }
  cx /= ring.length;
  cy /= ring.length;
  for (const p of ring) {
    p.x = cx + (p.x - cx) * factor;
    p.y = cy + (p.y - cy) * factor;
  }
}
