import * as THREE from 'three';
import type { Bounds2D, Point2D } from '../utils/Constants';
import { computeBounds, polygonSignedArea } from '../utils/MathUtils';
import { stripClosingPoint } from './PointSimplifier';

export type ContourRole = 'outer' | 'hole' | 'island';

export interface ContourItem {
  id: string;
  points: Point2D[];
  closed: boolean;
  /** Signed shoelace area; positive = counter-clockwise (Y-up). */
  area: number;
  parentId: string | null;
  children: string[];
  depth: number;
  role: ContourRole;
  valid: boolean;
  validationErrors: string[];
  hidden: boolean;
  /** User override; when set, hierarchy classification respects it. */
  manualRole: ContourRole | null;
}

export interface ContourHierarchyNode {
  id: string;
  parentId: string | null;
  children: string[];
  depth: number;
  role: ContourRole;
}

export interface ContourSet {
  id: string;
  contours: ContourItem[];
  shapes: THREE.Shape[];
  valid: boolean;
  boundingBox: Bounds2D;
  area: number;
  hierarchy: ContourHierarchyNode[];
  errors: string[];
}

let counter = 0;

export function createContourItem(
  points: readonly Point2D[],
  options: { id?: string; closed?: boolean; hidden?: boolean; manualRole?: ContourRole | null } = {}
): ContourItem {
  const loop = stripClosingPoint(points);
  return {
    id: options.id ?? `C${String(++counter).padStart(2, '0')}`,
    points: loop.slice(),
    closed: options.closed ?? true,
    area: polygonSignedArea(loop),
    parentId: null,
    children: [],
    depth: 0,
    role: 'outer',
    valid: true,
    validationErrors: [],
    hidden: options.hidden ?? false,
    manualRole: options.manualRole ?? null
  };
}

export function emptyContourSet(id = 'contour-set'): ContourSet {
  return {
    id,
    contours: [],
    shapes: [],
    valid: false,
    boundingBox: computeBounds([]),
    area: 0,
    hierarchy: [],
    errors: ['尚未绘制任何闭合轮廓。']
  };
}
