import type { Point2D } from '../utils/Constants';
import { pointSegmentDistance } from '../utils/MathUtils';

/** Iterative Ramer-Douglas-Peucker polyline simplification. */
export function rdpSimplify(points: readonly Point2D[], epsilon: number): Point2D[] {
  if (points.length <= 2 || epsilon <= 0) return points.map((p) => ({ ...p }));

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start < 2) continue;

    let maxDist = -1;
    let index = -1;
    for (let i = start + 1; i < end; i++) {
      const d = pointSegmentDistance(points[i], points[start], points[end]);
      if (d > maxDist) {
        maxDist = d;
        index = i;
      }
    }
    if (maxDist > epsilon && index > start) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }

  const out: Point2D[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push({ ...points[i] });
  }
  return out;
}

/**
 * RDP simplification for a closed contour. Splits the loop at the vertex farthest
 * from the first point so that the closing edge is never used as a chord across the shape.
 */
export function simplifyClosedContour(points: readonly Point2D[], epsilon: number): Point2D[] {
  const loop = stripClosingPoint(points);
  if (loop.length < 4 || epsilon <= 0) return loop.map((p) => ({ ...p }));

  let farthestIndex = 1;
  let farthestDist = -1;
  for (let i = 1; i < loop.length; i++) {
    const d = Math.hypot(loop[i].x - loop[0].x, loop[i].y - loop[0].y);
    if (d > farthestDist) {
      farthestDist = d;
      farthestIndex = i;
    }
  }

  const firstHalf = rdpSimplify(loop.slice(0, farthestIndex + 1), epsilon);
  const secondHalf = rdpSimplify(
    [...loop.slice(farthestIndex), loop[0]],
    epsilon
  );
  return [...firstHalf, ...secondHalf.slice(1, -1)];
}

export function stripClosingPoint(points: readonly Point2D[]): Point2D[] {
  if (points.length < 2) return points.map((p) => ({ ...p }));
  const first = points[0];
  const last = points[points.length - 1];
  if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-9) {
    return points.slice(0, -1).map((p) => ({ ...p }));
  }
  return points.map((p) => ({ ...p }));
}
