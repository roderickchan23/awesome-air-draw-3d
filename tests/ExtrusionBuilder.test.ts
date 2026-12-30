import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import * as THREE from 'three';
import { buildExtrusion } from '../src/modeling/ExtrusionBuilder';
import { validateBufferGeometry } from '../src/modeling/ModelValidator';
import { exportBinaryStl, generateStlFilename, StlExportError } from '../src/export/STLExporterManager';
import { processContour } from '../src/geometry/ContourProcessor';
import { scaleContourToMm } from '../src/geometry/GeometryScaler';
import { validatePolygon } from '../src/geometry/PolygonValidator';
import type { Point2D } from '../src/utils/Constants';

function circleContour(n = 48, r = 0.25): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: 0.5 + Math.cos(a) * r, y: 0.5 + Math.sin(a) * r });
  }
  return pts;
}

describe('ExtrusionBuilder & ModelValidator', () => {
  it('builds a watertight solid whose X/Y/Z match the requested mm dimensions', () => {
    const raw = circleContour();
    const processed = processContour(raw, { closure: 'manual', smoothingIntensity: 60 });
    expect(processed.closed).toBe(true);
    expect(processed.validation.valid).toBe(true);

    const scaled = scaleContourToMm(processed.points, { targetWidthMm: 80, targetHeightMm: 35 });
    const { geometry } = buildExtrusion(scaled.points, 5);
    const validation = validateBufferGeometry(geometry, { widthMm: 80, heightMm: 35, depthMm: 5 });

    expect(validation.valid).toBe(true);
    expect(validation.watertight).toBe(true);
    expect(validation.degenerateTriangles).toBe(0);
    expect(validation.bounds.width).toBeCloseTo(80, 3);
    expect(validation.bounds.height).toBeCloseTo(35, 3);
    expect(validation.bounds.depth).toBeCloseTo(5, 3);
    expect(validation.bounds.minZ).toBeCloseTo(0, 5);
    geometry.dispose();
  });

  it('rejects non-positive thickness', () => {
    const scaled = scaleContourToMm(circleContour(), { targetWidthMm: 50, targetHeightMm: 50 });
    expect(() => buildExtrusion(scaled.points, 0)).toThrow();
    expect(() => buildExtrusion(scaled.points, -2)).toThrow();
  });

  it('detects non-watertight geometry', () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 0, 1, 0
    ], 3));
    const validation = validateBufferGeometry(geometry);
    expect(validation.valid).toBe(false);
    expect(validation.watertight).toBe(false);
    geometry.dispose();
  });
});

describe('Binary STL export round-trip', () => {
  it('exports a valid binary STL with exact physical dimensions', () => {
    const processed = processContour(circleContour(), { closure: 'manual', smoothingIntensity: 50 });
    expect(validatePolygon(processed.points).valid).toBe(true);
    const scaled = scaleContourToMm(processed.points, { targetWidthMm: 62.5, targetHeightMm: 40.2 });
    const { geometry } = buildExtrusion(scaled.points, 7.5);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    const expected = { widthMm: 62.5, heightMm: 40.2, depthMm: 7.5 };

    const result = exportBinaryStl(mesh, expected);
    expect(result.stlValidation.valid).toBe(true);
    expect(result.stlValidation.triangleCount).toBeGreaterThan(20);
    expect(result.stlValidation.bounds.width).toBeCloseTo(62.5, 2);
    expect(result.stlValidation.bounds.height).toBeCloseTo(40.2, 2);
    expect(result.stlValidation.bounds.depth).toBeCloseTo(7.5, 2);
    expect(result.bytes.byteLength).toBe(84 + result.stlValidation.triangleCount * 50);
    expect(result.filename).toMatch(/^AirDraw3D_\d{8}_\d{6}\.stl$/);
    geometry.dispose();
  });

  it('blocks export when geometry dimensions do not match the target', () => {
    const scaled = scaleContourToMm(circleContour(), { targetWidthMm: 50, targetHeightMm: 50 });
    const { geometry } = buildExtrusion(scaled.points, 5);
    const mesh = new THREE.Mesh(geometry);
    expect(() => exportBinaryStl(mesh, { widthMm: 99, heightMm: 50, depthMm: 5 })).toThrow(StlExportError);
    geometry.dispose();
  });

  it('generates timestamped STL filenames', () => {
    expect(generateStlFilename(new Date(2026, 11, 30, 9, 5, 3))).toBe('AirDraw3D_20261230_090503.stl');
  });
});
