import type { Point2D, SmoothingMode } from '../utils/Constants';
import { distance } from '../utils/MathUtils';
import { smoothCurve } from './CurveSmoother';
import { filterPoints } from './PointFilter';
import { validatePolygon, type ValidationResult } from './PolygonValidator';
import { rdpSimplify, simplifyClosedContour, stripClosingPoint } from './PointSimplifier';

export interface ContourProcessorOptions {
  minPointDistance?: number;
  maxPointJump?: number;
  rdpEpsilon?: number;
  smoothingIntensity?: number;
  smoothingMode?: SmoothingMode;
  /** 'auto' closes only when the gap is below autoCloseThreshold. */
  closure?: 'auto' | 'manual' | 'none';
  autoCloseThreshold?: number;
  /** Set true after the user explicitly confirms bridging a large gap. */
  confirmLongGap?: boolean;
}

export interface ProcessedContour {
  filtered: Point2D[];
  simplified: Point2D[];
  smoothed: Point2D[];
  points: Point2D[];
  closed: boolean;
  closureGap: number;
  requiresConfirmation: boolean;
  validation: ValidationResult;
  removedDuplicates: number;
  removedJumps: number;
  maxAutoCloseGap: number;
}

/**
 * Full 2D contour pipeline: outlier removal -> RDP -> Catmull-Rom/Taubin ->
 * controlled closure -> polygon validation. No invalid contour is silently repaired.
 */
export function processContour(
  rawPoints: readonly Point2D[],
  options: ContourProcessorOptions = {}
): ProcessedContour {
  const minPointDistance = options.minPointDistance ?? 0.004;
  const maxPointJump = options.maxPointJump ?? 0.12;
  const rdpEpsilon = options.rdpEpsilon ?? 0.0025;
  const smoothingIntensity = options.smoothingIntensity ?? 45;
  const smoothingMode = options.smoothingMode ?? 'medium';
  const closure = options.closure ?? 'auto';
  const maxAutoCloseGap = options.autoCloseThreshold ?? 0.06;

  const filteredResult = filterPoints(rawPoints, { minDistance: minPointDistance, maxJump: maxPointJump });
  const filtered = filteredResult.points;
  const simplified = rdpSimplify(filtered, rdpEpsilon);

  // Smoothing treats the shape as a loop only if it is already nearly closed or manually closed.
  const closureGap = simplified.length >= 2
    ? distance(simplified[0], simplified[simplified.length - 1])
    : Infinity;
  const smoothAsClosed = closure !== 'none' && closureGap <= maxAutoCloseGap;
  const smoothed = smoothCurve(simplified, {
    intensity: smoothingIntensity,
    mode: smoothingMode,
    closed: smoothAsClosed
  });

  let closed = false;
  let requiresConfirmation = false;
  let points = smoothed;

  if (closure !== 'none' && smoothed.length >= 3) {
    const gap = distance(smoothed[0], smoothed[smoothed.length - 1]);
    const shouldClose = closure === 'manual' ||
      (closure === 'auto' && gap <= maxAutoCloseGap) ||
      (closure === 'auto' && options.confirmLongGap === true);

    if (shouldClose) {
      const loop = stripClosingPoint(smoothed);
      points = [...loop, { ...loop[0] }];
      closed = true;
    } else if (closure === 'auto' && gap > maxAutoCloseGap) {
      requiresConfirmation = true;
    }
  }

  const validation = validatePolygon(points);
  if (!closed) {
    validation.valid = false;
    validation.errors.unshift({
      code: 'NOT_CLOSED',
      message: `轮廓未闭合（首尾缺口 ${gapToDisplay(points)}）。`
    });
  }

  return {
    filtered,
    simplified,
    smoothed,
    points,
    closed,
    closureGap,
    requiresConfirmation,
    validation,
    removedDuplicates: filteredResult.removedDuplicates,
    removedJumps: filteredResult.removedJumps,
    maxAutoCloseGap
  };
}

function gapToDisplay(points: readonly Point2D[]): string {
  if (points.length < 2) return 'N/A';
  return `${(distance(points[0], points[points.length - 1]) * 100).toFixed(1)} mm`;
}

/** Convenience helper: simplify an already closed contour with closed-aware RDP. */
export function simplifyLoop(points: readonly Point2D[], epsilon: number): Point2D[] {
  return simplifyClosedContour(points, epsilon);
}
