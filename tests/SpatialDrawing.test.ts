import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { NO_HAND_STATE } from '../src/camera/GestureDetector';
import type { HandRuntimeState } from '../src/camera/HandStateManager';
import { CoordinateFrame } from '../src/spatial/CoordinateFrame';
import { SpatialDepthEstimator } from '../src/spatial/SpatialDepthEstimator';
import { SpatialCoordinateMapper, DEFAULT_SPATIAL_WORKSPACE } from '../src/spatial/SpatialCoordinateMapper';
import { OneEuroFilter3D, rdp3d, catmullRom3d, resampleByArcLength3d, smoothSpatialStroke } from '../src/spatial/SpatialSmoothing';
import { SpatialDrawingManager } from '../src/spatial/SpatialDrawingManager';
import { buildSpatialTube } from '../src/modeling/SpatialTubeBuilder';
import { exportGroupBinaryStl } from '../src/export/STLExporterManager';

const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });

function hand(cx: number, cy: number, pinch: boolean, palmWidth = 0.08, timestamp = 100): HandRuntimeState {
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  landmarks[0] = lm(cx, cy + 0.08);
  landmarks[5] = lm(cx - palmWidth / 2, cy);
  landmarks[9] = lm(cx, cy - 0.05);
  landmarks[17] = lm(cx + palmWidth / 2, cy);
  const d = pinch ? 0.004 : 0.09;
  landmarks[4] = lm(cx - d / 2, cy - 0.02);
  landmarks[8] = lm(cx + d / 2, cy - 0.02);
  return {
    role: 'Right',
    tracking: 'detected',
    detected: true,
    heldMs: 0,
    pinch: { ...NO_HAND_STATE, pinching: pinch, handDetected: true },
    tip: { x: cx, y: cy },
    worldLandmarks: landmarks,
    landmarks,
    handednessConfidence: 0.95,
    timestamp
  };
}

describe('Spatial drawing & tube solidification (Phase 4-5)', () => {
  it('maps normalized tip -> camera -> calibrated workspace -> user frame', () => {
    const estimator = new SpatialDepthEstimator();
    const mapper = new SpatialCoordinateMapper();
    const frame = new CoordinateFrame();
    const result = mapper.map(
      { x: 0.25, y: 0.25 }, 0.08, 1, estimator, frame, 100, DEFAULT_SPATIAL_WORKSPACE
    );
    expect(result.camera.x).toBeCloseTo(75, 3); // mirror display: x = 0.75 -> +75 mm
    expect(result.camera.y).toBeCloseTo(50, 3); // Y up
    expect(result.world.distanceTo(result.camera)).toBeCloseTo(0, 6);
    expect(result.outOfBounds).toBe(false);
    expect(result.approximateDepth).toBe(true);

    frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2));
    const rotated = mapper.map(
      { x: 0.25, y: 0.25 }, 0.08, 1, estimator, frame, 120, DEFAULT_SPATIAL_WORKSPACE
    );
    expect(rotated.world.distanceTo(rotated.camera)).toBeGreaterThan(50);
    expect(frame.fromWorld(rotated.world).distanceTo(rotated.camera)).toBeCloseTo(0, 5);
  });

  it('calibrates depth from palm width, orientation and jump limits', () => {
    const estimator = new SpatialDepthEstimator();
    estimator.calibrateReference(0.08, 120);
    estimator.calibrateNear(0.16, 60);
    expect(estimator.state.calibrated).toBe(true);
    const far = estimator.estimate(0.08, 1, 100);
    const near = estimator.estimate(0.16, 1, 116);
    expect(far.depthMm).toBeCloseTo(120, 1);
    expect(near.depthMm).toBeLessThan(far.depthMm);
    expect(near.approximate).toBe(true);
    const jump = estimator.estimate(0.008, 1, 132, { maxJumpMmPerFrame: 5 });
    expect(Math.abs(jump.depthMm - near.depthMm)).toBeLessThanOrEqual(5.01);
    const clamped = estimator.estimate(0.001, 1, 148, { nearBoundaryMm: 10, farBoundaryMm: 200 });
    expect(clamped.depthMm).toBeGreaterThanOrEqual(10);
    estimator.resetCalibration();
    expect(estimator.state.calibrated).toBe(false);
  });

  it('filters X/Y/Z independently, simplifies and resamples 3D paths', () => {
    const filter = new OneEuroFilter3D(1.2, 0.05);
    let last = filter.filter(new THREE.Vector3(0, 0, 0), 0);
    for (let i = 1; i <= 20; i++) last = filter.filter(new THREE.Vector3(i, i, i), i / 60);
    expect(last.x).toBeLessThan(20);
    expect(Math.abs(last.x - last.z)).toBeCloseTo(0, 5);

    const line = Array.from({ length: 40 }, (_, i) => new THREE.Vector3(i, 0.001 * Math.sin(i), 0));
    const simplified = rdp3d(line, 0.05);
    expect(simplified.length).toBeLessThan(6);
    expect(simplified[0].distanceTo(line[0])).toBeCloseTo(0, 6);
    expect(simplified[simplified.length - 1].distanceTo(line[line.length - 1])).toBeCloseTo(0, 6);

    const curved = catmullRom3d([new THREE.Vector3(0, 0, 0), new THREE.Vector3(10, 5, 2), new THREE.Vector3(20, 0, 0)], 5);
    expect(curved.length).toBeGreaterThan(8);
    const resampled = resampleByArcLength3d(curved, 2);
    for (let i = 1; i < resampled.length; i++) {
      expect(resampled[i].distanceTo(resampled[i - 1])).toBeGreaterThan(1.5);
    }
    const smoothed = smoothSpatialStroke(line, { level: 60 });
    expect(smoothed.smoothed.length).toBeGreaterThan(2);
    expect(smoothed.smoothed.every((p) => Number.isFinite(p.x + p.y + p.z))).toBe(true);
  });

  it('records right-hand pinch strokes without bridging discontinuities', () => {
    const manager = new SpatialDrawingManager();
    const frame = new CoordinateFrame();
    let status = manager.update(hand(0.5, 0.5, true, 0.08, 100), frame, 100);
    expect(status.drawing).toBe(true);
    for (let i = 1; i <= 6; i++) {
      status = manager.update(hand(0.5 + i * 0.01, 0.5, true, 0.08, 100 + i * 16), frame, 100 + i * 16);
    }
    expect(status.currentPointCount).toBeGreaterThan(3);
    // Large jump must finish the stroke instead of connecting across the gap
    status = manager.update(hand(0.95, 0.1, true, 0.08, 250), frame, 250);
    expect(status.strokeFinished !== null).toBe(true);
    expect(manager.strokes.count).toBe(1);
    expect(manager.strokes.all[0].points.length).toBeLessThan(10);
    expect(manager.strokes.undo()).toBe(true);
    expect(manager.strokes.count).toBe(0);
    expect(manager.strokes.redo()).toBe(true);
    expect(manager.strokes.count).toBe(1);
  });

  it('keeps historical world points fixed when the left-hand frame rotates', () => {
    const manager = new SpatialDrawingManager();
    const frame = new CoordinateFrame();
    manager.update(hand(0.5, 0.5, true, 0.08, 100), frame, 100);
    for (let i = 1; i <= 4; i++) manager.update(hand(0.5 + i * 0.01, 0.5, true, 0.08, 100 + i * 16), frame, 100 + i * 16);
    const finished = manager.finishStroke()!;
    const before = finished.points.map((p) => p.clone());
    frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 1.1));
    manager.update(hand(0.65, 0.5, true, 0.08, 200), frame, 200);
    for (let i = 1; i <= 4; i++) manager.update(hand(0.65 + i * 0.01, 0.5, true, 0.08, 200 + i * 16), frame, 200 + i * 16);
    manager.finishStroke();
    expect(finished.points.every((p, i) => p.distanceTo(before[i]) < 1e-9)).toBe(true);
    expect(manager.strokes.all[1].points[0].distanceTo(manager.strokes.all[0].points[0])).toBeGreaterThan(20);
  });

  it('builds a watertight open tube with end caps and exports valid STL', () => {
    const points = [
      new THREE.Vector3(-30, 0, 0),
      new THREE.Vector3(-10, 15, 5),
      new THREE.Vector3(10, -5, 12),
      new THREE.Vector3(30, 5, 20)
    ];
    const tube = buildSpatialTube(points, { diameterMm: 2.5, radialSegments: 8, smoothingLevel: 0 });
    expect(tube.watertight).toBe(true);
    expect(tube.diameterMm).toBe(2.5);
    expect(tube.triangleCount).toBeGreaterThan(100);
    const exported = exportGroupBinaryStl([new THREE.Mesh(tube.geometry)]);
    expect(exported.topology.watertight).toBe(true);
    expect(exported.topology.boundaryEdges).toBe(0);
    expect(exported.topology.nonManifoldEdges).toBe(0);
    expect(exported.topology.degenerateNormals).toBe(0);
    expect(exported.topology.bounds.width).toBeGreaterThan(45);
    tube.geometry.dispose();

    const straight = buildSpatialTube(
      [new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 50)],
      { diameterMm: 2.5, radialSegments: 8, smoothingLevel: 0 }
    );
    straight.geometry.computeBoundingBox();
    expect(straight.geometry.boundingBox!.max.x - straight.geometry.boundingBox!.min.x).toBeCloseTo(2.5, 2);
    expect(straight.geometry.boundingBox!.max.y - straight.geometry.boundingBox!.min.y).toBeCloseTo(2.5, 2);
    straight.geometry.dispose();
  });

  it('builds a watertight closed tube without end caps', () => {
    const points = Array.from({ length: 24 }, (_, i) => {
      const a = (i / 24) * Math.PI * 2;
      return new THREE.Vector3(Math.cos(a) * 25, Math.sin(a) * 25, Math.sin(a * 2) * 8);
    });
    const tube = buildSpatialTube(points, { diameterMm: 2, radialSegments: 8, closed: true, smoothingLevel: 0 });
    expect(tube.watertight).toBe(true);
    const exported = exportGroupBinaryStl([new THREE.Mesh(tube.geometry)]);
    expect(exported.topology.watertight).toBe(true);
    expect(exported.topology.boundaryEdges).toBe(0);
    tube.geometry.dispose();
  });
});
