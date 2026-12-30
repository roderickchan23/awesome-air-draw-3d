import type { Point2D } from '../utils/Constants';
import { distance } from '../utils/MathUtils';

export interface PointFilterOptions {
  minDistance?: number;
  maxJump?: number;
}

export interface PointFilterResult {
  points: Point2D[];
  removedDuplicates: number;
  removedJumps: number;
  removedInvalid: number;
}

/**
 * Removes invalid samples, near-duplicate samples, and abrupt tracking jumps.
 * A jump is not bridged with a synthetic line: the outlier sample is discarded.
 */
export function filterPoints(
  points: readonly Point2D[],
  options: PointFilterOptions = {}
): PointFilterResult {
  const minDistance = options.minDistance ?? 0.004;
  const maxJump = options.maxJump ?? 0.12;

  const result: Point2D[] = [];
  let removedDuplicates = 0;
  let removedJumps = 0;
  let removedInvalid = 0;

  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      removedInvalid++;
      continue;
    }
    if (result.length === 0) {
      result.push({ x: p.x, y: p.y });
      continue;
    }
    const d = distance(result[result.length - 1], p);
    if (d < minDistance) {
      removedDuplicates++;
      continue;
    }
    if (d > maxJump) {
      removedJumps++;
      continue;
    }
    result.push({ x: p.x, y: p.y });
  }

  return { points: result, removedDuplicates, removedJumps, removedInvalid };
}
