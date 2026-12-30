import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import { scaleContourToMm } from '../src/geometry/GeometryScaler';
import { computeBounds } from '../src/utils/MathUtils';
import type { Point2D } from '../src/utils/Constants';

function rect(x0: number, y0: number, w: number, h: number): Point2D[] {
  return [
    { x: x0, y: y0 },
    { x: x0 + w, y: y0 },
    { x: x0 + w, y: y0 + h },
    { x: x0, y: y0 + h },
    { x: x0, y: y0 }
  ];
}

describe('GeometryScaler', () => {
  it('applies independent X and Y scale factors and hits exact target dimensions', () => {
    const contour = rect(0.2, 0.25, 0.4, 0.2); // 40 x 20 mm at 100 mm/canvas unit
    const result = scaleContourToMm(contour, { targetWidthMm: 80, targetHeightMm: 15 });
    const bounds = computeBounds(result.points);

    expect(result.originalWidthMm).toBeCloseTo(40, 6);
    expect(result.originalHeightMm).toBeCloseTo(20, 6);
    expect(result.scaleX).toBeCloseTo(2, 6);
    expect(result.scaleY).toBeCloseTo(0.75, 6);
    expect(bounds.width).toBeCloseTo(80, 6);
    expect(bounds.height).toBeCloseTo(15, 6);
    // Y is flipped to CAD Y-up and centered around origin.
    expect((bounds.minX + bounds.maxX) / 2).toBeCloseTo(0, 6);
    expect((bounds.minY + bounds.maxY) / 2).toBeCloseTo(0, 6);
  });

  it('anchors at origin when center=false', () => {
    const result = scaleContourToMm(rect(0.1, 0.2, 0.3, 0.3), {
      targetWidthMm: 60,
      targetHeightMm: 30,
      center: false
    });
    const bounds = computeBounds(result.points);
    expect(bounds.minX).toBeCloseTo(0, 6);
    expect(bounds.minY).toBeCloseTo(0, 6);
    expect(bounds.width).toBeCloseTo(60, 6);
    expect(bounds.height).toBeCloseTo(30, 6);
  });

  it('does not accumulate error when re-scaled from the canonical contour', () => {
    const contour = rect(0.1, 0.1, 0.5, 0.25);
    for (let i = 0; i < 20; i++) {
      const result = scaleContourToMm(contour, { targetWidthMm: 73.3, targetHeightMm: 41.7 });
      const bounds = computeBounds(result.points);
      expect(bounds.width).toBeCloseTo(73.3, 6);
      expect(bounds.height).toBeCloseTo(41.7, 6);
    }
  });

  it('rejects non-positive dimensions and degenerate contours', () => {
    expect(() => scaleContourToMm(rect(0, 0, 0.2, 0.2), { targetWidthMm: 0, targetHeightMm: 10 })).toThrow();
    expect(() => scaleContourToMm(rect(0, 0, 0.2, 0.2), { targetWidthMm: 10, targetHeightMm: -5 })).toThrow();
    expect(() => scaleContourToMm([{ x: 0, y: 0 }, { x: 0, y: 0 }], { targetWidthMm: 10, targetHeightMm: 10 })).toThrow();
  });
});
