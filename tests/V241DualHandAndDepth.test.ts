import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { NO_HAND_STATE } from '../src/camera/GestureDetector';
import type { HandRuntimeState } from '../src/camera/HandStateManager';
import { CoordinateFrame } from '../src/spatial/CoordinateFrame';
import { SpatialDrawingManager } from '../src/spatial/SpatialDrawingManager';
import { DEFAULT_SPATIAL_WORKSPACE } from '../src/spatial/SpatialCoordinateMapper';
import { SpatialDepthEstimator } from '../src/spatial/SpatialDepthEstimator';
import { measurePalmWidthPixels } from '../src/spatial/PalmOrientation';
import { SpatialStrokeDocument, type StrokeRecord } from '../src/spatial/SpatialStrokeDocument';

/**
 * V2.4.1 回归测试（V2.4.5 局部空间语义更新）：活动笔画刚体坐标变换 + 归一化图像掌宽深度估算。
 *
 * 核心模型（V2.4.5 坐标系局部空间记录）：
 *   P_local(t) = M_current(t)⁻¹ · P_hand(t)   （采样点存入坐标系局部空间）
 *   P_world(t) = M_current(t) · P_local(t)    （渲染 / 提交时变换回世界）
 * → 当前笔尖恒等于手指位置（M·M⁻¹·P = P，「画笔末端应在我右手位置」）；
 *   已画部分随坐标系转动；提交后的笔画是旋转产生的真实 3D 弧线。
 */

const VW = 800;
const VH = 600;
const VIDEO_W = 640;
const VIDEO_H = 480;
const CAM_DIST = 500;
const WS = DEFAULT_SPATIAL_WORKSPACE;

const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.up.set(0, 1, 0);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

const camPos = camera.getWorldPosition(new THREE.Vector3());

/** 独立参考：相机射线 ∩ 全局 z = worldZ 平面（基础世界点 P_hand）。 */
function independentHandPoint(screen: { x: number; y: number }, worldZ: number): THREE.Vector3 {
  const p = new THREE.Vector3((screen.x / VW) * 2 - 1, 1 - (screen.y / VH) * 2, 0.5).unproject(camera);
  const dir = p.sub(camPos).normalize();
  const t = (worldZ - camPos.z) / dir.z;
  return camPos.clone().addScaledVector(dir, t);
}

/** 与 CameraOverlayWorkspace.unprojectScreenAtZ 等价的被测回调。 */
function unprojectAtZ(screen: { x: number; y: number }, worldZ: number): THREE.Vector3 | null {
  const ndc = new THREE.Vector2((screen.x / VW) * 2 - 1, 1 - (screen.y / VH) * 2);
  const rc = new THREE.Raycaster();
  rc.setFromCamera(ndc, camera);
  const t = (worldZ - rc.ray.origin.z) / rc.ray.direction.z;
  if (!(t > 1e-3)) return null;
  return rc.ray.origin.clone().addScaledVector(rc.ray.direction, t);
}

const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });

/**
 * 合成右手：landmarks[5]/[17] 间距决定投影掌宽（像素），
 * landmarks[4]/[8] 间距决定捏合状态；worldLandmarks 故意设为 null 或米制常量，
 * 以检验深度估算确实使用归一化图像 landmark。
 */
function rightHand(
  palmWidthPx: number,
  pinching: boolean,
  justStarted = false,
  worldLandmarks: NormalizedLandmark[] | null = null
): HandRuntimeState {
  const cx = 0.5;
  const cy = 0.5;
  const half = palmWidthPx / (2 * VIDEO_W);
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  landmarks[0] = lm(cx, cy + 0.08);
  landmarks[5] = lm(cx - half, cy);
  landmarks[9] = lm(cx, cy - 0.05);
  landmarks[17] = lm(cx + half, cy);
  const d = pinching ? 0.004 : 0.09;
  landmarks[4] = lm(cx - d / 2, cy - 0.02);
  landmarks[8] = lm(cx + d / 2, cy - 0.02);
  return {
    role: 'Right',
    tracking: 'detected',
    detected: true,
    trackingLost: false,
    heldMs: 0,
    pinch: { ...NO_HAND_STATE, pinching, justStarted, handDetected: true },
    tip: { x: cx, y: cy },
    worldLandmarks,
    landmarks,
    handednessConfidence: 0.95,
    timestamp: 0
  };
}

function pathLength(points: readonly THREE.Vector3[]): number {
  let s = 0;
  for (let i = 1; i < points.length; i++) s += points[i].distanceTo(points[i - 1]);
  return s;
}
function maxStep(points: readonly THREE.Vector3[]): number {
  let m = 0;
  for (let i = 1; i < points.length; i++) m = Math.max(m, points[i].distanceTo(points[i - 1]));
  return m;
}
function finite(points: readonly THREE.Vector3[]): boolean {
  return points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
}
function matrixOf(axis: 'x' | 'y' | 'z', deg: number, translation = new THREE.Vector3()): THREE.Matrix4 {
  const q = new THREE.Quaternion().setFromAxisAngle(
    axis === 'x' ? new THREE.Vector3(1, 0, 0) : axis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1),
    THREE.MathUtils.degToRad(deg)
  );
  return new THREE.Matrix4().compose(translation, q, new THREE.Vector3(1, 1, 1));
}

// =====================================================================
// 深度估算（图像 landmark 掌宽 / 视频像素尺寸）
// =====================================================================
describe('V2.4.1 深度估算：归一化图像 landmark + 原始视频尺寸', () => {
  it('measurePalmWidthPixels 使用 landmarks[5]/[17] 与视频像素尺寸', () => {
    const hand = rightHand(100, true);
    const w = measurePalmWidthPixels(hand.landmarks!, VIDEO_W, VIDEO_H);
    expect(w !== null).toBe(true);
    if (w !== null) expect(Math.abs(w - 100)).toBeLessThan(1e-6);
    // 错误视频尺寸 / 缺失 landmark / NaN 一律返回 null
    expect(measurePalmWidthPixels(hand.landmarks!, 0, VIDEO_H)).toBe(null);
    expect(measurePalmWidthPixels(hand.landmarks!, VIDEO_W, -1)).toBe(null);
    expect(measurePalmWidthPixels([], VIDEO_W, VIDEO_H)).toBe(null);
    const bad = hand.landmarks!.map((p) => ({ ...p }));
    bad[5] = { x: Number.NaN, y: 0, z: 0, visibility: 1 };
    expect(measurePalmWidthPixels(bad, VIDEO_W, VIDEO_H)).toBe(null);
  });

  it('参考距离 120mm、半距 60mm（掌宽 200px）、双倍距离 240mm（掌宽 50px）', () => {
    const est = new SpatialDepthEstimator();
    // 以 100px 为参考宽度、120mm 为参考深度；近点 200px @ 60mm → p = 1
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 60);
    expect(Math.abs(est.fittedExponent - 1)).toBeLessThan(1e-9);
    const sample = (widthPx: number, t: number): number => {
      let d = 0;
      for (let i = 0; i < 30; i++) d = est.estimate(widthPx, 1, t + i * 16.67, { nearBoundaryMm: 1, farBoundaryMm: 1000 }).depthMm;
      return d;
    };
    // 参考点、半距（2 倍掌宽）、双倍距离（0.5 倍掌宽）
    expect(Math.abs(sample(100, 1000) - 120)).toBeLessThan(0.5);
    expect(Math.abs(sample(200, 3000) - 60)).toBeLessThan(0.5);
    expect(Math.abs(sample(50, 5000) - 240)).toBeLessThan(1.0);
  });

  it('同一距离不同手掌朝向（facingFactor 不再参与）深度一致', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 60);
    const a = est.estimate(100, 1.0, 1000, { nearBoundaryMm: 1, farBoundaryMm: 1000 }).depthMm;
    const b = est.estimate(100, 0.6, 2000, { nearBoundaryMm: 1, farBoundaryMm: 1000 }).depthMm;
    expect(Math.abs(a - b)).toBeLessThan(1e-9);
  });

  it('运行时缺失 worldLandmarks 仍可估算；worldLandmarks 变化不影响深度', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 60);
    const noWorld = rightHand(100, true, false, null);
    const withWorld = rightHand(100, true, false, rightHand(300, true).landmarks); // 米制常量，投影宽度不同
    const w1 = measurePalmWidthPixels(noWorld.landmarks, VIDEO_W, VIDEO_H)!;
    const w2 = measurePalmWidthPixels(withWorld.landmarks, VIDEO_W, VIDEO_H)!;
    expect(Math.abs(w1 - 100)).toBeLessThan(1e-6);
    expect(Math.abs(w2 - 100)).toBeLessThan(1e-6);
    const d1 = est.estimate(w1, 1, 1000).depthMm;
    const d2 = est.estimate(w2, 1, 2000).depthMm;
    expect(Math.abs(d1 - d2)).toBeLessThan(3);
  });

  it('非法图像 landmark、零宽、NaN、Infinity 被拒绝且不产生 NaN/Infinity', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(100, 120);
    est.calibrateNear(200, 60);
    expect(measurePalmWidthPixels(null, VIDEO_W, VIDEO_H)).toBe(null);
    expect(measurePalmWidthPixels([], VIDEO_W, VIDEO_H)).toBe(null);
    for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const out = est.estimate(bad, 1, 1000);
      expect(Number.isFinite(out.depthMm)).toBe(true);
      expect(out.clamped).toBe(true);
    }
  });

  it('非法标定输入被拒绝；标定宽度几乎相同则退化为中性幂 1', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(0, 120);
    est.calibrateReference(100, Number.NaN);
    expect(est.state.referenceWidth).toBe(0);
    expect(est.state.calibrated).toBe(false);

    est.calibrateReference(100, 120);
    est.calibrateNear(100 + 1e-5, 60); // 几乎相同的宽度
    expect(est.fittedExponent).toBe(1);
    const d = est.estimate(100, 1, 1000, { nearBoundaryMm: 1, farBoundaryMm: 1000 }).depthMm;
    expect(Number.isFinite(d)).toBe(true);
  });
});

// =====================================================================
// 活动笔画刚体坐标变换（几何层）
// =====================================================================
interface DrawSession {
  mgr: SpatialDrawingManager;
  t: number;
  step: (
    screenTip: { x: number; y: number },
    pinching: boolean,
    axisMatrix?: THREE.Matrix4,
    justStarted?: boolean
  ) => {
    hand: THREE.Vector3;
    drawn: THREE.Vector3;
    tipScreen: { x: number; y: number } | null;
    finished: ReturnType<SpatialDrawingManager['update']>['strokeFinished'];
  };
}

function makeDrawSession(): DrawSession {
  const mgr = new SpatialDrawingManager();
  mgr.configure({ ...WS });
  const s: DrawSession = {
    mgr,
    t: 1000,
    step(screenTip, pinching, axisMatrix = new THREE.Matrix4(), justStarted = false) {
      s.t += 16.67;
      let hand = new THREE.Vector3();
      const status = mgr.update(rightHand(100, pinching, justStarted), new CoordinateFrame(), s.t, {
        screenTip,
        unprojectAtDepth: (p, z) => {
          const r = unprojectAtZ(p, z);
          if (r) hand = r.clone();
          return r;
        },
        axisMatrix,
        videoWidth: VIDEO_W,
        videoHeight: VIDEO_H,
        maxJumpMm: 120
      });
      return { hand, drawn: status.tipWorld ?? hand, tipScreen: status.tipScreen, finished: status.strokeFinished };
    }
  };
  return s;
}

describe('V2.4.1/V2.4.5 活动笔画坐标变换：三种模式', () => {
  const tip = { x: 620, y: 210 }; // 偏离所有旋转轴

  it('TEST 1 — 仅右手移动（M = I → P_local = P_hand → P_draw = P_hand）', () => {
    const s = makeDrawSession();
    const I = new THREE.Matrix4();
    for (let i = 0; i < 25; i++) {
      const p = { x: tip.x + i * 3, y: tip.y + i * 1.5 };
      const r = s.step(p, true, I, i === 0);
      const expected = independentHandPoint(r.tipScreen!, 20);
      expect(r.drawn.distanceTo(expected)).toBeLessThan(1e-6);
      expect(r.drawn.distanceTo(r.hand)).toBeLessThan(1e-9);
    }
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(15);
    expect(pathLength(pts)).toBeGreaterThan(30);
    expect(finite(pts)).toBe(true);
  });

  for (const axis of ['x', 'y', 'z'] as const) {
    it(`TEST ${axis === 'x' ? 2 : axis === 'y' ? 3 : 4} — 仅坐标系绕 ${axis.toUpperCase()} 轴旋转 90°（右手静止）`, () => {
      const s = makeDrawSession();
      const I = new THREE.Matrix4();
      s.step(tip, true, I, true); // 落笔
      const handExpected = independentHandPoint(tip, 20);
      for (let i = 1; i <= 10; i++) {
        const M = matrixOf(axis, i * 9); // 每帧 9° < 40°，不会触发分段
        const r = s.step(tip, true, M);
        // V2.4.5 局部空间：视觉笔尖恒等于手指世界位置（不随坐标系旋转）
        expect(r.drawn.distanceTo(handExpected)).toBeLessThan(1e-6);
        expect(r.hand.distanceTo(handExpected)).toBeLessThan(1e-9); // P_hand 不变
      }
      // 采样点为局部坐标：末点 P_local = M_end⁻¹ · P_hand
      const pts = s.mgr.strokes.current?.points ?? [];
      const MEnd = matrixOf(axis, 90);
      const expectedLocalEnd = handExpected.clone().applyMatrix4(MEnd.clone().invert());
      expect(pts.length).toBeGreaterThan(5);
      // 手静止 + 坐标系匀速旋转 → 局部空间中画笔扫出等长弧线（Mode B 几何保留）
      expect(pathLength(pts)).toBeGreaterThan(10);
      expect(pts[pts.length - 1].distanceTo(expectedLocalEnd)).toBeLessThan(1e-6);
      expect(finite(pts)).toBe(true);
      // 松开提交（V2Controller 语义）：世界笔画 = M_end × 局部点
      // → 末端回到手指位置（M·M⁻¹·P = P），起点被旋转带走 → 真实 3D 弧线
      const rel = s.step(tip, false, MEnd);
      const seg = rel.finished!.points;
      const worldEnd = seg[seg.length - 1].clone().applyMatrix4(MEnd);
      const worldStart = seg[0].clone().applyMatrix4(MEnd);
      expect(worldEnd.distanceTo(handExpected)).toBeLessThan(1e-6);
      expect(worldStart.distanceTo(handExpected.clone().applyMatrix4(MEnd))).toBeLessThan(1e-6);
      expect(pathLength(seg)).toBeGreaterThan(10);
    });
  }

  it('TEST 5 — 双手同时移动：笔尖钉在手指（独立于坐标系变换）', () => {
    const s = makeDrawSession();
    for (let i = 0; i < 20; i++) {
      const p = { x: tip.x + i * 2, y: tip.y + i * 1.2 };
      const M = matrixOf('y', i * 3).multiply(matrixOf('x', i * 2));
      const r = s.step(p, true, M, i === 0);
      const expected = independentHandPoint(r.tipScreen!, 20);
      expect(r.drawn.distanceTo(expected)).toBeLessThan(1e-6);
    }
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(10);
    expect(pathLength(pts)).toBeGreaterThan(20);
  });

  it('TEST 6 — 双手都静止：无人工漂移', () => {
    const s = makeDrawSession();
    const I = new THREE.Matrix4();
    s.step(tip, true, I, true);
    const before = s.mgr.strokes.current?.points.length ?? 0;
    const first = s.mgr.strokes.current?.points[0].clone();
    for (let i = 0; i < 100; i++) s.step(tip, true, I);
    expect(s.mgr.strokes.current?.points.length ?? 0).toBe(before);
    if (first) expect(s.mgr.strokes.current!.points[0].distanceTo(first)).toBeLessThan(1e-9);
  });

  it('TEST 7 — 左手释放（轴停止变化）后右手继续绘制，无跳变', () => {
    const s = makeDrawSession();
    const M = matrixOf('x', 30);
    for (let i = 0; i < 10; i++) s.step({ x: tip.x + i * 3, y: tip.y }, true, matrixOf('x', i * 3), i === 0);
    // 左手释放：轴矩阵固定在 30°，右手继续画
    for (let i = 0; i < 15; i++) s.step({ x: tip.x + 30 + i * 3, y: tip.y }, true, M);
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(20);
    expect(maxStep(pts)).toBeLessThan(20);
    expect(finite(pts)).toBe(true);
  });

  it('activeFrameMatrix 逐帧跟随当前坐标系；坐标系归中触发分段转场（不产生突变线段）', () => {
    const s = makeDrawSession();
    const I = new THREE.Matrix4();
    s.step(tip, true, I, true);
    expect(s.mgr.activeFrameMatrix.equals(I)).toBe(true);
    for (let i = 1; i <= 5; i++) s.step(tip, true, matrixOf('z', i * 10));
    // V2.4.5 局部空间：activeFrameMatrix 逐帧跟踪当前姿态（无一次性 M_start）
    expect(s.mgr.activeFrameMatrix.equals(matrixOf('z', 50))).toBe(true);
    // 坐标系归中：从 50° 瞬间回到 0° → 超过 40° 阈值 → 分段转场
    const r = s.step(tip, true, I);
    expect(r.finished !== null).toBe(true);
    expect(s.mgr.activeFrameMatrix.equals(I)).toBe(true);
    const seg1 = r.finished!.points;
    const seg2 = s.mgr.strokes.current!.points;
    expect(finite(seg1) && finite(seg2)).toBe(true);
    expect(maxStep(seg1)).toBeLessThan(45);
    expect(maxStep(seg2)).toBeLessThan(45);
  });

  it('TEST 8 — 旋转 + 撤销 / 重做保留完整空间笔画', () => {
    const doc = new SpatialStrokeDocument();
    const rec: StrokeRecord = {
      id: 'S01', name: 'S01',
      originalPoints: [new THREE.Vector3(100, 40, 20), new THREE.Vector3(60, 80, 20)],
      radius: 1, color: '#4a90d9', smoothingLevel: 0, closed: false,
      transform: { position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, 1, 1) },
      visible: true, locked: false, groupId: null, creationTimestamp: 0
    };
    doc.add(rec);
    const orig = baked(doc.get('S01')!);
    const R = matrixOf('y', 90);
    doc.rotateAll(new THREE.Quaternion().setFromRotationMatrix(R));
    const rotated = baked(doc.get('S01')!);
    expect(rotated[0].distanceTo(orig[0].clone().applyMatrix4(R))).toBeLessThan(1e-9);
    expect(doc.undo()).toBe(true);
    expect(baked(doc.get('S01')!)[0].distanceTo(orig[0])).toBeLessThan(1e-9);
    expect(doc.redo()).toBe(true);
    expect(baked(doc.get('S01')!)[0].distanceTo(rotated[0])).toBeLessThan(1e-9);
  });
});

function baked(rec: StrokeRecord): THREE.Vector3[] {
  const m = new THREE.Matrix4().compose(rec.transform.position, rec.transform.quaternion, rec.transform.scale);
  return rec.originalPoints.map((p) => p.clone().applyMatrix4(m));
}
