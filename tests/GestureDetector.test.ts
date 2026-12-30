import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import { GestureDetector } from '../src/camera/GestureDetector';
import { CoordinateMapper } from '../src/camera/CoordinateMapper';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

function makeHand(pinchDistance: number): NormalizedLandmark[] {
  // Palm width = 0.20 normalized units (landmarks 5 and 17).
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 1 })) as NormalizedLandmark[];
  landmarks[4] = { x: 0.5, y: 0.5, z: 0, visibility: 1 }; // thumb tip
  landmarks[8] = { x: 0.5 + pinchDistance, y: 0.5, z: 0, visibility: 1 }; // index tip
  landmarks[5] = { x: 0.4, y: 0.5, z: 0, visibility: 1 };
  landmarks[17] = { x: 0.6, y: 0.5, z: 0, visibility: 1 };
  return landmarks;
}

describe('GestureDetector', () => {
  it('normalizes pinch by palm width and applies hysteresis', () => {
    const detector = new GestureDetector({ startThreshold: 0.28, releaseThreshold: 0.38 });
    const open = detector.update(makeHand(0.07), undefined); // 0.07 / 0.20 = 0.35
    expect(open.pinching).toBe(false); // between thresholds, stays open

    const pinch = detector.update(makeHand(0.04), undefined); // 0.20 -> pinch
    expect(pinch.pinching).toBe(true);
    expect(pinch.justStarted).toBe(true);
    expect(pinch.normalizedDistance).toBeCloseTo(0.2, 6);

    const hold = detector.update(makeHand(0.065), undefined); // 0.325, still below release
    expect(hold.pinching).toBe(true);
    expect(hold.justReleased).toBe(false);

    const release = detector.update(makeHand(0.08), undefined); // 0.40 -> release
    expect(release.pinching).toBe(false);
    expect(release.justReleased).toBe(true);
  });

  it('resets pinch immediately when the hand is lost', () => {
    const detector = new GestureDetector({ startThreshold: 0.28, releaseThreshold: 0.38 });
    detector.update(makeHand(0.03));
    const lost = detector.update(null);
    expect(lost.pinching).toBe(false);
    expect(lost.justReleased).toBe(true);
    expect(lost.handDetected).toBe(false);
    expect(detector.history).toHaveLength(0);
  });
});

describe('CoordinateMapper', () => {
  it('mirrors X consistently with the displayed camera feed', () => {
    const mirrored = new CoordinateMapper(true);
    expect(mirrored.mapNormalized(0.2, 0.4)).toEqual({ x: 0.8, y: 0.4 });
    expect(mirrored.toCanvasPixels({ x: 0.8, y: 0.4 }, 640, 480)).toEqual({ x: 512, y: 192 });
    const direct = new CoordinateMapper(false);
    expect(direct.mapNormalized(0.2, 0.4)).toEqual({ x: 0.2, y: 0.4 });
  });
});
