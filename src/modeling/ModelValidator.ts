import * as THREE from 'three';

export interface GeometryValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  triangleCount: number;
  degenerateTriangles: number;
  watertight: boolean;
  boundaryEdges: number;
  bounds: { width: number; height: number; depth: number; minZ: number; maxZ: number };
}

export interface ExpectedDimensions {
  widthMm: number;
  heightMm: number;
  depthMm: number;
}

function quantize(v: number, precision: number): string {
  return Math.round(v / precision).toString();
}

/** Edge-pairing watertight test for a closed triangle mesh. */
export function checkWatertight(
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  index: THREE.BufferAttribute | null,
  precision = 1e-4
): { watertight: boolean; boundaryEdges: number } {
  const edgeCount = new Map<string, number>();
  const triangleCount = index ? index.count / 3 : position.count / 3;
  const getIndex = (i: number): number => (index ? index.getX(i) : i);
  const key = (i: number): string =>
    `${quantize(position.getX(i), precision)},${quantize(position.getY(i), precision)},${quantize(position.getZ(i), precision)}`;

  for (let t = 0; t < triangleCount; t++) {
    const a = key(getIndex(t * 3));
    const b = key(getIndex(t * 3 + 1));
    const c = key(getIndex(t * 3 + 2));
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const directed = `${u}|${v}`;
      const reverse = `${v}|${u}`;
      edgeCount.set(directed, (edgeCount.get(directed) ?? 0) + 1);
      if (!edgeCount.has(reverse)) edgeCount.set(reverse, 0);
    }
  }
  let boundaryEdges = 0;
  for (const [directed, count] of edgeCount) {
    const [u, v] = directed.split('|');
    const reverseCount = edgeCount.get(`${v}|${u}`) ?? 0;
    if (count !== reverseCount) boundaryEdges += Math.abs(count - reverseCount);
  }
  return { watertight: boundaryEdges === 0, boundaryEdges };
}

export function validateBufferGeometry(
  geometry: THREE.BufferGeometry,
  expected?: ExpectedDimensions,
  dimensionToleranceMm = 0.05
): GeometryValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const position = geometry.getAttribute('position');
  if (!position || position.count < 3) {
    return {
      valid: false,
      errors: ['网格几何不包含任何三角形。'],
      warnings,
      triangleCount: 0,
      degenerateTriangles: 0,
      watertight: false,
      boundaryEdges: 0,
      bounds: { width: 0, height: 0, depth: 0, minZ: 0, maxZ: 0 }
    };
  }

  let nonFinite = 0;
  for (let i = 0; i < position.count; i++) {
    if (!Number.isFinite(position.getX(i)) || !Number.isFinite(position.getY(i)) || !Number.isFinite(position.getZ(i))) {
      nonFinite++;
    }
  }
  if (nonFinite > 0) errors.push(`发现 ${nonFinite} 个顶点坐标含 NaN 或 Infinity。`);

  const index = geometry.getIndex();
  const triangleCount = index ? index.count / 3 : position.count / 3;
  const getIndex = (i: number): number => (index ? index.getX(i) : i);

  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();
  let degenerateTriangles = 0;
  for (let t = 0; t < triangleCount; t++) {
    a.fromBufferAttribute(position, getIndex(t * 3));
    b.fromBufferAttribute(position, getIndex(t * 3 + 1));
    c.fromBufferAttribute(position, getIndex(t * 3 + 2));
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    cross.crossVectors(ab, ac);
    if (cross.lengthSq() < 1e-12) degenerateTriangles++;
  }
  if (degenerateTriangles > 0) {
    errors.push(`发现 ${degenerateTriangles} 个零面积退化三角形。`);
  }

  geometry.computeBoundingBox();
  const box = geometry.boundingBox ?? new THREE.Box3();
  const size = box.getSize(new THREE.Vector3());
  const bounds = {
    width: size.x,
    height: size.y,
    depth: size.z,
    minZ: box.min.z,
    maxZ: box.max.z
  };

  if (expected) {
    if (Math.abs(bounds.width - expected.widthMm) > dimensionToleranceMm) {
      errors.push(`宽度不符：几何 ${bounds.width.toFixed(3)} mm，目标 ${expected.widthMm.toFixed(3)} mm。`);
    }
    if (Math.abs(bounds.height - expected.heightMm) > dimensionToleranceMm) {
      errors.push(`高度不符：几何 ${bounds.height.toFixed(3)} mm，目标 ${expected.heightMm.toFixed(3)} mm。`);
    }
    if (Math.abs(bounds.depth - expected.depthMm) > dimensionToleranceMm) {
      errors.push(`厚度不符：几何 ${bounds.depth.toFixed(3)} mm，目标 ${expected.depthMm.toFixed(3)} mm。`);
    }
    if (Math.abs(bounds.minZ) > dimensionToleranceMm) {
      errors.push(`模型未从 Z = 0 开始（minZ = ${bounds.minZ.toFixed(4)} mm）。`);
    }
  }

  const { watertight, boundaryEdges } = checkWatertight(position, index);
  if (!watertight) {
    errors.push(`网格未封闭（Watertight）：存在 ${boundaryEdges} 条未配对有向边。`);
  }
  if (triangleCount < 4) warnings.push('三角形数量过少，请检查轮廓复杂度。');

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    triangleCount,
    degenerateTriangles,
    watertight,
    boundaryEdges,
    bounds
  };
}

export interface StlBufferValidation {
  valid: boolean;
  errors: string[];
  triangleCount: number;
  byteLength: number;
  bounds: { width: number; height: number; depth: number; minZ: number; maxZ: number };
}

/** Parses a binary STL buffer and verifies its declared triangle count, bounds and finiteness. */
export function validateBinaryStl(
  buffer: ArrayBuffer | Uint8Array,
  expected?: ExpectedDimensions,
  toleranceMm = 0.05
): StlBufferValidation {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const errors: string[] = [];
  if (bytes.byteLength < 84) {
    return {
      valid: false,
      errors: ['二进制 STL 长度不足 84 字节文件头。'],
      triangleCount: 0,
      byteLength: bytes.byteLength,
      bounds: { width: 0, height: 0, depth: 0, minZ: 0, maxZ: 0 }
    };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declared = view.getUint32(80, true);
  const expectedBytes = 84 + declared * 50;
  if (bytes.byteLength !== expectedBytes) {
    errors.push(`二进制 STL 文件大小不符：实际 ${bytes.byteLength} 字节，${declared} 个三角形应为 ${expectedBytes} 字节。`);
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let degenerate = 0;
  const count = Math.min(declared, Math.floor((bytes.byteLength - 84) / 50));
  for (let i = 0; i < count; i++) {
    const base = 84 + i * 50;
    for (let v = 0; v < 3; v++) {
      const off = base + 12 + v * 12;
      const x = view.getFloat32(off, true);
      const y = view.getFloat32(off + 4, true);
      const z = view.getFloat32(off + 8, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        errors.push(`第 ${i} 个三角形的第 ${v} 个顶点含非有限坐标。`);
        break;
      }
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    const nx = view.getFloat32(base, true);
    const ny = view.getFloat32(base + 4, true);
    const nz = view.getFloat32(base + 8, true);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      errors.push(`第 ${i} 个三角形的法向量含非有限值。`);
    }
    if (Math.hypot(nx, ny, nz) < 1e-6) degenerate++;
  }
  const bounds = {
    width: Number.isFinite(minX) ? maxX - minX : 0,
    height: Number.isFinite(minY) ? maxY - minY : 0,
    depth: Number.isFinite(minZ) ? maxZ - minZ : 0,
    minZ: Number.isFinite(minZ) ? minZ : 0,
    maxZ: Number.isFinite(maxZ) ? maxZ : 0
  };
  if (degenerate > 0) errors.push(`发现 ${degenerate} 个法向量长度为零的三角形。`);
  if (expected) {
    if (Math.abs(bounds.width - expected.widthMm) > toleranceMm) {
      errors.push(`STL 宽度 ${bounds.width.toFixed(3)} mm 与目标 ${expected.widthMm.toFixed(3)} mm 不符。`);
    }
    if (Math.abs(bounds.height - expected.heightMm) > toleranceMm) {
      errors.push(`STL 高度 ${bounds.height.toFixed(3)} mm 与目标 ${expected.heightMm.toFixed(3)} mm 不符。`);
    }
    if (Math.abs(bounds.depth - expected.depthMm) > toleranceMm) {
      errors.push(`STL 厚度 ${bounds.depth.toFixed(3)} mm 与目标 ${expected.depthMm.toFixed(3)} mm 不符。`);
    }
  }
  return {
    valid: errors.length === 0,
    errors,
    triangleCount: declared,
    byteLength: bytes.byteLength,
    bounds
  };
}
