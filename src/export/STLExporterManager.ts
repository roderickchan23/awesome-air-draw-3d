import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { parseBinaryStl, type StlTopologyReport } from './STLValidation';
import {
  validateBinaryStl,
  validateBufferGeometry,
  type ExpectedDimensions,
  type GeometryValidation
} from '../modeling/ModelValidator';

export interface StlExportResult {
  bytes: Uint8Array;
  filename: string;
  geometryValidation: GeometryValidation;
  stlValidation: ReturnType<typeof validateBinaryStl>;
  topology?: StlTopologyReport;
}

export interface StlGroupExportResult {
  bytes: Uint8Array;
  filename: string;
  meshCount: number;
  perMeshValidation: GeometryValidation[];
  topology: StlTopologyReport;
}

export class StlExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StlExportError';
  }
}

export function generateStlFilename(date = new Date()): string {
  const pad = (n: number) => n.toString().padStart(2, '0');
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `AirDraw3D_${stamp}.stl`;
}

/**
 * Validates the final mesh, exports binary STL (only the mesh, never helpers/UI),
 * and re-validates the resulting STL buffer before returning it for download.
 */
export function exportBinaryStl(
  mesh: THREE.Mesh,
  expected: ExpectedDimensions,
  filename = generateStlFilename()
): StlExportResult {
  mesh.updateMatrixWorld(true);
  const geometryValidation = validateBufferGeometry(mesh.geometry, expected);
  if (!geometryValidation.valid) {
    throw new StlExportError(`模型验证失败，已阻止导出：${geometryValidation.errors.join(' ')}`);
  }

  let result: string | ArrayBuffer | DataView;
  try {
    result = new STLExporter().parse(mesh, { binary: true });
  } catch (err) {
    throw new StlExportError(`STL 序列化失败：${(err as Error).message}`);
  }
  if (typeof result === 'string') {
    throw new StlExportError('STLExporter 返回的是 ASCII 数据而非二进制 STL。');
  }

  const bytes = result instanceof DataView
    ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
    : new Uint8Array(result);
  const stlValidation = validateBinaryStl(bytes, expected);
  if (!stlValidation.valid) {
    throw new StlExportError(`导出 STL 验证失败：${stlValidation.errors.join(' ')}`);
  }
  const topology = parseBinaryStl(bytes);
  if (!topology.valid) {
    throw new StlExportError(`导出 STL 拓扑验证失败：${topology.errors.join(' ')}`);
  }
  return { bytes, filename, geometryValidation, stlValidation, topology };
}

/**
 * Unified export for any combination of extruded solids (with holes / multiple
 * independent solids / oriented planes) and watertight spatial tube strokes.
 * Only real model meshes are serialized; helpers are never passed in here.
 */
export function exportGroupBinaryStl(
  meshes: readonly THREE.Mesh[],
  expected?: ExpectedDimensions,
  filename = generateStlFilename()
): StlGroupExportResult {
  if (meshes.length === 0) {
    throw new StlExportError('没有可导出的模型。');
  }
  const exporter = new STLExporter();
  const perMeshValidation: GeometryValidation[] = [];
  const chunks: Uint8Array[] = [];
  let totalTriangles = 0;

  for (const mesh of meshes) {
    mesh.updateMatrixWorld(true);
    const transformed = mesh.geometry.clone();
    if (!mesh.matrixWorld.equals(new THREE.Matrix4())) transformed.applyMatrix4(mesh.matrixWorld);
    const validation = validateBufferGeometry(transformed);
    transformed.dispose();
    if (!validation.valid) {
      throw new StlExportError(`模型验证失败，已阻止导出：${validation.errors.join(' ')}`);
    }
    perMeshValidation.push(validation);

    let result: string | ArrayBuffer | DataView;
    try {
      result = exporter.parse(mesh, { binary: true });
    } catch (err) {
      throw new StlExportError(`STL 序列化失败：${(err as Error).message}`);
    }
    if (typeof result === 'string') {
      throw new StlExportError('STLExporter 返回 ASCII 数据而非二进制 STL。');
    }
    const bytes = result instanceof DataView
      ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
      : new Uint8Array(result);
    if (bytes.byteLength < 84) throw new StlExportError('单个模型 STL 数据不完整。');
    const triangles = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
    if (bytes.byteLength !== 84 + triangles * 50) throw new StlExportError('单个模型 STL 三角形数不匹配。');
    chunks.push(bytes.subarray(84));
    totalTriangles += triangles;
  }

  const bytes = new Uint8Array(84 + totalTriangles * 50);
  bytes.fill(0, 0, 80);
  new DataView(bytes.buffer).setUint32(80, totalTriangles, true);
  let offset = 84;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const topology = parseBinaryStl(bytes);
  if (!topology.valid) {
    throw new StlExportError(`导出 STL 拓扑验证失败：${topology.errors.join(' ')}`);
  }
  if (expected) {
    const checks: Array<[string, number, number]> = [
      ['宽度', topology.bounds.width, expected.widthMm],
      ['高度', topology.bounds.height, expected.heightMm],
      ['深度', topology.bounds.depth, expected.depthMm]
    ];
    for (const [label, actual, want] of checks) {
      if (Math.abs(actual - want) > 0.05) {
        throw new StlExportError(`STL ${label} ${actual.toFixed(3)} mm 与目标 ${want.toFixed(3)} mm 不符。`);
      }
    }
  }
  return { bytes, filename, meshCount: meshes.length, perMeshValidation, topology };
}

export function downloadStl(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
