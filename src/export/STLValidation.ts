export interface StlBounds {
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
  width: number; height: number; depth: number;
}

export interface StlTopologyReport {
  valid: boolean;
  errors: string[];
  triangleCount: number;
  byteLength: number;
  degenerateNormals: number;
  degenerateTriangles: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
  watertight: boolean;
  bounds: StlBounds;
}

function quantize(v: number, precision: number): string {
  return Math.round(v / precision).toString();
}

/**
 * Independent binary STL parser + topology check. Verifies triangle count,
 * finite vertices/normals, degenerate triangles, boundary edges and
 * non-manifold edges without relying on Three.js.
 */
export function parseBinaryStl(
  buffer: ArrayBuffer | Uint8Array,
  precision = 1e-4
): StlTopologyReport {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const errors: string[] = [];
  const emptyBounds: StlBounds = {
    minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, width: 0, height: 0, depth: 0
  };
  if (bytes.byteLength < 84) {
    return {
      valid: false, errors: ['二进制 STL 长度不足 84 字节文件头。'],
      triangleCount: 0, byteLength: bytes.byteLength, degenerateNormals: 0,
      degenerateTriangles: 0, boundaryEdges: 0, nonManifoldEdges: 0,
      watertight: false, bounds: emptyBounds
    };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declared = view.getUint32(80, true);
  const expectedBytes = 84 + declared * 50;
  if (bytes.byteLength !== expectedBytes) {
    errors.push(`STL 文件大小与三角形数不符：${bytes.byteLength} vs ${expectedBytes} 字节。`);
  }
  const count = Math.min(declared, Math.floor((bytes.byteLength - 84) / 50));
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let degenerateNormals = 0;
  let degenerateTriangles = 0;
  const edgeCount = new Map<string, number>();

  for (let i = 0; i < count; i++) {
    const base = 84 + i * 50;
    const nx = view.getFloat32(base, true);
    const ny = view.getFloat32(base + 4, true);
    const nz = view.getFloat32(base + 8, true);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      errors.push(`第 ${i} 个三角形法向量含非有限值。`);
    } else if (Math.hypot(nx, ny, nz) < 1e-6) {
      degenerateNormals++;
    }
    const verts: string[] = [];
    for (let v = 0; v < 3; v++) {
      const off = base + 12 + v * 12;
      const x = view.getFloat32(off, true);
      const y = view.getFloat32(off + 4, true);
      const z = view.getFloat32(off + 8, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        errors.push(`第 ${i} 个三角形第 ${v} 个顶点含非有限值。`);
        verts.push('invalid');
        continue;
      }
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      verts.push(`${quantize(x, precision)},${quantize(y, precision)},${quantize(z, precision)}`);
    }
    if (verts.length === 3 && verts.every((s) => s !== 'invalid')) {
      if (verts[0] === verts[1] || verts[1] === verts[2] || verts[2] === verts[0]) {
        degenerateTriangles++;
      }
      for (const [u, v] of [[verts[0], verts[1]], [verts[1], verts[2]], [verts[2], verts[0]]]) {
        const key = `${u}|${v}`;
        edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1);
      }
    }
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const [directed, n] of edgeCount) {
    const [u, v] = directed.split('|');
    const reverse = edgeCount.get(`${v}|${u}`) ?? 0;
    if (n !== reverse) boundaryEdges += Math.abs(n - reverse);
    if (n + reverse > 2 || n > 1) nonManifoldEdges += Math.max(0, n - 1) + Math.max(0, reverse - 1);
  }

  if (degenerateNormals > 0) errors.push(`发现 ${degenerateNormals} 个退化法线。`);
  if (degenerateTriangles > 0) errors.push(`发现 ${degenerateTriangles} 个退化三角形。`);
  if (boundaryEdges > 0) errors.push(`发现 ${boundaryEdges} 条未配对边界边（非封闭）。`);
  if (nonManifoldEdges > 0) errors.push(`发现 ${nonManifoldEdges} 条非流形边。`);

  const bounds: StlBounds = Number.isFinite(minX)
    ? {
        minX, minY, minZ, maxX, maxY, maxZ,
        width: maxX - minX, height: maxY - minY, depth: maxZ - minZ
      }
    : emptyBounds;
  return {
    valid: errors.length === 0,
    errors,
    triangleCount: declared,
    byteLength: bytes.byteLength,
    degenerateNormals,
    degenerateTriangles,
    boundaryEdges,
    nonManifoldEdges,
    watertight: boundaryEdges === 0 && nonManifoldEdges === 0,
    bounds
  };
}
