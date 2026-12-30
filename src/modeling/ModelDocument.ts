import * as THREE from 'three';
import type { RawContourInput } from '../geometry/ContourClassifier';
import { buildContourSet, buildShapesFromContours } from '../geometry/ContourClassifier';
import { buildShapesExtrusion } from './ExtrusionBuilder';
import { buildOrientedSketchGeometry, SketchPlane } from './OrientedSketchBuilder';
import { buildSpatialTube } from './SpatialTubeBuilder';
import { validateBufferGeometry, type GeometryValidation } from './ModelValidator';

export type ModelKind =
  | 'planar-extruded'
  | 'planar-with-holes'
  | 'multiple-independent'
  | 'spatial-tube'
  | 'oriented-sketch';

export interface ModelSource {
  /** Contours in millimetres (Y-up), shared for all planar model kinds. */
  contours?: RawContourInput[];
  spatialPoints?: THREE.Vector3[];
  plane?: SketchPlane;
}

export interface ModelParams {
  thicknessMm?: number;
  diameterMm?: number;
  radialSegments?: number;
  smoothingLevel?: number;
  closed?: boolean;
}

export interface ModelDocumentInit {
  id: string;
  name: string;
  kind: ModelKind;
  source: ModelSource;
  params?: ModelParams;
  visible?: boolean;
}

/** Retains original editable source data plus the generated geometry and validation. */
export class ModelDocument {
  readonly id: string;
  name: string;
  readonly kind: ModelKind;
  readonly source: ModelSource;
  params: ModelParams;
  visible: boolean;
  geometry: THREE.BufferGeometry | null = null;
  validation: GeometryValidation | null = null;
  error: string | null = null;

  constructor(init: ModelDocumentInit) {
    this.id = init.id;
    this.name = init.name;
    this.kind = init.kind;
    this.source = init.source;
    this.params = init.params ?? {};
    this.visible = init.visible ?? true;
    this.rebuild();
  }

  static kindLabel(kind: ModelKind): string {
    const labels: Record<ModelKind, string> = {
      'planar-extruded': '平面拉伸实体',
      'planar-with-holes': '带孔洞拉伸实体',
      'multiple-independent': '多独立实体',
      'spatial-tube': '空间曲线实体',
      'oriented-sketch': '定向草图实体'
    };
    return labels[kind];
  }

  rebuild(): void {
    this.disposeGeometry();
    this.error = null;
    this.validation = null;
    try {
      if (this.kind === 'spatial-tube') {
        const points = this.source.spatialPoints ?? [];
        const result = buildSpatialTube(points, {
          diameterMm: this.params.diameterMm ?? 2.0,
          radialSegments: this.params.radialSegments ?? 8,
          smoothingLevel: this.params.smoothingLevel ?? 35,
          closed: this.params.closed ?? false
        });
        this.geometry = result.geometry;
        this.validation = validateBufferGeometry(result.geometry);
      } else if (this.kind === 'oriented-sketch') {
        const plane = this.source.plane ?? new SketchPlane();
        const result = buildOrientedSketchGeometry({
          id: this.id,
          plane,
          contours: this.source.contours ?? [],
          thicknessMm: this.params.thicknessMm ?? 5
        });
        this.geometry = result.geometry;
        this.validation = result.validation;
      } else {
        const set = buildContourSet(this.source.contours ?? [], this.id);
        if (!set.valid) throw new Error(set.errors.join(' '));
        const { shapes, errors } = buildShapesFromContours(set.contours);
        if (errors.length > 0) throw new Error(errors.join(' '));
        this.geometry = buildShapesExtrusion(shapes, this.params.thicknessMm ?? 5);
        this.validation = validateBufferGeometry(this.geometry);
      }
      if (this.validation && !this.validation.valid) {
        this.error = this.validation.errors.join(' ');
      }
    } catch (err) {
      this.geometry = null;
      this.error = (err as Error).message;
    }
  }

  get valid(): boolean {
    return this.visible && this.geometry !== null && this.validation?.valid === true;
  }

  private disposeGeometry(): void {
    if (this.geometry) {
      this.geometry.dispose();
      this.geometry = null;
    }
  }

  dispose(): void {
    this.disposeGeometry();
  }
}
