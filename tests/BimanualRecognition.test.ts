import { describe, it } from 'node:test';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { CoordinateMapper } from '../src/camera/CoordinateMapper';
import { HandIdentityManager } from '../src/camera/HandIdentityManager';
import { HandStateManager } from '../src/camera/HandStateManager';
import { BimanualGestureManager } from '../src/camera/BimanualGestureManager';
import type { BimanualFrame, DetectedHand, HandRole } from '../src/camera/BimanualTypes';

function makeHand(
  cx: number,
  cy: number,
  handedness: HandRole,
  options: { pinch?: boolean; confidence?: number; timestamp?: number } = {}
): DetectedHand {
  const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  landmarks[0] = lm(cx, cy + 0.08);
  landmarks[5] = lm(cx - 0.04, cy);
  landmarks[9] = lm(cx, cy - 0.01);
  landmarks[17] = lm(cx + 0.04, cy);
  const d = options.pinch ? 0.004 : 0.09;
  landmarks[4] = lm(cx - d / 2, cy - 0.02);
  landmarks[8] = lm(cx + d / 2, cy - 0.02);
  return {
    landmarks,
    worldLandmarks: null,
    handedness,
    handednessConfidence: options.confidence ?? 0.95,
    timestamp: options.timestamp ?? 100
  };
}

function frame(hands: DetectedHand[], timestamp: number): BimanualFrame {
  return { hands, stale: false, heldMs: 0, error: false, timestamp };
}

function manager() {
  return new BimanualGestureManager({
    pinch: { startThreshold: 0.28, releaseThreshold: 0.42, stabilizeFrames: 1, smoothing: 0 },
    graceMs: 350,
    mirrorDisplay: true
  });
}

describe('Bimanual recognition (Phase 2)', () => {
  it('both hands detected simultaneously with independent states', () => {
    const m = manager();
    const state = m.update(frame([
      makeHand(0.3, 0.5, 'Left'),
      makeHand(0.7, 0.5, 'Right')
    ], 100));
    expect(state.left.detected).toBe(true);
    expect(state.right.detected).toBe(true);
    expect(state.left.pinch.pinching).toBe(false);
    expect(state.right.pinch.pinching).toBe(false);
    expect(state.left.tip!.x).toBeCloseTo(1 - (0.3 + 0.045), 2); // mirrored display of landmark 8
  });

  it('only left hand / only right hand', () => {
    const m = manager();
    const l = m.update(frame([makeHand(0.7, 0.5, 'Left')], 100));
    expect(l.left.detected).toBe(true);
    expect(l.right.detected).toBe(false);
    const r = m.update(frame([makeHand(0.3, 0.5, 'Right')], 200));
    expect(r.right.detected).toBe(true);
    expect(r.left.detected).toBe(false);
  });

  it('left hand lost while right hand keeps drawing', () => {
    const m = manager();
    m.update(frame([makeHand(0.7, 0.5, 'Left'), makeHand(0.3, 0.5, 'Right', { pinch: true })], 100));
    const after = m.update(frame([makeHand(0.3, 0.35, 'Right', { pinch: true })], 200));
    expect(after.left.detected).toBe(false);
    expect(after.left.tracking).toBe('held');
    expect(after.right.detected).toBe(true);
    expect(after.right.pinch.pinching).toBe(true);
  });

  it('right hand lost while left hand controls orientation', () => {
    const m = manager();
    m.update(frame([makeHand(0.7, 0.5, 'Left', { pinch: true }), makeHand(0.3, 0.5, 'Right')], 100));
    const after = m.update(frame([makeHand(0.7, 0.45, 'Left', { pinch: true })], 200));
    expect(after.right.detected).toBe(false);
    expect(after.left.pinch.pinching).toBe(true);
  });

  it('hand ordering change in the result array preserves roles', () => {
    const m = manager();
    m.update(frame([makeHand(0.7, 0.5, 'Left'), makeHand(0.3, 0.5, 'Right')], 100));
    const swapped = m.update(frame([makeHand(0.3, 0.5, 'Right'), makeHand(0.7, 0.5, 'Left')], 200));
    expect(swapped.left.detected).toBe(true);
    expect(swapped.right.detected).toBe(true);
    expect(swapped.left.tip!.x).toBeCloseTo(1 - (0.7 + 0.045), 2);
    expect(swapped.right.tip!.x).toBeCloseTo(1 - (0.3 + 0.045), 2);
  });

  it('both hands pinching does not merge their pinch states', () => {
    const m = manager();
    const state = m.update(frame([
      makeHand(0.7, 0.5, 'Left', { pinch: true }),
      makeHand(0.3, 0.5, 'Right', { pinch: true })
    ], 100));
    expect(state.left.pinch.pinching).toBe(true);
    expect(state.right.pinch.pinching).toBe(true);
    const release = m.update(frame([
      makeHand(0.7, 0.5, 'Left', { pinch: true }),
      makeHand(0.3, 0.5, 'Right', { pinch: false })
    ], 200));
    expect(release.left.pinch.pinching).toBe(true);
    expect(release.right.pinch.pinching).toBe(false);
    expect(release.right.pinch.justReleased).toBe(true);
  });

  it('HandIdentityManager suppresses transient identity flip during crossing', () => {
    const id = new HandIdentityManager(4);
    id.resolve(frame([makeHand(0.75, 0.5, 'Left'), makeHand(0.25, 0.5, 'Right')], 100));
    // During crossing MediaPipe briefly mislabels the right-positioned hand as Left
    const crossing = id.resolve(frame([makeHand(0.25, 0.5, 'Left')], 150));
    expect(crossing.left).toBeNull();
    expect(crossing.right === null).toBe(false);
    expect(crossing.continuityOverride).toBe(true);
    // After 4 consistent frames, accept the new handedness
    let accepted = crossing;
    for (let t = 200; t <= 350; t += 50) accepted = id.resolve(frame([makeHand(0.25, 0.5, 'Left')], t));
    expect(accepted.left === null).toBe(false);
  });

  it('coordinates mirror consistently with CSS display', () => {
    const mapper = new CoordinateMapper(true);
    expect(mapper.mapNormalized(0.2, 0.4)).toEqual({ x: 0.8, y: 0.4 });
    mapper.setMirror(false);
    expect(mapper.mapNormalized(0.2, 0.4)).toEqual({ x: 0.2, y: 0.4 });
  });

  it('each HandStateManager keeps its own grace window and history', () => {
    const left = new HandStateManager('Left', { startThreshold: 0.28, releaseThreshold: 0.42, stabilizeFrames: 1 });
    const right = new HandStateManager('Right', { startThreshold: 0.28, releaseThreshold: 0.42, stabilizeFrames: 1 });
    const lHand = makeHand(0.7, 0.5, 'Left', { pinch: true });
    const rHand = makeHand(0.3, 0.5, 'Right', { pinch: false });
    left.update(lHand, 100, { x: 0.3, y: 0.5 }, 350);
    right.update(rHand, 100, { x: 0.7, y: 0.5 }, 350);
    const lLost = left.update(null, 500, null, 350);
    const rLive = right.update(rHand, 500, { x: 0.7, y: 0.5 }, 350);
    expect(lLost.tracking).toBe('lost');
    expect(lLost.pinch.pinching).toBe(false);
    expect(rLive.detected).toBe(true);
    expect(rLive.pinch.pinching).toBe(false);
  });
});
