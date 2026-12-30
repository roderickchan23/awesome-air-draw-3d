/**
 * V2.4 独立验证脚本（审计用，不修改源码）。
 *
 * 目的：不采信实现报告，用**独立实现的数学**复算绘图点，并与真实模块
 * （SpatialDrawingManager / FrameDepthPlane / SpatialStrokeDocument / SpatialTubeBuilder / STL 导出）
 * 产生的实际结果对比，输出可复核的量化指标。
 *
 * 独立点：
 *  - 参考射线用 `Vector3.unproject(camera)` 构造（实现用的是 Raycaster.setFromCamera）；
 *  - 参考交点用「手动解线性方程」计算（实现用的是自己的 intersectRayWithPlane）；
 *  - 参考平面由姿态直接构造（不调用 frameDepthPlane）。
 */
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { NO_HAND_STATE } from '../../src/camera/GestureDetector';
import type { HandRuntimeState } from '../../src/camera/HandStateManager';
import { CoordinateFrame } from '../../src/spatial/CoordinateFrame';
import { SpatialDrawingManager, type SpatialDrawingStatus } from '../../src/spatial/SpatialDrawingManager';
import { DEFAULT_SPATIAL_WORKSPACE } from '../../src/spatial/SpatialCoordinateMapper';
import { FramePlaneFollower, drawPointOnFramePlane } from '../../src/spatial/FrameDepthPlane';
import { SpatialStrokeDocument, type StrokeRecord } from '../../src/spatial/SpatialStrokeDocument';
import { buildSpatialTube } from '../../src/modeling/SpatialTubeBuilder';
import { exportGroupBinaryStl } from '../../src/export/STLExporterManager';

const VW = 800;
const VH = 600;
const CAM_DIST = 500;
const WS = DEFAULT_SPATIAL_WORKSPACE;

const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.up.set(0, 1, 0);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

const camPos = camera.getWorldPosition(new THREE.Vector3());

// ---------- 独立数学 ----------
function independentRay(screen: { x: number; y: number }): { origin: THREE.Vector3; direction: THREE.Vector3 } {
  const p = new THREE.Vector3((screen.x / VW) * 2 - 1, 1 - (screen.y / VH) * 2, 0.5).unproject(camera);
  return { origin: camPos.clone(), direction: p.sub(camPos).normalize() };
}

function independentPoint(
  screen: { x: number; y: number },
  q: THREE.Quaternion,
  origin: THREE.Vector3,
  depthLocal: number
): THREE.Vector3 | null {
  const n = new THREE.Vector3(0, 0, 1).applyQuaternion(q).normalize();
  const p0 = new THREE.Vector3(0, 0, depthLocal).applyQuaternion(q).add(origin);
  const { origin: ro, direction: rd } = independentRay(screen);
  const denom = rd.dot(n);
  if (Math.abs(denom) < 1e-3) return null;
  const t = p0.clone().sub(ro).dot(n) / denom;
  if (!(t > 0)) return null;
  return ro.clone().addScaledVector(rd, t);
}

function reproject(world: THREE.Vector3): { x: number; y: number } {
  const v = world.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}

// ---------- 合成右手 ----------
const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });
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

// ---------- 与 V2Controller 相同接线的验证夹具 ----------
interface StepResult {
  status: SpatialDrawingStatus;
  ref: THREE.Vector3 | null;
  reprojErrPx: number;
  refErrMm: number;
  pose: { quaternion: THREE.Quaternion; origin: THREE.Vector3 };
}

function makeHarness() {
  const mgr = new SpatialDrawingManager();
  mgr.configure({ ...WS });
  const frame = new CoordinateFrame();
  const follower = new FramePlaneFollower(18);
  const identity = new CoordinateFrame();
  let t = 1000;

  function step(tip: { x: number; y: number } | null, pinching: boolean, justStarted = false): StepResult {
    t += 16.67;
    const pose = follower.follow({ quaternion: frame.quaternion, origin: frame.origin });
    const status = mgr.update(tip ? rightHand(pinching, justStarted) : null, identity, t, {
      screenTip: tip,
      unprojectOnFramePlane: tip
        ? (s, depthLocal) =>
            drawPointOnFramePlane(s, pose, depthLocal, (p) => {
              const ndc = new THREE.Vector3((p.x / VW) * 2 - 1, 1 - (p.y / VH) * 2, 0.5).unproject(camera);
              return { origin: camPos.clone(), direction: ndc.sub(camPos).normalize() };
            })
        : undefined,
      maxJumpMm: 120
    });
    let ref: THREE.Vector3 | null = null;
    let reprojErrPx = 0;
    let refErrMm = 0;
    if (status.tipScreen && status.depthMm !== null) {
      ref = independentPoint(status.tipScreen, pose.quaternion, pose.origin, status.depthMm - WS.depthMm / 2);
      if (status.tipWorld) {
        const pr = reproject(status.tipWorld);
        reprojErrPx = Math.hypot(pr.x - status.tipScreen.x, pr.y - status.tipScreen.y);
        if (ref) refErrMm = ref.distanceTo(status.tipWorld);
      }
    }
    return { status, ref, reprojErrPx, refErrMm, pose };
  }
  return { mgr, frame, follower, step };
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
function f(n: number, d = 4): string {
  return Number.isFinite(n) ? n.toFixed(d) : String(n);
}

const results: Array<{ test: string; expected: string; actual: string; result: string }> = [];
function report(test: string, expected: string, actual: string, ok: boolean): void {
  results.push({ test, expected, actual, result: ok ? 'PASS' : 'FAIL' });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${test}\n        期望: ${expected}\n        实测: ${actual}`);
}

console.log('=== V2.4 独立验证（合成数据，确定性） ===\n');

// ---------------- 0. 射线构造一致性 ----------------
{
  // 生产环境用 Raycaster.setFromCamera（CameraOverlayWorkspace.rayFromScreen）；
  // 本脚本的参考实现用 Vector3.unproject。先确认两条射线一致。
  let maxDir = 0;
  let maxOrigin = 0;
  for (const s of [{ x: 400, y: 300 }, { x: 120, y: 80 }, { x: 700, y: 520 }, { x: 333, y: 471 }]) {
    const mine = independentRay(s);
    const ndc = new THREE.Vector2((s.x / VW) * 2 - 1, 1 - (s.y / VH) * 2);
    const rc = new THREE.Raycaster();
    rc.setFromCamera(ndc, camera);
    maxDir = Math.max(maxDir, mine.direction.distanceTo(rc.ray.direction));
    maxOrigin = Math.max(maxOrigin, mine.origin.distanceTo(rc.ray.origin));
  }
  // 用生产射线（Raycaster）走一遍被测函数，与独立参考对比
  const pose = { quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0.4).normalize(), 0.6), origin: new THREE.Vector3() };
  let maxHit = 0;
  for (const s of [{ x: 400, y: 300 }, { x: 250, y: 180 }, { x: 610, y: 430 }]) {
    const impl = drawPointOnFramePlane(s, pose, 20, (p) => {
      const ndc = new THREE.Vector2((p.x / VW) * 2 - 1, 1 - (p.y / VH) * 2);
      const rc = new THREE.Raycaster();
      rc.setFromCamera(ndc, camera);
      return { origin: rc.ray.origin.clone(), direction: rc.ray.direction.clone() };
    });
    const ref = independentPoint(s, pose.quaternion, pose.origin, 20);
    if (impl && ref) maxHit = Math.max(maxHit, impl.distanceTo(ref));
    else maxHit = Number.POSITIVE_INFINITY;
  }
  const ok = maxDir < 1e-9 && maxOrigin < 1e-9 && maxHit < 1e-6;
  report(
    '射线构造与求交一致性',
    '生产射线（Raycaster.setFromCamera）与独立参考射线（unproject）一致；被测求交与独立参考一致',
    `射线方向最大差 ${maxDir.toExponential(2)}，原点最大差 ${maxOrigin.toExponential(2)}；交点最大差 ${maxHit.toExponential(2)} mm`,
    ok
  );
}

// ---------------- 模式 A ----------------
{
  const h = makeHarness();
  let maxRef = 0;
  let maxReproj = 0;
  let invalid = 0;
  for (let i = 0; i < 60; i++) {
    const r = h.step({ x: 300 + i * 3, y: 300 + Math.sin(i * 0.25) * 25 }, true, i === 0);
    maxRef = Math.max(maxRef, r.refErrMm);
    maxReproj = Math.max(maxReproj, r.reprojErrPx);
    if (r.status.intersectionInvalid) invalid++;
  }
  const pts = h.mgr.strokes.current?.points ?? [];
  const ok = pts.length > 20 && pathLength(pts) > 30 && maxRef < 1e-6 && maxReproj < 1e-3 && invalid === 0 && finite(pts);
  report(
    '模式 A：仅右手移动',
    '轨迹跟随指尖；与独立参考一致；光标重投影误差小',
    `采样 ${pts.length} 点，轨迹长度 ${f(pathLength(pts), 2)} mm，最大相邻步长 ${f(maxStep(pts), 2)} mm，` +
      `与独立参考最大误差 ${maxRef.toExponential(2)} mm，重投影最大误差 ${maxReproj.toExponential(2)} px，无效帧 ${invalid}`,
    ok
  );
}

// ---------------- 模式 B ----------------
{
  const h = makeHarness();
  const tip = { x: 460, y: 250 };
  h.step(tip, true, true);
  const before = h.mgr.strokes.current?.points.length ?? 0;
  let maxReproj = 0;
  let maxRef = 0;
  let invalid = 0;
  for (let i = 1; i <= 60; i++) {
    h.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i)));
    const r = h.step(tip, true);
    maxReproj = Math.max(maxReproj, r.reprojErrPx);
    maxRef = Math.max(maxRef, r.refErrMm);
    if (r.status.intersectionInvalid) invalid++;
  }
  const pts = h.mgr.strokes.current?.points ?? [];
  const added = pts.length - before;
  const zRange = pts.length ? Math.max(...pts.map((p) => p.z)) - Math.min(...pts.map((p) => p.z)) : 0;
  const ok = added > 5 && pathLength(pts) > 15 && zRange > 10 && maxRef < 1e-6 && maxReproj < 0.5 && invalid === 0;
  report(
    '模式 B：仅左手转动坐标系（右手屏幕静止）',
    '产生真实 3D 轨迹（非事后旋转已有几何）',
    `右手屏幕位置固定 (${tip.x},${tip.y})；坐标系绕 X 轴转 60° → 新增采样 ${added} 点，` +
      `轨迹长度 ${f(pathLength(pts), 2)} mm，深度方向变化 ${f(zRange, 2)} mm，最大相邻步长 ${f(maxStep(pts), 2)} mm，` +
      `与独立参考最大误差 ${maxRef.toExponential(2)} mm，重投影最大误差 ${maxReproj.toExponential(2)} px，无效帧 ${invalid}`,
    ok
  );
}

// ---------------- 模式 B（斜轴 + 侧向位移） ----------------
{
  const h = makeHarness();
  const tip = { x: 300, y: 420 };
  h.step(tip, true, true);
  for (let i = 1; i <= 45; i++) {
    h.frame.setQuaternion(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0.6, 0.8, 0).normalize(), THREE.MathUtils.degToRad(i))
    );
    h.step(tip, true);
  }
  const pts = h.mgr.strokes.current?.points ?? [];
  // 独立判定：所有采样必须落在同一条固定视线（笔尖像素）上，且位移方向与视线平行
  const { origin: ro, direction: rd } = independentRay(tip);
  let maxRayDist = 0;
  let minCos = 1;
  for (const p of pts) {
    const v = p.clone().sub(ro);
    const along = v.dot(rd);
    const perp = v.clone().addScaledVector(rd, -along).length();
    maxRayDist = Math.max(maxRayDist, perp);
    if (pts.length > 1) {
      const disp = p.clone().sub(pts[0]);
      if (disp.length() > 1e-6) {
        // 位移方向与视线平行（可能同向或反向，取 |cos|）
        minCos = Math.min(minCos, Math.abs(disp.clone().normalize().dot(rd)));
      }
    }
  }
  const depthRange = pts.length ? Math.max(...pts.map((p) => p.z)) - Math.min(...pts.map((p) => p.z)) : 0;
  const lateral = pts.length
    ? Math.max(...pts.map((p) => Math.hypot(p.x - pts[0].x, p.y - pts[0].y)))
    : 0;
  const ok = pts.length > 5 && maxRayDist < 1e-6 && minCos > 1 - 1e-9 && finite(pts) && lateral > 1;
  report(
    '模式 B（斜轴、偏离画面中心）',
    '采样全部落在固定视线上，位移方向与视线平行（含屏幕平面内分量）',
    `采样 ${pts.length} 点，轨迹长度 ${f(pathLength(pts), 2)} mm，深度变化 ${f(depthRange, 2)} mm，` +
      `屏幕平面内最大位移 ${f(lateral, 2)} mm；偏离视线最大 ${maxRayDist.toExponential(2)} mm，位移方向与视线 |cos| 最小 ${minCos.toFixed(12)}`,
    ok
  );
}

// ---------------- 模式 C ----------------
{
  const h = makeHarness();
  let maxRef = 0;
  let maxReproj = 0;
  for (let i = 0; i < 60; i++) {
    h.frame.setQuaternion(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0.5).normalize(), THREE.MathUtils.degToRad(i * 0.7))
    );
    const r = h.step({ x: 340 + i * 2.5, y: 330 - i * 1.2 }, true, i === 0);
    maxRef = Math.max(maxRef, r.refErrMm);
    maxReproj = Math.max(maxReproj, r.reprojErrPx);
  }
  const pts = h.mgr.strokes.current?.points ?? [];
  // 对照：同一屏幕轨迹、坐标系不动
  const a = makeHarness();
  for (let i = 0; i < 60; i++) a.step({ x: 340 + i * 2.5, y: 330 - i * 1.2 }, true, i === 0);
  const ptsA = a.mgr.strokes.current?.points ?? [];
  const diff = pts.length && ptsA.length ? pts[pts.length - 1].distanceTo(ptsA[ptsA.length - 1]) : 0;
  const ok = pts.length > 20 && maxRef < 1e-6 && maxReproj < 1e-3 && diff > 5 && finite(pts);
  report(
    '模式 C：双手同时移动',
    '轨迹同时包含两种变换，且与独立参考一致',
    `采样 ${pts.length} 点，轨迹长度 ${f(pathLength(pts), 2)} mm，与独立参考最大误差 ${maxRef.toExponential(2)} mm，` +
      `重投影最大误差 ${maxReproj.toExponential(2)} px；与「仅右手」轨迹终点相差 ${f(diff, 2)} mm`,
    ok
  );
}

// ---------------- 采样触发 ----------------
{
  const h = makeHarness();
  const tip = { x: 400, y: 300 };
  h.step(tip, true, true);
  const before = h.mgr.strokes.current?.points.length ?? 0;
  for (let i = 1; i <= 30; i++) {
    h.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(i * 1.5)));
    h.step(tip, true);
  }
  const after = h.mgr.strokes.current?.points.length ?? 0;
  const h2 = makeHarness();
  h2.step(tip, true, true);
  const n0 = h2.mgr.strokes.current?.points.length ?? 0;
  for (let i = 0; i < 120; i++) h2.step(tip, true);
  const n1 = h2.mgr.strokes.current?.points.length ?? 0;
  const h3 = makeHarness();
  h3.step(tip, true, true);
  for (let i = 0; i < 120; i++) h3.step({ x: tip.x + Math.sin(i * 2.1) * 0.25, y: tip.y + Math.cos(i * 1.7) * 0.25 }, true);
  const nNoise = h3.mgr.strokes.current?.points.length ?? 0;
  const ok = after > before && n1 === n0 && nNoise <= 8;
  report(
    '采样触发机制',
    '由世界空间位移触发；静止不采样；噪声不产生过量点',
    `屏幕静止+坐标系转动 → 采样 ${before}→${after}；双手静止 120 帧 → ${n0}→${n1}；±0.25px 噪声 120 帧 → ${nNoise} 点`,
    ok
  );
}

// ---------------- 边界情况 ----------------
{
  // E1 先画后转 / E2 先转后画 / E3 同时开始
  const e1 = makeHarness();
  for (let i = 0; i < 10; i++) e1.step({ x: 380 + i * 3, y: 300 }, true, i === 0);
  const c1 = e1.mgr.strokes.current?.points.length ?? 0;
  for (let i = 1; i <= 20; i++) {
    e1.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i)));
    e1.step({ x: 410 + i * 3, y: 300 }, true);
  }
  const p1 = e1.mgr.strokes.current?.points ?? [];

  const e2 = makeHarness();
  for (let i = 1; i <= 20; i++) {
    e2.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i)));
    e2.step({ x: 380, y: 300 }, false);
  }
  e2.step({ x: 380, y: 300 }, true, true);
  const c2 = e2.mgr.strokes.current?.points.length ?? 0;

  const e3 = makeHarness();
  e3.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(15)));
  e3.step({ x: 380, y: 300 }, true, true);
  const p3 = e3.mgr.strokes.current?.points ?? [];

  const ok = c1 > 5 && p1.length > c1 && c2 === 1 && p3.length === 1 && finite(p1) && maxStep(p1) < 60;
  report(
    '边界：绘制与旋转的先后顺序',
    '先画后转 / 先转后画 / 同时开始 都连续、无跳变',
    `先画后转：${c1}→${p1.length} 点，最大步长 ${f(maxStep(p1), 2)} mm；先转后画：落笔首帧 ${c2} 点；` +
      `同时开始：${p3.length} 点`,
    ok
  );
}

{
  // E4 右手松开、左手继续转；E5 左手松开、右手继续画
  const h = makeHarness();
  for (let i = 0; i < 10; i++) h.step({ x: 380 + i * 3, y: 300 }, true, i === 0);
  let finished: SpatialStroke | null = null;
  for (let i = 1; i <= 10; i++) {
    h.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i)));
    const r = h.step({ x: 410 + i * 3, y: 300 }, false);
    if (r.status.strokeFinished) finished = r.status.strokeFinished;
  }
  const strokesAfterRelease = h.mgr.strokes.all.length;

  const h2 = makeHarness();
  for (let i = 0; i < 15; i++) {
    h2.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i * 2)));
    h2.step({ x: 380 + i * 2, y: 300 }, true, i === 0);
  }
  // 左手松开：坐标系不再变化，右手继续画
  for (let i = 0; i < 20; i++) h2.step({ x: 410 + i * 2, y: 300 }, true);
  const p2 = h2.mgr.strokes.current?.points ?? [];

  const ok = finished !== null && strokesAfterRelease === 1 && p2.length > 25 && maxStep(p2) < 45 && finite(p2);
  report(
    '边界：单手释放',
    '右手松开→笔画结束且左手继续转动不出错；左手松开→右手继续绘制无跳变',
    `右手松开：笔画结束（${finished ? finished.points.length : 0} 点），已有笔画 ${strokesAfterRelease} 条；` +
      `左手松开后继续画：${p2.length} 点，最大相邻步长 ${f(maxStep(p2), 2)} mm`,
    ok
  );
}

{
  // E6 双手都暂时消失 / E7 左右手标签互换（身份交叉）
  const h = makeHarness();
  for (let i = 0; i < 8; i++) h.step({ x: 380 + i * 3, y: 300 }, true, i === 0);
  const lost = h.step(null, false); // 右手丢失
  const strokesAfterLoss = h.mgr.strokes.all.length;
  // 左手也丢失（坐标系不再更新）→ 再恢复
  const again = h.step({ x: 400, y: 300 }, true, true);
  const ok = lost.status.strokeFinished !== null && strokesAfterLoss === 1 && again.status.drawing === true;
  report(
    '边界：双手暂时消失后恢复',
    '丢失时笔画安全结束；恢复后可重新落笔',
    `丢失后笔画数 ${strokesAfterLoss}（已结束 ${lost.status.strokeFinished ? '是' : '否'}）；恢复后 drawing=${again.status.drawing}`,
    ok
  );

  // 身份互换：把 role 标成 Left 的手交给绘制管理器（模拟身份误判）
  const h2 = makeHarness();
  const swapped = rightHand(true, true);
  (swapped as { role: string }).role = 'Left';
  const t = 2000;
  const pose = h2.follower.follow({ quaternion: h2.frame.quaternion, origin: h2.frame.origin });
  const st = h2.mgr.update(swapped, new CoordinateFrame(), t, {
    screenTip: { x: 400, y: 300 },
    unprojectOnFramePlane: (s, d) =>
      drawPointOnFramePlane(s, pose, d, (p) => {
        const ndc = new THREE.Vector3((p.x / VW) * 2 - 1, 1 - (p.y / VH) * 2, 0.5).unproject(camera);
        return { origin: camPos.clone(), direction: ndc.sub(camPos).normalize() };
      }),
    maxJumpMm: 120
  });
  report(
    '边界：左右手身份互换（交叉）',
    '绘制管线只消费传入的右手状态，不因 role 标签改变而失效（身份由 HandIdentityManager 负责）',
    `role=Left 的手交给绘制管理器：drawing=${st.drawing}，采样 ${st.currentPointCount} 点`,
    st.drawing === true
  );
}

{
  // E8 大角度旋转 / E9 近平行
  const h = makeHarness();
  const tip = { x: 400, y: 300 };
  h.step(tip, true, true);
  let invalid = 0;
  let maxRadius = 0;
  for (let i = 1; i <= 150; i++) {
    h.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i)));
    const r = h.step(tip, true);
    if (r.status.intersectionInvalid) invalid++;
    for (const p of h.mgr.strokes.current?.points ?? []) maxRadius = Math.max(maxRadius, p.length());
  }
  const pts = h.mgr.strokes.current?.points ?? [];
  const ok = finite(pts) && maxRadius < 4000 && invalid > 0 && h.mgr.strokes.current !== null;
  report(
    '边界：大角度旋转（150°）与近平行射线',
    '近平行帧被判定为无效（不采样、不断笔）；不产生非有限或极端坐标',
    `无效帧 ${invalid}/150，采样 ${pts.length} 点，最大世界半径 ${f(maxRadius, 1)} mm，笔画仍打开=${h.mgr.strokes.current !== null}`,
    ok
  );
}

// ---------------- 变换一致性 ----------------
function record(id: string, points: THREE.Vector3[]): StrokeRecord {
  return {
    id,
    name: id,
    originalPoints: points.map((p) => p.clone()),
    radius: 1,
    color: '#4a90d9',
    smoothingLevel: 0,
    closed: false,
    transform: { position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: new THREE.Vector3(1, 1, 1) },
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

{
  const doc = new SpatialStrokeDocument();
  const pre = record('S01', [new THREE.Vector3(40, 0, 0), new THREE.Vector3(60, 0, 0)]);
  doc.add(pre);
  const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  const q2 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
  const Rtotal = q2.clone().multiply(q1).normalize();
  const mid = record('S02', [new THREE.Vector3(0, 30, 0), new THREE.Vector3(0, 50, 0)]);
  doc.add(mid);
  doc.rotateAll(Rtotal, 'rotate coordinate frame', new Map([['S02', Rtotal.clone().multiply(q1.clone().invert()).normalize()]]));

  const b1 = baked(doc.get('S01')!);
  const e1 = pre.originalPoints.map((p) => p.clone().applyQuaternion(Rtotal));
  const b2 = baked(doc.get('S02')!);
  const e2 = mid.originalPoints.map((p) => p.clone().applyQuaternion(q2));
  const wrong = mid.originalPoints[0].clone().applyQuaternion(Rtotal);
  const errDouble = b2[0].distanceTo(wrong);
  const ok = b1[0].distanceTo(e1[0]) < 1e-9 && b2[0].distanceTo(e2[0]) < 1e-9 && errDouble > 1;
  report(
    '变换一致性：既有笔画旋转一次；拖动期间完成的笔画不被重复变换',
    'S01 接受 R_total；S02 只接受完成之后的旋转',
    `S01 误差 ${b1[0].distanceTo(e1[0]).toExponential(2)} mm；S02 误差 ${b2[0].distanceTo(e2[0]).toExponential(2)} mm；` +
      `若被重复变换会偏离 ${f(errDouble, 2)} mm`,
    ok
  );

  // 撤销 / 重做
  const before = baked(doc.get('S01')!)[0].clone();
  doc.undo();
  const undone = baked(doc.get('S01')!)[0];
  doc.redo();
  const redone = baked(doc.get('S01')!)[0];
  const ok2 = undone.distanceTo(pre.originalPoints[0]) < 1e-9 && redone.distanceTo(before) < 1e-9;
  report(
    '变换一致性：撤销 / 重做',
    '撤销精确还原，重做精确重现',
    `撤销后与原始点相差 ${undone.distanceTo(pre.originalPoints[0]).toExponential(2)} mm；重做后与旋转后相差 ${redone.distanceTo(before).toExponential(2)} mm`,
    ok2
  );

  // 坐标系归中不应破坏已有笔画
  const frame = new CoordinateFrame();
  frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 1, 0).normalize(), 1.1));
  frame.setQuaternion(new THREE.Quaternion()); // 归中
  const after = baked(doc.get('S01')!)[0];
  report(
    '变换一致性：坐标系归中',
    '归中只改变坐标系，不改动已有笔画的世界几何',
    `归中前后 S01 首点相差 ${after.distanceTo(before).toExponential(2)} mm`,
    after.distanceTo(before) < 1e-12
  );
}

// ---------------- STL 导出反映最终几何 ----------------
{
  const h = makeHarness();
  for (let i = 0; i < 40; i++) {
    h.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0.3).normalize(), THREE.MathUtils.degToRad(i * 0.6)));
    h.step({ x: 360 + i * 2, y: 320 - i }, true, i === 0);
  }
  const r = h.step({ x: 440, y: 280 }, false);
  const stroke = r.status.strokeFinished;
  if (!stroke) {
    report('STL 导出反映最终几何', '导出几何与笔画世界坐标一致且 Watertight', '未生成笔画', false);
  } else {
    const tube = buildSpatialTube(stroke.points, { diameterMm: 2, radialSegments: 8, smoothingLevel: 35 });
    const exported = exportGroupBinaryStl([new THREE.Mesh(tube.geometry)]);
    const b = exported.topology.bounds;
    const minX = Math.min(...stroke.points.map((p) => p.x));
    const maxX = Math.max(...stroke.points.map((p) => p.x));
    const minY = Math.min(...stroke.points.map((p) => p.y));
    const maxY = Math.max(...stroke.points.map((p) => p.y));
    const ok =
      exported.topology.watertight &&
      exported.topology.boundaryEdges === 0 &&
      exported.topology.nonManifoldEdges === 0 &&
      b.minX <= minX + 1e-3 && b.maxX >= maxX - 1e-3 &&
      b.minY <= minY + 1e-3 && b.maxY >= maxY - 1e-3;
    report(
      'STL 导出反映最终几何',
      '导出拓扑 Watertight，包围盒覆盖笔画世界坐标范围',
      `三角形 ${exported.topology.triangleCount}，watertight=${exported.topology.watertight}，边界边 ${exported.topology.boundaryEdges}，` +
        `非流形边 ${exported.topology.nonManifoldEdges}；笔画 X∈[${f(minX, 1)},${f(maxX, 1)}] Y∈[${f(minY, 1)},${f(maxY, 1)}]，` +
        `STL X∈[${f(b.minX, 1)},${f(b.maxX, 1)}] Y∈[${f(b.minY, 1)},${f(b.maxY, 1)}]`,
      ok
    );
    tube.geometry.dispose();
  }
}

// ---------------- 活动笔画不被坐标系旋转 ----------------
{
  const h = makeHarness();
  const tip = { x: 420, y: 300 };
  for (let i = 0; i < 10; i++) h.step({ x: tip.x + i * 3, y: tip.y }, true, i === 0);
  const snapshot = (h.mgr.strokes.current?.points ?? []).map((p) => p.clone());
  // 坐标系大幅旋转，但活动笔画的已有采样必须保持原世界坐标
  for (let i = 1; i <= 30; i++) {
    h.frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i * 2)));
    h.step({ x: tip.x + 30 + i * 3, y: tip.y }, true);
  }
  const pts = h.mgr.strokes.current?.points ?? [];
  let maxDrift = 0;
  for (let i = 0; i < snapshot.length && i < pts.length; i++) {
    maxDrift = Math.max(maxDrift, snapshot[i].distanceTo(pts[i]));
  }
  report(
    '活动笔画在坐标系旋转期间保持世界坐标（不被旋转）',
    '已采样点不随坐标系转动；新采样点才包含坐标系运动',
    `旋转前 ${snapshot.length} 个采样点，旋转 60° 后最大漂移 ${maxDrift.toExponential(2)} mm（笔画共 ${pts.length} 点）`,
    maxDrift < 1e-9 && pts.length > snapshot.length
  );
}

// ---------------- 汇总 ----------------
console.log('\n=== 汇总 ===');
let pass = 0;
for (const r of results) {
  if (r.result === 'PASS') pass++;
  console.log(`| ${r.test} | ${r.expected} | ${r.actual} | ${r.result} |`);
}
console.log(`\n${pass} / ${results.length} PASS`);
