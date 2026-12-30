import * as THREE from 'three';
import type { Point2D } from '../utils/Constants';
import { ensureCounterClockwise } from '../utils/MathUtils';
import { stripClosingPoint } from '../geometry/PointSimplifier';

/** Builds a THREE.Shape from a closed millimetre contour (Y-up). */
export function buildShape(contourMm: readonly Point2D[]): THREE.Shape {
  const loop = stripClosingPoint(contourMm);
  if (loop.length < 3) {
    throw new Error('闭合轮廓至少需要 3 个不同的顶点。');
  }
  const oriented = ensureCounterClockwise(loop);
  const shape = new THREE.Shape();
  shape.moveTo(oriented[0].x, oriented[0].y);
  for (let i = 1; i < oriented.length; i++) {
    shape.lineTo(oriented[i].x, oriented[i].y);
  }
  shape.closePath();
  return shape;
}
