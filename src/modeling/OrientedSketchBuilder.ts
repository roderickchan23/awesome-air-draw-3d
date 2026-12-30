import * as THREE from 'three';
import type { Point2D } from '../utils/Constants';
import { buildContourSet, type RawContourInput } from '../geometry/ContourClassifier';
import { buildShapesFromContours } from '../geometry/ContourClassifier';
import { buildShapesExtrusion } from './ExtrusionBuilder';
import { validateBufferGeometry, type GeometryValidation } from './ModelValidator';

/** An oriented 2D sketch plane in 3D world space (origin, X/Y axes, normal, quaternion). */
export class SketchPlane {
  readonly origin = new THREE.Vector3();
  readonly quaternion = new THREE.Quaternion();
  locked = false;

  constructor(origin = new THREE.Vector3(), quaternion = new THREE.Quaternion(), locked = false) {
    this.origin.copy(origin);
    this.quaternion.copy(quaternion).normalize();
    this.locked = locked;
  }

  static fromQuaternion(q: THREE.Quaternion, locked = false): SketchPlane {
    return new SketchPlane(new THREE.Vector3(), q, locked);
  }

  setQuaternion(q: THREE.Quaternion): void {
    this.quaternion.copy(q).normalize();
  }

  get xAxis(): THREE.Vector3 {
    return new THREE.Vector3(1, 0, 0).applyQuaternion(this.quaternion);
  }

  get yAxis(): THREE.Vector3 {
    return new THREE.Vector3(0, 1, 0).applyQuaternion(this.quaternion);
  }

  get normal(): THREE.Vector3 {
    return new THREE.Vector3(0, 0, 1).applyQuaternion(this.quaternion);
  }

  get matrix(): THREE.Matrix4 {
    const m = new THREE.Matrix4().makeRotationFromQuaternion(this.quaternion);
    m.setPosition(this.origin);
    return m;
  }

  toWorld(local: THREE.Vector3): THREE.Vector3 {
    return local.clone().applyQuaternion(this.quaternion).add(this.origin);
  }

  toLocal(world: THREE.Vector3): THREE.Vector3 {
    return world.clone().sub(this.origin).applyQuaternion(this.quaternion.clone().invert());
  }

  /** Projects a 3D world point onto the plane's local 2D coordinates. */
  projectToLocal2D(world: THREE.Vector3): Point2D {
    const local = this.toLocal(world);
    return { x: local.x, y: local.y };
  }
}

export interface OrientedSketchGroup {
  id: string;
  plane: SketchPlane;
  contours: RawContourInput[];
  thicknessMm: number;
}

export interface OrientedSketchResult {
  geometry: THREE.BufferGeometry;
  validation: GeometryValidation;
  solidCount: number;
}

/**
 * Builds a watertight extruded solid from multiple contours strictly coplanar
 * on an oriented Sketch Plane. Extrusion runs along the plane normal.
 */
export function buildOrientedSketchGeometry(
  group: OrientedSketchGroup
): OrientedSketchResult {
  const set = buildContourSet(group.contours, group.id);
  if (!set.valid) {
    throw new Error(`定向草图轮廓无效，禁止建模：${set.errors.join(' ')}`);
  }
  const { shapes, errors } = buildShapesFromContours(set.contours);
  if (errors.length > 0 || shapes.length === 0) {
    throw new Error(`定向草图 Shape 构建失败：${errors.join(' ')}`);
  }
  const geometry = buildShapesExtrusion(shapes, group.thicknessMm, { matrix: group.plane.matrix });
  const validation = validateBufferGeometry(geometry);
  if (!validation.valid) {
    geometry.dispose();
    throw new Error(`定向草图实体验证失败：${validation.errors.join(' ')}`);
  }
  return { geometry, validation, solidCount: shapes.length };
}
