import type { ContourItem } from './ContourSet';
import { contoursIntersect, pointInPolygon } from './ContourHierarchy';
import { validatePolygon } from './PolygonValidator';

export interface ContourValidationIssue {
  contourId: string;
  code: string;
  message: string;
}

export interface ContourSetValidation {
  valid: boolean;
  errors: ContourValidationIssue[];
  warnings: ContourValidationIssue[];
  perContour: Map<string, { valid: boolean; errors: string[] }>;
}

/** Validates every contour plus all inter-contour relationships before Three.js建模. */
export function validateContourSet(items: readonly ContourItem[]): ContourSetValidation {
  const errors: ContourValidationIssue[] = [];
  const warnings: ContourValidationIssue[] = [];
  const perContour = new Map<string, { valid: boolean; errors: string[] }>();

  for (const item of items) {
    const local: string[] = [];
    if (!item.closed) {
      local.push('轮廓未闭合。');
      errors.push({ contourId: item.id, code: 'NOT_CLOSED', message: `${item.id} 轮廓未闭合。` });
    }
    const poly = validatePolygon(item.points);
    for (const e of poly.errors) local.push(e.message);
    for (const e of poly.errors) {
      errors.push({ contourId: item.id, code: e.code, message: `${item.id}：${e.message}` });
    }
    for (const w of poly.warnings) {
      warnings.push({ contourId: item.id, code: w.code, message: `${item.id}：${w.message}` });
    }
    if (item.depth < 0) {
      local.push('轮廓嵌套关系存在循环，无法确定归属。');
      errors.push({ contourId: item.id, code: 'INVALID_NESTING', message: `${item.id} 嵌套关系存在循环。` });
    }
    perContour.set(item.id, { valid: local.length === 0, errors: local });
  }

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.points.length < 3 || a.points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.points.length < 3 || b.points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) continue;
      if (contoursIntersect(a.points, b.points)) {
        perContour.get(a.id)?.errors.push(`与 ${b.id} 边界相交或重叠。`);
        perContour.get(b.id)?.errors.push(`与 ${a.id} 边界相交或重叠。`);
        for (const id of [a.id, b.id]) {
          perContour.get(id)!.valid = false;
        }
        errors.push({
          contourId: a.id,
          code: 'CONTOUR_INTERSECTION',
          message: `${a.id} 与 ${b.id} 的轮廓相交或重叠，无法建立正确的内外关系。`
        });
        continue;
      }
      // Same-parent siblings must not contain one another (illegal hierarchy).
      if (a.parentId === b.parentId && a.parentId !== undefined) {
        const aInB = pointInPolygon(a.points[0], b.points) === 'inside';
        const bInA = pointInPolygon(b.points[0], a.points) === 'inside';
        if (aInB || bInA) {
          errors.push({
            contourId: a.id,
            code: 'ILLEGAL_NESTING',
            message: `${a.id} 与 ${b.id} 属于同一层级却相互包含，请检查轮廓层级或手动指定角色。`
          });
        }
      }
    }
  }

  for (const item of items) {
    if (item.role !== 'hole') continue;
    if (item.parentId === null || !items.some((c) => c.id === item.parentId)) {
      errors.push({
        contourId: item.id,
        code: 'HOLE_WITHOUT_PARENT',
        message: `${item.id} 被标记为孔洞，但找不到包含它的外轮廓。`
      });
      continue;
    }
    const parent = items.find((c) => c.id === item.parentId)!;
    const escapes = item.points.some((p) => pointInPolygon(p, parent.points) === 'outside');
    if (escapes) {
      errors.push({
        contourId: item.id,
        code: 'HOLE_ESCAPES_PARENT',
        message: `${item.id} 孔洞超出外轮廓 ${parent.id} 的边界。`
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    perContour
  };
}
