import * as THREE from 'three';
import type { Point2D } from '../utils/Constants';
import { polygonSignedArea } from '../utils/MathUtils';
import { stripClosingPoint } from './PointSimplifier';
import { classifyContainment, roleForDepth } from './ContourHierarchy';
import { createContourItem, type ContourItem, type ContourRole, type ContourSet } from './ContourSet';
import { validateContourSet } from './ContourValidator';

export interface RawContourInput {
  id?: string;
  points: readonly Point2D[];
  closed?: boolean;
  hidden?: boolean;
  manualRole?: ContourRole | null;
}

/** Classifies a collection of closed contours into outer / hole / island by containment depth. */
export function classifyContours(raw: readonly RawContourInput[]): ContourItem[] {
  const items = raw.map((r) => createContourItem(r.points, r));
  const info = classifyContainment(items);
  for (const item of items) {
    const node = info.get(item.id);
    if (!node) continue;
    item.parentId = node.parentId;
    item.children = node.children.slice();
    item.depth = node.depth;
    item.role = node.role;
  }
  const validation = validateContourSet(items);
  for (const item of items) {
    const local = validation.perContour.get(item.id);
    item.valid = local?.valid ?? false;
    item.validationErrors = local?.errors.slice() ?? [];
    if (item.manualRole) item.role = item.manualRole;
  }
  return items;
}

/** Normalizes winding: outer/island CCW, hole CW (opposite winding required by THREE.Shape). */
export function normalizeWinding(points: readonly Point2D[], role: ContourRole): Point2D[] {
  const loop = stripClosingPoint(points);
  const signed = polygonSignedArea(loop);
  const wantCCW = role !== 'hole';
  if ((wantCCW && signed < 0) || (!wantCCW && signed > 0)) return loop.slice().reverse();
  return loop.slice();
}

function toPath(points: readonly Point2D[]): THREE.Path {
  const path = new THREE.Path();
  path.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) path.lineTo(points[i].x, points[i].y);
  path.closePath();
  return path;
}

/**
 * Builds one THREE.Shape per filled contour (outer or island), attaching its
 * direct hole children. Validates winding against THREE.ShapeUtils.isClockWise.
 */
export function buildShapesFromContours(
  items: readonly ContourItem[]
): { shapes: THREE.Shape[]; errors: string[] } {
  const errors: string[] = [];
  const shapes: THREE.Shape[] = [];
  const byId = new Map(items.map((c) => [c.id, c]));

  for (const item of items) {
    if (item.hidden || item.role === 'hole') continue;
    if (item.points.length < 3 || !item.valid) continue;
    const outer = normalizeWinding(item.points, item.role);
    if (THREE.ShapeUtils.isClockWise(outer)) {
      errors.push(`${item.id} 外轮廓绕向规范化失败（期望逆时针）。`);
      continue;
    }
    const shape = new THREE.Shape();
    shape.moveTo(outer[0].x, outer[0].y);
    for (let i = 1; i < outer.length; i++) shape.lineTo(outer[i].x, outer[i].y);
    shape.closePath();

    for (const childId of item.children) {
      const child = byId.get(childId);
      if (!child || child.hidden || child.role !== 'hole') continue;
      if (child.points.length < 3 || !child.valid) {
        errors.push(`${child.id} 孔洞几何无效，已阻止建模。`);
        continue;
      }
      const hole = normalizeWinding(child.points, 'hole');
      if (!THREE.ShapeUtils.isClockWise(hole)) {
        errors.push(`${child.id} 孔洞绕向规范化失败（期望顺时针）。`);
        continue;
      }
      shape.holes.push(toPath(hole));
    }
    shapes.push(shape);
  }
  return { shapes, errors };
}

/** Convenience: turns a set of raw contours into a validated ContourSet with THREE.Shapes. */
export function buildContourSet(
  raw: readonly RawContourInput[],
  id = 'contour-set'
): ContourSet {
  const contours = classifyContours(raw);
  const validation = validateContourSet(contours);
  const { shapes, errors: shapeErrors } = buildShapesFromContours(contours);
  const allErrors = [
    ...validation.errors.map((e) => e.message),
    ...shapeErrors
  ];
  const visible = contours.filter((c) => !c.hidden);
  const xs = visible.flatMap((c) => c.points.map((p) => p.x));
  const ys = visible.flatMap((c) => c.points.map((p) => p.y));
  const minX = xs.length ? Math.min(...xs) : 0;
  const maxX = xs.length ? Math.max(...xs) : 0;
  const minY = ys.length ? Math.min(...ys) : 0;
  const maxY = ys.length ? Math.max(...ys) : 0;
  const signedArea = visible.reduce((sum, c) => sum + (c.role === 'hole' ? -Math.abs(c.area) : Math.abs(c.area)), 0);
  return {
    id,
    contours,
    shapes,
    valid: allErrors.length === 0 && shapes.length > 0,
    boundingBox: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY },
    area: signedArea,
    hierarchy: contours.map((c) => ({ id: c.id, parentId: c.parentId, children: c.children.slice(), depth: c.depth, role: c.role })),
    errors: allErrors
  };
}

export { roleForDepth };
