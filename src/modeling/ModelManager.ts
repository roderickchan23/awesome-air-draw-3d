import * as THREE from 'three';
import type { RawContourInput } from '../geometry/ContourClassifier';
import { ModelDocument, type ModelDocumentInit, type ModelKind, type ModelParams, type ModelSource } from './ModelDocument';
import type { SketchPlane } from './OrientedSketchBuilder';
import { exportGroupBinaryStl, type StlGroupExportResult } from '../export/STLExporterManager';
import type { ExpectedDimensions } from './ModelValidator';

interface ModelSnapshot {
  documents: ModelDocumentInit[];
  selectedId: string | null;
}

/** Unified model document store for planar extrusions, oriented sketches and spatial tubes. */
export class ModelManager {
  private documents: ModelDocument[] = [];
  private undoStack: ModelSnapshot[] = [];
  private redoStack: ModelSnapshot[] = [];
  private selectedId: string | null = null;
  private counter = 0;
  private readonly exportMaterial = new THREE.MeshStandardMaterial({
    color: 0x4a90d9,
    metalness: 0.12,
    roughness: 0.55
  });
  private readonly highlightMaterial = new THREE.MeshStandardMaterial({
    color: 0xf6a54a,
    metalness: 0.12,
    roughness: 0.55,
    emissive: 0x2a1a08
  });

  get all(): readonly ModelDocument[] {
    return this.documents;
  }

  get selected(): ModelDocument | null {
    return this.documents.find((d) => d.id === this.selectedId) ?? null;
  }

  get count(): number {
    return this.documents.length;
  }

  private snapshot(): ModelSnapshot {
    return {
      documents: this.documents.map((d) => ({
        id: d.id,
        name: d.name,
        kind: d.kind,
        visible: d.visible,
        params: { ...d.params },
        source: {
          contours: d.source.contours?.map((c) => ({ ...c, points: c.points.map((p) => ({ ...p })) })),
          spatialPoints: d.source.spatialPoints?.map((p) => p.clone()),
          plane: d.source.plane
        }
      })),
      selectedId: this.selectedId
    };
  }

  private pushUndo(): void {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
  }

  private newId(prefix: string): string {
    return `${prefix}_${String(++this.counter).padStart(2, '0')}_${Date.now().toString(36).slice(-4)}`;
  }

  add(init: Omit<ModelDocumentInit, 'id'> & { id?: string }): ModelDocument {
    this.pushUndo();
    const doc = new ModelDocument({ ...init, id: init.id ?? this.newId('M') });
    this.documents.push(doc);
    this.selectedId = doc.id;
    return doc;
  }

  addPlanarContours(
    contours: readonly RawContourInput[],
    options: { name?: string; thicknessMm?: number; center?: boolean } = {}
  ): ModelDocument {
    const holes = contours.length > 1;
    const kind: ModelKind = holes ? 'planar-with-holes' : 'planar-extruded';
    return this.add({
      name: options.name ?? (holes ? '带孔平面实体' : '平面拉伸实体'),
      kind,
      source: { contours: contours.map((c) => ({ ...c, points: c.points.map((p) => ({ ...p })) })) },
      params: { thicknessMm: options.thicknessMm ?? 5 }
    });
  }

  addSpatialTube(
    points: readonly THREE.Vector3[],
    options: { name?: string; diameterMm?: number; radialSegments?: number; smoothingLevel?: number; closed?: boolean } = {}
  ): ModelDocument {
    return this.add({
      name: options.name ?? '空间曲线实体',
      kind: 'spatial-tube',
      source: { spatialPoints: points.map((p) => p.clone()) },
      params: {
        diameterMm: options.diameterMm ?? 2,
        radialSegments: options.radialSegments ?? 8,
        smoothingLevel: options.smoothingLevel ?? 35,
        closed: options.closed ?? false
      }
    });
  }

  addOrientedSketch(
    plane: SketchPlane,
    contours: readonly RawContourInput[],
    options: { name?: string; thicknessMm?: number } = {}
  ): ModelDocument {
    return this.add({
      name: options.name ?? '定向草图实体',
      kind: 'oriented-sketch',
      source: { plane, contours: contours.map((c) => ({ ...c, points: c.points.map((p) => ({ ...p })) })) },
      params: { thicknessMm: options.thicknessMm ?? 5 }
    });
  }

  select(id: string | null): void {
    this.selectedId = id;
  }

  rename(id: string, name: string): boolean {
    const doc = this.documents.find((d) => d.id === id);
    if (!doc || !name.trim()) return false;
    this.pushUndo();
    doc.name = name.trim();
    return true;
  }

  setVisible(id: string, visible: boolean): boolean {
    const doc = this.documents.find((d) => d.id === id);
    if (!doc) return false;
    this.pushUndo();
    doc.visible = visible;
    return true;
  }

  updateParams(id: string, params: Partial<ModelParams>): boolean {
    const doc = this.documents.find((d) => d.id === id);
    if (!doc) return false;
    this.pushUndo();
    doc.params = { ...doc.params, ...params };
    doc.rebuild();
    return true;
  }

  delete(id: string): boolean {
    const idx = this.documents.findIndex((d) => d.id === id);
    if (idx < 0) return false;
    this.pushUndo();
    const [doc] = this.documents.splice(idx, 1);
    doc.dispose();
    if (this.selectedId === id) this.selectedId = this.documents[0]?.id ?? null;
    return true;
  }

  clear(): void {
    if (this.documents.length === 0) return;
    this.pushUndo();
    for (const doc of this.documents) doc.dispose();
    this.documents = [];
    this.selectedId = null;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(this.snapshot());
    this.restore(prev);
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(this.snapshot());
    this.restore(next);
    return true;
  }

  private restore(snap: ModelSnapshot): void {
    for (const d of this.documents) d.dispose();
    this.documents = snap.documents.map((init) => new ModelDocument(init));
    this.selectedId = snap.selectedId;
  }

  /**
   * Only genuine, valid model meshes — never helpers, grid or axes.
   * @param ids 可选：仅导出/预览这些文档（如前端勾选的导出子集）；缺省 = 全部有效模型。
   * @param highlightId 可选：该文档使用选中高亮材质（仅用于预览）。
   */
  getExportMeshes(ids?: readonly string[] | null, highlightId?: string | null): THREE.Mesh[] {
    const allow = ids ? new Set(ids) : null;
    return this.documents
      .filter((d) => d.valid && d.geometry && (!allow || allow.has(d.id)))
      .map((d) => {
        const material = highlightId && d.id === highlightId ? this.highlightMaterial : this.exportMaterial;
        const mesh = new THREE.Mesh(d.geometry!, material);
        mesh.name = d.name;
        mesh.userData.modelId = d.id;
        mesh.updateMatrixWorld(true);
        return mesh;
      });
  }

  exportStl(expected?: ExpectedDimensions, ids?: readonly string[] | null): StlGroupExportResult {
    const meshes = this.getExportMeshes(ids);
    return exportGroupBinaryStl(meshes, expected);
  }

  dispose(): void {
    for (const d of this.documents) d.dispose();
    this.documents = [];
    this.exportMaterial.dispose();
    this.highlightMaterial.dispose();
  }
}

export type { ModelKind, ModelParams, ModelSource };
