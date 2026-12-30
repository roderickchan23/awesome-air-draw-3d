import { describe, it } from 'node:test';
import * as THREE from 'three';
import { expect } from './assertHelpers';
import { AxisGrabController, type AxisGrabInput } from '../src/spatial/AxisGrabController';
import { HandStateManager } from '../src/camera/HandStateManager';
import type { DetectedHand } from '../src/camera/BimanualTypes';

/**
 * V2.3.4 抓轴跟踪中断回归测试。
 *
 * 背景：HandStateManager 有 350ms 的跟踪宽限期（tracking = 'held'），
 * 但旧版 AxisGrabController 只要拿不到关键点（mid === null）就立刻释放已抓住的轴，
 * 导致一次偶发丢帧就把正在进行的旋转打断。
 *
 * 期望行为：
 *  1) 短暂中断不释放已抓住的轴；
 *  2) 中断期间旋转被冻结（delta = null），旋转状态保留；
 *  3) 同一只手重新出现后继续拖动；
 *  4) 重新捕获时重置拖动参考，不产生突然的旋转跳变；
 *  5) 宽限期到期或用户真正松开捏合才释放；
 *  6) 左右手各自独立。
 */

const VW = 800;
const VH = 600;
const CAM_DIST = 500;
const AXIS_LEN = 60;

type Pt = { x: number; y: number };

interface Rig {
  origin: Pt;
  endpoints: Record<'x' | 'y' | 'z', Pt>;
  screenOf: (w: THREE.Vector3) => Pt;
  make: (
    pinch: boolean,
    thumb: Pt | null,
    index: Pt | null,
    extra?: { trackingAvailable?: boolean; trackingLostForMs?: number; timeSec?: number }
  ) => AxisGrabInput;
}

function makeRig(q: THREE.Quaternion = new THREE.Quaternion()): Rig {
  const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
  camera.position.set(0, 0, CAM_DIST);
  camera.up.set(0, 1, 0);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  const screenOf = (w: THREE.Vector3): Pt => {
    const v = w.clone().project(camera);
    return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
  };
  const endpoints = {
    x: screenOf(new THREE.Vector3(1, 0, 0).applyQuaternion(q).multiplyScalar(AXIS_LEN)),
    y: screenOf(new THREE.Vector3(0, 1, 0).applyQuaternion(q).multiplyScalar(AXIS_LEN)),
    z: screenOf(new THREE.Vector3(0, 0, 1).applyQuaternion(q).multiplyScalar(AXIS_LEN))
  };
  const origin = screenOf(new THREE.Vector3(0, 0, 0));
  return {
    origin,
    endpoints,
    screenOf,
    make: (pinch, thumb, index, extra = {}) => ({
      pinch,
      thumb,
      index,
      origin,
      endpoints,
      trackingAvailable: extra.trackingAvailable ?? true,
      trackingLostForMs: extra.trackingLostForMs,
      timeSec: extra.timeSec
    })
  };
}

const rig = makeRig();

/** 以捏合中点 mid 喂一帧（两指尖分别在中点左右 4px）。 */
function pinchAt(mid: Pt, timeSec?: number, extra?: { trackingAvailable?: boolean; trackingLostForMs?: number }): AxisGrabInput {
  return rig.make(true, { x: mid.x - 4, y: mid.y }, { x: mid.x + 4, y: mid.y }, { timeSec, ...extra });
}

/** 模拟「手部丢失」的一帧：没有关键点，跟踪不可用。 */
function lostFrame(timeSec: number, lostForMs: number, pinch = true): AxisGrabInput {
  return rig.make(pinch, null, null, { trackingAvailable: false, trackingLostForMs: lostForMs, timeSec });
}

function axisOf(frame: THREE.Quaternion, axis: 'x' | 'y' | 'z'): THREE.Vector3 {
  const v = axis === 'x'
    ? new THREE.Vector3(1, 0, 0)
    : axis === 'y'
      ? new THREE.Vector3(0, 1, 0)
      : new THREE.Vector3(0, 0, 1);
  return v.applyQuaternion(frame);
}

/** 合成一只手：21 个归一化 landmark，掌宽与捏合距离可控。 */
function makeHand(opts: { palmWidth: number; pinchDistance: number; cx?: number; cy?: number }): DetectedHand {
  const cx = opts.cx ?? 0.4;
  const cy = opts.cy ?? 0.5;
  const lm = new Array(21).fill(0).map(() => ({ x: cx, y: cy, z: 0, visibility: 1 }));
  const set = (i: number, x: number, y: number): void => {
    lm[i] = { x, y, z: 0, visibility: 1 };
  };
  set(0, cx, cy + 0.14);                                   // 腕
  set(1, cx - 0.03, cy + 0.11);
  set(2, cx - 0.04, cy + 0.08);
  set(3, cx - 0.035, cy + 0.05);
  set(4, cx - opts.pinchDistance / 2, cy - 0.02);           // 拇指尖
  set(5, cx - opts.palmWidth / 2, cy);                     // 掌根左
  set(6, cx - opts.palmWidth / 2, cy - 0.04);
  set(7, cx - opts.pinchDistance / 2 + 0.01, cy - 0.06);
  set(8, cx + opts.pinchDistance / 2, cy - 0.02);           // 食指尖
  set(9, cx - opts.palmWidth * 0.1, cy - 0.01);
  set(10, cx - opts.palmWidth * 0.1, cy - 0.05);
  set(11, cx - opts.palmWidth * 0.1, cy - 0.08);
  set(12, cx - opts.palmWidth * 0.1, cy - 0.02);
  set(13, cx + opts.palmWidth * 0.25, cy);
  set(14, cx + opts.palmWidth * 0.25, cy - 0.04);
  set(15, cx + opts.palmWidth * 0.25, cy - 0.07);
  set(16, cx + opts.palmWidth * 0.25, cy - 0.01);
  set(17, cx + opts.palmWidth / 2, cy);                     // 掌根右
  set(18, cx + opts.palmWidth * 0.4, cy - 0.03);
  set(19, cx + opts.palmWidth * 0.4, cy - 0.06);
  set(20, cx + opts.palmWidth * 0.4, cy - 0.01);
  return {
    landmarks: lm,
    worldLandmarks: null,
    handedness: 'Left',
    handednessConfidence: 0.95,
    timestamp: performance.now()
  };
}

describe('V2.3.4 抓轴：短暂跟踪中断不释放', () => {
  it('中断 < 350ms：保留轴、冻结旋转、不释放', () => {
    const ctrl = new AxisGrabController();
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };
    const grab = ctrl.update(pinchAt(mid, 0));
    expect(grab.justGrabbed).toBe(true);
    expect(grab.grabbedAxis).toBe('x');

    let t = 0;
    for (let i = 1; i <= 12; i++) {
      t = i * 0.016;
      const res = ctrl.update(lostFrame(t, i * 16));
      expect(res.grabbedAxis).toBe('x');       // 轴仍在手上
      expect(res.delta).toBe(null);            // 旋转被冻结
      expect(res.justReleased).toBe(false);    // 没有被释放
      expect(res.hoverAxis).toBe(null);
    }
    expect(ctrl.trackingInterrupted).toBe(true);
  });

  it('中断期间不产生任何旋转（坐标系保持不变）', () => {
    const ctrl = new AxisGrabController();
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };
    ctrl.update(pinchAt(mid, 0));
    const frame = new THREE.Quaternion();
    for (let i = 1; i <= 10; i++) {
      const res = ctrl.update(lostFrame(i * 0.016, i * 16));
      if (res.delta) frame.premultiply(res.delta).normalize();
    }
    expect(frame.angleTo(new THREE.Quaternion())).toBeLessThan(1e-9);
  });
});

describe('V2.3.4 抓轴：350ms 内恢复', () => {
  it('重新捕获后继续拖动，且捕获帧本身不产生旋转跳变', () => {
    const ctrl = new AxisGrabController();
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };
    ctrl.update(pinchAt(mid, 0));
    // 拖动一小段，产生真实旋转
    const frame = new THREE.Quaternion();
    const drag = ctrl.update(pinchAt({ x: mid.x, y: mid.y + 40 }, 0.016));
    expect(drag.delta === null).toBe(false);
    if (drag.delta) frame.premultiply(drag.delta).normalize();
    const axisBefore = axisOf(frame, 'x').clone();

    // 中断 200ms（< 350ms 宽限期）
    for (let i = 1; i <= 12; i++) {
      const res = ctrl.update(lostFrame(0.016 * (i + 1), i * 16));
      expect(res.grabbedAxis).toBe('x');
    }

    // 重新捕获（手已经移动到别处）
    const recovered = ctrl.update(pinchAt({ x: mid.x + 10, y: mid.y + 70 }, 0.3));
    expect(recovered.grabbedAxis).toBe('x');
    expect(recovered.justReleased).toBe(false);
    expect(recovered.delta).toBe(null); // 恢复帧不旋转 → 无跳变
    expect(ctrl.trackingInterrupted).toBe(false);
    const axisAfter = axisOf(frame, 'x');
    expect(axisAfter.distanceTo(axisBefore)).toBeLessThan(1e-9); // 坐标系完全没动

    // 继续拖动 → 恢复驱动旋转
    const resumed = ctrl.update(pinchAt({ x: mid.x + 10, y: mid.y + 110 }, 0.32));
    expect(resumed.delta === null).toBe(false);
    expect(resumed.grabbedAxis).toBe('x');
  });

  it('恢复瞬间用户已松开捏合 → 释放', () => {
    const ctrl = new AxisGrabController();
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };
    ctrl.update(pinchAt(mid, 0));
    for (let i = 1; i <= 5; i++) ctrl.update(lostFrame(i * 0.016, i * 16));
    const back = rig.make(false, { x: mid.x - 4, y: mid.y }, { x: mid.x + 4, y: mid.y }, { timeSec: 0.2 });
    const res = ctrl.update(back);
    expect(res.justReleased).toBe(true);
    expect(res.grabbedAxis).toBe(null);
  });
});

describe('V2.3.4 抓轴：丢失超过宽限期', () => {
  it('超过 350ms → 释放（按“松开”流程提交旋转）', () => {
    const ctrl = new AxisGrabController();
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };
    ctrl.update(pinchAt(mid, 0));
    let res = ctrl.update(lostFrame(0.016, 16));
    expect(res.grabbedAxis).toBe('x');
    for (let i = 2; i <= 30; i++) {
      res = ctrl.update(lostFrame(i * 0.016, i * 16));
      if (i * 16 >= 350) {
        expect(res.justReleased).toBe(true);
        expect(res.grabbedAxis).toBe(null);
        break;
      }
      expect(res.grabbedAxis).toBe('x');
    }
    expect(ctrl.grabbedAxis).toBe(null);
  });

  it('未提供 trackingLostForMs 时用控制器自身计时（timeSec）判定超时', () => {
    const ctrl = new AxisGrabController();
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };
    ctrl.update(pinchAt(mid, 0));
    // 不给 trackingLostForMs，仅用 timeSec 推进
    let released = false;
    for (let i = 1; i <= 40; i++) {
      const res = ctrl.update(rig.make(true, null, null, { trackingAvailable: false, timeSec: i * 0.016 }));
      if (res.justReleased) {
        released = true;
        break;
      }
    }
    expect(released).toBe(true);
    expect(ctrl.grabbedAxis).toBe(null);
  });

  it('中断期间捏合状态变为 false：宽限期内不提前释放，超时后释放', () => {
    const ctrl = new AxisGrabController();
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };
    ctrl.update(pinchAt(mid, 0));
    // 上游手势状态机在手丢失时也会把 pinch 置为 false（此时不可信）
    let res = ctrl.update(lostFrame(0.016, 16, false));
    expect(res.justReleased).toBe(false);
    expect(res.grabbedAxis).toBe('x');
    for (let i = 2; i <= 30; i++) {
      res = ctrl.update(lostFrame(i * 0.016, i * 16, false));
      if (i * 16 >= 350) break;
    }
    expect(res.justReleased).toBe(true);
    expect(ctrl.grabbedAxis).toBe(null);
  });
});

describe('V2.3.4 抓轴：左右手独立', () => {
  it('左手丢失时右手状态不受影响，且抓轴保持', () => {
    const left = new HandStateManager('Left', { startThreshold: 0.28, releaseThreshold: 0.42 });
    const right = new HandStateManager('Right', { startThreshold: 0.28, releaseThreshold: 0.42 });
    left.configure({ startThreshold: 0.28, releaseThreshold: 0.42 }, { minCutoff: 1.0, beta: 0.02, dCutoff: 0.4 });
    right.configure({ startThreshold: 0.28, releaseThreshold: 0.42 }, { minCutoff: 1.0, beta: 0.02, dCutoff: 0.4 });
    const ctrl = new AxisGrabController();
    const hand = makeHand({ palmWidth: 0.08, pinchDistance: 0.01 });
    const mid = { x: rig.origin.x + 70, y: rig.origin.y };

    // 左手持续可见：抓住 X 轴
    const leftState = left.update(hand, 1000);
    expect(leftState.detected).toBe(true);
    expect(leftState.pinch.pinching).toBe(true);
    ctrl.update(pinchAt(mid, 0));

    // 左手丢失 200ms（宽限期内），右手一直在线
    const rightState = right.update(hand, 1000);
    expect(rightState.detected).toBe(true);
    const leftLost = left.update(null, 1200);
    expect(leftLost.detected).toBe(false);
    expect(leftLost.tracking).toBe('held');
    expect(leftLost.trackingLost).toBe(true);
    expect(leftLost.heldMs).toBe(200);
    expect(right.update(hand, 1200).detected).toBe(true);
    expect(right.update(hand, 1200).pinch.pinching).toBe(true);

    const res = ctrl.update(lostFrame(0.016, 200));
    expect(res.grabbedAxis).toBe('x');
    expect(res.delta).toBe(null);
  });

  it('HandStateManager：宽限期内保持 tracking=held 且 pinch 保持捏合，超过宽限期才 lost', () => {
    const mgr = new HandStateManager('Left', { startThreshold: 0.28, releaseThreshold: 0.42 });
    mgr.configure({ startThreshold: 0.28, releaseThreshold: 0.42, graceMs: 350 }, { minCutoff: 1.0, beta: 0.02, dCutoff: 0.4 });
    const hand = makeHand({ palmWidth: 0.08, pinchDistance: 0.01 });
    expect(mgr.update(hand, 1000).pinch.pinching).toBe(true);

    const held = mgr.update(null, 1200);
    expect(held.tracking).toBe('held');
    expect(held.trackingLost).toBe(true);
    expect(held.pinch.pinching).toBe(true); // 宽限期内不打断笔画
    expect(held.pinch.trackingLost).toBe(true);

    const lost = mgr.update(null, 1400);
    expect(lost.tracking).toBe('lost');
    expect(lost.trackingLost).toBe(false);
    expect(lost.pinch.pinching).toBe(false);
  });
});
