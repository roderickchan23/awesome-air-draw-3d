import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import { smoothCurve } from '../src/geometry/CurveSmoother';
import { filterPoints } from '../src/geometry/PointFilter';
import { rdpSimplify } from '../src/geometry/PointSimplifier';
import type { Point2D } from '../src/utils/Constants';

function circlePoints(n: number, jitterAmp = 0): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    const wobble = jitterAmp * Math.sin(i * 7.31);
    const r = 0.25 + wobble;
    pts.push({ x: 0.5 + Math.cos(a) * r, y: 0.5 + Math.sin(a) * r });
  }
  return pts;
}

describe('CurveSmoother', () => {
  it('produces finite, resampled points for low/medium/high modes', () => {
    const raw = circlePoints(60, 0.01);
    for (const mode of ['low', 'medium', 'high'] as const) {
      const out = smoothCurve(raw, { intensity: 70, mode, closed: true });
      expect(out.length).toBeGreaterThan(60);
      expect(out.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    }
  });

  it('changes real geometry according to intensity (not merely display style)', () => {
    const raw = circlePoints(40, 0.015);
    const flat = smoothCurve(raw, { intensity: 0, mode: 'high', closed: true });
    const strong = smoothCurve(raw, { intensity: 100, mode: 'high', closed: true });
    let maxDelta = 0;
    for (let i = 0; i < Math.min(flat.length, strong.length); i++) {
      maxDelta = Math.max(maxDelta, Math.hypot(flat[i].x - strong[i].x, flat[i].y - strong[i].y));
    }
    expect(maxDelta).toBeGreaterThan(0.001);
  });

  it('reduces high-frequency jitter on a noisy circle', () => {
    const noisy = circlePoints(80, 0.006);
    const smoothed = smoothCurve(noisy, { intensity: 90, mode: 'high', closed: true });
    // Compare radial distance error against the ideal radius 0.25 (resampling changes vertex count).
    const radialError = (pts: Point2D[]): number =>
      pts.reduce((sum, p) => sum + Math.abs(Math.hypot(p.x - 0.5, p.y - 0.5) - 0.25), 0) / pts.length;
    expect(radialError(smoothed)).toBeLessThan(radialError(noisy));
  });

  it('preserves endpoints for open strokes', () => {
    const raw: Point2D[] = [{ x: 0, y: 0 }, { x: 0.1, y: 0.02 }, { x: 0.2, y: 0 }, { x: 0.3, y: 0.03 }];
    const out = smoothCurve(raw, { intensity: 80, mode: 'medium', closed: false });
    expect(out[0].x).toBeCloseTo(0, 6);
    expect(out[0].y).toBeCloseTo(0, 6);
    expect(out[out.length - 1].x).toBeCloseTo(0.3, 6);
    expect(out[out.length - 1].y).toBeCloseTo(0.03, 6);
  });
});

describe('PointFilter & RDP', () => {
  it('removes duplicates and tracking jumps without bridging them', () => {
    const pts: Point2D[] = [
      { x: 0.1, y: 0.1 }, { x: 0.101, y: 0.1 }, { x: 0.12, y: 0.1 },
      { x: 0.9, y: 0.9 }, { x: 0.14, y: 0.1 }
    ];
    const result = filterPoints(pts, { minDistance: 0.005, maxJump: 0.2 });
    expect(result.removedDuplicates).toBe(1);
    expect(result.removedJumps).toBe(1);
    expect(result.points.length).toBe(3);
  });

  it('simplifies a dense straight line while keeping endpoints', () => {
    const pts: Point2D[] = Array.from({ length: 100 }, (_, i) => ({ x: i / 100, y: 0.2 }));
    const simplified = rdpSimplify(pts, 0.001);
    expect(simplified.length).toBe(2);
    expect(simplified[0]).toEqual(pts[0]);
    expect(simplified[1]).toEqual(pts[99]);
  });
});
