import type { Point2D } from '../utils/Constants';
import { REFERENCE_CANVAS_WIDTH_MM } from '../utils/Constants';
import { computeBounds } from '../utils/MathUtils';

export interface ScaledContour {
  /** Vertex coordinates in millimetres, Y-up, centered (or origin-anchored). */
  points: Point2D[];
  scaleX: number;
  scaleY: number;
  originalWidthMm: number;
  originalHeightMm: number;
  targetWidthMm: number;
  targetHeightMm: number;
  originalAspectRatio: number;
  targetAspectRatio: number;
  center: boolean;
}

export interface ScaleOptions {
  targetWidthMm: number;
  targetHeightMm: number;
  /** Millimetres represented by 1.0 unit of normalized canvas width. */
  referenceWidthMm?: number;
  /** Center the bounding box around (0, 0); otherwise place min corner at (0, 0). */
  center?: boolean;
}

/**
 * Maps a normalized 2D contour to millimetres with independent X and Y scale factors.
 * Always scales from the canonical contour so repeated edits never accumulate rounding error.
 */
export function scaleContourToMm(
  contour: readonly Point2D[],
  options: ScaleOptions
): ScaledContour {
  const targetWidthMm = options.targetWidthMm;
  const targetHeightMm = options.targetHeightMm;
  if (!Number.isFinite(targetWidthMm) || targetWidthMm <= 0) {
    throw new Error('目标宽度必须大于 0 mm。');
  }
  if (!Number.isFinite(targetHeightMm) || targetHeightMm <= 0) {
    throw new Error('目标高度必须大于 0 mm。');
  }
  const referenceWidthMm = options.referenceWidthMm ?? REFERENCE_CANVAS_WIDTH_MM;
  const center = options.center ?? true;
  const bounds = computeBounds(contour);
  if (bounds.width <= 0 || bounds.height <= 0) {
    throw new Error('轮廓包围盒退化，无法缩放。');
  }

  // Canvas Y grows downward; CAD / Three.js Y grows upward.
  const pointsMm = contour.map((p) => ({
    x: p.x * referenceWidthMm,
    y: -p.y * referenceWidthMm
  }));
  const mmBounds = computeBounds(pointsMm);
  const originalWidthMm = mmBounds.width;
  const originalHeightMm = mmBounds.height;
  const scaleX = targetWidthMm / originalWidthMm;
  const scaleY = targetHeightMm / originalHeightMm;

  const originX = center ? (mmBounds.minX + mmBounds.maxX) / 2 : mmBounds.minX;
  const originY = center ? (mmBounds.minY + mmBounds.maxY) / 2 : mmBounds.minY;

  const points = pointsMm.map((p) => ({
    x: (p.x - originX) * scaleX,
    y: (p.y - originY) * scaleY
  }));

  return {
    points,
    scaleX,
    scaleY,
    originalWidthMm,
    originalHeightMm,
    targetWidthMm,
    targetHeightMm,
    originalAspectRatio: originalWidthMm / originalHeightMm,
    targetAspectRatio: targetWidthMm / targetHeightMm,
    center
  };
}
