import type { Point2D } from '../utils/Constants';
import { polygonSignedArea } from '../utils/MathUtils';
import { stripClosingPoint } from './PointSimplifier';

export type GeometryIssueCode =
  | 'NOT_CLOSED'
  | 'TOO_FEW_POINTS'
  | 'NON_FINITE_COORDINATE'
  | 'ZERO_LENGTH_EDGE'
  | 'DUPLICATE_VERTEX'
  | 'ZERO_OR_NEGATIVE_AREA'
  | 'SELF_INTERSECTION'
  | 'SHARP_ANGLE'
  | 'SHORT_EDGE';

export interface GeometryIssue {
  code: GeometryIssueCode;
  message: string;
  segmentIndices?: number[];
}

export interface ValidationResult {
  valid: boolean;
  errors: GeometryIssue[];
  warnings: GeometryIssue[];
  area: number;
  vertexCount: number;
  selfIntersections: number;
}

export interface ValidatorOptions {
  minVertices?: number;
  minEdgeLength?: number;
  minArea?: number;
  shortEdgeWarning?: number;
  minInteriorAngleDeg?: number;
}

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

function segmentsIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D, eps: number): boolean {
  const o1 = cross(a, b, c);
  const o2 = cross(a, b, d);
  const o3 = cross(c, d, a);
  const o4 = cross(c, d, b);
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
      ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  return (
    onSegment(c, a, b, eps) ||
    onSegment(d, a, b, eps) ||
    onSegment(a, c, d, eps) ||
    onSegment(b, c, d, eps)
  );
}

/**
 * Validates a closed polygon before it can enter Three.js.
 * Never modifies or silently repairs the input.
 */
export function validatePolygon(
  rawPoints: readonly Point2D[],
  options: ValidatorOptions = {}
): ValidationResult {
  const minVertices = options.minVertices ?? 3;
  const minEdgeLength = options.minEdgeLength ?? 1e-7;
  const minArea = options.minArea ?? 1e-8;
  const shortEdgeWarning = options.shortEdgeWarning ?? 0.0005;
  const minInteriorAngleDeg = options.minInteriorAngleDeg ?? 12;

  const points = stripClosingPoint(rawPoints);
  const errors: GeometryIssue[] = [];
  const warnings: GeometryIssue[] = [];
  const n = points.length;

  if (n < minVertices) {
    errors.push({
      code: 'TOO_FEW_POINTS',
      message: `轮廓至少需要 ${minVertices} 个顶点，当前只有 ${n} 个。`
    });
    return { valid: false, errors, warnings, area: 0, vertexCount: n, selfIntersections: 0 };
  }

  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(points[i].x) || !Number.isFinite(points[i].y)) {
      errors.push({
        code: 'NON_FINITE_COORDINATE',
        message: `顶点 ${i} 含 NaN 或 Infinity 非法坐标。`
      });
    }
  }
  if (errors.length > 0) {
    return { valid: false, errors, warnings, area: 0, vertexCount: n, selfIntersections: 0 };
  }

  let zeroEdges = 0;
  let shortEdges = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= minEdgeLength) {
      zeroEdges++;
    } else if (len < shortEdgeWarning) {
      shortEdges++;
    }
  }
  if (zeroEdges > 0) {
    errors.push({
      code: 'ZERO_LENGTH_EDGE',
      message: `发现 ${zeroEdges} 条零长度边。`
    });
  }
  if (shortEdges > 0) {
    warnings.push({
      code: 'SHORT_EDGE',
      message: `发现 ${shortEdges} 条过短边（< ${shortEdgeWarning}）。`
    });
  }

  // Non-adjacent duplicate vertices would collapse the polygon into a pinched loop.
  let duplicateCount = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y) <= minEdgeLength) {
        duplicateCount++;
      }
    }
  }
  if (duplicateCount > 0) {
    errors.push({
      code: 'DUPLICATE_VERTEX',
      message: `发现 ${duplicateCount} 对重复的非相邻顶点。`
    });
  }

  const area = polygonSignedArea(points);
  if (Math.abs(area) <= minArea) {
    errors.push({
      code: 'ZERO_OR_NEGATIVE_AREA',
      message: `多边形面积为 ${area.toExponential(3)}；轮廓必须围出非零面积。`
    });
  }

  const epsScale = Math.max(1e-10, 1e-10 * Math.max(
    ...points.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y)))
  ));
  let selfIntersections = 0;
  for (let i = 0; i < n; i++) {
    const iNext = (i + 1) % n;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent edges sharing vertex 0
      const jNext = (j + 1) % n;
      if (segmentsIntersect(points[i], points[iNext], points[j], points[jNext], epsScale)) {
        selfIntersections++;
        if (selfIntersections <= 5) {
          errors.push({
            code: 'SELF_INTERSECTION',
            message: `第 ${i} 条边与第 ${j} 条边发生自交。`,
            segmentIndices: [i, j]
          });
        }
      }
    }
  }
  if (selfIntersections > 5) {
    errors.push({
      code: 'SELF_INTERSECTION',
      message: `……另有 ${selfIntersections - 5} 处自交。`
    });
  }

  let sharpAngles = 0;
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const curr = points[i];
    const next = points[(i + 1) % n];
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-10 || l2 < 1e-10) continue;
    const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
    const angleDeg = (Math.acos(cos) * 180) / Math.PI;
    if (angleDeg < minInteriorAngleDeg) sharpAngles++;
  }
  if (sharpAngles > 0) {
    warnings.push({
      code: 'SHARP_ANGLE',
      message: `发现 ${sharpAngles} 个尖锐角（< ${minInteriorAngleDeg}°）。`
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    area,
    vertexCount: n,
    selfIntersections
  };
}
