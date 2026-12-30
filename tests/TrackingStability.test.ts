import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import { GestureDetector, NO_HAND_STATE, type PinchState } from '../src/camera/GestureDetector';
import { CoordinateMapper } from '../src/camera/CoordinateMapper';
import { DrawingManager } from '../src/drawing/DrawingManager';
import type { CanvasRenderer } from '../src/drawing/CanvasRenderer';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

function makeHand(pinchDistance: number): NormalizedLandmark[] {
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 1 })) as NormalizedLandmark[];
  landmarks[4] = { x: 0.5, y: 0.5, z: 0, visibility: 1 };
  landmarks[8] = { x: 0.5 + pinchDistance, y: 0.5, z: 0, visibility: 1 };
  landmarks[5] = { x: 0.4, y: 0.5, z: 0, visibility: 1 };
  landmarks[17] = { x: 0.6, y: 0.5, z: 0, visibility: 1 };
  return landmarks;
}

function makeDrawingManager(): DrawingManager {
  const renderer = {
    canvas: { addEventListener: () => {} },
    render: () => {}
  } as unknown as CanvasRenderer;
  return new DrawingManager(renderer, new CoordinateMapper(true));
}

function pinchState(overrides: Partial<PinchState> = {}): PinchState {
  return { ...NO_HAND_STATE, ...overrides };
}

describe('Tracking stability — GestureDetector', () => {
  it('requires consecutive frames to confirm pinch start and release', () => {
    const detector = new GestureDetector({
      startThreshold: 0.28,
      releaseThreshold: 0.42,
      stabilizeFrames: 2,
      aspectRatio: 4 / 3
    });
    expect(detector.update(makeHand(0.04), undefined, 100).pinching).toBe(false);
    const confirmed = detector.update(makeHand(0.04), undefined, 133);
    expect(confirmed.pinching).toBe(true);
    expect(confirmed.justStarted).toBe(true);

    expect(detector.update(makeHand(0.10), undefined, 166).pinching).toBe(true);
    const released = detector.update(makeHand(0.10), undefined, 200);
    expect(released.pinching).toBe(false);
    expect(released.justReleased).toBe(true);
  });

  it('smooths a single-frame distance spike so it does not break the pinch', () => {
    const detector = new GestureDetector({
      startThreshold: 0.28,
      releaseThreshold: 0.42,
      smoothing: 0.45,
      stabilizeFrames: 2,
      aspectRatio: 4 / 3
    });
    detector.update(makeHand(0.04), undefined, 100);
    detector.update(makeHand(0.04), undefined, 133); // pinch confirmed, ratio 0.20
    const spike = detector.update(makeHand(0.09), undefined, 166); // raw 0.45 > 0.42
    expect(spike.pinching).toBe(true); // EMA = 0.3125, below release threshold
    expect(spike.normalizedDistance).toBeLessThan(0.42);
  });

  it('holds an active pinch during a brief hand-loss grace window and releases after it', () => {
    const detector = new GestureDetector({
      startThreshold: 0.28,
      releaseThreshold: 0.42,
      graceMs: 350,
      stabilizeFrames: 1,
      aspectRatio: 4 / 3
    });
    detector.update(makeHand(0.04), undefined, 1000);
    const held = detector.update(null, undefined, 1200);
    expect(held.pinching).toBe(true);
    expect(held.trackingLost).toBe(true);
    expect(held.justReleased).toBe(false);
    expect(held.heldMs).toBe(200);

    const released = detector.update(null, undefined, 1400);
    expect(released.pinching).toBe(false);
    expect(released.trackingLost).toBe(false);
    expect(released.justReleased).toBe(true);
  });
});

describe('Tracking stability — DrawingManager', () => {
  it('keeps the active stroke open across a temporary tracking loss without inserting points', () => {
    const dm = makeDrawingManager();
    dm.handleCameraFrame({ x: 0.3, y: 0.3 }, pinchState({ pinching: true, justStarted: true, handDetected: true }), 1000);
    dm.handleCameraFrame({ x: 0.4, y: 0.3 }, pinchState({ pinching: true, handDetected: true }), 1050);
    expect(dm.strokes.currentStroke?.length).toBe(2);

    dm.handleCameraFrame({ x: 0.4, y: 0.3 }, pinchState({
      pinching: true, handDetected: false, trackingLost: true, heldMs: 100
    }), 1150, true);
    expect(dm.strokes.currentStroke?.length).toBe(2);
    expect(dm.strokes.strokeCount).toBe(0);
    expect(dm.getStatus().trackingLost).toBe(true);

    dm.handleCameraFrame({ x: 0.45, y: 0.3 }, pinchState({ pinching: true, handDetected: true }), 1200);
    expect(dm.strokes.currentStroke?.length).toBe(3);
    expect(dm.strokes.strokeCount).toBe(0);
    expect(dm.getStatus().lossRecoveryCount).toBe(1);
  });

  it('ends the stroke instead of bridging a large jump after re-acquisition', () => {
    const dm = makeDrawingManager();
    dm.handleCameraFrame({ x: 0.3, y: 0.3 }, pinchState({ pinching: true, justStarted: true, handDetected: true }), 1000);
    dm.handleCameraFrame({ x: 0.35, y: 0.3 }, pinchState({ pinching: true, handDetected: true }), 1020);
    dm.handleCameraFrame({ x: 0.4, y: 0.3 }, pinchState({ pinching: true, handDetected: true }), 1040);
    dm.handleCameraFrame({ x: 0.4, y: 0.3 }, pinchState({
      pinching: true, handDetected: false, trackingLost: true
    }), 1100, true);
    dm.handleCameraFrame({ x: 0.9, y: 0.9 }, pinchState({ pinching: true, handDetected: true }), 1150);
    expect(dm.strokes.currentStroke).toBeNull();
    expect(dm.strokes.strokeCount).toBe(1);
    expect(dm.strokes.committedStrokes[0]).toHaveLength(3);
  });

  it('terminates the stroke immediately once the grace window is exhausted', () => {
    const dm = makeDrawingManager();
    dm.handleCameraFrame({ x: 0.3, y: 0.3 }, pinchState({ pinching: true, justStarted: true, handDetected: true }), 1000);
    dm.handleCameraFrame({ x: 0.35, y: 0.3 }, pinchState({ pinching: true, handDetected: true }), 1020);
    dm.handleCameraFrame({ x: 0.4, y: 0.3 }, pinchState({ pinching: true, handDetected: true }), 1040);
    dm.handleCameraFrame(null, pinchState({ justReleased: true }), 1500);
    expect(dm.strokes.currentStroke).toBeNull();
    expect(dm.strokes.strokeCount).toBe(1);
    expect(dm.strokes.committedStrokes[0]).toHaveLength(3);
  });
});
