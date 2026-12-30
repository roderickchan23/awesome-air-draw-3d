import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import type { Point2D } from '../src/utils/Constants';
import { repairOverlappingContours } from '../src/geometry/ContourRepair';
import { validatePolygon } from '../src/geometry/PolygonValidator';
import { ContourManager } from '../src/geometry/ContourManager';
import { buildMultiShapeExtrusion } from '../src/modeling/ExtrusionBuilder';
import { validateBufferGeometry } from '../src/modeling/ModelValidator';

function ring(points: Array<[number, number]>): Point2D[] {
  const pts = points.map(([x, y]) => ({ x, y }));
  pts.push({ ...pts[0] });
  return pts;
}

function areaOf(points: Point2D[]): number {
  let a = 0;
  for (let i = 0; i < points.length - 1; i++) {
    a += points[i].x * points[i + 1].y - points[i + 1].x * points[i].y;
  }
  return Math.abs(a / 2);
}

describe('ContourRepair (重叠线条自动修复)', () => {
  it('A: 自交蝴蝶结拆分为两个有效多边形（偶奇规则）', () => {
    const bow = ring([[0, 0], [10, 0], [0, 10], [10, 10]]);
    const repair = repairOverlappingContours([bow]);
    if (!repair) throw new Error("修复失败");
    expect(repair!.polygons.length).toBe(2);
    expect(repair!.changed).toBe(true);
    // Total area equals two triangles of 25 each (even-odd fill) — nothing
    // lost beyond the 0.01% shrink that separates shared boundaries.
    const total = repair!.polygons.reduce((s, p) => s + areaOf(p.outer), 0);
    expect(total).toBeCloseTo(50, 1);
    for (const p of repair!.polygons) {
      expect(validatePolygon(p.outer).valid).toBe(true);
    }
  });

  it('B: 两个重叠轮廓合并为一个有效区域', () => {
    const a = ring([[0, 0], [4, 0], [4, 4], [0, 4]]);
    const b = ring([[2, 2], [6, 2], [6, 6], [2, 6]]);
    const repair = repairOverlappingContours([a, b]);
    if (!repair) throw new Error("修复失败");
    expect(repair!.polygons.length).toBe(1);
    expect(repair!.polygons[0].holes.length).toBe(0);
    expect(areaOf(repair!.polygons[0].outer)).toBeCloseTo(28, 3);
    expect(validatePolygon(repair!.polygons[0].outer).valid).toBe(true);
  });

  it('C: 两个互不相连轮廓保持独立', () => {
    const a = ring([[0, 0], [4, 0], [4, 4], [0, 4]]);
    const b = ring([[10, 10], [12, 10], [12, 12], [10, 12]]);
    const repair = repairOverlappingContours([a, b]);
    if (!repair) throw new Error("修复失败");
    expect(repair!.polygons.length).toBe(2);
    expect(repair!.changed).toBe(false);
  });

  it('D: 外轮廓内部的环被识别为真实孔洞', () => {
    const outer = ring([[0, 0], [10, 0], [10, 10], [0, 10]]);
    const inner = ring([[3, 3], [7, 3], [7, 7], [3, 7]]);
    const repair = repairOverlappingContours([outer, inner]);
    if (!repair) throw new Error("修复失败");
    expect(repair!.polygons.length).toBe(1);
    expect(repair!.polygons[0].holes.length).toBe(1);
    expect(areaOf(repair!.polygons[0].outer)).toBeCloseTo(100, 3);
    expect(areaOf(repair!.polygons[0].holes[0])).toBeCloseTo(16, 3);
  });

  it('E: 修复结果可直接通过多轮廓拉伸并保持封闭', () => {
    const bow = ring([[0, 0], [10, 0], [0, 10], [10, 10]]);
    const repair = repairOverlappingContours([bow])!;
    const manager = new ContourManager();
    manager.load(repair.polygons.flatMap((p, i) => ([
      { id: `R${i + 1}O`, points: p.outer, closed: true },
      ...p.holes.map((h, j) => ({ id: `R${i + 1}H${j + 1}`, points: h, closed: true }))
    ])));
    expect(manager.contourSet.valid).toBe(true);
    const scaled = manager.scaleToMm(100, 100);
    const extrusion = buildMultiShapeExtrusion(scaled, 5);
    const validation = validateBufferGeometry(extrusion.geometry, {
      widthMm: 100,
      heightMm: 100,
      depthMm: 5
    });
    expect(validation.valid).toBe(true);
    extrusion.geometry.dispose();
  });

  it('F: 少于 3 点或非法输入返回 null', () => {
    expect(repairOverlappingContours([])).toBeNull();
    expect(repairOverlappingContours([ring([[0, 0], [1, 0]])])).toBeNull();
  });
});
