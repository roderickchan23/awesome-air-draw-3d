import * as THREE from 'three';
import { densifyCorners3d, smoothSpatialStroke } from '../spatial/SpatialSmoothing';
import { validateBufferGeometry } from './ModelValidator';

export interface SpatialTubeOptions {
  /** Defaults to 2.0 mm. */
  diameterMm?: number;
  /** Defaults to 8. */
  radialSegments?: number;
  closed?: boolean;
  /** 0-100 smoothing level; 0 preserves the original spatial path. */
  smoothingLevel?: number;
  /** Limit tubular segments for real-time performance on integrated graphics. */
  maxTubularSegments?: number;
}

export interface SpatialTubeResult {
  geometry: THREE.BufferGeometry;
  triangleCount: number;
  watertight: boolean;
  diameterMm: number;
}

function dedupe(points: readonly THREE.Vector3[], eps = 1e-3): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) continue;
    if (out.length === 0 || out[out.length - 1].distanceToSquared(p) > eps * eps) {
      out.push(p.clone());
    }
  }
  return out;
}

/**
 * Swept tube geometry with proper end caps for open curves and connected
 * first/last rings for closed curves. Produces a watertight printable solid —
 * never a THREE.Line.
 */
export function buildSpatialTube(
  rawPoints: readonly THREE.Vector3[],
  options: SpatialTubeOptions = {}
): SpatialTubeResult {
  const diameterMm = options.diameterMm ?? 2.0;
  const radialSegments = Math.max(3, Math.min(32, Math.round(options.radialSegments ?? 8)));
  const closed = options.closed ?? false;
  if (!Number.isFinite(diameterMm) || diameterMm <= 0) {
    throw new Error('管状笔迹直径必须大于 0 mm。');
  }
  const radius = diameterMm / 2;
  const cleaned = dedupe(rawPoints);
  if (cleaned.length < 2) throw new Error('空间笔迹至少需要 2 个有效的不同点。');

  const smoothed = smoothSpatialStroke(cleaned, {
    level: options.smoothingLevel ?? 35,
    arcStepMm: 3,
    closed
  }).smoothed;
  const path = dedupe(smoothed, 0.05);
  if (path.length < 2) throw new Error('平滑后的空间笔迹退化，无法生成实体。');

  // 硬拐角两侧加密（0.7mm）：Catmull-Rom 中心线在拐角处急转，锐角/直角保持尖锐不被抹圆
  const centerline = densifyCorners3d(path, closed, 0.7);
  const curve = new THREE.CatmullRomCurve3(centerline, closed, 'centripetal');
  const tubularSegments = Math.min(
    options.maxTubularSegments ?? 600,
    Math.max(8, centerline.length * 2)
  );
  const frames = curve.computeFrenetFrames(tubularSegments, closed);
  const ringCount = closed ? tubularSegments : tubularSegments + 1;
  const positions: number[] = [];
  const indices: number[] = [];
  const center = new THREE.Vector3();

  for (let i = 0; i < ringCount; i++) {
    const t = i / tubularSegments;
    curve.getPointAt(t, center);
    const N = frames.normals[i];
    const B = frames.binormals[i];
    for (let j = 0; j < radialSegments; j++) {
      const theta = (j / radialSegments) * Math.PI * 2;
      const cos = Math.cos(theta) * radius;
      const sin = Math.sin(theta) * radius;
      positions.push(
        center.x + cos * N.x + sin * B.x,
        center.y + cos * N.y + sin * B.y,
        center.z + cos * N.z + sin * B.z
      );
    }
  }

  for (let i = 0; i < tubularSegments; i++) {
    const next = closed ? (i + 1) % ringCount : i + 1;
    for (let j = 0; j < radialSegments; j++) {
      const jNext = (j + 1) % radialSegments;
      const a = i * radialSegments + j;
      const b = i * radialSegments + jNext;
      const c = next * radialSegments + jNext;
      const d = next * radialSegments + j;
      indices.push(a, b, d, b, c, d);
    }
  }

  if (!closed) {
    // Start cap: normal = -T0; end cap: normal = +Tlast.
    const startCenterIndex = positions.length / 3;
    const p0 = curve.getPointAt(0);
    positions.push(p0.x, p0.y, p0.z);
    const pEnd = curve.getPointAt(1);
    const endCenterIndex = positions.length / 3;
    positions.push(pEnd.x, pEnd.y, pEnd.z);
    const lastRingStart = (ringCount - 1) * radialSegments;
    for (let j = 0; j < radialSegments; j++) {
      const jNext = (j + 1) % radialSegments;
      indices.push(startCenterIndex, jNext, j);
      indices.push(endCenterIndex, lastRingStart + j, lastRingStart + jNext);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();

  const validation = validateBufferGeometry(geometry);
  if (!validation.valid) {
    geometry.dispose();
    throw new Error(`空间管状实体封闭性验证失败：${validation.errors.join(' ')}`);
  }
  return {
    geometry,
    triangleCount: validation.triangleCount,
    watertight: validation.watertight,
    diameterMm
  };
}
