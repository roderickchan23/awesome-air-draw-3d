import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { NO_HAND_STATE } from '../src/camera/GestureDetector';
import type { HandRuntimeState } from '../src/camera/HandStateManager';
import { CoordinateFrame } from '../src/spatial/CoordinateFrame';
import { SpatialDrawingManager } from '../src/spatial/SpatialDrawingManager';
import { DEFAULT_SPATIAL_WORKSPACE } from '../src/spatial/SpatialCoordinateMapper';
import { AxisGrabController, type AxisGrabInput } from '../src/spatial/AxisGrabController';
import { SpatialStrokeDocument, type StrokeRecord } from '../src/spatial/SpatialStrokeDocument';
import {
  FramePlaneFollower,
  drawPointOnFramePlane,
  frameDepthPlane,
  intersectRayWithPlane,
  type CameraRay,
  type FramePose
} from '../src/spatial/FrameDepthPlane';

/**
 * V2.4 双手耦合空间绘制（Dual-Hand Coupled Spatial Drawing）回归测试。
 *
 * 旧模型：屏幕笔尖 → 相机射线 → 全局 z=常数平面 → 世界点（坐标系旋转不影响笔尖）。
 * 新模型：屏幕笔尖 → 相机射线 → 「附着在当前坐标系上的深度平面」→ 世界点。
 *
 * 三种模式：
 *   A 右手动、坐标系不动 → 轨迹跟随指尖；
 *   B 右手不动、坐标系转动 → 笔尖在世界中移动并产生采样（关键）；
 *   C 两者同时动 → 轨迹同时包含两种变换。
 */

const VW = 800;
const VH = 600;
const CAM_DIST = 500;
const ASPECT = VW / VH;

const camera = new THREE.PerspectiveCamera(50, ASPECT, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.up.set(0, 1, 0);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

function screenRay(screen: { x: number; y: number }): CameraRay {
  const ndc = new THREE.Vector2((screen.x / VW) * 2 - 1, 1 - (screen.y / VH) * 2);
  const rc = new THREE.Raycaster();
  rc.setFromCamera(ndc, camera);
  return { origin: rc.ray.origin.clone(), direction: rc.ray.direction.clone() };
}

function projectToScreen(world: THREE.Vector3): { x: number; y: number } {
  const v = world.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}

/** 独立参考实现（不调用被测函数）：射线 ∩ 平面。 */
function referencePoint(screen: { x: number; y: number }, pose: FramePose, depthLocal: number): THREE.Vector3 | null {
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(pose.quaternion).normalize();
  const origin = new THREE.Vector3(0, 0, depthLocal).applyQuaternion(pose.quaternion).add(pose.origin);
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, origin);
  const ray = screenRay(screen);
  const threeRay = new THREE.Ray(ray.origin.clone(), ray.direction.clone());
  return threeRay.intersectPlane(plane, new THREE.Vector3());
}

const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });

/** 合成右手：捏合状态可控，掌宽固定（未标定 → 估计深度恒为 referenceDepthMm）。 */
function rightHand(pinching: boolean, justStarted = false): HandRuntimeState {
  const cx = 0.5;
  const cy = 0.5;
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  landmarks[0] = lm(cx, cy + 0.08);
  landmarks[5] = lm(cx - 0.04, cy);
  landmarks[9] = lm(cx, cy - 0.05);
  landmarks[17] = lm(cx + 0.04, cy);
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
    worldLandmarks: landmarks,
    landmarks,
    handednessConfidence: 0.95,
    timestamp: 0
  };
}

const identityFrame = new CoordinateFrame();
const WS = DEFAULT_SPATIAL_WORKSPACE;

interface Session {
  mgr: SpatialDrawingManager;
  frame: CoordinateFrame;
  follower: FramePlaneFollower;
  t: number;
  step: (screenTip: { x: number; y: number }, pinching: boolean, justStarted?: boolean) => {
    status: ReturnType<SpatialDrawingManager['update']>;
    pose: FramePose;
    count: number;
  };
}

/** 与 V2Controller 相同的接线：管理器 + 平面跟随器 + 坐标系附着的深度平面。 */
function makeSession(options: { follow?: boolean } = {}): Session {
  const useFollower = options.follow !== false;
  const mgr = new SpatialDrawingManager();
  mgr.configure({ ...WS });
  const frame = new CoordinateFrame();
  const follower = new FramePlaneFollower(18);
  const s: Session = {
    mgr,
    frame,
    follower,
    t: 1000,
    step(screenTip, pinching, justStarted = false) {
      s.t += 16.67;
      const pose: FramePose = useFollower
        ? s.follower.follow({ quaternion: s.frame.quaternion, origin: s.frame.origin })
        : { quaternion: s.frame.quaternion.clone(), origin: s.frame.origin.clone() };
      const before = mgr.strokes.current?.points.length ?? 0;
      const status = mgr.update(rightHand(pinching, justStarted), identityFrame, s.t, {
        screenTip,
        unprojectOnFramePlane: (p, depthLocal) => drawPointOnFramePlane(p, pose, depthLocal, screenRay),
        maxJumpMm: 120
      });
      return { status, pose, count: mgr.strokes.current?.points.length ?? before };
    }
  };
  return s;
}

function length(points: readonly THREE.Vector3[]): number {
  let sum = 0;
  for (let i = 1; i < points.length; i++) sum += points[i].distanceTo(points[i - 1]);
  return sum;
}

function maxStep(points: readonly THREE.Vector3[]): number {
  let m = 0;
  for (let i = 1; i < points.length; i++) m = Math.max(m, points[i].distanceTo(points[i - 1]));
  return m;
}

describe('V2.4 双手耦合：数学模型', () => {
  it('坐标系为单位姿态时退化为全局 z = depthLocal 平面（与旧实现一致）', () => {
    const plane = frameDepthPlane({ quaternion: new THREE.Quaternion(), origin: new THREE.Vector3() }, 20);
    expect(Math.abs(plane.normal.z - 1)).toBeLessThan(1e-9);
    expect(Math.abs(plane.origin.z - 20)).toBeLessThan(1e-9);
    const p = drawPointOnFramePlane({ x: 400, y: 300 }, { quaternion: new THREE.Quaternion(), origin: new THREE.Vector3() }, 20, screenRay);
    expect(p !== null).toBe(true);
    if (p) expect(Math.abs(p.z - 20)).toBeLessThan(1e-6);
  });

  it('射线与平面几乎平行时返回 null，不产生极端坐标', () => {
    const ray: CameraRay = { origin: new THREE.Vector3(0, 0, 500), direction: new THREE.Vector3(0, 0, -1) };
    const plane = { origin: new THREE.Vector3(0, 0, 20), normal: new THREE.Vector3(1, 0, 0) }; // 法线 ⟂ 视线
    expect(intersectRayWithPlane(ray, plane)).toBe(null);
    const nearly = { origin: new THREE.Vector3(0, 0, 20), normal: new THREE.Vector3(1, 0, 1e-4).normalize() };
    expect(intersectRayWithPlane(ray, nearly)).toBe(null);
  });

  it('跟随器限制每帧最大转角，收敛后与目标姿态一致', () => {
    const follower = new FramePlaneFollower(10);
    const target = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(60));
    follower.follow({ quaternion: new THREE.Quaternion(), origin: new THREE.Vector3() });
    let firstStep = 0;
    for (let i = 0; i < 3; i++) {
      const before = follower.quaternion;
      const next = follower.follow({ quaternion: target, origin: new THREE.Vector3() });
      const deg = THREE.MathUtils.radToDeg(before.angleTo(next.quaternion));
      if (i === 0) firstStep = deg;
      expect(deg).toBeLessThan(10.01);
    }
    expect(firstStep).toBeGreaterThan(9.9);
    for (let i = 0; i < 30; i++) follower.follow({ quaternion: target, origin: new THREE.Vector3() });
    expect(THREE.MathUtils.radToDeg(follower.quaternion.angleTo(target))).toBeLessThan(1e-3);
  });
});

describe('V2.4 模式 A：仅右手移动', () => {
  it('轨迹跟随指尖，且所有采样点投影回屏幕都落在笔尖像素上', () => {
    const s = makeSession();
    const errors: number[] = [];
    for (let i = 0; i < 40; i++) {
      const tip = { x: 300 + i * 4, y: 300 + Math.sin(i * 0.3) * 20 };
      const r = s.step(tip, true, i === 0);
      expect(r.status.intersectionInvalid === true).toBe(false);
      if (r.status.tipWorld) {
        const proj = projectToScreen(r.status.tipWorld);
        errors.push(Math.hypot(proj.x - r.status.tipScreen!.x, proj.y - r.status.tipScreen!.y));
      }
    }
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(10);
    expect(length(pts)).toBeGreaterThan(20);
    for (const e of errors) expect(e).toBeLessThan(1e-3); // 光标重投影误差（像素）
    // 单位坐标系 → 所有点落在 z = depthLocal 平面上
    for (const p of pts) expect(Math.abs(p.z - 20)).toBeLessThan(1e-6);
  });
});

describe('V2.4 模式 B：仅左手转动坐标系（右手静止）', () => {
  it('右手屏幕位置不变，坐标系转动仍产生真实的空间轨迹', () => {
    const s = makeSession();
    const tip = { x: 460, y: 250 };
    // 先落笔（1 帧）
    s.step(tip, true, true);
    const startCount = s.mgr.strokes.current?.points.length ?? 0;
    // 坐标系绕 X 轴每帧转 1°，共 60 帧（60°）
    for (let i = 0; i < 60; i++) {
      s.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i + 1)));
      const r = s.step(tip, true);
      expect(r.status.intersectionInvalid === true).toBe(false);
      // 笔尖屏幕位置始终不变（跟随器 + 平面求交不改变屏幕投影）
      if (r.status.tipWorld) {
        const proj = projectToScreen(r.status.tipWorld);
        expect(Math.hypot(proj.x - tip.x, proj.y - tip.y)).toBeLessThan(0.5);
      }
    }
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length - startCount).toBeGreaterThan(5); // 采样由世界位移触发
    expect(length(pts)).toBeGreaterThan(15);            // 非零 3D 轨迹
    // 与「仅右手移动」不同：轨迹主要沿深度方向变化
    const zRange = Math.max(...pts.map((p) => p.z)) - Math.min(...pts.map((p) => p.z));
    expect(zRange).toBeGreaterThan(10);
  });

  it('采样由世界空间位移触发，而不是屏幕位移', () => {
    const s = makeSession();
    const tip = { x: 400, y: 300 };
    s.step(tip, true, true);
    const before = s.mgr.strokes.current?.points.length ?? 0;
    // 屏幕位置完全不变，仅坐标系转动
    s.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(25)));
    for (let i = 0; i < 20; i++) s.step(tip, true);
    const after = s.mgr.strokes.current?.points.length ?? 0;
    expect(after).toBeGreaterThan(before);
  });

  it('绕绘图平面法线（坐标系自身 Z 轴）转动时平面不变 → 笔尖不动（几何上固有）', () => {
    const s = makeSession();
    const tip = { x: 400, y: 300 };
    s.step(tip, true, true);
    const before = s.mgr.strokes.current?.points.length ?? 0;
    s.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), THREE.MathUtils.degToRad(40)));
    for (let i = 0; i < 20; i++) s.step(tip, true);
    const after = s.mgr.strokes.current?.points.length ?? 0;
    expect(after).toBe(before); // 平面绕自身法线旋转 → 交点不变
  });
});

describe('V2.4 模式 C：双手同时移动', () => {
  it('轨迹与独立几何参考一致，且同时包含两种变换', () => {
    const s = makeSession();
    const refErrors: number[] = [];
    let maxReproj = 0;
    for (let i = 0; i < 50; i++) {
      const tip = { x: 350 + i * 3, y: 320 - i * 1.5 };
      s.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0.4).normalize(), THREE.MathUtils.degToRad(i * 0.8)));
      const r = s.step(tip, true, i === 0);
      const depthLocal = (r.status.depthMm ?? 0) - WS.depthMm / 2;
      const ref = referencePoint(r.status.tipScreen!, r.pose, depthLocal);
      if (ref && r.status.tipWorld) {
        refErrors.push(ref.distanceTo(r.status.tipWorld));
        const proj = projectToScreen(r.status.tipWorld);
        maxReproj = Math.max(maxReproj, Math.hypot(proj.x - r.status.tipScreen!.x, proj.y - r.status.tipScreen!.y));
      }
    }
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(15);
    expect(length(pts)).toBeGreaterThan(20);
    for (const e of refErrors) expect(e).toBeLessThan(1e-6); // 与独立参考实现的误差（mm）
    expect(maxReproj).toBeLessThan(1e-3);                    // 光标重投影误差（像素）

    // 对照：同一屏幕轨迹但坐标系不动（模式 A）应明显不同
    const a = makeSession();
    for (let i = 0; i < 50; i++) a.step({ x: 350 + i * 3, y: 320 - i * 1.5 }, true, i === 0);
    const ptsA = a.mgr.strokes.current?.points ?? [];
    const last = pts[pts.length - 1];
    const lastA = ptsA[ptsA.length - 1];
    expect(last.distanceTo(lastA)).toBeGreaterThan(5);
  });
});

describe('V2.4 稳定性', () => {
  it('双手都静止 → 不产生多余采样、无漂移', () => {
    const s = makeSession();
    const tip = { x: 420, y: 280 };
    s.step(tip, true, true);
    const first = s.mgr.strokes.current?.points[0].clone();
    const count = s.mgr.strokes.current?.points.length ?? 0;
    for (let i = 0; i < 120; i++) s.step(tip, true);
    expect(s.mgr.strokes.current?.points.length ?? 0).toBe(count);
    if (first) expect(s.mgr.strokes.current!.points[0].distanceTo(first)).toBeLessThan(1e-9);
  });

  it('屏幕噪声不会产生过量采样点', () => {
    const s = makeSession();
    const tip = { x: 420, y: 280 };
    s.step(tip, true, true);
    for (let i = 0; i < 120; i++) {
      s.step({ x: tip.x + Math.sin(i * 2.1) * 0.2, y: tip.y + Math.cos(i * 1.7) * 0.2 }, true);
    }
    const n = s.mgr.strokes.current?.points.length ?? 0;
    expect(n).toBeLessThanOrEqual(6);
  });

  it('抓轴开始 / 结束不产生位置跳变', () => {
    const s = makeSession();
    const ctrl = new AxisGrabController();
    const rigOrigin = projectToScreen(new THREE.Vector3(0, 0, 0));
    const endpoints = {
      x: projectToScreen(new THREE.Vector3(60, 0, 0)),
      y: projectToScreen(new THREE.Vector3(0, 60, 0)),
      z: projectToScreen(new THREE.Vector3(0, 0, 60))
    };
    const tip = { x: 420, y: 300 };
    // 画 20 帧
    for (let i = 0; i < 20; i++) s.step({ x: tip.x + i * 2, y: tip.y }, true, i === 0);
    // 抓轴：捏合点在 X 轴上
    const grabMid = { x: endpoints.x.x - 20, y: endpoints.x.y };
    const mkInput = (pinch: boolean, mid: { x: number; y: number }): AxisGrabInput => ({
      pinch,
      thumb: { x: mid.x - 4, y: mid.y },
      index: { x: mid.x + 4, y: mid.y },
      origin: rigOrigin,
      endpoints,
      trackingAvailable: true,
      timeSec: s.t / 1000
    });
    const grab = ctrl.update(mkInput(true, grabMid));
    expect(grab.justGrabbed).toBe(true);
    expect(grab.delta).toBe(null); // 抓取帧不旋转 → 不会跳变
    // 拖动 30 帧，同时右手继续画
    for (let i = 1; i <= 30; i++) {
      const res = ctrl.update(mkInput(true, { x: grabMid.x, y: grabMid.y + i * 3 }));
      if (res.delta) s.frame.setQuaternion(res.delta.clone().multiply(s.frame.quaternion).normalize());
      s.step({ x: tip.x + 40 + i * 2, y: tip.y }, true);
    }
    // 松手
    const rel = ctrl.update(mkInput(false, { x: grabMid.x, y: grabMid.y + 90 }));
    expect(rel.justReleased).toBe(true);
    const before = s.mgr.strokes.current?.points.length ?? 0;
    for (let i = 0; i < 20; i++) s.step({ x: tip.x + 100 + i * 2, y: tip.y }, true);
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(before);
    expect(maxStep(pts)).toBeLessThan(45); // 相邻采样最大步长（mm），无跳变
    for (const p of pts) expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)).toBe(true);
  });

  it('左手跟踪中断期间右手继续绘制，恢复后无断笔、无跳变', () => {
    const s = makeSession();
    const tip = { x: 400, y: 300 };
    for (let i = 0; i < 10; i++) s.step({ x: tip.x + i * 3, y: tip.y }, true, i === 0);
    // 中断：坐标系姿态不再更新（模拟左手丢失，跟随器保持上一姿态）
    const frozen = s.frame.quaternion.clone();
    for (let i = 0; i < 15; i++) s.step({ x: tip.x + 30 + i * 3, y: tip.y }, true);
    expect(s.mgr.strokes.current === null).toBe(false); // 笔画没有被打断
    // 恢复：坐标系继续转动
    s.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(20)).multiply(frozen).normalize());
    for (let i = 0; i < 20; i++) s.step({ x: tip.x + 75 + i * 3, y: tip.y }, true);
    const pts = s.mgr.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(25);
    expect(maxStep(pts)).toBeLessThan(45);
  });

  it('射线与绘图平面几乎平行时：本帧不采样、笔画保持打开、无极端坐标', () => {
    // 不使用跟随器（直接采用坐标系姿态），以便一步到位构造「几乎平行」的几何
    const s = makeSession({ follow: false });
    const tip = { x: 400, y: 300 };
    s.step(tip, true, true);
    const beforeCount = s.mgr.strokes.current?.points.length ?? 0;
    // 平面法线转到几乎垂直于视线（绕 X 轴 89.95°）
    s.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(89.95)));
    const r = s.step(tip, true);
    expect(r.status.intersectionInvalid).toBe(true);
    expect(r.status.strokeFinished).toBe(null);
    expect(s.mgr.strokes.current === null).toBe(false); // 笔画保持打开
    expect(s.mgr.strokes.current!.points.length).toBe(beforeCount); // 本帧没有新增采样
    const pts = s.mgr.strokes.current!.points;
    for (const p of pts) {
      expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)).toBe(true);
      expect(p.length()).toBeLessThan(4000);
    }
  });

  it('交点跑出合理范围（坐标系接近侧立）时同样视为无效帧', () => {
    const s = makeSession({ follow: false });
    const tip = { x: 400, y: 300 };
    s.step(tip, true, true);
    const beforeCount = s.mgr.strokes.current?.points.length ?? 0;
    // 平面法线偏离视线 89.9°（|dir·n| 仍大于 minCos，但交点距离远超工作区）
    s.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(89.9)));
    const r = s.step(tip, true);
    expect(r.status.intersectionInvalid).toBe(true);
    expect(s.mgr.strokes.current!.points.length).toBe(beforeCount);
  });
});

describe('V2.4 变换一致性：活动笔画不被重复变换', () => {
  function record(id: string, points: THREE.Vector3[]): StrokeRecord {
    return {
      id,
      name: id,
      originalPoints: points.map((p) => p.clone()),
      radius: 1,
      color: '#4a90d9',
      smoothingLevel: 0,
      closed: false,
      transform: {
        position: new THREE.Vector3(),
        quaternion: new THREE.Quaternion(),
        scale: new THREE.Vector3(1, 1, 1)
      },
      visible: true,
      locked: false,
      groupId: null,
      creationTimestamp: 0
    };
  }

  function baked(rec: StrokeRecord): THREE.Vector3[] {
    const m = new THREE.Matrix4().compose(rec.transform.position, rec.transform.quaternion, rec.transform.scale);
    return rec.originalPoints.map((p) => p.clone().applyMatrix4(m));
  }

  it('拖动期间完成的笔画只接受「完成之后」的旋转（不被重复变换）', () => {
    const doc = new SpatialStrokeDocument();
    const pre = record('S01', [new THREE.Vector3(10, 0, 0), new THREE.Vector3(20, 0, 0)]);
    doc.add(pre);

    // 拖动累计：先转 q1，再转 q2（q2 在笔画 S02 完成之后发生）
    const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const q2 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    const atCreation = q1.clone();                      // S02 完成时已累计的旋转
    const Rtotal = q2.clone().multiply(q1).normalize(); // 提交时的总旋转

    const mid = record('S02', [new THREE.Vector3(0, 30, 0), new THREE.Vector3(0, 40, 0)]);
    doc.add(mid);

    const perId = new Map<string, THREE.Quaternion>([['S02', Rtotal.clone().multiply(atCreation.clone().invert()).normalize()]]);
    doc.rotateAll(Rtotal, 'rotate coordinate frame', perId);

    // S01 接受总旋转（一次）
    const b1 = baked(doc.get('S01')!);
    const expect1 = pre.originalPoints.map((p) => p.clone().applyQuaternion(Rtotal));
    expect(b1[0].distanceTo(expect1[0])).toBeLessThan(1e-9);
    // S02 只接受完成之后的旋转 q2
    const b2 = baked(doc.get('S02')!);
    const expect2 = mid.originalPoints.map((p) => p.clone().applyQuaternion(q2));
    expect(b2[0].distanceTo(expect2[0])).toBeLessThan(1e-9);
    // 反证：若被重复变换（S02 接受 Rtotal），结果会不同
    const wrong = mid.originalPoints[0].clone().applyQuaternion(Rtotal);
    expect(wrong.distanceTo(b2[0])).toBeGreaterThan(1);
  });

  it('撤销 / 重做恢复完整几何与变换历史', () => {
    const doc = new SpatialStrokeDocument();
    const rec = record('S01', [new THREE.Vector3(5, 0, 0), new THREE.Vector3(0, 5, 0)]);
    doc.add(rec);
    const original = baked(doc.get('S01')!);
    const R = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 3);
    doc.rotateAll(R);
    const rotated = baked(doc.get('S01')!);
    expect(rotated[0].distanceTo(original[0])).toBeGreaterThan(1);

    expect(doc.undo()).toBe(true); // 撤销旋转
    const undone = baked(doc.get('S01')!);
    expect(undone[0].distanceTo(original[0])).toBeLessThan(1e-9);
    expect(doc.redo()).toBe(true); // 重做
    const redone = baked(doc.get('S01')!);
    expect(redone[0].distanceTo(rotated[0])).toBeLessThan(1e-9);
  });

  it('带 perId 的旋转撤销后同样精确还原', () => {
    const doc = new SpatialStrokeDocument();
    const a = record('S01', [new THREE.Vector3(10, 0, 0)]);
    const b = record('S02', [new THREE.Vector3(0, 10, 0)]);
    doc.add(a);
    doc.add(b);
    const R = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const before = [baked(doc.get('S01')!)[0].clone(), baked(doc.get('S02')!)[0].clone()];
    doc.rotateAll(R, 'rotate coordinate frame', new Map([['S02', q]]));
    expect(baked(doc.get('S01')!)[0].distanceTo(before[0].clone().applyQuaternion(R))).toBeLessThan(1e-9);
    expect(baked(doc.get('S02')!)[0].distanceTo(before[1].clone().applyQuaternion(q))).toBeLessThan(1e-9);
    doc.undo();
    expect(baked(doc.get('S01')!)[0].distanceTo(before[0])).toBeLessThan(1e-9);
    expect(baked(doc.get('S02')!)[0].distanceTo(before[1])).toBeLessThan(1e-9);
  });
});
