import * as THREE from 'three';
import type { SpatialStrokeDocument, StrokeRecord } from './SpatialStrokeDocument';

export type MeshFactory = (record: StrokeRecord) => THREE.Mesh | null;

export interface HitTestResult {
  strokeId: string;
  distancePx: number;
}

interface HoverSnapshot {
  material: THREE.Material | THREE.Material[];
  emissiveColors: Array<{ material: THREE.MeshStandardMaterial; color: THREE.Color }>;
}

const HOVER_EMISSIVE_BOOST = 0.35;
const SAME_DISTANCE_EPSILON_PX = 2;

export class SpatialStrokeEditor {
  private readonly scene: THREE.Scene;
  private readonly doc: SpatialStrokeDocument;
  private readonly meshes = new Map<string, THREE.Mesh>();
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndcVec = new THREE.Vector2();
  private factory: MeshFactory | null = null;
  private currentHoverId: string | null = null;
  private hoverSnapshot: HoverSnapshot | null = null;

  public onHoverChange: ((id: string | null) => void) | null = null;

  constructor(scene: THREE.Scene, doc: SpatialStrokeDocument) {
    this.scene = scene;
    this.doc = doc;
  }

  public setMeshFactory(factory: MeshFactory): void {
    this.factory = factory;
  }

  public rebuild(id: string): boolean {
    const record = this.findRecord(id);
    if (!record) {
      return false;
    }
    if (this.currentHoverId === id) {
      this.restoreHoverVisual();
      this.currentHoverId = null;
    }
    this.disposeMesh(id);

    if (!this.factory) {
      return false;
    }
    const mesh = this.factory(record);
    if (!mesh) {
      return false;
    }

    mesh.userData.strokeId = id;
    this.applyTransform(mesh, record);
    mesh.visible = record.visible !== false;

    this.meshes.set(id, mesh);
    this.scene.add(mesh);
    return true;
  }

  public rebuildAll(): void {
    const ids = this.collectAllIds();
    for (const id of ids) {
      this.rebuild(id);
    }
  }

  public removeMesh(id: string): void {
    if (this.currentHoverId === id) {
      this.restoreHoverVisual();
      this.currentHoverId = null;
    }
    this.disposeMesh(id);
  }

  public dispose(): void {
    this.restoreHoverVisual();
    this.currentHoverId = null;
    for (const id of Array.from(this.meshes.keys())) {
      this.disposeMesh(id);
    }
    this.meshes.clear();
  }

  public get meshOf(): (id: string) => THREE.Mesh | null {
    return (id: string): THREE.Mesh | null => {
      return this.meshes.get(id) ?? null;
    };
  }

  public hitTest(
    ndc: { x: number; y: number },
    camera: THREE.Camera,
    tolerancePx: number,
    viewportW: number,
    viewportH: number,
    worldToScreen: (p: THREE.Vector3) => { x: number; y: number } | null,
  ): HitTestResult | null {
    const candidates: THREE.Mesh[] = [];
    for (const [id, mesh] of this.meshes) {
      if (!mesh.visible) continue;
      const record = this.findRecord(id);
      if (record && record.locked === true) continue;
      candidates.push(mesh);
    }
    if (candidates.length === 0) {
      return null;
    }

    this.ndcVec.set(ndc.x, ndc.y);
    this.raycaster.setFromCamera(this.ndcVec, camera);

    const intersections = this.raycaster.intersectObjects(candidates, false);
    if (intersections.length > 0) {
      const nearest = intersections[0];
      const strokeId = this.resolveStrokeId(nearest.object);
      if (strokeId !== null) {
        const screenPoint = worldToScreen(nearest.point);
        let distancePx = 0;
        if (screenPoint) {
          const cursorX = ((ndc.x + 1) / 2) * viewportW;
          const cursorY = ((1 - ndc.y) / 2) * viewportH;
          distancePx = Math.hypot(screenPoint.x - cursorX, screenPoint.y - cursorY);
        }
        return { strokeId, distancePx };
      }
    }

    const cursorX = ((ndc.x + 1) / 2) * viewportW;
    const cursorY = ((1 - ndc.y) / 2) * viewportH;

    let bestId: string | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestViewDot = Number.NEGATIVE_INFINITY;

    const camPos = new THREE.Vector3();
    camera.getWorldPosition(camPos);

    for (const mesh of candidates) {
      const strokeId = this.resolveStrokeId(mesh);
      if (strokeId === null) continue;

      const projected = this.projectMeshPoints(mesh, worldToScreen);
      if (projected.length === 0) continue;

      let minDist = Number.POSITIVE_INFINITY;
      let nearestWorld: THREE.Vector3 | null = null;
      for (const item of projected) {
        const d = Math.hypot(item.screen.x - cursorX, item.screen.y - cursorY);
        if (d < minDist) {
          minDist = d;
          nearestWorld = item.world;
        }
      }
      if (minDist > tolerancePx) continue;

      let viewDot = Number.NEGATIVE_INFINITY;
      if (nearestWorld) {
        const toPoint = nearestWorld.clone().sub(camPos);
        const camDir = new THREE.Vector3();
        camera.getWorldDirection(camDir);
        if (toPoint.lengthSq() > 0) {
          viewDot = toPoint.normalize().dot(camDir);
        }
      }

      if (minDist < bestDistance - SAME_DISTANCE_EPSILON_PX) {
        bestId = strokeId;
        bestDistance = minDist;
        bestViewDot = viewDot;
      } else if (Math.abs(minDist - bestDistance) < SAME_DISTANCE_EPSILON_PX) {
        if (viewDot > bestViewDot) {
          bestId = strokeId;
          bestDistance = Math.min(bestDistance, minDist);
          bestViewDot = viewDot;
        }
      }
    }

    if (bestId === null) {
      return null;
    }
    return { strokeId: bestId, distancePx: bestDistance };
  }

  public setHover(id: string | null): void {
    if (id === this.currentHoverId) {
      return;
    }

    this.restoreHoverVisual();

    if (id !== null) {
      const mesh = this.meshes.get(id);
      if (!mesh) {
        this.currentHoverId = null;
        this.onHoverChange?.(null);
        return;
      }
      this.applyHoverVisual(mesh);
      this.currentHoverId = id;
    } else {
      this.currentHoverId = null;
    }

    this.onHoverChange?.(this.currentHoverId);
  }

  public get hoverId(): string | null {
    return this.currentHoverId;
  }

  private applyHoverVisual(mesh: THREE.Mesh): void {
    const materials = this.collectMaterials(mesh.material);
    const snapshot: HoverSnapshot = {
      material: mesh.material,
      emissiveColors: [],
    };

    for (const mat of materials) {
      if (mat instanceof THREE.MeshStandardMaterial) {
        snapshot.emissiveColors.push({
          material: mat,
          color: mat.emissive.clone(),
        });
        const base = mat.emissive.clone();
        mat.emissive.setRGB(
          Math.min(1, base.r + HOVER_EMISSIVE_BOOST),
          Math.min(1, base.g + HOVER_EMISSIVE_BOOST),
          Math.min(1, base.b + HOVER_EMISSIVE_BOOST),
        );
        mat.needsUpdate = true;
      }
    }

    this.hoverSnapshot = snapshot;
  }

  private restoreHoverVisual(): void {
    const snapshot = this.hoverSnapshot;
    if (!snapshot) {
      return;
    }
    for (const entry of snapshot.emissiveColors) {
      entry.material.emissive.copy(entry.color);
      entry.material.needsUpdate = true;
    }
    this.hoverSnapshot = null;
  }

  private collectMaterials(
    material: THREE.Material | THREE.Material[],
  ): THREE.Material[] {
    if (Array.isArray(material)) {
      return material;
    }
    return [material];
  }

  private projectMeshPoints(
    mesh: THREE.Mesh,
    worldToScreen: (p: THREE.Vector3) => { x: number; y: number } | null,
  ): Array<{ screen: { x: number; y: number }; world: THREE.Vector3 }> {
    const result: Array<{ screen: { x: number; y: number }; world: THREE.Vector3 }> = [];
    const geometry = mesh.geometry;
    if (!geometry) {
      return result;
    }
    const positionAttr = geometry.getAttribute('position');
    if (!positionAttr) {
      return result;
    }

    mesh.updateWorldMatrix(true, false);

    const vertexCount = positionAttr.count;
    const step = Math.max(1, Math.floor(vertexCount / 64));
    const tmp = new THREE.Vector3();

    for (let i = 0; i < vertexCount; i += step) {
      tmp.fromBufferAttribute(positionAttr as THREE.BufferAttribute, i);
      tmp.applyMatrix4(mesh.matrixWorld);
      const screen = worldToScreen(tmp.clone());
      if (screen) {
        result.push({ screen, world: tmp.clone() });
      }
    }

    if (result.length === 0) {
      const center = new THREE.Box3().setFromObject(mesh).getCenter(new THREE.Vector3());
      const screen = worldToScreen(center);
      if (screen) {
        result.push({ screen, world: center });
      }
    }

    return result;
  }

  private resolveStrokeId(object: THREE.Object3D): string | null {
    let current: THREE.Object3D | null = object;
    while (current) {
      const value = current.userData?.strokeId;
      if (typeof value === 'string') {
        return value;
      }
      current = current.parent;
    }
    return null;
  }

  private applyTransform(mesh: THREE.Mesh, record: StrokeRecord): void {
    const transform = record.transform;
    if (!transform) {
      return;
    }
    if (transform.position) {
      mesh.position.set(transform.position.x, transform.position.y, transform.position.z);
    }
    if (transform.quaternion) {
      mesh.quaternion.set(
        transform.quaternion.x,
        transform.quaternion.y,
        transform.quaternion.z,
        transform.quaternion.w,
      );
    }
    if (transform.scale) {
      mesh.scale.set(transform.scale.x, transform.scale.y, transform.scale.z);
    }
  }

  private disposeMesh(id: string): void {
    const mesh = this.meshes.get(id);
    if (!mesh) {
      return;
    }
    this.scene.remove(mesh);

    if (mesh.geometry) {
      mesh.geometry.dispose();
    }

    const materials = this.collectMaterials(mesh.material);
    for (const mat of materials) {
      if (!this.isMaterialShared(mat)) {
        mat.dispose();
      }
    }

    this.meshes.delete(id);
  }

  private isMaterialShared(material: THREE.Material): boolean {
    let count = 0;
    for (const mesh of this.meshes.values()) {
      const mats = this.collectMaterials(mesh.material);
      if (mats.includes(material)) {
        count++;
        if (count > 1) {
          return true;
        }
      }
    }
    return false;
  }

  private findRecord(id: string): StrokeRecord | null {
    return this.doc.get(id) ?? null;
  }

  private collectAllIds(): string[] {
    return this.doc.all.map((r) => r.id);
  }
}