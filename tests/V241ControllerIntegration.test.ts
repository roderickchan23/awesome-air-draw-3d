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
import type { FrameAxis } from '../src/spatial/CoordinateFrame';
import { FRAME_GIZMO_SIZE } from '../src/spatial/CoordinateFrame';
import type { SpatialStrokeDocument } from '../src/spatial/SpatialStrokeDocument';

/**
 * V2.4.1 控制器集成测试：执行**真实的 V2Controller.tick()** 与其真实绘图管线
 * （updateAxisGrab → applyFrameRotationDelta → currentAxisMatrix → spatialDrawing.update → 采样/预览）。
 *
 * 仅注入无 WebGL 的叠加层替身与合成手部帧（依赖注入点在 V2Controller 构造函数中），
 * 不替换任何绘图/变换逻辑。
 */

const VW = 800;
const VH = 600;
const VIDEO_W = 640;
const VIDEO_H = 480;
const CAM_DIST = 500;
const WS_DEPTH = 200;

const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.up.set(0, 1, 0);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();
const camPos = camera.getWorldPosition(new THREE.Vector3());

function independentHandPoint(screen: { x: number; y: number }, worldZ: number): THREE.Vector3 {
  const p = new THREE.Vector3((screen.x / VW) * 2 - 1, 1 - (screen.y / VH) * 2, 0.5).unproject(camera);
  const dir = p.sub(camPos).normalize();
  return camPos.clone().addScaledVector(dir, (worldZ - camPos.z) / dir.z);
}

function screenOf(world: THREE.Vector3): { x: number; y: number } {
  const v = world.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}

// ---------------- 最小 DOM 垫片（仅测试进程内） ----------------
class FakeElement {
  id = '';
  className = '';
  textContent = '';
  innerHTML = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  classList = {
    add: () => {}, remove: () => {}, toggle: () => false, contains: () => false
  };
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
    devicePixelRatio: 1,
    addEventListener(): void {},
    removeEventListener(): void {}
  };
});
after(() => {
  (globalThis as Record<string, unknown>).document = savedDocument;
  (globalThis as Record<string, unknown>).window = savedWindow;
});

// ---------------- 合成手部帧 ----------------
const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });

function makeHand(
  role: 'Left' | 'Right',
  pinchMidScreen: { x: number; y: number },
  pinching: boolean,
  palmWidthPx = 100
): DetectedHand {
  const cx = pinchMidScreen.x / VW;
  const cy = pinchMidScreen.y / VH;
  const half = palmWidthPx / (2 * VIDEO_W); // landmarks[5]/[17] 像素间距
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  landmarks[0] = lm(cx, cy + 0.12);
  landmarks[5] = lm(cx - half, cy + 0.06);
  landmarks[9] = lm(cx, cy + 0.04);
  landmarks[17] = lm(cx + half, cy + 0.06);
  const d = pinching ? 0.004 : 0.09; // 捏合距离 / 掌宽 < 0.28 → pinching=true
  landmarks[4] = lm(cx - d / 2, cy);
  landmarks[8] = lm(cx + d / 2, cy);
  return {
    landmarks,
    worldLandmarks: null, // 故意不提供 worldLandmarks：验证深度来自归一化图像 landmark
    handedness: role,
    handednessConfidence: 0.99,
    timestamp: performance.now()
  };
}

class FakeTracker {
  frame: BimanualFrame = { hands: [], stale: false, heldMs: 0, error: false, timestamp: 0 };
  /** V2.4.4：记录最近一次推理使用的视频元素（验证推理源选择）。 */
  lastVideo: HTMLVideoElement | null = null;
  detectBimanual(video: HTMLVideoElement, timestampMs: number): BimanualFrame {
    this.lastVideo = video;
    return { ...this.frame, timestamp: timestampMs };
  }
}

/** 无 WebGL 的叠加层替身：保留真实相机与投影，并记录预览线/光标。 */
class FakeOverlay {
  readonly scene = new THREE.Scene();
  readonly camera = camera;
  /** V2.4.4：模拟 overlay 的可见视频（iOS 修复——推理应优先使用它）。置 null 模拟未提供。 */
  videoElement: HTMLVideoElement | null = { readyState: 4, videoWidth: 640, videoHeight: 480 } as unknown as HTMLVideoElement;
  previewLinePoints: THREE.Vector3[] | null = null;
  cursorPoint: THREE.Vector3 | null = null;
  brushTip: { x: number; y: number } | null = null;
  axisHighlight: { axis: FrameAxis | null; grabbed: boolean } = { axis: null, grabbed: false };
  viewportW(): number { return VW; }
  viewportH(): number { return VH; }
  visibleWidthAtZ0(): number { return 2 * CAM_DIST * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH); }
  worldToScreen(p: THREE.Vector3): { x: number; y: number } | null { return screenOf(p); }
  landmarkToScreen(nx: number, ny: number): { x: number; y: number } { return { x: nx * VW, y: ny * VH }; }
  screenToNdc(px: number, py: number): { x: number; y: number } {
    return { x: (px / VW) * 2 - 1, y: 1 - (py / VH) * 2 };
  }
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
  setAxisHighlight(axis: FrameAxis | null, grabbed = false): void { this.axisHighlight = { axis, grabbed }; }
  setCursor(point: THREE.Vector3 | null): void { this.cursorPoint = point ? point.clone() : null; }
  setBrushTip(point: { x: number; y: number } | null): void { this.brushTip = point ? { ...point } : null; }
  // V2.4.5 五指缩放接口（fake 记录调用，供测试断言）
  zoomCalls: number[] = [];
  zoomByFactor(f: number): void { this.zoomCalls.push(f); }
  get cameraZoomPercent(): number { return 100; }
  setZoomIndicator(active: boolean, percent: number): void { this.zoomIndicator = { active, percent }; }
  zoomIndicator: { active: boolean; percent: number } = { active: false, percent: 100 };
  setCursorState(): void {}
  setPreviewLine(points: readonly THREE.Vector3[] | null): void {
    this.previewLinePoints = points ? points.map((p) => p.clone()) : null;
  }
  dispose(): void {}
}

class FakeController {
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
  notify(): void {}
  stopV1Capture(): void {}
  setExportEnabled(): void {}
}

interface Rig {
  controller: V2Controller;
  tracker: FakeTracker;
  overlay: FakeOverlay;
  tick: (now: number, left: DetectedHand | null, right: DetectedHand | null) => void;
}

function makeRig(): Rig {
  const tracker = new FakeTracker();
  const overlay = new FakeOverlay();
  const host = new FakeController(tracker);
  const controller = new V2Controller(host as unknown as V2Host, {
    overlayFactory: () => overlay as unknown as CameraOverlayWorkspace
  });
  let t = 1000;
  const tick = (now: number, left: DetectedHand | null, right: DetectedHand | null): void => {
    tracker.frame = { hands: [left, right].filter((h): h is DetectedHand => h !== null), stale: false, heldMs: 0, error: false, timestamp: now };
    controller.tick(now);
    t += 16.67;
  };
  return { controller, tracker, overlay, tick };
}

/** 等待 startCapture() 的异步微任务完成，使 captureActive = true。 */
async function makeReadyRig(): Promise<Rig> {
  const rig = makeRig();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  return rig;
}

function expectedDrawingPoint(
  controller: V2Controller,
  tipScreen: { x: number; y: number }
): THREE.Vector3 {
  // V2.4.5 坐标系局部空间：采样点 = M_current⁻¹ · P_hand
  // （M_current 与 V2Controller.currentAxisMatrix 同源：compose(frame.origin, frame.quaternion)）
  const M_current = new THREE.Matrix4().compose(
    controller.spatialController.frame.origin,
    controller.spatialController.frame.quaternion,
    new THREE.Vector3(1, 1, 1)
  );
  const hand = independentHandPoint(tipScreen, 120 - WS_DEPTH / 2); // 未标定 → depth=120mm → z=+20
  return hand.applyMatrix4(M_current.clone().invert());
}

describe('V2.4.1 真实 V2Controller.tick() 集成测试', () => {
  it('TEST 1（Mode A）— 仅右手移动：真实控制器采样跟随指尖', async () => {
    const rig = await makeReadyRig();
    const left = makeHand('Left', { x: 100, y: 500 }, false); // 左手不抓轴
    const rightTip = { x: 420, y: 250 };
    for (let i = 0; i < 20; i++) {
      const tip = { x: rightTip.x + i * 4, y: rightTip.y + i * 1.5 };
      const before = rig.controller.spatialDrawing.strokes.current?.points.length ?? 0;
      rig.tick(1000 + i * 16.67, left, makeHand('Right', tip, true));
      const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
      if (pts.length > before && rig.overlay.brushTip) {
        const expected = expectedDrawingPoint(rig.controller, rig.overlay.brushTip);
        expect(pts[pts.length - 1].distanceTo(expected)).toBeLessThan(1e-6);
      }
    }
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(10);
    expect(rig.overlay.previewLinePoints?.length).toBe(pts.length);
    expect(rig.overlay.cursorPoint === null).toBe(false);
  });

  it('TEST 2（Mode B）— 仅左手抓轴旋转、右手静止：真实控制器产生 3D 轨迹', async () => {
    const rig = await makeReadyRig();
    // 左手抓住 X 轴（投影端点附近）并沿虚拟球向下拖 → 实际旋转坐标系
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    const rightTip = { x: 460, y: 220 };
    // 落笔（左手尚未抓轴）
    for (let i = 0; i < 3; i++) {
      rig.tick(1000 + i * 16.67, makeHand('Left', { x: 100, y: 500 }, false), makeHand('Right', rightTip, true));
    }
    expect(rig.controller.spatialDrawing.strokes.current?.points.length).toBe(1);
    const before = rig.controller.spatialDrawing.strokes.current!.points.length;
    // 左手抓轴并拖动（右手屏幕位置完全不动）
    for (let i = 1; i <= 25; i++) {
      const leftMid = { x: grabMid.x, y: grabMid.y + i * 3 };
      const left = makeHand('Left', leftMid, true);
      const right = makeHand('Right', rightTip, true);
      const before = rig.controller.spatialDrawing.strokes.current?.points.length ?? 0;
      rig.tick(1000 + (3 + i) * 16.67, left, right);
      const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
      if (pts.length > before && rig.overlay.brushTip) {
        const expected = expectedDrawingPoint(rig.controller, rig.overlay.brushTip);
        expect(pts[pts.length - 1].distanceTo(expected)).toBeLessThan(1e-6);
      }
    }
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    const added = pts.length - before;
    expect(added).toBeGreaterThan(3); // 右手静止但坐标系转动 → 产生新采样
    const displacement = pts[pts.length - 1].distanceTo(pts[0]);
    expect(displacement).toBeGreaterThan(3);
    expect(rig.overlay.axisHighlight.axis !== null).toBe(true); // 轴高亮来自真实抓轴状态
  });

  it('TEST 3（Mode C）— 双手同时移动：真实控制器轨迹与独立组合变换一致', async () => {
    const rig = await makeReadyRig();
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    let maxErr = 0;
    for (let i = 0; i < 24; i++) {
      const left = makeHand('Left', i === 0 ? { x: 100, y: 500 } : { x: grabMid.x, y: grabMid.y + i * 2.5 }, i > 0);
      const tip = { x: 400 + i * 2, y: 260 + i * 1.2 };
      const right = makeHand('Right', tip, true);
      const before = rig.controller.spatialDrawing.strokes.current?.points.length ?? 0;
      rig.tick(1000 + i * 16.67, left, right);
      const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
      if (pts.length > before && rig.overlay.brushTip) {
        const expected = expectedDrawingPoint(rig.controller, rig.overlay.brushTip);
        maxErr = Math.max(maxErr, pts[pts.length - 1].distanceTo(expected));
      }
    }
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    // V2.4.5 局部空间：1.2mm 最小点距作用于「笔相对画板」的局部位移。
    // 本轨迹中右手移动方向与坐标系旋转方向一致 → 局部位移部分抵消 → 采样数
    // 比旧世界空间模型（>10）略少是正确行为（笔没在画板上移动就不需要新点）。
    expect(pts.length).toBeGreaterThan(7);
    expect(maxErr).toBeLessThan(1e-6);
  });

  it('TEST 3b — 真实控制器下绕 X / Y / Z 旋转时的绘图采样与独立变换一致', async () => {
    for (const axis of ['x', 'y', 'z'] as const) {
      const rig = await makeReadyRig();
      const tip = { x: 620, y: 210 };
      rig.tick(1000, makeHand('Left', { x: 100, y: 500 }, false), makeHand('Right', tip, true));
      const before = rig.controller.spatialDrawing.strokes.current?.points.length ?? 0;
      for (let i = 1; i <= 10; i++) {
        const q = new THREE.Quaternion().setFromAxisAngle(
          axis === 'x' ? new THREE.Vector3(1, 0, 0) : axis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1),
          THREE.MathUtils.degToRad(i * 9)
        );
        rig.controller.spatialController.frame.setQuaternion(q);
        const prev = rig.controller.spatialDrawing.strokes.current?.points.length ?? 0;
        rig.tick(1000 + (i + 1) * 16.67, makeHand('Left', { x: 100, y: 500 }, false), makeHand('Right', tip, true));
        const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
        if (pts.length > prev && rig.overlay.brushTip) {
          const expected = expectedDrawingPoint(rig.controller, rig.overlay.brushTip);
          expect(pts[pts.length - 1].distanceTo(expected)).toBeLessThan(1e-6);
        }
      }
      const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
      expect(pts.length - before).toBeGreaterThan(3);
      expect(pts[pts.length - 1].distanceTo(pts[0])).toBeGreaterThan(5);
    }
  });

  it('TEST 4 — 左手释放后右手继续绘制，笔画提交后可撤销/重做', async () => {
    const rig = await makeReadyRig();
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    for (let i = 0; i < 12; i++) {
      rig.tick(1000 + i * 16.67, makeHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), makeHand('Right', { x: 420, y: 250 }, true));
    }
    // 左手松开捏合（右手继续画）
    for (let i = 0; i < 12; i++) {
      rig.tick(1000 + (12 + i) * 16.67, makeHand('Left', { x: 100, y: 500 }, false), makeHand('Right', { x: 420 + i * 3, y: 250 }, true));
    }
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(15);
    for (let i = 1; i < pts.length; i++) expect(pts[i].distanceTo(pts[i - 1])).toBeLessThan(40);
    // 右手松开 → 笔画提交进 strokeDoc
    const doc = (rig.controller as unknown as { strokeDoc: SpatialStrokeDocument }).strokeDoc;
    for (let i = 0; i < 10; i++) {
      rig.tick(2000 + i * 16.67, makeHand('Left', { x: 100, y: 500 }, false), makeHand('Right', { x: 460, y: 250 }, false));
    }
    expect(doc.count).toBeGreaterThanOrEqual(1);
    const beforeUndo = doc.all[0].originalPoints.map((p) => p.clone());
    expect(doc.undo()).toBe(true);
    expect(doc.redo()).toBe(true);
    const afterRedo = doc.all[0].originalPoints;
    expect(afterRedo.length).toBe(beforeUndo.length);
    for (let i = 0; i < beforeUndo.length; i++) expect(afterRedo[i].distanceTo(beforeUndo[i])).toBeLessThan(1e-9);
  });

  it('V2.4.4 — 推理视频源：overlay 可见视频优先；未提供时回退 host 视频（iPad 解码修复）', async () => {
    const rig = await makeReadyRig();
    const left = makeHand('Left', { x: 100, y: 500 }, false);
    rig.tick(1000, left, makeHand('Right', { x: 420, y: 250 }, true));
    // overlay 提供可见视频 → 推理用它（iPad Safari 不解码隐藏的 #cameraVideo）
    expect(rig.tracker.lastVideo !== null).toBe(true);
    expect(rig.tracker.lastVideo).toBe(rig.overlay.videoElement);

    // overlay 未提供视频 → 回退到 host 的视频元素（2D 草图路径，该视图可见）
    rig.overlay.videoElement = null;
    rig.tick(1016.67, left, makeHand('Right', { x: 424, y: 250 }, true));
    expect(rig.tracker.lastVideo !== null).toBe(true);
    expect(rig.tracker.lastVideo === rig.overlay.videoElement).toBe(false);
  });
});
