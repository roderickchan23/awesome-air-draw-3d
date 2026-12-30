/**
 * 独立审计脚本（不修改源码）：复现「深度估算使用 worldLandmarks（米制、距离无关）测量掌宽」
 * 导致深度与距离无关、以及「标定存归一化宽度 / 估算用米制宽度」的单位不一致问题。
 */
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { SpatialDrawingManager } from '../../src/spatial/SpatialDrawingManager';
import { CoordinateFrame } from '../../src/spatial/CoordinateFrame';
import { palmWidth } from '../../src/spatial/PalmOrientation';
import { NO_HAND_STATE } from '../../src/camera/GestureDetector';
import type { HandRuntimeState } from '../../src/camera/HandStateManager';

const ASPECT = 4 / 3;

/** 生成一只手：归一化 landmark（随距离放大）+ 米制 world landmark（手局部坐标，与距离无关）。 */
function hand(normScale: number, worldWidth = 0.08): HandRuntimeState {
  const cx = 0.5;
  const cy = 0.5;
  const w = 0.08 * normScale;
  const mk = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });
  const lm: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) =>
    mk(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002)
  );
  lm[0] = mk(cx, cy + 0.08);
  lm[5] = mk(cx - w / 2, cy);
  lm[9] = mk(cx, cy - 0.05);
  lm[17] = mk(cx + w / 2, cy);
  lm[4] = mk(cx - 0.002, cy - 0.02);
  lm[8] = mk(cx + 0.002, cy - 0.02);

  // MediaPipe world landmarks：米制、以手几何中心为原点，与相机距离无关
  const wm = Array.from({ length: 21 }, (_, i) => ({ x: 0, y: 0, z: 0 }));
  wm[0] = { x: 0, y: -0.09, z: 0 };
  wm[5] = { x: -worldWidth / 2, y: 0, z: 0 };
  wm[9] = { x: 0, y: -0.05, z: 0 };
  wm[17] = { x: worldWidth / 2, y: 0, z: 0 };
  wm[4] = { x: -0.005, y: -0.02, z: 0 };
  wm[8] = { x: 0.005, y: -0.02, z: 0 };
  for (let i = 0; i < 21; i++) {
    if (wm[i].x === 0 && wm[i].y === 0) wm[i] = { x: 0.01 * (i % 5), y: 0.01 * Math.floor(i / 5), z: 0 };
  }

  return {
    role: 'Right',
    tracking: 'detected',
    detected: true,
    trackingLost: false,
    heldMs: 0,
    pinch: { ...NO_HAND_STATE, pinching: false, handDetected: true },
    tip: { x: cx, y: cy },
    worldLandmarks: wm as unknown as NormalizedLandmark[],
    landmarks: lm,
    handednessConfidence: 0.95,
    timestamp: 0
  };
}

const mgr = new SpatialDrawingManager();
const frame = new CoordinateFrame();

// —— 标定：V2Controller 用的是归一化 landmark 的掌宽（lastPalmWidth = palmWidth(landmarks)）——
const refHand = hand(1); // 参考距离：归一化掌宽 0.08
const refWidthNorm = palmWidth(refHand.landmarks as unknown as { x: number; y: number }[], ASPECT);
mgr.depthEstimator.calibrateReference(refWidthNorm, 120);
const nearWidthNorm = palmWidth(hand(2).landmarks as unknown as { x: number; y: number }[], ASPECT); // 近处：归一化掌宽 0.16
mgr.depthEstimator.calibrateNear(nearWidthNorm, 60);

console.log('标定: w_ref(归一化)=', refWidthNorm.toFixed(4), ' w_near(归一化)=', nearWidthNorm.toFixed(4));
console.log('拟合指数 p =', mgr.depthEstimator.fittedExponent.toFixed(4), '（解析解', (Math.log(0.5) / Math.log(0.625)).toFixed(4), '）');

// —— 估算：SpatialDrawingManager 传的是 worldLandmarks 的掌宽（米制）——
const widthMetric = palmWidth(hand(1).worldLandmarks as unknown as { x: number; y: number }[], ASPECT);
const widthNormNear = palmWidth(hand(2).landmarks as unknown as { x: number; y: number }[], ASPECT);
console.log('估算实际使用的掌宽（worldLandmarks，米制）=', widthMetric.toFixed(4), 'm；此时归一化掌宽应为', widthNormNear.toFixed(4));

let t = 0;
const step = (h: HandRuntimeState): number => {
  for (let i = 0; i < 40; i++) {
    t += 16.67;
    mgr.update(h, frame, t, {});
  }
  return mgr.depthEstimator.state ? 0 : 0;
};

// 参考距离
const far = hand(1);
step(far);
const farDepth = mgr.depthEstimator.estimate(widthMetric, 1, 9999, { nearBoundaryMm: 10, farBoundaryMm: 400 }).depthMm;
console.log('参考距离（归一化掌宽 0.08 / 米制 0.08）→ 深度 =', farDepth.toFixed(1), 'mm');

// 近一倍的距离：归一化掌宽翻倍，但 worldLandmarks 掌宽不变
const near = hand(2);
step(near);
const nearDepthActual = mgr.depthEstimator.estimate(widthMetric, 1, 99999, { nearBoundaryMm: 10, farBoundaryMm: 400 }).depthMm;
console.log('近一倍距离（米制掌宽仍 0.08）→ 深度 =', nearDepthActual.toFixed(1), 'mm  ← 与距离无关');
const nearDepthIfNormalized = mgr.depthEstimator.estimate(widthNormNear, 1, 999999, { nearBoundaryMm: 10, farBoundaryMm: 400 }).depthMm;
console.log('若改用归一化掌宽 0.16 → 深度 =', nearDepthIfNormalized.toFixed(1), 'mm（符合标定：应为 60mm）');
