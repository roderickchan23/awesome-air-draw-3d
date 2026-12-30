import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import type { HandRuntimeState } from '../src/camera/HandStateManager';
import { NO_HAND_STATE } from '../src/camera/GestureDetector';
import { computePalmOrientation } from '../src/spatial/PalmOrientation';
import { QuaternionFilter, quaternionAngleDeg } from '../src/spatial/QuaternionFilter';
import { CoordinateFrame, createAxisGizmo } from '../src/spatial/CoordinateFrame';
import { SpatialController } from '../src/spatial/SpatialController';

const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });

/** 21 hand landmarks whose palm basis is rotated by the given quaternion. */
function palmLandmarks(rotation: THREE.Quaternion): NormalizedLandmark[] {
  const base: Array<[number, number, number]> = [
    [0, 0, 0], [0.02, -0.02, 0], [0.04, -0.03, 0], [0.06, -0.035, 0], [0.08, -0.04, 0],
    [-0.04, -0.06, 0], [-0.045, -0.09, 0], [-0.05, -0.11, 0], [-0.055, -0.13, 0],
    [0, -0.07, 0], [0.005, -0.10, 0], [0.01, -0.12, 0], [0.015, -0.14, 0],
    [0.03, -0.065, 0], [0.035, -0.095, 0], [0.04, -0.115, 0], [0.045, -0.135, 0],
    [0.06, -0.055, 0], [0.065, -0.08, 0], [0.07, -0.10, 0], [0.075, -0.115, 0]
  ];
  return base.map(([x, y, z]) => {
    const v = new THREE.Vector3(x, y, z).applyQuaternion(rotation);
    return lm(0.5 + v.x, 0.5 + v.y, v.z);
  });
}

function leftState(rotation: THREE.Quaternion, pinching: boolean, timestamp = 100): HandRuntimeState {
  return {
    role: 'Left',
    tracking: 'detected',
    detected: true,
    heldMs: 0,
    pinch: { ...NO_HAND_STATE, pinching, handDetected: true },
    tip: { x: 0.5, y: 0.5 },
    worldLandmarks: palmLandmarks(rotation),
    landmarks: palmLandmarks(rotation),
    handednessConfidence: 0.95,
    timestamp
  };
}

describe('Left-hand spatial controller (Phase 3)', () => {
  it('computes an orthonormal palm orientation quaternion', () => {
    const frame = computePalmOrientation(palmLandmarks(new THREE.Quaternion()), 1);
    expect(frame !== null).toBe(true);
    expect(frame!.xAxis.length()).toBeCloseTo(1, 6);
    expect(frame!.yAxis.length()).toBeCloseTo(1, 6);
    expect(frame!.normal.length()).toBeCloseTo(1, 6);
    expect(Math.abs(frame!.xAxis.dot(frame!.yAxis))).toBeCloseTo(0, 6);
    expect(Math.abs(frame!.xAxis.dot(frame!.normal))).toBeCloseTo(0, 6);
    expect(frame!.quaternion.length()).toBeCloseTo(1, 6);
    expect(frame!.projectedWidth).toBeGreaterThan(0.05);
    expect(frame!.facingFactor).toBeGreaterThan(0.5);
  });

  it('reflects palm rotation in quaternion and rejects degenerate input', () => {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 0.5, 0.2));
    const a = computePalmOrientation(palmLandmarks(new THREE.Quaternion()), 1)!;
    const b = computePalmOrientation(palmLandmarks(q), 1)!;
    expect(quaternionAngleDeg(a.quaternion, b.quaternion)).toBeGreaterThan(20);
    expect(computePalmOrientation([], 1)).toBeNull();
  });

  it('computes relative rotation = current * inverse(initial)', () => {
    const initial = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.4, 0));
    const current = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.9, 0));
    const f0 = computePalmOrientation(palmLandmarks(initial), 1)!;
    const f1 = computePalmOrientation(palmLandmarks(current), 1)!;
    const relative = f1.quaternion.clone().multiply(f0.quaternion.clone().invert());
    expect(quaternionAngleDeg(relative, new THREE.Quaternion())).toBeGreaterThan(20);
  });

  it('slerp filter smooths, respects dead zone and rejects large jumps', () => {
    const filter = new QuaternionFilter({ smoothing: 0.8, deadZoneDeg: 2, maxJumpDeg: 50, maxSpeedDegPerSec: 500 });
    filter.reset();
    const small = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.01);
    expect(quaternionAngleDeg(filter.update(small, 16), new THREE.Quaternion())).toBeCloseTo(0, 5);

    const target = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.6);
    const first = filter.update(target, 16);
    expect(quaternionAngleDeg(first, new THREE.Quaternion())).toBeGreaterThan(0);
    expect(quaternionAngleDeg(first, target)).toBeGreaterThan(0); // smoothed, not snapped

    const huge = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 1.8);
    const afterJump = filter.update(huge, 16);
    expect(quaternionAngleDeg(afterJump, first)).toBeCloseTo(0, 5);
  });

  it('transforms points to/from the user coordinate frame', () => {
    const frame = new CoordinateFrame();
    frame.setQuaternion(new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.7, -0.3)));
    const local = new THREE.Vector3(12, -7, 25);
    const world = frame.toWorld(local);
    const back = frame.fromWorld(world);
    expect(back.distanceTo(local)).toBeCloseTo(0, 6);
    expect(frame.anglesDeg().yaw).toBeGreaterThan(0);
    const gizmo = createAxisGizmo(40);
    expect(gizmo.name).toBe('userFrameGizmo');
    expect(gizmo.children.length).toBeGreaterThan(3);
  });

  it('left pinch rotates the frame and release locks it', () => {
    const controller = new SpatialController({ smoothing: 0.6, maxSpeedDegPerSec: 900 });
    const q0 = new THREE.Quaternion();
    const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7);
    controller.update(leftState(q0, true, 100), 100);
    expect(controller.status.controlActive).toBe(true);
    for (let t = 116; t <= 400; t += 16) {
      controller.update(leftState(q1, true, t), t);
    }
    expect(Math.abs(controller.frame.anglesDeg().yaw)).toBeGreaterThan(10);
    const lockedQ = controller.frame.quaternion.clone();
    controller.update(leftState(q1, false, 420), 420);
    expect(controller.status.controlActive).toBe(false);
    expect(controller.status.locked).toBe(true);
    expect(quaternionAngleDeg(controller.frame.quaternion, lockedQ)).toBeCloseTo(0, 5);
  });

  it('freezes orientation on hand loss and avoids jumps on reacquisition', () => {
    const controller = new SpatialController({ smoothing: 0.6, maxSpeedDegPerSec: 900 });
    const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.6);
    controller.update(leftState(new THREE.Quaternion(), true, 100), 100);
    for (let t = 116; t <= 300; t += 16) controller.update(leftState(q1, true, t), t);
    const frozen = controller.frame.quaternion.clone();

    controller.update(null, 320);
    expect(quaternionAngleDeg(controller.frame.quaternion, frozen)).toBeCloseTo(0, 5);
    const qDifferent = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 1.1);
    controller.update(leftState(qDifferent, false, 340), 340);
    expect(quaternionAngleDeg(controller.frame.quaternion, frozen)).toBeCloseTo(0, 5);
    controller.recenter();
    expect(quaternionAngleDeg(controller.frame.quaternion, new THREE.Quaternion())).toBeCloseTo(0, 5);
  });
});
