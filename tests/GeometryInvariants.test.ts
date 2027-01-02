/**
 * V2.8 几何不变量回归（Part 8）：使用**真实 THREE.js 对象与真实 CameraOverlayWorkspace 方法**
 * （不是截图，也不是替身数值）验证：
 *  - 相机缩放（zoomByFactor）只改变 camera.position.z，不改变工作区边界盒尺寸 / 坐标系 gizmo 缩放 / 朝向；
 *  - 轴旋转（setCoordinateFrame）让 gizmo 与边界盒作为刚体一起转动（局部尺寸与世界边长度不变）；
 *  - 场景中已存在笔画 Mesh 的世界变换不受相机缩放影响（右手绘制坐标不变）。
 */
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { expect } from './assertHelpers';
import { CameraOverlayWorkspace } from '../src/ui/CameraOverlayWorkspace';

const W = 800;
const H = 600;
const BASE_DIST = 500;

interface OverlayHarness {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  baseCameraDistance: number;
  workspaceBox: THREE.Box3Helper | null;
  frameGizmo: THREE.Group | null;
  zoomBadge: unknown;
  zoomBadgeActive: boolean;
  axisHighlight: { axis: string | null; grabbed: boolean };
  container: { clientWidth: number; clientHeight: number; appendChild: () => void };
  visibleWidthAtZ0(): number;
  referenceVisibleWidthAtZ0(): number;
  zoomByFactor(f: number): void;
  setWorkspaceBounds(size: THREE.Vector3 | null): void;
  setCoordinateFrame(q: THREE.Quaternion | null): void;
  workspaceBoxDimensions(): [number, number, number] | null;
  coordinateFrameDebug(): { gizmoScale: [number, number, number]; boxQuaternion: [number, number, number, number] | null };
  get cameraDistance(): number;
  get cameraZoomPercent(): number;
}

/** 用真实 THREE.Scene / PerspectiveCamera / Box3Helper 搭出 overlay 的真实方法宿主（跳过 WebGLRenderer 构造）。 */
function makeOverlayHarness(): OverlayHarness {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, W / H, 1, 4000);
  camera.position.set(0, 0, BASE_DIST);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const h = Object.create(CameraOverlayWorkspace.prototype) as unknown as OverlayHarness;
  h.scene = scene;
  h.camera = camera;
  h.baseCameraDistance = BASE_DIST;
  h.workspaceBox = null;
  h.frameGizmo = null;
  h.zoomBadge = null;
  h.zoomBadgeActive = false;
  h.axisHighlight = { axis: null, grabbed: false };
  h.container = { clientWidth: W, clientHeight: H, appendChild: () => {} };
  return h;
}

/** 盒子的 8 顶点与 12 条边长度（世界空间）：纯旋转下长度不变；非均匀缩放会破坏。 */
function boxWorldEdges(box: THREE.Box3, quaternion: THREE.Quaternion): { edgeLengths: number[]; vertices: THREE.Vector3[] } {
  const { min, max } = box;
  const corners: THREE.Vector3[] = [];
  for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
    corners.push(new THREE.Vector3(x, y, z).applyQuaternion(quaternion));
  }
  const edgePairs: Array<[number, number]> = [
    [0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]
  ];
  return { edgeLengths: edgePairs.map(([a, b]) => corners[a].distanceTo(corners[b])), vertices: corners };
}

describe('V2.8 几何不变量：相机缩放与坐标系几何严格分离（真实 THREE 对象）', () => {
  it('1. 缩放全程：工作区边界盒尺寸 / gizmo 缩放 / 朝向不变；相机 z 按 factor 变化并夹紧', () => {
    const h = makeOverlayHarness();
    const refW = h.referenceVisibleWidthAtZ0();
    h.setWorkspaceBounds(new THREE.Vector3(refW, 200, 200));
    const identity = new THREE.Quaternion();
    h.setCoordinateFrame(identity);
    expect(h.workspaceBox !== null).toBe(true);
    expect(h.frameGizmo !== null).toBe(true);

    const dims0 = h.workspaceBoxDimensions()!;
    expect(dims0[0]).toBeCloseTo(refW, 6);
    expect(dims0[1]).toBeCloseTo(200, 6);
    expect(dims0[2]).toBeCloseTo(200, 6);
    const dbg0 = h.coordinateFrameDebug();
    expect(dbg0.gizmoScale).toEqual([1, 1, 1]);
    const edges0 = boxWorldEdges(h.workspaceBox!.box, h.workspaceBox!.quaternion);

    // reference 宽度与相机距离无关；visible 宽度随相机 z 变化
    const visBefore = h.visibleWidthAtZ0();
    expect(Math.abs(visBefore - refW)).toBeLessThan(1e-6);

    // 1 次放大 20%（factor 0.8）
    h.zoomByFactor(0.8);
    expect(h.camera.position.z).toBeCloseTo(BASE_DIST * 0.8, 6);
    expect(Math.abs(h.visibleWidthAtZ0() - visBefore) > 1).toBe(true);
    expect(Math.abs(h.referenceVisibleWidthAtZ0() - refW)).toBeLessThan(1e-9);
    // 尺寸 / 朝向 / gizmo 缩放逐项不变
    const dims1 = h.workspaceBoxDimensions()!;
    for (let i = 0; i < 3; i++) expect(Math.abs(dims1[i] - dims0[i])).toBeLessThan(1e-9);
    const dbg1 = h.coordinateFrameDebug();
    expect(dbg1.gizmoScale).toEqual([1, 1, 1]);
    expect(dbg1.boxQuaternion).toEqual(dbg0.boxQuaternion);
    const edges1 = boxWorldEdges(h.workspaceBox!.box, h.workspaceBox!.quaternion);
    for (let i = 0; i < edges0.edgeLengths.length; i++) {
      expect(Math.abs(edges1.edgeLengths[i] - edges0.edgeLengths[i])).toBeLessThan(1e-9);
    }

    // 连续放大到下限：z 夹紧在 base × 0.35，几何仍不变
    for (let k = 0; k < 12; k++) h.zoomByFactor(0.8);
    expect(h.camera.position.z).toBeCloseTo(BASE_DIST * 0.35, 6);
    const dimsClamped = h.workspaceBoxDimensions()!;
    for (let i = 0; i < 3; i++) expect(Math.abs(dimsClamped[i] - dims0[i])).toBeLessThan(1e-9);

    // 连续缩小到上限：z 夹紧在 base × 2.2，几何仍不变
    for (let k = 0; k < 20; k++) h.zoomByFactor(1.25);
    expect(h.camera.position.z).toBeCloseTo(BASE_DIST * 2.2, 6);
    const dimsMax = h.workspaceBoxDimensions()!;
    for (let i = 0; i < 3; i++) expect(Math.abs(dimsMax[i] - dims0[i])).toBeLessThan(1e-9);
    expect(h.coordinateFrameDebug().gizmoScale).toEqual([1, 1, 1]);
  });

  it('2. 轴旋转：gizmo 与边界盒刚性同转（同一 quaternion，局部尺寸 / 世界边长度不变）', () => {
    const h = makeOverlayHarness();
    const refW = h.referenceVisibleWidthAtZ0();
    h.setWorkspaceBounds(new THREE.Vector3(refW, 200, 200));
    const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 5);
    h.setCoordinateFrame(q1);

    const dims = h.workspaceBoxDimensions()!;
    const edgesLocal = boxWorldEdges(h.workspaceBox!.box, new THREE.Quaternion());
    const edgesWorld = boxWorldEdges(h.workspaceBox!.box, h.workspaceBox!.quaternion);
    // 纯旋转：世界边长度 = 局部边长度
    for (let i = 0; i < edgesLocal.edgeLengths.length; i++) {
      expect(Math.abs(edgesWorld.edgeLengths[i] - edgesLocal.edgeLengths[i])).toBeLessThan(1e-9);
    }
    // gizmo 与盒子的朝向严格一致（刚性关系）
    const gizmoQ = h.frameGizmo!.quaternion;
    const boxQ = h.workspaceBox!.quaternion;
    expect(Math.abs(Math.abs(gizmoQ.dot(q1)) - 1)).toBeLessThan(1e-9);
    expect(Math.abs(Math.abs(boxQ.dot(q1)) - 1)).toBeLessThan(1e-9);
    expect(h.coordinateFrameDebug().gizmoScale).toEqual([1, 1, 1]);
    expect(Math.abs(dims[0] - refW)).toBeLessThan(1e-6);

    // 旋转后缩放：朝向不被缩放改动，尺寸不变
    h.zoomByFactor(0.8);
    h.zoomByFactor(0.8);
    expect(Math.abs(Math.abs(h.workspaceBox!.quaternion.dot(q1)) - 1)).toBeLessThan(1e-9);
    expect(Math.abs(Math.abs(h.frameGizmo!.quaternion.dot(q1)) - 1)).toBeLessThan(1e-9);
    const dimsAfter = h.workspaceBoxDimensions()!;
    for (let i = 0; i < 3; i++) expect(Math.abs(dimsAfter[i] - dims[i])).toBeLessThan(1e-9);
  });

  it('3. 场景中已存在的笔画对象：相机缩放不改变其世界矩阵（右手绘制坐标不受缩放影响）', () => {
    const h = makeOverlayHarness();
    const stroke = new THREE.Mesh(
      new THREE.CylinderGeometry(1, 1, 20, 8),
      new THREE.MeshBasicMaterial()
    );
    stroke.position.set(10, 20, 30);
    stroke.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.6);
    h.scene.add(stroke);
    h.scene.updateMatrixWorld(true);
    const m0 = stroke.matrixWorld.clone();

    h.zoomByFactor(0.8);
    h.zoomByFactor(0.8);
    h.zoomByFactor(1.25);
    h.scene.updateMatrixWorld(true);
    for (let i = 0; i < 16; i++) {
      expect(Math.abs(stroke.matrixWorld.elements[i] - m0.elements[i])).toBeLessThan(1e-12);
    }
    // 相机确实移动了
    expect(Math.abs(h.camera.position.z - BASE_DIST) > 1).toBe(true);
  });
});
