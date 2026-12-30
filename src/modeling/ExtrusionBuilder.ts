import * as THREE from 'three';
import type { Point2D } from '../utils/Constants';
import { buildShape } from './ShapeBuilder';

export interface ExtrusionResult {
  geometry: THREE.ExtrudeGeometry;
  shape: THREE.Shape;
  thicknessMm: number;
}

/**
 * Extrudes a closed 2D contour along +Z from 0 to thicknessMm.
 * Bevel is disabled so the resulting X/Y extents match the input dimensions exactly.
 */
export function buildExtrusion(
  contourMm: readonly Point2D[],
  thicknessMm: number
): ExtrusionResult {
  if (!Number.isFinite(thicknessMm) || thicknessMm <= 0) {
    throw new Error('Z 厚度必须大于 0 mm。');
  }
  const shape = buildShape(contourMm);
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: thicknessMm,
    bevelEnabled: false,
    steps: 1,
    curveSegments: 1
  });
  geometry.computeBoundingBox();
  geometry.computeVertexNormals();
  return { geometry, shape, thicknessMm };
}

export function disposeExtrusion(result: ExtrusionResult | null): void {
  if (result) result.geometry.dispose();
}
