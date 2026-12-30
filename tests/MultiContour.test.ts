import { describe, it } from 'node:test';
import * as THREE from 'three';
import { expect } from './assertHelpers';
import type { Point2D } from '../src/utils/Constants';
import { buildContourSet, classifyContours } from '../src/geometry/ContourClassifier';
import { ContourManager } from '../src/geometry/ContourManager';
import { validateContourSet } from '../src/geometry/ContourValidator';
import { buildMultiShapeExtrusion } from '../src/modeling/ExtrusionBuilder';
import { validateBufferGeometry } from '../src/modeling/ModelValidator';
import { exportGroupBinaryStl } from '../src/export/STLExporterManager';
import { parseBinaryStl } from '../src/export/STLValidation';

function circle(cx: number, cy: number, r: number, n = 36): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return pts;
}

function rect(cx: number, cy: number, w: number, h: number): Point2D[] {
  const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
  return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }, { x: x0, y: y0 }];
}

function scaledSet(contours: readonly Point2D[][], width = 100, height = 100) {
  const manager = new ContourManager();
  for (const c of contours) manager.add(c);
  return { manager, scaled: manager.scaleToMm(width, height) };
}

/** True when the vertical ray at (x, y) hits any triangle's XY projection. */
function verticalRayHitsStl(bytes: Uint8Array, x: number, y: number): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  const area = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  for (let i = 0; i < count; i++) {
    const base = 84 + i * 50;
    const p: Array<[number, number]> = [];
    for (let v = 0; v < 3; v++) {
      const off = base + 12 + v * 12;
      p.push([view.getFloat32(off, true), view.getFloat32(off + 4, true)]);
    }
    const d1 = area(p[1][0], p[1][1], p[2][0], p[2][1], x, y);
    const d2 = area(p[2][0], p[2][1], p[0][0], p[0][1], x, y);
    const d3 = area(p[0][0], p[0][1], p[1][0], p[1][1], x, y);
    const hasNeg = d1 < -1e-7 || d2 < -1e-7 || d3 < -1e-7;
    const hasPos = d1 > 1e-7 || d2 > 1e-7 || d3 > 1e-7;
    if (!(hasNeg && hasPos)) return true;
  }
  return false;
}

describe('Multi-contour hierarchy (Phase 1)', () => {
  it('A: single outer contour produces one watertight solid', () => {
    const { scaled } = scaledSet([circle(0.5, 0.5, 0.3)]);
    const { geometry, solidCount } = buildMultiShapeExtrusion(scaled, 6);
    expect(solidCount).toBe(1);
    const v = validateBufferGeometry(geometry);
    expect(v.valid).toBe(true);
    expect(v.watertight).toBe(true);
    expect(v.bounds.width).toBeCloseTo(100, 1);
    expect(v.bounds.depth).toBeCloseTo(6, 3);
    geometry.dispose();
  });

  it('B: annulus has a real through-hole, not a painted circle', () => {
    const { scaled } = scaledSet([circle(0.5, 0.5, 0.4), circle(0.5, 0.5, 0.15)]);
    const items = classifyContours(scaled.contours.map((c) => ({ id: c.id, points: c.points })));
    expect(items[0].role).toBe('outer');
    expect(items[1].role).toBe('hole');
    const { geometry, solidCount } = buildMultiShapeExtrusion(scaled, 8);
    expect(solidCount).toBe(1);
    const v = validateBufferGeometry(geometry);
    expect(v.valid).toBe(true);
    expect(v.watertight).toBe(true);
    const mesh = new THREE.Mesh(geometry);
    const exported = exportGroupBinaryStl([mesh]);
    expect(exported.topology.watertight).toBe(true);
    expect(exported.topology.boundaryEdges).toBe(0);
    expect(exported.topology.nonManifoldEdges).toBe(0);
    // Hole center at (0,0) must be empty; a point on the ring at (35,0) must be solid.
    expect(verticalRayHitsStl(exported.bytes, 0, 0)).toBe(false);
    expect(verticalRayHitsStl(exported.bytes, 35, 0)).toBe(true);
    geometry.dispose();
  });

  it('C: one outer contour with three holes', () => {
    const { scaled } = scaledSet([
      rect(0.5, 0.5, 0.9, 0.9),
      circle(0.28, 0.28, 0.08),
      circle(0.72, 0.28, 0.08),
      circle(0.5, 0.72, 0.08)
    ]);
    const items = classifyContours(scaled.contours.map((c) => ({ id: c.id, points: c.points })));
    expect(items.filter((c) => c.role === 'hole')).toHaveLength(3);
    const { geometry } = buildMultiShapeExtrusion(scaled, 5);
    const v = validateBufferGeometry(geometry);
    expect(v.valid).toBe(true);
    const bytes = exportGroupBinaryStl([new THREE.Mesh(geometry)]).bytes;
    // Convert normalized hole centers to mm (scale 100/0.9) relative to center
    const s = 100 / 0.9;
    for (const [hx, hy] of [[0.28, 0.28], [0.72, 0.28], [0.5, 0.72]]) {
      expect(verticalRayHitsStl(bytes, (hx - 0.5) * s, -(hy - 0.5) * s)).toBe(false);
    }
    expect(verticalRayHitsStl(bytes, 0, 0)).toBe(true);
    geometry.dispose();
  });

  it('D: two independent outer contours produce two separate solids', () => {
    const { scaled } = scaledSet([circle(0.25, 0.5, 0.15), circle(0.75, 0.5, 0.15)]);
    const { solidCount, geometry } = buildMultiShapeExtrusion(scaled, 4);
    expect(solidCount).toBe(2);
    const v = validateBufferGeometry(geometry);
    expect(v.valid).toBe(true);
    expect(v.watertight).toBe(true);
    const topo = parseBinaryStl(exportGroupBinaryStl([new THREE.Mesh(geometry)]).bytes);
    expect(topo.watertight).toBe(true);
    geometry.dispose();
  });

  it('E: outer + hole + island inside the hole', () => {
    const { scaled } = scaledSet([
      circle(0.5, 0.5, 0.45, 48),
      circle(0.5, 0.5, 0.28, 48),
      circle(0.5, 0.5, 0.12, 36)
    ]);
    const items = classifyContours(scaled.contours.map((c) => ({ id: c.id, points: c.points })));
    expect(items.map((c) => c.role)).toEqual(['outer', 'hole', 'island']);
    expect(items.map((c) => c.depth)).toEqual([0, 1, 2]);
    const { solidCount, geometry } = buildMultiShapeExtrusion(scaled, 6);
    expect(solidCount).toBe(2); // outer ring + island
    const bytes = exportGroupBinaryStl([new THREE.Mesh(geometry)]).bytes;
    const topo = parseBinaryStl(bytes);
    expect(topo.watertight).toBe(true);
    expect(verticalRayHitsStl(bytes, 0, 0)).toBe(true); // island center solid
    expect(verticalRayHitsStl(bytes, 26, 0)).toBe(false); // gap between island and outer ring
    expect(verticalRayHitsStl(bytes, 48, 0)).toBe(true); // outer ring solid
    geometry.dispose();
  });

  it('F: multi-level nesting (4 levels)', () => {
    const { scaled } = scaledSet([
      rect(0.5, 0.5, 0.98, 0.98),
      rect(0.5, 0.5, 0.78, 0.78),
      rect(0.5, 0.5, 0.56, 0.56),
      rect(0.5, 0.5, 0.34, 0.34)
    ]);
    const items = classifyContours(scaled.contours.map((c) => ({ id: c.id, points: c.points })));
    expect(items.map((c) => c.role)).toEqual(['outer', 'hole', 'island', 'hole']);
    expect(items.map((c) => c.depth)).toEqual([0, 1, 2, 3]);
    const { geometry, solidCount } = buildMultiShapeExtrusion(scaled, 5);
    expect(solidCount).toBe(2);
    expect(validateBufferGeometry(geometry).valid).toBe(true);
    const bytes = exportGroupBinaryStl([new THREE.Mesh(geometry)]).bytes;
    expect(verticalRayHitsStl(bytes, 0, 0)).toBe(false); // innermost hole empty
    expect(verticalRayHitsStl(bytes, 22, 0)).toBe(true); // island material
    geometry.dispose();
  });

  it('G: rejects hole extending outside outer boundary', () => {
    const set = buildContourSet([{ id: 'O', points: rect(0.5, 0.5, 0.6, 0.6) }, { id: 'H', points: rect(0.7, 0.5, 0.3, 0.3) }]);
    expect(set.valid).toBe(false);
    expect(set.errors.some((e) => e.includes('相交') || e.includes('超出'))).toBe(true);
  });

  it('H: rejects overlapping holes', () => {
    const items = classifyContours([
      { id: 'O', points: rect(0.5, 0.5, 0.9, 0.9) },
      { id: 'H1', points: circle(0.42, 0.5, 0.15) },
      { id: 'H2', points: circle(0.55, 0.5, 0.15) }
    ]);
    const v = validateContourSet(items);
    expect(v.valid).toBe(false);
    expect(v.errors.some((e) => e.code === 'CONTOUR_INTERSECTION')).toBe(true);
  });

  it('I: rejects intersecting outer contours', () => {
    const set = buildContourSet([
      { id: 'A', points: rect(0.4, 0.5, 0.4, 0.4) },
      { id: 'B', points: rect(0.6, 0.5, 0.4, 0.4) }
    ]);
    expect(set.valid).toBe(false);
    expect(set.errors.some((e) => e.includes('相交'))).toBe(true);
  });

  it('J: rejects self-intersecting contour (bowtie)', () => {
    const bowtie: Point2D[] = [
      { x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 1, y: 0 }, { x: 0, y: 0 }
    ];
    const set = buildContourSet([{ id: 'B', points: bowtie }]);
    expect(set.valid).toBe(false);
    expect(set.errors.some((e) => e.includes('自交'))).toBe(true);
  });

  it('supports manual role override and ContourManager undo/redo', () => {
    const manager = new ContourManager();
    manager.add(rect(0.5, 0.5, 0.8, 0.8));
    manager.add(rect(0.5, 0.5, 0.4, 0.4));
    expect(manager.contours[1].role).toBe('hole');
    manager.setRole(manager.contours[1].id, 'island');
    expect(manager.contours[1].role).toBe('island');
    manager.undo();
    expect(manager.contours[1].role).toBe('hole');
    manager.redo();
    expect(manager.contours[1].role).toBe('island');
    manager.autoClassify();
    expect(manager.contours[1].role).toBe('hole');
  });
});
