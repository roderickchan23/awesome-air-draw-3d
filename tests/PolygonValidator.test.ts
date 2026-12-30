import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import { validatePolygon } from '../src/geometry/PolygonValidator';
import { processContour } from '../src/geometry/ContourProcessor';
import type { Point2D } from '../src/utils/Constants';

function circle(n = 32, r = 0.25): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: 0.5 + Math.cos(a) * r, y: 0.5 + Math.sin(a) * r });
  }
  return pts;
}

describe('PolygonValidator', () => {
  it('accepts a valid closed circle', () => {
    const result = validatePolygon(circle());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(Math.abs(result.area)).toBeGreaterThan(0.1);
    expect(result.selfIntersections).toBe(0);
  });

  it('rejects a self-intersecting bowtie', () => {
    const bowtie: Point2D[] = [
      { x: 0, y: 0 }, { x: 1, y: 1 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: 0 }
    ];
    const result = validatePolygon(bowtie);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'SELF_INTERSECTION')).toBe(true);
  });

  it('rejects zero-area and too-few-vertex contours', () => {
    const line: Point2D[] = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 0, y: 0 }];
    const zero = validatePolygon(line);
    expect(zero.valid).toBe(false);
    expect(zero.errors.some((e) => e.code === 'ZERO_OR_NEGATIVE_AREA')).toBe(true);
    expect(validatePolygon([{ x: 0, y: 0 }, { x: 1, y: 1 }]).valid).toBe(false);
  });

  it('rejects non-adjacent duplicate vertices and zero-length edges', () => {
    const pinched: Point2D[] = [
      { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0.5, y: 0.5 },
      { x: 0, y: 0 }, { x: -1, y: 0.5 }, { x: 0, y: 0 }
    ];
    const result = validatePolygon(pinched);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'DUPLICATE_VERTEX')).toBe(true);
  });
});

describe('ContourProcessor closure control', () => {
  it('does not close a large gap without explicit confirmation', () => {
    const openArc: Point2D[] = Array.from({ length: 30 }, (_, i) => {
      const a = (i / 29) * Math.PI;
      return { x: 0.5 + Math.cos(a) * 0.25, y: 0.5 + Math.sin(a) * 0.25 };
    });
    const auto = processContour(openArc, { autoCloseThreshold: 0.03, closure: 'auto' });
    expect(auto.closed).toBe(false);
    expect(auto.requiresConfirmation).toBe(true);
    expect(auto.validation.valid).toBe(false);

    const confirmed = processContour(openArc, {
      autoCloseThreshold: 0.03,
      closure: 'auto',
      confirmLongGap: true
    });
    expect(confirmed.closed).toBe(true);
    expect(confirmed.validation.valid).toBe(true);
  });
});
