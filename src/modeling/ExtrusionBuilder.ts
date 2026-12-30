import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Point2D } from '../utils/Constants';
import { buildContourSet, type RawContourInput } from '../geometry/ContourClassifier';
import type { ScaledContourSet } from '../geometry/ContourManager';
import type { ContourRole } from '../geometry/ContourSet';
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

export interface MultiExtrusionResult {
  geometry: THREE.BufferGeometry;
  shapes: THREE.Shape[];
  thicknessMm: number;
  solidCount: number;
}

/**
 * Extrudes a scaled multi-contour set (outer contours, holes, islands, independent
 * solids) into a single merged watertight BufferGeometry. Holes are real through-cavities.
 */
export function buildMultiShapeExtrusion(
  scaled: ScaledContourSet,
  thicknessMm: number
): MultiExtrusionResult {
  if (!Number.isFinite(thicknessMm) || thicknessMm <= 0) {
    throw new Error('Z 厚度必须大于 0 mm。');
  }
  const raw: RawContourInput[] = scaled.contours.map((c) => ({
    id: c.id,
    points: c.points,
    closed: true
  }));
  const set = buildContourSet(raw);
  if (!set.valid) {
    throw new Error(`多轮廓几何无效，禁止建模：${set.errors.join(' ')}`);
  }
  const parts: THREE.BufferGeometry[] = [];
  try {
    for (const shape of set.shapes) {
      const part = new THREE.ExtrudeGeometry(shape, {
        depth: thicknessMm,
        bevelEnabled: false,
        steps: 1,
        curveSegments: 1
      });
      parts.push(part);
    }
    if (parts.length === 0) throw new Error('没有可拉伸的实体轮廓。');
    const geometry = parts.length === 1
      ? parts[0]
      : mergeGeometries(parts, false);
    if (!geometry) throw new Error('合并多轮廓实体几何失败。');
    for (let i = parts.length === 1 ? 0 : 1; i < parts.length; i++) parts[i].dispose();
    geometry.computeBoundingBox();
    geometry.computeVertexNormals();
    return { geometry, shapes: set.shapes, thicknessMm, solidCount: set.shapes.length };
  } catch (err) {
    for (const part of parts) part.dispose();
    throw err;
  }
}

/** Extrudes a collection of already-classified THREE.Shapes (one per solid). */
export function buildShapesExtrusion(
  shapes: readonly THREE.Shape[],
  thicknessMm: number,
  options: { matrix?: THREE.Matrix4 } = {}
): THREE.BufferGeometry {
  if (!Number.isFinite(thicknessMm) || thicknessMm <= 0) {
    throw new Error('拉伸厚度必须大于 0 mm。');
  }
  if (shapes.length === 0) throw new Error('至少需要一个有效 Shape。');
  const parts: THREE.BufferGeometry[] = [];
  try {
    for (const shape of shapes) {
      parts.push(new THREE.ExtrudeGeometry(shape, {
        depth: thicknessMm,
        bevelEnabled: false,
        steps: 1,
        curveSegments: 1
      }));
    }
    const merged = parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
    if (!merged) throw new Error('合并 Shape 几何失败。');
    if (options.matrix) {
      merged.applyMatrix4(options.matrix);
      merged.computeVertexNormals();
    }
    merged.computeBoundingBox();
    return merged;
  } catch (err) {
    for (const p of parts) p.dispose();
    throw err;
  }
}

export type { ContourRole };
