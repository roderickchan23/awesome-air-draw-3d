import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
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
  return { bytes, filename, geometryValidation, stlValidation };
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
