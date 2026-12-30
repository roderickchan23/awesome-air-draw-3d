import { describe, it } from 'node:test';
import * as THREE from 'three';
import { expect } from './assertHelpers';
import { SketchPlane, buildOrientedSketchGeometry } from '../src/modeling/OrientedSketchBuilder';
import { ModelManager } from '../src/modeling/ModelManager';
import { parseBinaryStl } from '../src/export/STLValidation';

function circle(cx: number, cy: number, r: number, n = 36): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return pts;
}

function rayHitsStl(bytes: Uint8Array, origin: THREE.Vector3, direction: THREE.Vector3): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  const dir = direction.clone().normalize();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), pvec = new THREE.Vector3();
  const tvec = new THREE.Vector3(), qvec = new THREE.Vector3(), v0 = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    const base = 84 + i * 50;
    const v: THREE.Vector3[] = [];
    for (let k = 0; k < 3; k++) {
      const off = base + 12 + k * 12;
      v.push(new THREE.Vector3(
        view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true)
      ));
    }
    v0.copy(v[0]);
    e1.subVectors(v[1], v[0]);
    e2.subVectors(v[2], v[0]);
    pvec.crossVectors(dir, e2);
    const det = e1.dot(pvec);
    if (Math.abs(det) < 1e-9) continue;
    const invDet = 1 / det;
    tvec.subVectors(origin, v0);
    const u = tvec.dot(pvec) * invDet;
    if (u < -1e-6 || u > 1 + 1e-6) continue;
    qvec.crossVectors(tvec, e1);
    const vv = dir.dot(qvec) * invDet;
    if (vv < -1e-6 || u + vv > 1 + 1e-6) continue;
    const t = e2.dot(qvec) * invDet;
    if (t > 1e-4) return true;
  }
  return false;
}

describe('Oriented sketch & unified model manager (Phase 6-7)', () => {
  it('plane projects world points and transforms local coordinates', () => {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.5, 0.4, 0.2));
    const plane = SketchPlane.fromQuaternion(q, true);
    const local = new THREE.Vector3(10, 20, 0);
    const world = plane.toWorld(local);
    expect(plane.toLocal(world).distanceTo(local)).toBeCloseTo(0, 6);
    expect(plane.projectToLocal2D(world).x).toBeCloseTo(10, 6);
    expect(plane.projectToLocal2D(world).y).toBeCloseTo(20, 6);
    expect(plane.normal.length()).toBeCloseTo(1, 6);
    expect(plane.locked).toBe(true);
  });

  it('oriented sketch with a hole extrudes along the plane normal and stays watertight', () => {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.9, 0.4, 0.1));
    const plane = SketchPlane.fromQuaternion(q, true);
    const result = buildOrientedSketchGeometry({
      id: 'sketch1',
      plane,
      contours: [
        { id: 'O', points: circle(0, 0, 40) },
        { id: 'H', points: circle(0, 0, 15) }
      ],
      thicknessMm: 8
    });
    expect(result.solidCount).toBe(1);
    expect(result.validation.valid).toBe(true);
    expect(result.validation.watertight).toBe(true);
    // Export via model manager for real STL bytes
    const manager = new ModelManager();
    manager.addOrientedSketch(plane, [
      { id: 'O', points: circle(0, 0, 40) },
      { id: 'H', points: circle(0, 0, 15) }
    ], { thicknessMm: 8 });
    const exported = manager.exportStl();
    expect(exported.topology.valid).toBe(true);
    expect(exported.topology.watertight).toBe(true);
    expect(exported.topology.boundaryEdges).toBe(0);
    expect(rayHitsStl(exported.bytes, plane.origin.clone().addScaledVector(plane.normal, -20), plane.normal)).toBe(false);
    expect(rayHitsStl(exported.bytes, plane.origin.clone().add(new THREE.Vector3(27, 0, 0)).addScaledVector(plane.normal, -20), plane.normal)).toBe(true);
    manager.dispose();
    result.geometry.dispose();
  });

  it('unified export mixes planar solids, holes and spatial tubes watertight', () => {
    const manager = new ModelManager();
    manager.addPlanarContours([
      { id: 'O', points: circle(0, 0, 40) },
      { id: 'H', points: circle(0, 0, 15) }
    ], { thicknessMm: 6 });
    manager.addSpatialTube([
      new THREE.Vector3(-60, -60, 0),
      new THREE.Vector3(-20, -40, 25),
      new THREE.Vector3(20, -60, 40)
    ], { diameterMm: 2.5, smoothingLevel: 10 });
    const plane = SketchPlane.fromQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7), true);
    manager.addOrientedSketch(plane, [{ id: 'P', points: circle(0, 0, 20) }], { thicknessMm: 4 });
    expect(manager.count).toBe(3);
    expect(manager.all.every((d) => d.valid)).toBe(true);

    const result = manager.exportStl();
    expect(result.meshCount).toBe(3);
    expect(result.topology.valid).toBe(true);
    expect(result.topology.watertight).toBe(true);
    expect(result.topology.boundaryEdges).toBe(0);
    expect(result.topology.nonManifoldEdges).toBe(0);
    expect(result.topology.degenerateNormals).toBe(0);
    expect(result.topology.triangleCount).toBeGreaterThan(100);
    expect(parseBinaryStl(result.bytes).triangleCount).toBe(result.topology.triangleCount);

    manager.setVisible(manager.all[1].id, false);
    expect(manager.getExportMeshes()).toHaveLength(2);
    manager.dispose();
  });

  it('supports rename, delete, undo, redo and parameter rebuild', () => {
    const manager = new ModelManager();
    const doc = manager.addSpatialTube(
      [new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 30)],
      { diameterMm: 2, smoothingLevel: 0 }
    );
    expect(doc.validation?.bounds.width).toBeCloseTo(2, 2);
    manager.rename(doc.id, '自定义笔迹');
    expect(manager.selected?.name).toBe('自定义笔迹');
    manager.updateParams(doc.id, { diameterMm: 4 });
    expect(doc.validation?.bounds.width).toBeCloseTo(4, 2);
    manager.delete(doc.id);
    expect(manager.count).toBe(0);
    manager.undo();
    expect(manager.count).toBe(1);
    manager.redo();
    expect(manager.count).toBe(0);
    manager.dispose();
  });
});
