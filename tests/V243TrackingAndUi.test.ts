import { describe, it, before, after } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { V2Controller, type V2Host } from '../src/v2/V2Controller';
import { DEFAULT_SETTINGS } from '../src/utils/Constants';
import { DEFAULT_SPATIAL_SETTINGS } from '../src/ui/SpatialSettingsPanel';
import type { BimanualFrame, DetectedHand } from '../src/camera/BimanualTypes';
import type { BimanualState } from '../src/camera/BimanualGestureManager';
import type { HandTracker } from '../src/camera/HandTracker';
import type { CameraManager } from '../src/camera/CameraManager';
import type { Preview3D } from '../src/modeling/Preview3D';
import type { SkeletonRenderer } from '../src/camera/SkeletonRenderer';
import type { CameraOverlayWorkspace } from '../src/ui/CameraOverlayWorkspace';
import type { FrameAxis } from '../src/spatial/CoordinateFrame';
import { FRAME_GIZMO_SIZE } from '../src/spatial/CoordinateFrame';
import { SpatialStrokeDocument } from '../src/spatial/SpatialStrokeDocument';
import { BimanualGestureManager } from '../src/camera/BimanualGestureManager';
import { GestureDetector } from '../src/camera/GestureDetector';
import { AxisGrabController } from '../src/spatial/AxisGrabController';
import { formatHandTrackingDebug, type HandTrackingDebug } from '../src/camera/HandTrackingDebug';

/**
 * V2.4.3 回归测试：
 *  1) 连续旋转下的手部身份连续性（真实 BimanualGestureManager / HandIdentityManager）；
 *  2) 旋转稳定的捏合尺度（真实 GestureDetector）；
 *  3) 抓取状态机与释放原因（真实 AxisGrabController + 真实 V2Controller.tick() 集成）；
 *  4) 「清空全部笔画」（真实 V2Controller.clearAllStrokes → 文档 / 撤销 / 模型保留）；
 *  5) 诊断格式化器。
 */

// =====================================================================
// 合成手部工具
// =====================================================================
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

const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });

function screenOf(world: THREE.Vector3): { x: number; y: number } {
  const v = world.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}

/** 合成一只手：palmWidthPx 控制 5/17 投影掌宽，pinchGapNorm 控制捏合距离。 */
function makeHand(
  role: 'Left' | 'Right',
  mid: { x: number; y: number },
  pinching: boolean,
  options: {
    palmWidthPx?: number;
    confidence?: number;
    pinchGapNorm?: number;
  } = {}
): DetectedHand {
  const cx = mid.x / VW;
  const cy = mid.y / VH;
  const palmWidthPx = options.palmWidthPx ?? 100;
  const half = palmWidthPx / (2 * VIDEO_W);
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  landmarks[0] = lm(cx, cy + 0.12);
  landmarks[5] = lm(cx - half, cy + 0.06);
  landmarks[9] = lm(cx, cy + 0.04);
  landmarks[17] = lm(cx + half, cy + 0.06);
  const gap = options.pinchGapNorm ?? (pinching ? 0.004 : 0.09);
  landmarks[4] = lm(cx - gap / 2, cy);
  landmarks[8] = lm(cx + gap / 2, cy);
  return {
    landmarks,
    worldLandmarks: null,
    handedness: role,
    handednessConfidence: options.confidence ?? 0.95,
    timestamp: performance.now()
  };
}

function frame(hands: DetectedHand[], timestamp: number): BimanualFrame {
  return { hands, stale: false, heldMs: 0, error: false, timestamp };
}

function bimanual(): BimanualGestureManager {
  return new BimanualGestureManager({
    pinch: { startThreshold: 0.28, releaseThreshold: 0.42, stabilizeFrames: 1, smoothing: 0 },
    graceMs: 350,
    mirrorDisplay: true
  });
}

// =====================================================================
// TEST B — 手部身份连续性（真实 HandIdentityManager，经 BimanualGestureManager）
// =====================================================================
describe('V2.4.3 手部身份连续性（真实身份管理链路）', () => {
  it('TEST B — 置信度骤降 / 标签瞬时翻转不改变既有 LEFT 身份，也不交换左右手', () => {
    const m = bimanual();
    const pos = { x: 380, y: 300 }; // 手掌静止（旋转只改变标签，不改变掌心位置）
    const seq: Array<{ role: 'Left' | 'Right'; conf: number }> = [
      { role: 'Left', conf: 0.95 },
      { role: 'Left', conf: 0.82 },
      { role: 'Right', conf: 0.42 },
      { role: 'Right', conf: 0.48 },
      { role: 'Left', conf: 0.81 }
    ];
    let t = 1000;
    const overrides: Array<string | null> = [];
    for (const s of seq) {
      const state = m.update(frame([makeHand(s.role, pos, false, { confidence: s.conf })], t));
      t += 16.67;
      expect(state.resolved.left === null).toBe(false); // 同一只手始终是左手
      expect(state.resolved.right).toBe(null); // 绝不出现右手
      expect(state.left.detected).toBe(true);
      expect(state.right.detected).toBe(false);
      overrides.push(m.lastIdentityDebug?.overrideReason ?? null);
    }
    expect(overrides[0]).toBe(null); // 正常帧直接采用标签
    expect(overrides[2]).toBe('low-confidence-flip'); // 0.42 → 保持 LEFT
    expect(overrides[3]).toBe('low-confidence-flip'); // 0.48 → 保持 LEFT
    expect(overrides[4]).toBe(null);
  });

  it('TEST B2 — 高置信度标签连续翻转达阈值后接受真实身份变化（不永久锁定）', () => {
    const m = bimanual();
    const pos = { x: 380, y: 300 };
    let t = 1000;
    m.update(frame([makeHand('Left', pos, false)], t)); t += 16.67;
    let accepted = false;
    for (let i = 1; i <= 5; i++) {
      const state = m.update(frame([makeHand('Right', pos, false, { confidence: 0.92 })], t));
      t += 16.67;
      if (i < 4) expect(state.resolved.left === null).toBe(false); // 确认期内保持 LEFT
      if (i >= 4 && state.resolved.right !== null) accepted = true;
    }
    expect(accepted).toBe(true); // 第 4 帧起接受 RIGHT（证据充分）
  });

  it('TEST B3 — 旧手离开、新手在远处出现：立即接受新身份，不被旧角色拖住', () => {
    const m = bimanual();
    let t = 1000;
    m.update(frame([makeHand('Left', { x: 200, y: 400 }, false)], t)); t += 16.67;
    const state = m.update(frame([makeHand('Right', { x: 650, y: 150 }, false, { confidence: 0.9 })], t));
    expect(state.resolved.right === null).toBe(false); // 远处新手立即按 RIGHT 处理
    expect(state.resolved.left).toBe(null);
  });

  it('TEST D — 双手同时可见并短暂交叉：无持久身份互换，左右状态独立', () => {
    const m = bimanual();
    let t = 1000;
    const leftStart = { x: 200, y: 400 };
    const rightStart = { x: 600, y: 300 };
    for (let i = 0; i < 3; i++) {
      const state = m.update(frame([
        makeHand('Left', { x: leftStart.x + i * 20, y: leftStart.y }, false),
        makeHand('Right', { x: rightStart.x - i * 20, y: rightStart.y }, true)
      ], t));
      t += 16.67;
      expect(state.resolved.left === null).toBe(false);
      expect(state.resolved.right === null).toBe(false);
      expect(state.right.pinch.pinching).toBe(true);
    }
    // 交叉帧：两手位置互换后靠轨迹 + 置信度维持身份
    const crossed = m.update(frame([
      makeHand('Left', { x: 560, y: 300 }, false, { confidence: 0.9 }),
      makeHand('Right', { x: 240, y: 400 }, true, { confidence: 0.9 })
    ], t));
    t += 16.67;
    expect(crossed.resolved.left === null).toBe(false);
    expect(crossed.resolved.right === null).toBe(false);
    expect(crossed.right.pinch.pinching).toBe(true);
  });
});

// =====================================================================
// TEST C — 旋转稳定的捏合尺度（真实 GestureDetector）
// =====================================================================
describe('V2.4.3 捏合识别在手掌旋转时的连续性（真实 GestureDetector）', () => {
  it('TEST C — 掌宽骤减（侧立 / 手背朝镜头）不误释放活动捏合；真实远离仍会释放', () => {
    const detector = new GestureDetector({
      startThreshold: 0.28, releaseThreshold: 0.42, stabilizeFrames: 1, smoothing: 0
    });
    const pinchGap = 0.02; // 捏合距离恒定（保持捏合手势）
    // 正对镜头：掌宽 0.20 → 比例 0.1 → 捏合
    detector.update(makeGestureHand(pinchGap, 0.20));
    expect(detector.update(makeGestureHand(pinchGap, 0.20)).pinching).toBe(true);
    // 手掌转向侧立：投影掌宽骤减到 0.04（-80%）。
    // 旧实现（按当前掌宽归一化）：比例 = 0.02/0.04 = 0.5 ≥ 0.42，连续 2 帧即误释放；
    // 新实现（慢收缩尺度）：比例保持 < 0.42，0 误释放。
    for (let i = 0; i < 30; i++) {
      const st = detector.update(makeGestureHand(pinchGap, 0.04));
      expect(st.pinching).toBe(true); // 慢收缩尺度保持捏合不被误释放
    }
    // 手真的远离：尺度在约 0.3~0.5s 内跟随真实掌宽，随后捏合张开 → 正常释放
    // （12 帧保持：尺度尚未完全收缩，比例仍 < 0.42，捏合仍应保持）
    for (let i = 0; i < 12; i++) {
      expect(detector.update(makeGestureHand(pinchGap, 0.04)).pinching).toBe(true);
    }
    const released = detector.update(makeGestureHand(0.09, 0.04)); // 真实比例 2.25 → 释放
    expect(released.pinching).toBe(false);
    expect(released.justReleased).toBe(true);
    // 调试字段暴露原始比例与使用尺度
    expect(released.rawNormalizedDistance).toBeGreaterThan(1);
  });

  function makeGestureHand(pinchGap: number, palmWidth: number): NormalizedLandmark[] {
    const l = Array.from({ length: 21 }, (_, i) => lm(0.5 + (i % 5) * 0.002, 0.5 + Math.floor(i / 5) * 0.002));
    const half = palmWidth / 2;
    l[0] = lm(0.5, 0.58);
    l[5] = lm(0.5 - half, 0.5);
    l[9] = lm(0.5, 0.45);
    l[17] = lm(0.5 + half, 0.5);
    l[4] = lm(0.5 - pinchGap / 2, 0.48);
    l[8] = lm(0.5 + pinchGap / 2, 0.48);
    return l;
  }
});

// =====================================================================
// TEST D — 抓取状态机与释放原因（真实 AxisGrabController）
// =====================================================================
describe('V2.4.3 抓取状态机：采集与持续拖拽分离、释放原因可观测', () => {
  const origin = { x: 400, y: 300 };
  const endX = { x: 400 + 240, y: 300 };
  const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
  const endpoints: Record<FrameAxis, { x: number; y: number } | null> = {
    x: endX, y: { x: 400, y: 120 }, z: null
  };

  it('TEST E — 新抓取需要命中测试；已抓取后指尖移出原轴区域不释放（手掌转动场景）', () => {
    const grab = new AxisGrabController();
    let t = 10;
    const step = (pinch: boolean, mid: { x: number; y: number } | null, available = true, lostMs = 0) => {
      const res = grab.update({
        pinch, thumb: mid ? { x: mid.x - 4, y: mid.y } : null, index: mid ? { x: mid.x + 4, y: mid.y } : null,
        origin, endpoints, trackingAvailable: available, trackingLostForMs: lostMs, timeSec: (t += 16.67) / 1000
      });
      return res;
    };
    // 未捏合 → IDLE
    expect(step(false, grabMid).justGrabbed).toBe(false);
    // 捏合命中 X 轴 → 抓取
    expect(step(true, grabMid).justGrabbed).toBe(true);
    expect(grab.dragState).toBe('DRAGGING');
    // 手掌转动：捏合点移动到远离 X 轴的位置（不再满足初始命中）→ 仍保持 DRAGGING
    const far = { x: 700, y: 520 };
    const r = step(true, far);
    expect(grab.dragState).toBe('DRAGGING');
    expect(r.justReleased).toBe(false);
    // 真实松开捏合 → 释放，原因可观测
    const rel = step(false, far);
    expect(rel.justReleased).toBe(true);
    expect(grab.releaseReason).toBe('pinch-released');
    expect(grab.dragState).toBe('IDLE');
  });

  it('TEST C2（抓轴）— 捏合中关键点消失 → 冻结不释放；恢复即重定位；跟踪超时 → tracking-lost-timeout', () => {
    const grab = new AxisGrabController();
    let t = 10;
    grab.update({
      pinch: true, thumb: { x: grabMid.x - 4, y: grabMid.y }, index: { x: grabMid.x + 4, y: grabMid.y },
      origin, endpoints, timeSec: (t += 16.67) / 1000
    });
    expect(grab.dragState).toBe('DRAGGING');
    // 关键点消失（捏合仍为 true，landmark 为 null）→ 宽限期内冻结而非释放
    const frozen = grab.update({
      pinch: true, thumb: null, index: null, origin, endpoints, timeSec: (t += 16.67) / 1000
    });
    expect(frozen.justReleased).toBe(false);
    expect(grab.dragState).toBe('FROZEN');
    // 同一只手恢复 → 重定位基准，回到 DRAGGING
    const resumed = grab.update({
      pinch: true, thumb: { x: grabMid.x - 4, y: grabMid.y }, index: { x: grabMid.x + 4, y: grabMid.y },
      origin, endpoints, timeSec: (t += 16.67) / 1000
    });
    expect(resumed.justReleased).toBe(false);
    expect(grab.dragState).toBe('DRAGGING');

    // 跟踪中断超时路径
    const timeout = grab.update({
      pinch: true, thumb: null, index: null, origin, endpoints,
      trackingAvailable: false, trackingLostForMs: 400, timeSec: (t += 16.67) / 1000
    });
    expect(timeout.justReleased).toBe(true);
    expect(grab.releaseReason).toBe('tracking-lost-timeout');
  });
});

// =====================================================================
// 真实 V2Controller.tick() 集成：连续旋转 + 跟踪中断 + 清空全部笔画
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
    }
  };
}

const originScreen = screenOf(new THREE.Vector3(0, 0, 0));
const endXScreen = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
const grabMid = { x: (originScreen.x + endXScreen.x) / 2, y: originScreen.y };
const idleLeft = () => makeHand('Left', { x: 100, y: 500 }, false);

describe('V2.4.3 真实 V2Controller.tick()：连续旋转抓轴 + 跟踪中断恢复', () => {
  it('TEST A — 左手连续旋转（标签稳定）：抓取持续、坐标系持续旋转、右手独立绘制', async () => {
    const rig = await makeReadyRig();
    let t = 1000;
    // 右手先画一条笔画（左手静止）
    for (let i = 0; i < 8; i++) {
      rig.tick(t, idleLeft(), makeHand('Right', { x: 420 + i * 4, y: 250 }, true));
      t += 16.67;
    }
    for (let i = 0; i < 10; i++) { rig.tick(t, idleLeft(), makeHand('Right', { x: 460, y: 250 }, false)); t += 16.67; }
    const doc = (rig.controller as unknown as { strokeDoc: SpatialStrokeDocument }).strokeDoc;
    expect(doc.count).toBe(1);
    const strokePointsBefore = doc.all[0].originalPoints.length;

    // 左手抓 X 轴并连续旋转（右手同时继续画新笔画）
    let grabbedFrames = 0;
    for (let i = 1; i <= 30; i++) {
      // 手掌姿态连续变化：指尖围绕抓取点转动（投影位置连续变化）
      const angle = (i * 12 * Math.PI) / 180;
      const leftMid = { x: grabMid.x + Math.cos(angle) * 30, y: grabMid.y + Math.sin(angle) * 30 };
      const left = makeHand('Left', leftMid, true, { confidence: i % 5 === 0 ? 0.62 : 0.9 });
      const right = makeHand('Right', { x: 480 + (i % 6) * 3, y: 260 }, i <= 12);
      rig.tick(t, left, right);
      t += 16.67;
      const axisGrab = (rig.controller as unknown as { axisGrab: AxisGrabController }).axisGrab;
      if (axisGrab.dragState === 'DRAGGING') grabbedFrames++;
    }
    const axisGrab = (rig.controller as unknown as { axisGrab: AxisGrabController }).axisGrab;
    expect(grabbedFrames).toBeGreaterThan(20); // 连续旋转期间抓取从未被释放
    expect(axisGrab.dragState).toBe('DRAGGING');
    expect(Math.abs(rig.controller.spatialController.frame.quaternion.w - 1)).toBeGreaterThan(0.05); // 坐标系确实在转
    expect(doc.count).toBeGreaterThanOrEqual(2); // 右手独立完成了新笔画
    expect(doc.all[0].originalPoints.length).toBe(strokePointsBefore); // 旧笔画未被破坏
  });

  it('TEST C3 — 短暂跟踪中断（< 350ms）：轴冻结 → 恢复重定位基准 → 无跳变；超时则安全释放', async () => {
    const rig = await makeReadyRig();
    let t = 1000;
    const axisGrab = (rig.controller as unknown as { axisGrab: AxisGrabController }).axisGrab;
    // 抓住并旋转一段
    for (let i = 1; i <= 8; i++) {
      rig.tick(t, makeHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(axisGrab.dragState).toBe('DRAGGING');
    const qBeforeFreeze = rig.controller.spatialController.frame.quaternion.clone();

    // 短暂中断 3 帧（≈50ms < 350ms）：左手消失
    for (let i = 0; i < 3; i++) {
      rig.tick(t, null, makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(axisGrab.dragState).toBe('FROZEN'); // 轴被冻结保留
    expect(rig.controller.spatialController.frame.quaternion.angleTo(qBeforeFreeze)).toBeLessThan(1e-6); // 无幻影旋转

    // 同一只手恢复（位置略有变化）→ 重定位基准，恢复帧不旋转
    rig.tick(t, makeHand('Left', { x: grabMid.x + 5, y: grabMid.y + 30 }, true), makeHand('Right', { x: 460, y: 250 }, false));
    t += 16.67;
    expect(axisGrab.dragState).toBe('DRAGGING');
    expect(rig.controller.spatialController.frame.quaternion.angleTo(qBeforeFreeze)).toBeLessThan(1e-6); // 恢复帧无跳变
    // 恢复后继续拖动 → 继续旋转
    for (let i = 1; i <= 6; i++) {
      rig.tick(t, makeHand('Left', { x: grabMid.x + 5, y: grabMid.y + 30 + i * 3 }, true), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(rig.controller.spatialController.frame.quaternion.angleTo(qBeforeFreeze)).toBeGreaterThan(0.05);

    // 长中断（> 350ms）→ 安全释放，无幻影旋转
    for (let i = 0; i < 25; i++) {
      rig.tick(t, null, makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    expect(axisGrab.dragState).toBe('IDLE');
    expect(axisGrab.releaseReason).toBe('tracking-lost-timeout');
    const qAfterRelease = rig.controller.spatialController.frame.quaternion.clone();
    rig.tick(t, makeHand('Left', { x: 100, y: 500 }, false, { confidence: 0.9 }), makeHand('Right', { x: 460, y: 250 }, false));
    expect(rig.controller.spatialController.frame.quaternion.angleTo(qAfterRelease)).toBeLessThan(1e-6);
  });

  it('TEST B4（集成）— 抓取中左手标签翻转且置信度低：身份保持 LEFT，抓取不中断', async () => {
    const rig = await makeReadyRig();
    let t = 1000;
    for (let i = 1; i <= 6; i++) {
      rig.tick(t, makeHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), makeHand('Right', { x: 460, y: 250 }, false));
      t += 16.67;
    }
    const axisGrab = (rig.controller as unknown as { axisGrab: AxisGrabController }).axisGrab;
    expect(axisGrab.dragState).toBe('DRAGGING');
    // 手掌转动 → MediaPipe 标签翻成 RIGHT 且置信度低；手掌位置基本不动
    for (let i = 0; i < 6; i++) {
      rig.tick(t, makeHand('Right', { x: grabMid.x, y: grabMid.y + 18 }, true, { confidence: 0.4 }), makeHand('Right', { x: 470, y: 250 }, true));
      t += 16.67;
      expect(axisGrab.dragState).toBe('DRAGGING'); // 身份保持 LEFT → 抓取持续
    }
    const bimanualState = (rig.controller as unknown as { lastBimanualState: BimanualState }).lastBimanualState;
    expect(bimanualState.resolved.continuityOverride).toBe(true);
    expect(bimanualState.left === null).toBe(false);
    // 双手同帧时身份由「轨迹 + 标签」联合判定；单手时为低置信度保护。两者都保持了 LEFT。
    expect(['low-confidence-flip', 'trajectory-swap']).toContain(bimanualState.resolved.identityDebug?.overrideReason ?? '');
  });
});

// =====================================================================
// 清空全部笔画（真实 V2Controller.clearAllStrokes）
// =====================================================================
describe('V2.4.3 清空全部笔画（真实控制器）', () => {
  async function makeRigWithStrokes() {
    const rig = await makeReadyRig();
    let t = 1000;
    for (let i = 0; i < 8; i++) {
      rig.tick(t, idleLeft(), makeHand('Right', { x: 420 + i * 4, y: 250 }, true));
      t += 16.67;
    }
    for (let i = 0; i < 10; i++) { rig.tick(t, idleLeft(), makeHand('Right', { x: 460, y: 250 }, false)); t += 16.67; }
    for (let i = 0; i < 8; i++) {
      rig.tick(t, idleLeft(), makeHand('Right', { x: 500 + i * 3, y: 320 }, true));
      t += 16.67;
    }
    for (let i = 0; i < 10; i++) { rig.tick(t, idleLeft(), makeHand('Right', { x: 540, y: 320 }, false)); t += 16.67; }
    const doc = (rig.controller as unknown as { strokeDoc: SpatialStrokeDocument }).strokeDoc;
    expect(doc.count).toBe(2);
    // 注入一条 2D 轮廓（与 finishPlaneContour 相同的数据结构）
    const ctrl = rig.controller as unknown as {
      orientedContours: Array<{ id: string; points: Array<{ x: number; y: number }> }>;
      strokeModels: Map<string, string>;
    };
    ctrl.orientedContours = [{ id: 'c1', points: [{ x: 10, y: 10 }, { x: 40, y: 10 }, { x: 40, y: 40 }, { x: 10, y: 40 }] }];
    return { rig, doc, ctrl };
  }

  it('清空全部笔画：文档 / 2D 轮廓 / 活动笔画 / 预览清空；模型保留；撤销恢复；重做再次清空', async () => {
    const { rig, doc, ctrl } = await makeRigWithStrokes();
    const modelCountBefore = (rig.controller as unknown as { modelManager: { all: unknown[] } }).modelManager.all.length;
    expect(modelCountBefore).toBeGreaterThan(0);
    const mappingBefore = new Map(ctrl.strokeModels);
    expect(mappingBefore.size).toBeGreaterThan(0);

    // 开始一条未完成笔画（右手捏合中；stabilizeFrames=2 → 给 3 帧确保开始）
    for (let i = 0; i < 3; i++) {
      rig.tick(5000 + i * 16.67, idleLeft(), makeHand('Right', { x: 460, y: 250 }, true));
    }
    const drawingBefore = (rig.controller as unknown as { spatialDrawing: { strokes: { current: { points: unknown[] } | null } } }).spatialDrawing.strokes.current;
    expect(drawingBefore === null).toBe(false);

    (rig.controller as unknown as { onToolbarAction: (a: { type: string }) => void }).onToolbarAction({ type: 'clearAll' });
    expect(doc.count).toBe(0);
    expect(ctrl.orientedContours.length).toBe(0);
    expect((rig.controller as unknown as { spatialDrawing: { strokes: { current: unknown } } }).spatialDrawing.strokes.current).toBe(null);
    expect(ctrl.strokeModels.size).toBe(0); // 映射断开
    const modelCountAfterClear = (rig.controller as unknown as { modelManager: { all: unknown[] } }).modelManager.all.length;
    expect(modelCountAfterClear).toBe(modelCountBefore); // 已生成模型保留
    expect(rig.controller.spatialDrawing.strokes.all.length).toBe(0); // 管理器缓存也清空
    expect(doc.canUndo).toBe(true);

    // 撤销 → 恢复笔画 + 2D 轮廓 + 映射（相机 / 追踪不受影响）
    expect(doc.undo()).toBe(true);
    expect(doc.count).toBe(2);
    expect(ctrl.orientedContours.length).toBe(1);
    expect(ctrl.strokeModels.size).toBe(mappingBefore.size);
    const modelCountAfterUndo = (rig.controller as unknown as { modelManager: { all: unknown[] } }).modelManager.all.length;
    expect(modelCountAfterUndo).toBeGreaterThan(0);

    // 重做 → 再次清空
    expect(doc.redo()).toBe(true);
    expect(doc.count).toBe(0);
    expect(ctrl.orientedContours.length).toBe(0);
    expect(modelCountAfterUndo).toBe((rig.controller as unknown as { modelManager: { all: unknown[] } }).modelManager.all.length);
    // 相机与追踪仍在运行（captureActive 未变，坐标系未被复位）
    expect((rig.controller as unknown as { captureActive: boolean }).captureActive).toBe(true);
    expect(Math.abs(rig.controller.spatialController.frame.quaternion.w - 1)).toBeLessThan(1e-9);
  });

  it('空文档点击清空：无操作并提示；多次撤销 / 重做后仍保持一致', async () => {
    const rig = await makeReadyRig();
    (rig.controller as unknown as { onToolbarAction: (a: { type: string }) => void }).onToolbarAction({ type: 'clearAll' });
    expect(rig.host.notifications.some((m) => m.includes('没有可清空的笔画'))).toBe(true);
    const doc = (rig.controller as unknown as { strokeDoc: SpatialStrokeDocument }).strokeDoc;
    expect(doc.count).toBe(0);
    expect(doc.canUndo).toBe(false);
  });

  it('STL 导出在清空笔画后仍包含保留的模型', async () => {
    const { rig } = await makeRigWithStrokes();
    const controller = rig.controller as unknown as {
      modelManager: { all: Array<{ id: string }>; getExportMeshes: (ids?: unknown, sel?: unknown) => unknown[] };
      strokeModels: Map<string, string>;
    };
    (controller as unknown as { onToolbarAction: (a: { type: string }) => void }).onToolbarAction({ type: 'clearAll' });
    const meshes = controller.modelManager.getExportMeshes(undefined, undefined);
    expect(meshes.length).toBeGreaterThan(0); // 保留的模型仍可导出
  });
});

// =====================================================================
// 诊断格式化器
// =====================================================================
describe('V2.4.3 诊断输出格式化器', () => {
  it('HandTrackingDebug 快照包含四阶段关键信息', () => {
    const snapshot: HandTrackingDebug = {
      timestamp: 1234.5,
      detectedHandCount: 1,
      rawHands: [{ handedness: 'Right', handednessScore: 0.42, wrist: { x: 0.5, y: 0.6 } }],
      leftHand: { detected: false, assigned: true, tracked: false, pinchActive: true, trackingLossDurationMs: 120, pinchNormalizedDistance: 0.31, pinchHandScale: 0.18 },
      rightHand: { detected: false, assigned: false, tracked: false, pinchActive: false, trackingLossDurationMs: -1 },
      identity: { reportedRole: 'Right', reportedConfidence: 0.42, assignedRole: 'Left', overrideReason: 'low-confidence-flip' },
      axisDrag: { state: 'FROZEN', grabbedAxis: 'x', lastReleaseReason: null },
      inferenceVideo: { readyState: 4, videoWidth: 640, videoHeight: 480 }
    };
    const text = formatHandTrackingDebug(snapshot);
    expect(text).toContain('Raw detection: 1');
    expect(text).toContain('raw: Right conf=0.42');
    expect(text).toContain('Left: identity=ASSIGNED tracking=LOST pinch=ACTIVE lostMs=120');
    expect(text).toContain('Identity: reported=RIGHT conf=0.42 assigned=LEFT override=low-confidence-flip');
    expect(text).toContain('Axis drag: FROZEN axis=X');
    // V2.4.4：推理视频解码状态（iPad 上 display:none 视频不解码 → 给出提示）
    expect(text).toContain('Inference video: readyState=4 size=640×480');
    const notDecodable = formatHandTrackingDebug({ ...snapshot, inferenceVideo: { readyState: 1, videoWidth: 0, videoHeight: 0 } });
    expect(notDecodable).toContain('Inference video: readyState=1 size=0×0  ← 未解码（iOS 隐藏视频 / 未播放）');
  });

  it('V2.4.4 — 蒙版默认降到 30%（55% 太厚导致用户看不见自己）', () => {
    expect(DEFAULT_SPATIAL_SETTINGS.backgroundMaskOpacity).toBe(30);
  });
});

// =====================================================================
// SpatialStrokeDocument 快照 / 还原语义
// =====================================================================
describe('V2.4.3 SpatialStrokeDocument.removeAllRaw / restoreAll', () => {
  function rec(id: string): Parameters<SpatialStrokeDocument['add']>[0] {
    return {
      id, name: id,
      originalPoints: [new THREE.Vector3(id.length, 0, 0), new THREE.Vector3(id.length + 5, 1, 0)],
      radius: 1, color: '#4a90d9', smoothingLevel: 0, closed: false,
      transform: { position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, 1, 1) },
      visible: true, locked: false, groupId: null, creationTimestamp: 0
    };
  }

  it('removeAllRaw 清空且不新增撤销命令；restoreAll 完整还原（含顺序）', () => {
    const doc = new SpatialStrokeDocument();
    doc.add(rec('S01'));
    doc.add(rec('S02'));
    const undoDepthBefore = (doc as unknown as { undoStack: unknown[] }).undoStack.length;
    const snapshot = doc.removeAllRaw();
    expect(doc.count).toBe(0);
    // 不新增撤销命令（栈深度不变；此前 add 命令仍在栈中）
    expect((doc as unknown as { undoStack: unknown[] }).undoStack.length).toBe(undoDepthBefore);
    expect(snapshot.map((r) => r.id)).toEqual(['S01', 'S02']);
    doc.restoreAll(snapshot);
    expect(doc.all.map((r) => r.id)).toEqual(['S01', 'S02']);
    expect(doc.get('S01')!.originalPoints[0].x).toBe(3);
    // 还原的是深拷贝：修改快照不影响文档
    snapshot[0].originalPoints[0].set(99, 0, 0);
    expect(doc.get('S01')!.originalPoints[0].x).toBe(3);
  });
});
