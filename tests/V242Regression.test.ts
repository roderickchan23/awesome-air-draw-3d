import { describe, it, before, after } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { V2Controller, type V2Host } from '../src/v2/V2Controller';
import { DEFAULT_SETTINGS } from '../src/utils/Constants';
import type { BimanualFrame, DetectedHand } from '../src/camera/BimanualTypes';
import type { HandTracker } from '../src/camera/HandTracker';
import type { CameraManager } from '../src/camera/CameraManager';
import type { Preview3D } from '../src/modeling/Preview3D';
import type { SkeletonRenderer } from '../src/camera/SkeletonRenderer';
import type { CameraOverlayWorkspace } from '../src/ui/CameraOverlayWorkspace';
import { FRAME_GIZMO_SIZE } from '../src/spatial/CoordinateFrame';
import type { SpatialStrokeDocument, StrokeRecord } from '../src/spatial/SpatialStrokeDocument';
import { SpatialDepthEstimator } from '../src/spatial/SpatialDepthEstimator';
import { SpatialDrawingManager } from '../src/spatial/SpatialDrawingManager';
import { DEFAULT_SPATIAL_WORKSPACE } from '../src/spatial/SpatialCoordinateMapper';
import { CoordinateFrame } from '../src/spatial/CoordinateFrame';
import { NO_HAND_STATE } from '../src/camera/GestureDetector';
import type { HandRuntimeState } from '../src/camera/HandStateManager';

/**
 * V2.4.2 回归测试：
 *  1) 深度标定指数 p≠1（A: p=2, B: p=0.5, C: p=1）与非法输入；
 *  2) 右手跟踪丢失后不复用陈旧掌宽（真实 V2Controller.tick() 集成）；
 *  3) 抓轴拖动期间坐标系归中同步，松手/下一帧不二次旋转。
 */

const VW = 800;
const VH = 600;
const VIDEO_W = 640;
const VIDEO_H = 480;
const CAM_DIST = 500;

const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.up.set(0, 1, 0);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();
const camPos = camera.getWorldPosition(new THREE.Vector3());

function baked(rec: StrokeRecord): THREE.Vector3[] {
  const m = new THREE.Matrix4().compose(rec.transform.position, rec.transform.quaternion, rec.transform.scale);
  return rec.originalPoints.map((p) => p.clone().applyMatrix4(m));
}

function screenOf(world: THREE.Vector3): { x: number; y: number } {
  const v = world.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}
function unproject(screen: { x: number; y: number }, worldZ: number): THREE.Vector3 {
  const p = new THREE.Vector3((screen.x / VW) * 2 - 1, 1 - (screen.y / VH) * 2, 0.5).unproject(camera);
  const dir = p.sub(camPos).normalize();
  return camPos.clone().addScaledVector(dir, (worldZ - camPos.z) / dir.z);
}

/** 让 One-Euro 深度滤波收敛到稳态，直接测试 estimate() 实际管线。 */
function steadyDepth(
  est: SpatialDepthEstimator,
  widthPx: number,
  t0: number,
  options: { nearBoundaryMm?: number; farBoundaryMm?: number; maxJumpMmPerFrame?: number; depthSensitivity?: number } = {}
): number {
  let d = 0;
  const opt = { nearBoundaryMm: 1, farBoundaryMm: 1000, maxJumpMmPerFrame: 200, ...options };
  for (let i = 0; i < 60; i++) {
    d = est.estimate(widthPx, 1, t0 + i * 16.67, opt).depthMm;
  }
  return d;
}

// =====================================================================
// ISSUE 1 & 2 — 深度指数与 p≠1 回归
// =====================================================================
describe('V2.4.2 深度标定指数 p≠1 回归', () => {
  it('Case A — p=2：近距 30mm / 200px，参考 120mm / 100px，150px → 53.3333mm', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 30);
    expect(Math.abs(est.fittedExponent - 2)).toBeLessThan(1e-9);
    expect(Math.abs(steadyDepth(est, 100, 1000) - 120)).toBeLessThan(0.05); // 参考点复现
    expect(Math.abs(steadyDepth(est, 200, 5000) - 30)).toBeLessThan(0.05);  // 近点复现
    const d150 = steadyDepth(est, 150, 9000);
    expect(Math.abs(d150 - 120 * Math.pow(100 / 150, 2))).toBeLessThan(0.05);
    expect(Math.abs(d150 - 53.333333)).toBeLessThan(0.05);
  });

  it('Case B — p=0.5：近距 120·√0.5 mm / 200px，150px → 97.9796mm', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 120 * Math.sqrt(0.5));
    expect(Math.abs(est.fittedExponent - 0.5)).toBeLessThan(1e-9);
    expect(Math.abs(steadyDepth(est, 100, 1000) - 120)).toBeLessThan(0.05);
    expect(Math.abs(steadyDepth(est, 200, 5000) - 120 * Math.sqrt(0.5))).toBeLessThan(0.05);
    const d150 = steadyDepth(est, 150, 9000);
    expect(Math.abs(d150 - 120 * Math.sqrt(100 / 150))).toBeLessThan(0.05);
    expect(Math.abs(d150 - 97.97959)).toBeLessThan(0.05);
  });

  it('Case C — p=1：原始线性标定，150px → 80mm', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 60);
    expect(Math.abs(est.fittedExponent - 1)).toBeLessThan(1e-9);
    expect(Math.abs(steadyDepth(est, 150, 1000) - 80)).toBeLessThan(0.05);
  });

  it('estimate() 第二道夹紧不截断合法 p × depthSensitivity', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(100, 120);
    est.calibrateNear(100.1, 10); // p 被夹到上限 10
    expect(est.fittedExponent).toBe(10);
    const expected = 120 * Math.pow(100 / 101, 30); // depthSensitivity=3 → 指数 30
    const actual = steadyDepth(est, 101, 1000, { depthSensitivity: 3 });
    expect(Math.abs(actual - expected)).toBeLessThan(0.05);
  });

  it('非法掌宽 / 非法标定 / 缺失标定不产生 NaN 或 Infinity，也不伪造标定成功', () => {
    const est = new SpatialDepthEstimator();
    for (const bad of [0, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const out = est.estimate(bad, 1, 1000);
      expect(Number.isFinite(out.depthMm)).toBe(true);
      expect(out.clamped).toBe(true);
      est.calibrateReference(bad, 120);
      est.calibrateNear(bad, 60);
    }
    expect(est.state.calibrated).toBe(false);
    expect(est.state.referenceWidth).toBe(0);

    // 相同标定宽度：拒绝拟合（退化为中性幂 1），但不伪造 calibrated=true
    est.calibrateReference(100, 120);
    est.calibrateNear(100, 60);
    expect(est.state.calibrated).toBe(false);
    expect(est.fittedExponent).toBe(1);

    // 错误单位（把 1.2cm 当成 1.2mm 传入）：深度被夹紧且不传播非有限值
    est.resetCalibration();
    est.calibrateReference(100, 1.2);
    expect(est.state.referenceDepthMm).toBe(120); // 越界深度被拒绝，不悄悄夹紧
    est.calibrateNear(200, 0.6);
    expect(est.state.calibrated).toBe(false);
    const d = est.estimate(150, 1, 1000);
    expect(Number.isFinite(d.depthMm)).toBe(true);

    // 极端指数（极小 / 极大）均有限
    est.resetCalibration();
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 119.999);
    expect(est.fittedExponent).toBeGreaterThanOrEqual(0.1);
    expect(Number.isFinite(steadyDepth(est, 150, 1000))).toBe(true);
    est.calibrateNear(200, 10);
    expect(est.fittedExponent).toBeLessThanOrEqual(10);
    expect(Number.isFinite(steadyDepth(est, 150, 1000))).toBe(true);
  });

  it('SpatialDrawingManager 丢失右手后重置深度滤波，不复用陈旧深度', () => {
    const lm = (x: number, y: number): NormalizedLandmark => ({ x, y, z: 0, visibility: 0.99 });
    const makeRight = (widthPx: number): HandRuntimeState => {
      const half = widthPx / (2 * VIDEO_W);
      const l = Array.from({ length: 21 }, (_, i) => lm(0.5 + (i % 5) * 0.002, 0.5 + Math.floor(i / 5) * 0.002));
      l[0] = lm(0.5, 0.58); l[5] = lm(0.5 - half, 0.5); l[9] = lm(0.5, 0.45); l[17] = lm(0.5 + half, 0.5);
      l[4] = lm(0.498, 0.48); l[8] = lm(0.502, 0.48);
      return {
        role: 'Right', tracking: 'detected', detected: true, trackingLost: false, heldMs: 0,
        pinch: { ...NO_HAND_STATE, pinching: true, handDetected: true },
        tip: { x: 0.5, y: 0.5 }, worldLandmarks: null, landmarks: l,
        handednessConfidence: 0.95, timestamp: 0
      };
    };
    const makeMgr = (): SpatialDrawingManager => {
      const m = new SpatialDrawingManager();
      m.configure({ ...DEFAULT_SPATIAL_WORKSPACE }, { maxJumpMmPerFrame: 25 });
      m.depthEstimator.calibrateReference(100, 120);
      m.depthEstimator.calibrateNear(200, 60);
      return m;
    };
    const tip = { x: 450, y: 260 };
    const opts = {
      screenTip: tip,
      unprojectAtDepth: (s: { x: number; y: number }, z: number) => unproject(s, z),
      videoWidth: VIDEO_W,
      videoHeight: VIDEO_H
    };
    const interrupted = makeMgr();
    const baseline = makeMgr(); // 从未见过 100px 的干净会话
    let t = 1000;
    for (let i = 0; i < 15; i++) {
      const st = interrupted.update(makeRight(100), new CoordinateFrame(), t, opts);
      expect(st.depthMm !== null).toBe(true);
      t += 16.67;
    }
    // 右手消失两帧 → 深度滤波/上一帧深度被清空
    interrupted.update(null, new CoordinateFrame(), t, opts); t += 16.67;
    interrupted.update(null, new CoordinateFrame(), t, opts); t += 16.67;
    // 返回后以 200px 观测：与“从头就是 200px”的干净管理器完全一致
    let dInterrupted = 0;
    let dFresh = 0;
    for (let i = 0; i < 10; i++) {
      dInterrupted = interrupted.update(makeRight(200), new CoordinateFrame(), t, opts).depthMm ?? 0;
      dFresh = baseline.update(makeRight(200), new CoordinateFrame(), t, opts).depthMm ?? 0;
      t += 16.67;
    }
    expect(Math.abs(dInterrupted - dFresh)).toBeLessThan(1e-9);
  });
});

// =====================================================================
// 真实 V2Controller.tick() 集成夹具（ISSUE 3 & 4）
// =====================================================================
class FakeElement {
  id = '';
  className = '';
  textContent = '';
  innerHTML = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  classList = { add: () => {}, remove: () => {}, toggle: () => false, contains: () => false };
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelector(): FakeElement { return new FakeElement(); }
  querySelectorAll(): FakeElement[] { return []; }
  appendChild(el: FakeElement): FakeElement { return el; }
  remove(): void {}
  setAttribute(): void {}
  getAttribute(): string | null { return null; }
  getBoundingClientRect() {
    return { x: 0, y: 0, width: VW, height: VH, left: 0, top: 0, right: VW, bottom: VH };
  }
  click(): void {}
  contains(): boolean { return false; }
}
const elements = new Map<string, FakeElement>();
function fakeDoc(): unknown {
  return {
    getElementById(id: string): FakeElement {
      let el = elements.get(id);
      if (!el) { el = new FakeElement(); el.id = id; elements.set(id, el); }
      return el;
    },
    querySelector(): FakeElement { return new FakeElement(); },
    querySelectorAll(): FakeElement[] { return []; },
    createElement(): FakeElement { return new FakeElement(); },
    addEventListener(): void {},
    body: new FakeElement(),
    documentElement: new FakeElement()
  };
}
let savedDocument: unknown;
let savedWindow: unknown;
before(() => {
  savedDocument = (globalThis as Record<string, unknown>).document;
  savedWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).document = fakeDoc();
  (globalThis as Record<string, unknown>).window = {
    devicePixelRatio: 1, addEventListener(): void {}, removeEventListener(): void {}
  };
});
after(() => {
  (globalThis as Record<string, unknown>).document = savedDocument;
  (globalThis as Record<string, unknown>).window = savedWindow;
});

const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });
function makeHand(
  role: 'Left' | 'Right',
  pinchMidScreen: { x: number; y: number },
  pinching: boolean,
  palmWidthPx = 100
): DetectedHand {
  const cx = pinchMidScreen.x / VW;
  const cy = pinchMidScreen.y / VH;
  const half = palmWidthPx / (2 * VIDEO_W);
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  landmarks[0] = lm(cx, cy + 0.12);
  landmarks[5] = lm(cx - half, cy + 0.06);
  landmarks[9] = lm(cx, cy + 0.04);
  landmarks[17] = lm(cx + half, cy + 0.06);
  const d = pinching ? 0.004 : 0.09;
  landmarks[4] = lm(cx - d / 2, cy);
  landmarks[8] = lm(cx + d / 2, cy);
  return { landmarks, worldLandmarks: null, handedness: role, handednessConfidence: 0.99, timestamp: performance.now() };
}

class FakeTracker {
  frame: BimanualFrame = { hands: [], stale: false, heldMs: 0, error: false, timestamp: 0 };
  detectBimanual(_video: HTMLVideoElement, timestampMs: number): BimanualFrame {
    return { ...this.frame, timestamp: timestampMs };
  }
}
class FakeOverlay {
  readonly scene = new THREE.Scene();
  readonly camera = camera;
  viewportW(): number { return VW; }
  viewportH(): number { return VH; }
  visibleWidthAtZ0(): number { return 2 * CAM_DIST * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH); }
  worldToScreen(p: THREE.Vector3): { x: number; y: number } | null { return screenOf(p); }
  landmarkToScreen(nx: number, ny: number): { x: number; y: number } { return { x: nx * VW, y: ny * VH }; }
  screenToNdc(px: number, py: number): { x: number; y: number } { return { x: (px / VW) * 2 - 1, y: 1 - (py / VH) * 2 }; }
  rayFromScreen(px: number, py: number): THREE.Raycaster {
    const rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2((px / VW) * 2 - 1, 1 - (py / VH) * 2), camera);
    return rc;
  }
  unprojectScreenAtZ(px: number, py: number, z: number): THREE.Vector3 | null {
    const ray = this.rayFromScreen(px, py).ray;
    const t = (z - ray.origin.z) / ray.direction.z;
    return t > 1e-3 ? ray.origin.clone().addScaledVector(ray.direction, t) : null;
  }
  updateMapping(): void {}
  setMirrored(): void {}
  setVideoSource(): void {}
  setCoordinateFrame(): void {}
  setHandStates(): void {}
  setWorkspaceBounds(): void {}
  setPlaneHelper(): void {}
  setAxisHighlight(): void {}
  setCursor(): void {}
  setBrushTip(): void {}
  zoomCalls: number[] = [];
  zoomByFactor(f: number): void { this.zoomCalls.push(f); }
  get cameraZoomPercent(): number { return 100; }
  setZoomIndicator(active: boolean, percent: number): void { this.zoomIndicator = { active, percent }; }
  zoomIndicator: { active: boolean; percent: number } = { active: false, percent: 100 };
  setCursorState(): void {}
  setPreviewLine(): void {}
  dispose(): void {}
}
class FakeController {
  readonly notifications: string[] = [];
  constructor(readonly tracker: FakeTracker) {}
  getVideo(): HTMLVideoElement {
    return { videoWidth: VIDEO_W, videoHeight: VIDEO_H, srcObject: null } as unknown as HTMLVideoElement;
  }
  getCameraManager(): CameraManager {
    return { isRunning: true, aspectRatio: VIDEO_W / VIDEO_H, start: async () => {} } as unknown as CameraManager;
  }
  getTracker(): HandTracker { return this.tracker as unknown as HandTracker; }
  async ensureTracker(): Promise<HandTracker> { return this.tracker as unknown as HandTracker; }
  getSettings() { return { ...DEFAULT_SETTINGS }; }
  getPreview3D(): Preview3D | null { return null; }
  ensurePreview3D(): Preview3D | null { return null; }
  getSkeletonOverlay(): SkeletonRenderer | null { return null; }
  notify(msg: string): void { this.notifications.push(msg); }
  stopV1Capture(): void {}
  setExportEnabled(): void {}
}
interface Rig {
  controller: V2Controller;
  host: FakeController;
  tracker: FakeTracker;
  overlay: FakeOverlay;
  tick: (now: number, left: DetectedHand | null, right: DetectedHand | null) => void;
  action: (name: string) => void;
  palmWidth: () => number;
  frameDrag: () => THREE.Quaternion;
}
async function makeReadyRig(): Promise<Rig> {
  const tracker = new FakeTracker();
  const overlay = new FakeOverlay();
  const host = new FakeController(tracker);
  const controller = new V2Controller(host as unknown as V2Host, {
    overlayFactory: () => overlay as unknown as CameraOverlayWorkspace
  });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  return {
    controller, host, tracker, overlay,
    tick(now, left, right) {
      tracker.frame = {
        hands: [left, right].filter((h): h is DetectedHand => h !== null),
        stale: false, heldMs: 0, error: false, timestamp: now
      };
      controller.tick(now);
    },
    action(name) {
      (controller as unknown as { onSpatialSettingsAction: (a: string) => void }).onSpatialSettingsAction(name);
    },
    palmWidth() {
      return (controller as unknown as { lastPalmWidth: number }).lastPalmWidth;
    },
    frameDrag() {
      return (controller as unknown as { frameDragDelta: THREE.Quaternion }).frameDragDelta.clone();
    }
  };
}

// =====================================================================
// ISSUE 3 — 跟踪丢失不复用陈旧掌宽（真实控制器）
// =====================================================================
describe('V2.4.2 跟踪丢失掌宽清理（真实 V2Controller.tick()）', () => {
  it('完成标定后：100px → 105px → 右手消失两帧 → 160px 返回；陈旧值不被复用且标定保留', async () => {
    const rig = await makeReadyRig();
    const left = makeHand('Left', { x: 100, y: 500 }, false);
    const right = (w: number) => makeHand('Right', { x: 430, y: 250 }, false, w);
    let t = 1000;

    // 先完成一次有效标定（p=1）
    rig.tick(t, left, right(100)); t += 16.67;
    rig.action('calibrateReference');
    expect(rig.palmWidth()).toBe(100);
    rig.tick(t, left, right(200)); t += 16.67;
    rig.action('calibrateNear');
    expect(rig.controller.spatialDrawing.depthEstimator.state.calibrated).toBe(true);
    const preserved = rig.controller.spatialDrawing.depthEstimator.state;

    // Frame 1: 100px, Frame 2: 105px
    rig.tick(t, left, right(100)); t += 16.67;
    expect(rig.palmWidth()).toBe(100);
    rig.tick(t, left, right(105)); t += 16.67;
    expect(rig.palmWidth()).toBe(105);

    // Frame 3 & 4: 右手消失
    rig.tick(t, left, null); t += 16.67;
    expect(rig.palmWidth()).toBe(0); // 跟踪丢失处理在第 3 帧触发
    rig.action('calibrateReference');
    expect(rig.host.notifications.some((m) => m.includes('未检测到手掌'))).toBe(true);
    expect(rig.controller.spatialDrawing.depthEstimator.state.referenceWidth).toBe(preserved.referenceWidth);
    rig.tick(t, left, null); t += 16.67;
    expect(rig.palmWidth()).toBe(0); // 第 4 帧不复用 105px

    // Frame 5: 右手返回，新宽度 160px
    rig.tick(t, left, right(160)); t += 16.67;
    expect(rig.palmWidth()).toBe(160);
    expect(rig.controller.spatialDrawing.depthEstimator.state.calibrated).toBe(true);
    expect(rig.controller.spatialDrawing.depthEstimator.state.referenceWidth).toBe(preserved.referenceWidth);
  });

  it('左手丢失而右手持续跟踪：不清空右手掌宽与已完成标定', async () => {
    const rig = await makeReadyRig();
    let t = 1000;
    const right = makeHand('Right', { x: 430, y: 250 }, false, 120);
    for (let i = 0; i < 3; i++) { rig.tick(t, makeHand('Left', { x: 100, y: 500 }, false, 100), right); t += 16.67; }
    rig.action('calibrateReference');
    expect(rig.palmWidth()).toBe(120);
    for (let i = 0; i < 3; i++) { rig.tick(t, null, right); t += 16.67; }
    expect(rig.palmWidth()).toBe(120);
    expect(rig.controller.spatialDrawing.depthEstimator.state.referenceWidth).toBe(120);
  });
});

// =====================================================================
// ISSUE 4 — 归中与抓轴拖动同步（真实控制器）
// =====================================================================
describe('V2.4.2 拖动中坐标系归中同步（真实 V2Controller.tick()）', () => {
  const origin = screenOf(new THREE.Vector3(0, 0, 0));
  const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
  const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
  const idleLeft = () => makeHand('Left', { x: 100, y: 500 }, false);

  it('旋转 30° → 保持捏合执行归中 → 继续持有 → 松手 → 新拖动：无二次旋转与跳变', async () => {
    const rig = await makeReadyRig();
    const doc = (rig.controller as unknown as { strokeDoc: SpatialStrokeDocument }).strokeDoc;
    let t = 1000;

    // 先完成一条右手笔画，用于检查归中/松手只变换一次
    for (let i = 0; i < 6; i++) {
      rig.tick(t, idleLeft(), makeHand('Right', { x: 420 + i * 4, y: 250 }, true));
      t += 16.67;
    }
    for (let i = 0; i < 10; i++) {
      rig.tick(t, idleLeft(), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(doc.count).toBe(1);
    const beforeRecenter = baked(doc.get(doc.all[0].id)!);

    // 抓 X 轴旋转约 30°
    for (let i = 1; i <= 10; i++) {
      rig.tick(t, makeHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    const rotatedQ = rig.controller.spatialController.frame.quaternion.clone();
    expect(Math.abs(rotatedQ.w)).toBeLessThan(0.999); // 确实发生了旋转
    expect(Math.abs(rig.frameDrag().w)).toBeLessThan(0.999);

    // 保持捏合，执行归中
    const heldLeft = makeHand('Left', { x: grabMid.x, y: grabMid.y + 30 }, true);
    rig.action('recenter');
    expect(Math.abs(rig.controller.spatialController.frame.quaternion.w - 1)).toBeLessThan(1e-9);
    expect(Math.abs(rig.frameDrag().w - 1)).toBeLessThan(1e-9); // 待提交拖动旋转已同步清空
    const afterRecenter = baked(doc.get(doc.all[0].id)!);
    const inv = rotatedQ.clone().invert();
    for (let i = 0; i < beforeRecenter.length; i++) {
      expect(afterRecenter[i].distanceTo(beforeRecenter[i].clone().applyQuaternion(inv))).toBeLessThan(1e-9);
    }

    // 保持捏合且不移动手：不应发生旋转
    for (let i = 0; i < 5; i++) {
      rig.tick(t, heldLeft, makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(Math.abs(rig.controller.spatialController.frame.quaternion.w - 1)).toBeLessThan(1e-6);
    expect(Math.abs(rig.frameDrag().w - 1)).toBeLessThan(1e-6);

    // 松手：保持左手在同一位置张开手指（不瞬移），不得二次旋转已完成笔画
    const openLeftAtHold = makeHand('Left', { x: grabMid.x, y: grabMid.y + 30 }, false);
    for (let i = 0; i < 5; i++) {
      rig.tick(t, openLeftAtHold, makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(Math.abs(rig.frameDrag().w - 1)).toBeLessThan(1e-9);
    const afterRelease = baked(doc.get(doc.all[0].id)!);
    for (let i = 0; i < afterRecenter.length; i++) {
      expect(afterRelease[i].distanceTo(afterRecenter[i])).toBeLessThan(1e-9);
    }

    // 新一次拖动：首帧建立基准，无跳变；随后平滑旋转
    rig.tick(t, makeHand('Left', { x: grabMid.x, y: grabMid.y }, true), makeHand('Right', { x: 460, y: 250 }, false));
    t += 16.67;
    expect(Math.abs(rig.controller.spatialController.frame.quaternion.w - 1)).toBeLessThan(1e-6);
    let prevQ = rig.controller.spatialController.frame.quaternion.clone();
    for (let i = 1; i <= 5; i++) {
      rig.tick(t, makeHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
      const q = rig.controller.spatialController.frame.quaternion;
      expect(Number.isFinite(q.w + q.x + q.y + q.z)).toBe(true);
      expect(2 * Math.acos(Math.min(1, Math.abs(prevQ.dot(q))))).toBeLessThan(THREE.MathUtils.degToRad(36));
      prevQ = q.clone();
    }
    // 新拖动已开始平滑旋转（几帧内尚小，但非零且无跳变）
    expect(Math.abs(rig.controller.spatialController.frame.quaternion.w - 1)).toBeGreaterThan(1e-4);
  });

  it('归中后立即松手（无中间保持帧）：无额外旋转', async () => {
    const rig = await makeReadyRig();
    const doc = (rig.controller as unknown as { strokeDoc: SpatialStrokeDocument }).strokeDoc;
    let t = 1000;
    for (let i = 0; i < 6; i++) {
      rig.tick(t, idleLeft(), makeHand('Right', { x: 420 + i * 4, y: 250 }, true));
      t += 16.67;
    }
    for (let i = 0; i < 10; i++) {
      rig.tick(t, idleLeft(), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(doc.count).toBe(1);
    // 抓轴旋转
    for (let i = 1; i <= 20; i++) {
      rig.tick(t, makeHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(Math.abs(rig.frameDrag().w - 1)).toBeGreaterThan(1e-3);
    rig.action('recenter');
    const afterRecenter = baked(doc.get(doc.all[0].id)!);
    // 立即松手（保持左手位置张开手指）
    const openLeftAtHold = makeHand('Left', { x: grabMid.x, y: grabMid.y + 60 }, false);
    for (let i = 0; i < 5; i++) {
      rig.tick(t, openLeftAtHold, makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(Math.abs(rig.controller.spatialController.frame.quaternion.w - 1)).toBeLessThan(1e-6);
    const afterRelease = baked(doc.get(doc.all[0].id)!);
    for (let i = 0; i < afterRecenter.length; i++) {
      expect(afterRelease[i].distanceTo(afterRecenter[i])).toBeLessThan(1e-9);
    }
  });
});
