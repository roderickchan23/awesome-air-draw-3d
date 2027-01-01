/**
 * V2.6 左手双指捏合缩放（pinch-spread）测试。
 * - 度量：归一化拇指-食指间距 d = dist(4,8)÷掌宽(5,17)（画幅修正），与抓轴捏合同口径
 * - 手势：PINCHED ⇄ SPREAD 滞后双态；慢速相位（带内穿越 ≥ slowPhaseSec）触发一次缩放
 *   （PINCHED→SPREAD = 放大 ×0.8；SPREAD→PINCHED = 缩小 ÷0.8，互逆）；
 *   快速相位 = 准备动作不触发（快速捏合后再慢慢张开 → 只识别为放大）。
 * - 轴优先：拖轴中 / 捏合点压在轴上 → 状态机复位不缩放。
 * - 真实控制器集成 + 全真实管线（BimanualGestureManager）。
 */
import { describe, it, before, after } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import {
  HandZoomController, CAMERA_MIN_FACTOR, CAMERA_MAX_FACTOR, MIN_PALM_SCALE,
  type ZoomEvent, type HandZoomUpdateResult
} from '../src/spatial/HandZoomController';
import { AxisGrabController, type AxisGrabInput } from '../src/spatial/AxisGrabController';
import { BimanualGestureManager } from '../src/camera/BimanualGestureManager';
import { V2Controller, type V2Host } from '../src/v2/V2Controller';
import { DEFAULT_SETTINGS } from '../src/utils/Constants';
import type { BimanualFrame, DetectedHand } from '../src/camera/BimanualTypes';
import type { CameraManager } from '../src/camera/CameraManager';
import type { HandTracker } from '../src/camera/HandTracker';
import type { CameraOverlayWorkspace } from '../src/ui/CameraOverlayWorkspace';
import type { FrameAxis } from '../src/spatial/CoordinateFrame';
import { FRAME_GIZMO_SIZE } from '../src/spatial/CoordinateFrame';

// =====================================================================
// 合成手（确定性）：掌宽固定 0.18，d = 归一化拇指-食指间距
// =====================================================================

const WX = 0.5;
const WY = 0.55;
const PALM_HALF = 0.09;

function lm(x: number, y: number): NormalizedLandmark {
  return { x, y, z: 0, visibility: 0.99 };
}

/** aspect=1 时 d = dist(4,8) ÷ dist(5,17) 恰为参数值。 */
function makePinchLM(d: number): NormalizedLandmark[] {
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, () => lm(WX, WY));
  l[0] = lm(WX, WY + 0.10);
  l[5] = lm(WX - PALM_HALF, WY);
  l[9] = lm(WX, WY - 0.08);
  l[17] = lm(WX + PALM_HALF, WY);
  const gap = d * 0.18;
  l[4] = lm(WX - gap / 2, WY - 0.06);
  l[8] = lm(WX + gap / 2, WY - 0.06);
  return l;
}

/** 围绕手腕缩放合成手（模拟手远离 / 极小投影）。 */
function scalePinchLM(l: NormalizedLandmark[], s: number): NormalizedLandmark[] {
  return l.map((p) => lm(WX + (p.x - WX) * s, WY + (p.y - WY) * s));
}

// =====================================================================
// 驱动辅助
// =====================================================================

interface DriveFrame {
  /** 归一化拇指-食指间距（null = 无手）。 */
  d: number | null;
  /** 覆盖 landmarks（NaN / 极小掌宽 / 平移跳变等质量门控测试用）。 */
  landmarks?: NormalizedLandmark[];
  dt?: number;
  heldMs?: number;
  detected?: boolean;
  conf?: number;
  axisDrag?: boolean;
  axisHover?: boolean;
  pinching?: boolean;
}

interface DriveResult {
  events: ZoomEvent[];
  eventCount: number;
  last: HandZoomUpdateResult;
  /** 模拟相机距离（叠加 overlay 夹紧）。 */
  dist: number;
  framesWithZoom: number;
  resetCount: number;
  /** 事件帧的 sequenceId 序列。 */
  sequenceIds: number[];
}

let DRIVE_T_SEC = 10;

function drive(ctl: HandZoomController, frames: DriveFrame[], startDist = 200): DriveResult {
  const min = 200 * CAMERA_MIN_FACTOR;
  const max = 200 * CAMERA_MAX_FACTOR;
  let dist = Math.min(max, Math.max(min, startDist));
  let last: HandZoomUpdateResult | null = null;
  const events: ZoomEvent[] = [];
  const sequenceIds: number[] = [];
  let framesWithZoom = 0;
  let resetCount = 0;
  let tMs = DRIVE_T_SEC * 1000;
  for (const f of frames) {
    tMs += (f.dt ?? 1 / 60) * 1000;
    const landmarks = f.landmarks ?? (f.d === null ? null : makePinchLM(f.d));
    last = ctl.update({
      hand: landmarks === null
        ? null
        : {
            detected: f.detected ?? true,
            heldMs: f.heldMs ?? 0,
            landmarks,
            handednessConfidence: f.conf ?? 0.95
          },
      axisDragActive: f.axisDrag ?? false,
      axisHover: f.axisHover ?? false,
      pinching: f.pinching ?? false,
      dtSec: f.dt ?? 1 / 60,
      timeSec: tMs / 1000,
      videoAspect: 1
    });
    if (last.event) {
      events.push(last.event);
      sequenceIds.push(last.sequenceId);
    }
    if (last.justReset) resetCount++;
    if (last.zoomFactor !== 1) framesWithZoom++;
    dist = Math.min(max, Math.max(min, dist * last.zoomFactor));
  }
  DRIVE_T_SEC = tMs / 1000;
  return { events, eventCount: events.length, last: last!, dist, framesWithZoom, resetCount, sequenceIds };
}

const F60 = 1 / 60;

function holdD(d: number | null, ms: number, dt = F60, extra: Partial<DriveFrame> = {}): DriveFrame[] {
  return Array.from({ length: Math.max(1, Math.round(ms / 1000 / dt)) }, () => ({ d, dt, ...extra }));
}

function rampD(from: number, to: number, ms: number, dt = F60): DriveFrame[] {
  const n = Math.max(1, Math.round(ms / 1000 / dt));
  return Array.from({ length: n }, (_, i) => ({ d: from + ((to - from) * (i + 1)) / n, dt }));
}

// 相位时长（V2.7：原始间距计时，无滤波滞后；slowPhaseSec=400ms，dwell=200ms）：
// 慢速 1200ms 全行程 → 带内穿越(0.40↔0.80) ≈ 480ms ≥ 400ms；快速 120ms → 带内 ≈ 48ms ≪ 400ms。
const SLOW_MS = 1200;
const FAST_MS = 120;
const SPREAD_D = 1.1;
const PINCH_D = 0.10;

/** SPREAD 基线（先建立稳定张开态，无事件）。 */
const baseSpread = (): DriveFrame[] => holdD(SPREAD_D, 160);
/** PINCHED 基线。 */
const basePinched = (): DriveFrame[] => holdD(PINCH_D, 160);
/** 快速捏合（准备动作）：SPREAD → PINCHED。 */
const fastClose = (): DriveFrame[] => [...rampD(SPREAD_D, PINCH_D, FAST_MS), ...holdD(PINCH_D, 150)];
/** 慢速捏合（缩小）：SPREAD → PINCHED。 */
const slowClose = (): DriveFrame[] => [...rampD(SPREAD_D, PINCH_D, SLOW_MS), ...holdD(PINCH_D, 500)];
/** 快速张开：PINCHED → SPREAD。 */
const fastOpen = (): DriveFrame[] => [...rampD(PINCH_D, SPREAD_D, FAST_MS), ...holdD(SPREAD_D, 150)];
/** 慢速张开（放大）：PINCHED → SPREAD。 */
const slowOpen = (): DriveFrame[] => [...rampD(PINCH_D, SPREAD_D, SLOW_MS), ...holdD(SPREAD_D, 500)];

// =====================================================================
// 状态基线与度量
// =====================================================================
describe('V2.6 捏合状态与度量', () => {
  it('1. 基线：初始 d 判 PINCHED / SPREAD 均不触发；滞后带内保持 UNKNOWN', () => {
    const a = drive(new HandZoomController(), holdD(PINCH_D, 200));
    expect(a.last.pose).toBe('PINCHED');
    expect(a.eventCount).toBe(0);
    const b = drive(new HandZoomController(), holdD(SPREAD_D, 200));
    expect(b.last.pose).toBe('SPREAD');
    expect(b.eventCount).toBe(0);
    const c = drive(new HandZoomController(), holdD(0.55, 200));
    expect(c.last.pose).toBe('UNKNOWN');
    expect(c.eventCount).toBe(0);
  });

  it('2. 画幅不变性：同一物理姿势在 16:9 与 4:3 画面下归一化捏合距离一致', () => {
    const W1 = 568, H1 = 320, W2 = 640, H2 = 480;
    const pixel = makePinchLM(0.6).map((p) => ({ x: p.x * W1, y: p.y * H1 }));
    const lm16 = pixel.map((p) => lm(p.x / W1, p.y / H1));
    const lm43 = pixel.map((p) => lm(p.x / W2, p.y / H2));
    const ctlA = new HandZoomController();
    const ctlB = new HandZoomController();
    const ra = ctlA.update({ hand: { detected: true, heldMs: 0, landmarks: lm16, handednessConfidence: 0.95 }, axisDragActive: false, dtSec: F60, timeSec: 10, videoAspect: W1 / H1 });
    const rb = ctlB.update({ hand: { detected: true, heldMs: 0, landmarks: lm43, handednessConfidence: 0.95 }, axisDragActive: false, dtSec: F60, timeSec: 10, videoAspect: W2 / H2 });
    expect(ra.pinchDistance !== null).toBe(true);
    expect(rb.pinchDistance !== null).toBe(true);
    expect(Math.abs(ra.pinchDistance! - rb.pinchDistance!)).toBeLessThan(1e-6);
  });
});

// =====================================================================
// 基本手势（用户场景）
// =====================================================================
describe('V2.6 基本手势：捏合-张开与速度判别', () => {
  it('3. 用户场景：快速先捏合（准备）+ 慢慢张开 → 恰好一次 ZOOM_IN（快速捏合不触发缩小）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...baseSpread(), ...fastClose(), ...slowOpen()]);
    expect(r.events).toEqual(['ZOOM_IN']);
    expect(Math.abs(r.dist - 200 * 0.8)).toBeLessThan(1e-9);
  });

  it('4. 慢慢捏合 → 恰好一次 ZOOM_OUT', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...baseSpread(), ...slowClose()]);
    expect(r.events).toEqual(['ZOOM_OUT']);
    expect(Math.abs(r.dist - 200 / 0.8)).toBeLessThan(1e-9);
  });

  it('5. 快速捏合 → 0 事件；快速张开 → 0 事件（准备动作不缩放）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...baseSpread(), ...fastClose(), ...fastOpen()]);
    expect(r.eventCount).toBe(0);
    expect(r.dist).toBe(200);
  });

  it('6. 慢慢捏合 + 快速张开 → 仅一次 ZOOM_OUT（快速张开不触发放大）；保持收拢 10s 无更多事件', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...baseSpread(), ...slowClose(), ...fastOpen(), ...holdD(PINCH_D, 10000)]);
    expect(r.events).toEqual(['ZOOM_OUT']);
    expect(Math.abs(r.dist - 250)).toBeLessThan(1e-9);
  });

  it('7. 连续放大：快速捏合 + 慢速张开 ×3 → 3 次 ZOOM_IN（0.8³ 精确累积）', () => {
    const ctl = new HandZoomController();
    let frames: DriveFrame[] = [...baseSpread()];
    for (let k = 0; k < 3; k++) frames = frames.concat(fastClose().slice(0, Math.round(FAST_MS / 1000 / F60)), holdD(PINCH_D, 120), slowOpen());
    const r = drive(ctl, frames);
    expect(r.events).toEqual(['ZOOM_IN', 'ZOOM_IN', 'ZOOM_IN']);
    expect(Math.abs(r.dist - 200 * 0.8 ** 3)).toBeLessThan(1e-9);
  });

  it('8. 连续缩小：慢速捏合 + 快速张开 ×3 → 3 次 ZOOM_OUT（÷0.8³ 精确累积）', () => {
    const ctl = new HandZoomController();
    let frames: DriveFrame[] = [...baseSpread()];
    for (let k = 0; k < 3; k++) frames = frames.concat(slowClose(), ...fastOpen().slice(0, Math.round(FAST_MS / 1000 / F60) + 4));
    const r = drive(ctl, frames);
    expect(r.events).toEqual(['ZOOM_OUT', 'ZOOM_OUT', 'ZOOM_OUT']);
    expect(Math.abs(r.dist - 200 / 0.8 ** 3)).toBeLessThan(1e-9);
  });

  it('9. 慢速捏合 + 慢速张开 → OUT 后 IN，精确回到原距离（互逆成对）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...baseSpread(), ...slowClose(), ...slowOpen()]);
    expect(r.events).toEqual(['ZOOM_OUT', 'ZOOM_IN']);
    expect(Math.abs(r.dist - 200)).toBeLessThan(1e-9);
  });

  it('10. 保持不动 10 秒：SPREAD / PINCHED 均 0 事件（静态姿势绝不连续缩放）', () => {
    const a = drive(new HandZoomController(), holdD(SPREAD_D, 10000));
    expect(a.eventCount).toBe(0);
    expect(a.dist).toBe(200);
    const b = drive(new HandZoomController(), holdD(PINCH_D, 10000));
    expect(b.eventCount).toBe(0);
    expect(b.dist).toBe(200);
  });
});

// =====================================================================
// 折返取消与噪声
// =====================================================================
describe('V2.6 折返取消与阈值噪声', () => {
  it('11. 中途折返不触发：张开到带内（0.55）后回落、收拢到带内后回升 → 0 事件', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...basePinched(),
      ...rampD(PINCH_D, 0.55, 300), ...holdD(0.55, 200), ...rampD(0.55, PINCH_D, 200), ...holdD(PINCH_D, 150),
      ...rampD(PINCH_D, 0.55, 100) // 再从捏合进入带内
    ]);
    expect(r.eventCount).toBe(0);
    expect(r.last.pose).toBe('PINCHED');
    const ctl2 = new HandZoomController();
    const r2 = drive(ctl2, [
      ...baseSpread(),
      ...rampD(SPREAD_D, 0.58, 300), ...holdD(0.58, 200), ...rampD(0.58, SPREAD_D, 200), ...holdD(SPREAD_D, 150)
    ]);
    expect(r2.eventCount).toBe(0);
    expect(r2.last.pose).toBe('SPREAD');
  });

  it('12. 阈值附近抖动：0 事件（滞回带 + 平滑滤波）', () => {
    // 围绕 pinchedEnter 抖动（0.20↔0.36，不超过 pinchedExit 0.40）→ 留在 PINCHED，无相位
    const ctl = new HandZoomController();
    let frames: DriveFrame[] = [...basePinched()];
    for (let i = 0; i < 30; i++) frames = frames.concat(holdD(i % 2 === 0 ? 0.20 : 0.36, 80));
    const r = drive(ctl, frames);
    expect(r.eventCount).toBe(0);
    // 围绕 spreadEnter 抖动（0.75↔0.86，不低于 spreadExit 0.65）→ 留在 SPREAD，无相位
    const ctl2 = new HandZoomController();
    let frames2: DriveFrame[] = [...baseSpread()];
    for (let i = 0; i < 30; i++) frames2 = frames2.concat(holdD(i % 2 === 0 ? 0.75 : 0.86, 80));
    const r2 = drive(ctl2, frames2);
    expect(r2.eventCount).toBe(0);
    expect(r2.last.pose).toBe('SPREAD');
    // 跨越退出线但快速回落：每次都被「中途折返」取消
    const ctl3 = new HandZoomController();
    let frames3: DriveFrame[] = [...baseSpread()];
    for (let i = 0; i < 20; i++) frames3 = frames3.concat(holdD(0.55, 80), holdD(SPREAD_D, 80));
    const r3 = drive(ctl3, frames3);
    expect(r3.eventCount).toBe(0);
  });

  it('13. 手丢失 / 陈旧帧 → 状态机复位（0 事件）；重获为基线，需完整慢速相位才触发', () => {
    const ctl = new HandZoomController();
    const r1 = drive(ctl, [...basePinched(), ...holdD(null, 200)]);
    expect(r1.resetCount).toBeGreaterThan(0);
    expect(r1.last.pose).toBe('UNKNOWN');
    // 重获后直接 SPREAD：基线（无事件）
    const r2 = drive(ctl, holdD(SPREAD_D, 300));
    expect(r2.eventCount).toBe(0);
    expect(r2.last.pose).toBe('SPREAD');
    // 之后的慢速捏合正常触发
    const r3 = drive(ctl, slowClose());
    expect(r3.events).toEqual(['ZOOM_OUT']);
  });

  it('14. 质量门控：非有限坐标 / 极小掌宽 / 掌心跳变 → 复位、0 事件', () => {
    const bad = makePinchLM(0.6);
    bad[4] = { ...bad[4], x: NaN };
    const ctl = new HandZoomController();
    const rNaN = drive(ctl, [...holdD(SPREAD_D, 100), { d: null, landmarks: bad }, ...holdD(SPREAD_D, 100)]);
    expect(rNaN.eventCount).toBe(0);
    expect(rNaN.resetCount).toBeGreaterThan(0);
    // 极小掌宽（整体缩至 5%：掌宽 0.009 < 0.015）
    const tiny = scalePinchLM(makePinchLM(SPREAD_D), 0.05);
    const ctl2 = new HandZoomController();
    const rTiny = drive(ctl2, [...holdD(SPREAD_D, 100), ...holdD(0.2, 200).map(() => ({ d: null, landmarks: tiny }))]);
    expect(rTiny.eventCount).toBe(0);
    expect(computePalmScale(tiny)).toBeLessThan(MIN_PALM_SCALE);
    // 掌心跳变（平移 +0.5）
    const ctl3 = new HandZoomController();
    const jumped = makePinchLM(SPREAD_D).map((p) => lm(p.x + 0.5, p.y));
    const rJump = drive(ctl3, [...holdD(SPREAD_D, 100), { d: null, landmarks: jumped }, ...holdD(SPREAD_D, 100)]);
    expect(rJump.resetCount).toBeGreaterThan(0);
    expect(rJump.eventCount).toBe(0);
  });
});

// =====================================================================
// V2.7 防误触：原始间距计时（无滤波滞后）+ 慢速阈值 + 终点驻留确认
// 实拍视频逐帧统计：自然动作的带内穿越时长 13/14 在 33–134ms；
// 旧版对 EMA 后间距计时把它们拉长到 200–900ms → 所有动作都被识别。
// =====================================================================
describe('V2.7 防误触：慢速阈值 + 终点驻留确认', () => {
  it('12b. 自然快速连续开合（实拍典型 60–200ms 带内穿越，复刻多种速度）→ 0 事件', () => {
    const ctl = new HandZoomController();
    let frames: DriveFrame[] = [...baseSpread()];
    const ramps = [60, 90, 120, 160, 200];
    for (const r of ramps) {
      frames = frames.concat(
        rampD(SPREAD_D, PINCH_D, r), holdD(PINCH_D, 120),
        rampD(PINCH_D, SPREAD_D, r), holdD(SPREAD_D, 150)
      );
    }
    const res = drive(ctl, frames);
    expect(res.eventCount).toBe(0);
    expect(res.dist).toBe(200);
  });

  it('12c. 慢速穿越但终点不停留（触及张开位立刻折返）→ 驻留未满足、0 事件', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...basePinched(),
      ...rampD(PINCH_D, 0.86, SLOW_MS), // 带内 480ms 慢速到达
      ...rampD(0.86, PINCH_D, 160),    // 到达后 2 帧内即折返（驻留 < 200ms）
      ...holdD(PINCH_D, 300)
    ]);
    expect(r.eventCount).toBe(0);
    expect(r.last.pose).toBe('PINCHED');
  });

  it('12d. 慢速穿越 + 终点驻留 ≥ dwell → 恰好一次事件，且事件在驻留确认完成后才触发', () => {
    const ctl = new HandZoomController();
    // 从 PINCH_D 慢速张开到 0.82（刚越过张开线）后原地驻留：到达帧无事件，驻留满 200ms 后才触发
    const frames: DriveFrame[] = [
      ...basePinched(),
      ...rampD(PINCH_D, 0.82, SLOW_MS),
      ...holdD(0.82, 400)
    ];
    let arrivalT: number | null = null;
    let eventT: number | null = null;
    let t = 20;
    for (const f of frames) {
      t += (f.dt ?? F60);
      const landmarks = f.landmarks ?? (f.d === null ? null : makePinchLM(f.d));
      const res = ctl.update({
        hand: landmarks === null ? null : { detected: f.detected ?? true, heldMs: f.heldMs ?? 0, landmarks, handednessConfidence: f.conf ?? 0.95 },
        axisDragActive: false, axisHover: false, pinching: false,
        dtSec: f.dt ?? F60, timeSec: t, videoAspect: 1
      });
      if (arrivalT === null && res.pose === 'PINCHED' && res.pinchDistance !== null && res.pinchDistance >= 0.8) {
        // 仍在 PINCHED 但 d 已越过张开线 → 进入驻留确认
        arrivalT = t;
      }
      if (res.event) { eventT = t; }
    }
    expect(eventT !== null).toBe(true);
    expect(arrivalT !== null).toBe(true);
    expect((eventT! - arrivalT!) * 1000).toBeGreaterThanOrEqual(199); // 事件不早于到达 + 200ms 驻留
    expect(ctl.debugSnapshot().zoomCommandCount).toBe(1);
  });

  it('12e. 驻留确认被打断（到终点后短暂离开又回来）→ 计时重置，仅一次事件', () => {
    const ctl = new HandZoomController();
    // 到达 0.82 后驻留 100ms → 跌回 0.70（< 0.80-0.04）→ 回到 0.82 再驻留 300ms
    const r = drive(ctl, [
      ...basePinched(),
      ...rampD(PINCH_D, 0.82, SLOW_MS),
      ...holdD(0.82, 100),
      ...holdD(0.70, 60),
      ...holdD(0.82, 500)
    ]);
    expect(r.events).toEqual(['ZOOM_IN']);
    expect(Math.abs(r.dist - 160)).toBeLessThan(1e-9);
  });

  it('12f. 实拍快速穿越回归：带内 40ms 的完整开合即使终点长驻留也不触发（速度门槛拦截）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...baseSpread(),
      ...rampD(SPREAD_D, PINCH_D, 110),
      ...holdD(PINCH_D, 600),
      ...rampD(PINCH_D, SPREAD_D, 110),
      ...holdD(SPREAD_D, 600)
    ]);
    expect(r.eventCount).toBe(0);
  });
});

// =====================================================================
// 相机数学与动画
// =====================================================================
describe('V2.6 相机数学与动画', () => {
  it('15. 动画精确收尾：慢速张开的组合乘子 = 0.8（无浮点残差），动画结束后不再有缩放帧', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...basePinched(), ...slowOpen()]);
    expect(r.events).toEqual(['ZOOM_IN']);
    expect(Math.abs(r.dist - 160)).toBeLessThan(1e-9);
    expect(r.framesWithZoom).toBeGreaterThanOrEqual(12); // ≈250ms @60fps
    expect(r.framesWithZoom).toBeLessThanOrEqual(18);
    const after = drive(ctl, holdD(SPREAD_D, 400), r.dist);
    expect(after.framesWithZoom).toBe(0);
    expect(after.dist).toBe(r.dist);
  });

  it('16. 动画激活期的慢速相位 → 不启动新动画（命令丢弃）；动画结束后新慢速相位正常触发', () => {
    const ctl = new HandZoomController({ cooldownSec: 0.1, animationSec: 2.0 });
    // SPREAD → 慢速捏合（OUT@≈1.2s，动画 2.0s）→ 慢速张开在该动画期结束前完成（事件 ≈2.77s < 3.22s）→ 丢弃
    const r = drive(ctl, [...baseSpread(), ...slowClose(), ...slowOpen()]);
    expect(r.events).toEqual(['ZOOM_OUT']);
    expect(Math.abs(r.dist - 250)).toBeLessThan(1e-9); // 仅一次 OUT，被丢弃的 IN 未叠加
    const snap = ctl.debugSnapshot();
    expect(snap.zoomCommandCount).toBe(1);
    expect(snap.gestureEventCount).toBeGreaterThanOrEqual(2); // 第二次慢相位已到达终点驻留确认但动画激活期丢弃
    // 此后新的慢速捏合（动画已结束）→ 正常触发（尾部补足 2.0s 动画）
    const r2 = drive(ctl, [...slowClose(), ...holdD(PINCH_D, 2400)], r.dist);
    expect(r2.events).toEqual(['ZOOM_OUT']);
    expect(Math.abs(r2.dist - 250 / 0.8)).toBeLessThan(1e-9);
  });

  it('17. 帧率无关：同一慢速收拢时间线在 30fps 与 60fps 下事件与结果一致', () => {
    const run = (fps: number): { events: ZoomEvent[]; dist: number } => {
      const ctl = new HandZoomController();
      const dt = 1 / fps;
      const r = drive(ctl, [
        ...holdD(SPREAD_D, 160, dt),
        ...rampD(SPREAD_D, PINCH_D, SLOW_MS, dt),
        ...holdD(PINCH_D, 500, dt)
      ]);
      return { events: r.events, dist: r.dist };
    };
    const a = run(60);
    const b = run(30);
    expect(a.events).toEqual(['ZOOM_OUT']);
    expect(b.events).toEqual(['ZOOM_OUT']);
    expect(Math.abs(a.dist - b.dist)).toBeLessThan(1e-6);
  });

  it('18. 相机夹紧：连续慢速缩小至 maxFactor / 连续慢速放大至 minFactor，不越界', () => {
    // 缩小：慢速捏合 + 快速张开 ×6 → 撞 max 440
    const ctl = new HandZoomController();
    let frames: DriveFrame[] = [...baseSpread()];
    for (let k = 0; k < 6; k++) frames = frames.concat(slowClose(), ...fastOpen().slice(0, Math.round(FAST_MS / 1000 / F60) + 4));
    const r = drive(ctl, frames);
    expect(r.dist).toBeCloseTo(200 * CAMERA_MAX_FACTOR, 6);
    // 放大：慢速张开 + 快速捏合 ×6 → 撞 min 70
    const ctl2 = new HandZoomController();
    let frames2: DriveFrame[] = [...basePinched()];
    for (let k = 0; k < 6; k++) frames2 = frames2.concat(slowOpen(), ...fastClose().slice(0, Math.round(FAST_MS / 1000 / F60) + 4));
    const r2 = drive(ctl2, frames2);
    expect(r2.dist).toBeCloseTo(200 * CAMERA_MIN_FACTOR, 6);
  });

  it('19. sequenceId 去重闸门：重复派发同一转换 / 旧序号 → 0 额外缩放命令', () => {
    const ctl = new HandZoomController();
    drive(ctl, baseSpread());
    const ev = { from: 'PINCHED' as const, to: 'SPREAD' as const, sequenceId: 1, timestamp: DRIVE_T_SEC + 1, phaseDurationSec: 0.5 };
    expect(ctl.acceptTransition(ev)).toBe(true);
    expect(ctl.acceptTransition({ ...ev })).toBe(false);
    expect(ctl.acceptTransition({ ...ev, sequenceId: 0 })).toBe(false);
    expect(ctl.debugSnapshot().zoomCommandCount).toBe(1);
    expect(ctl.debugSnapshot().lastProcessedSequenceId).toBe(1);
  });
});

// =====================================================================
// 轴优先
// =====================================================================
describe('V2.6 轴优先：碰到坐标轴不缩放', () => {
  it('20. 拖轴期间状态机复位：0 事件；拖轴后需完整慢速相位', () => {
    const ctl = new HandZoomController();
    const dragFrames: DriveFrame[] = [];
    for (let i = 0; i < 40; i++) dragFrames.push({ d: i % 2 === 0 ? SPREAD_D : PINCH_D, axisDrag: true });
    const r = drive(ctl, dragFrames);
    expect(r.eventCount).toBe(0);
    expect(r.last.pose).toBe('UNKNOWN');
    // 拖轴结束：SPREAD 基线（无事件）
    const r2 = drive(ctl, holdD(SPREAD_D, 300));
    expect(r2.eventCount).toBe(0);
    // 之后的慢速捏合正常触发
    const r3 = drive(ctl, slowClose());
    expect(r3.events).toEqual(['ZOOM_OUT']);
  });

  it('21. 捏合点压在轴上：收拢完成被抑制（不缩小）并复位；离开轴后张开仅基线不放大', () => {
    const ctl = new HandZoomController();
    // 慢速收拢全程捏合点压在轴上（axisHover=true，尚未捏合稳定）→ 完成帧抑制 ZOOM_OUT
    const r = drive(ctl, [
      ...baseSpread(),
      ...rampD(SPREAD_D, PINCH_D, SLOW_MS).map((f) => ({ ...f, axisHover: true })),
      ...holdD(PINCH_D, 200, F60, { axisHover: true })
    ]);
    expect(r.eventCount).toBe(0);
    expect(r.dist).toBe(200); // 未缩小（抑制生效）
    // 离开轴后：捏合状态为基线（无事件），再慢慢张开 → 正常放大一次
    const r2 = drive(ctl, [...holdD(PINCH_D, 100), ...slowOpen()]);
    expect(r2.events).toEqual(['ZOOM_IN']);
    expect(Math.abs(r2.dist - 160)).toBeLessThan(1e-9);
  });

  it('21b. 压轴且已捏合（axisHover + pinching）→ 立即复位（抓轴优先）、0 事件', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...baseSpread(),
      ...rampD(SPREAD_D, PINCH_D, SLOW_MS).slice(0, 20),
      ...holdD(0.6, 100, F60, { axisHover: true, pinching: true })
    ]);
    expect(r.eventCount).toBe(0);
    expect(r.last.pose).toBe('UNKNOWN');
    expect(r.resetCount).toBeGreaterThan(0);
  });
});

// =====================================================================
// 真实 V2Controller 集成
// =====================================================================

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

const VW = 800;
const VH = 600;
const VIDEO_W = 640;
const VIDEO_H = 480;
const CAM_DIST = 500;

const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

function screenOf(p: THREE.Vector3): { x: number; y: number } {
  const v = p.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}

function put(l: NormalizedLandmark[], i: number, x: number, y: number): void {
  l[i] = lm(x, y);
}

/** 右手绘制/常规手势手（保持与既有测试一致：pinching 控制拇指-食指间距）。 */
function makeGestureHand(role: 'Left' | 'Right', mid: { x: number; y: number }, pinching: boolean, openFingers = false): DetectedHand {
  const cx = mid.x / VW;
  const cy = mid.y / VH;
  const d = pinching ? 0.004 : 0.10;
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) => lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002));
  l[0] = lm(cx, cy + 0.12);
  l[5] = lm(cx - PALM_HALF, cy + 0.06);
  l[9] = lm(cx, cy + 0.04);
  l[17] = lm(cx + PALM_HALF, cy + 0.06);
  l[4] = lm(cx - d / 2, cy);
  l[8] = lm(cx + d / 2, cy);
  if (openFingers) {
    const dirs = [-0.35, -0.12, 0.1, 0.33];
    const tips = [8, 12, 16, 20];
    const pips = [6, 10, 14, 18];
    for (let f = 0; f < 4; f++) {
      const tipD = 0.75;
      const pipD = 0.5;
      put(l, tips[f], cx + Math.sin(dirs[f]) * tipD, cy - Math.cos(dirs[f]) * tipD * 0.8);
      put(l, pips[f], cx + Math.sin(dirs[f]) * pipD, cy - Math.cos(dirs[f]) * pipD * 0.8);
    }
    l[4] = lm(cx - 0.16, cy - 0.02);
  }
  return { landmarks: l, worldLandmarks: null, handedness: role, handednessConfidence: 0.99, timestamp: performance.now() };
}

/** 左手捏合缩放用：可精确控制归一化拇指-食指间距 d（aspect 4:3 下 gap_x = d×0.18）。 */
function makeZoomHand(role: 'Left' | 'Right', mid: { x: number; y: number }, dNorm: number): DetectedHand {
  const cx = mid.x / VW;
  const cy = mid.y / VH;
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) => lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002));
  l[0] = lm(cx, cy + 0.12);
  l[5] = lm(cx - PALM_HALF, cy + 0.06);
  l[9] = lm(cx, cy + 0.04);
  l[17] = lm(cx + PALM_HALF, cy + 0.06);
  // 掌宽（aspect 修正后）= 0.18×4/3 = 0.24；拇指-食指横距 = dNorm×0.18 → 归一化距离 = dNorm
  const gap = dNorm * 0.18;
  l[4] = lm(cx - gap / 2, cy - 0.02);
  l[8] = lm(cx + gap / 2, cy - 0.02);
  return { landmarks: l, worldLandmarks: null, handedness: role, handednessConfidence: 0.99, timestamp: performance.now() };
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
  videoElement = { readyState: 4, videoWidth: VIDEO_W, videoHeight: VIDEO_H } as unknown as HTMLVideoElement;
  zoomCalls: number[] = [];
  zoomIndicator: { active: boolean; percent: number } = { active: false, percent: 100 };
  /** V2.5.1：模拟真实 overlay 的相机距离（zoomByFactor 改变它）与工作区边界盒记录。 */
  simCameraDistance = CAM_DIST;
  workspaceBoundsCalls: Array<[number, number, number]> = [];
  lastFrameQuaternion: THREE.Quaternion | null = null;
  viewportW(): number { return VW; }
  viewportH(): number { return VH; }
  visibleWidthAtZ0(): number {
    // 真实语义：随「当前相机距离」变化（Bug 2 的耦合源）
    return 2 * this.simCameraDistance * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH);
  }
  referenceVisibleWidthAtZ0(): number {
    // 基准距离下的参考宽度：缩放无关
    return 2 * CAM_DIST * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH);
  }
  get cameraDistance(): number { return this.simCameraDistance; }
  get cameraZoomPercent(): number { return (CAM_DIST / this.simCameraDistance) * 100; }
  workspaceBoxDimensions(): [number, number, number] | null {
    return this.workspaceBoundsCalls.length ? this.workspaceBoundsCalls[this.workspaceBoundsCalls.length - 1] : null;
  }
  worldToScreen(p: THREE.Vector3): { x: number; y: number } { return screenOf(p); }
  landmarkToScreen(nx: number, ny: number): { x: number; y: number } { return { x: nx * VW, y: ny * VH }; }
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
  setCoordinateFrame(q: THREE.Quaternion): void { this.lastFrameQuaternion = q.clone(); }
  setHandStates(): void {}
  setWorkspaceBounds(size: THREE.Vector3): void {
    this.workspaceBoundsCalls.push([size.x, size.y, size.z]);
  }
  setPlaneHelper(): void {}
  setAxisHighlight(): void {}
  setCursor(): void {}
  setBrushTip(): void {}
  setCursorState(): void {}
  setPreviewLine(): void {}
  zoomByFactor(f: number): void {
    this.zoomCalls.push(f);
    this.simCameraDistance = Math.min(CAM_DIST * CAMERA_MAX_FACTOR, Math.max(CAM_DIST * CAMERA_MIN_FACTOR, this.simCameraDistance * f));
  }
  setZoomIndicator(active: boolean, percent: number): void { this.zoomIndicator = { active, percent }; }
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
  getSettings(): typeof DEFAULT_SETTINGS { return { ...DEFAULT_SETTINGS }; }
  notify(): void {}
  stopV1Capture(): void {}
  setExportEnabled(): void {}
  getPreview3D(): null { return null; }
  ensurePreview3D(): null { return null; }
  getSkeletonOverlay(): null { return null; }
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
  const controller = new V2Controller(new FakeController(tracker) as unknown as V2Host, {
    overlayFactory: () => overlay as unknown as CameraOverlayWorkspace
  });
  const tick = (now: number, left: DetectedHand | null, right: DetectedHand | null): void => {
    tracker.frame = {
      hands: [left, right].filter((h): h is DetectedHand => h !== null),
      stale: false,
      heldMs: 0,
      error: false,
      timestamp: now
    };
    controller.tick(now);
  };
  return { controller, tracker, overlay, tick };
}

async function makeReadyRig(): Promise<Rig> {
  const rig = makeRig();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  return rig;
}

/** 逐 tick 驱动左手归一化捏合距离序列（右手固定待机）。 */
function driveLeft(
  rig: Rig,
  frames: Array<{ d: number | null; x?: number; y?: number; withRight?: DetectedHand }>,
  startMs = 1000
): void {
  const idleRight = makeGestureHand('Right', { x: 460, y: 250 }, false);
  let t = startMs;
  for (const f of frames) {
    t += 16.67;
    const left = f.d === null ? null : makeZoomHand('Left', { x: f.x ?? 150, y: f.y ?? 400 }, f.d);
    rig.tick(t, left, f.withRight ?? idleRight);
  }
}

const tickHold = (d: number, ms: number, extra: Partial<{ x: number; y: number }> = {}) =>
  Array.from({ length: Math.max(1, Math.round(ms / 1000 / F60)) }, () => ({ d, ...extra }));
const tickRamp = (from: number, to: number, ms: number) => {
  const n = Math.max(1, Math.round(ms / 1000 / F60));
  return Array.from({ length: n }, (_, i) => ({ d: from + ((to - from) * (i + 1)) / n }));
};

describe('V2.6 真实 V2Controller 集成（双指捏合缩放）', () => {
  it('22. 用户场景集成：快速捏合 + 慢速张开 → 恰好一次缩放（组合乘子 0.8）；保持张开 600 帧零增长', async () => {
    const rig = await makeReadyRig();
    driveLeft(rig, [
      ...tickHold(SPREAD_D, 160),
      ...tickRamp(SPREAD_D, PINCH_D, FAST_MS), ...tickHold(PINCH_D, 150),
      ...tickRamp(PINCH_D, SPREAD_D, SLOW_MS), ...tickHold(SPREAD_D, 500)
    ]);
    const product = rig.overlay.zoomCalls.reduce((s, f) => s * f, 1);
    expect(rig.overlay.zoomCalls.length).toBeGreaterThan(10);
    expect(Math.abs(product - 0.8)).toBeLessThan(1e-6);
    expect(rig.overlay.zoomIndicator.active).toBe(false);
    // 继续保持张开 600 帧（10s）→ 无更多缩放调用
    const before = rig.overlay.zoomCalls.length;
    driveLeft(rig, tickHold(SPREAD_D, 10000), 5000);
    expect(rig.overlay.zoomCalls.length).toBe(before);
  });

  it('23. 慢速捏合 → 一次 ZOOM_OUT；右手捏合绘制同时继续产生采样', async () => {
    const rig = await makeReadyRig();
    driveLeft(rig, [
      ...tickHold(SPREAD_D, 160),
      ...tickRamp(SPREAD_D, PINCH_D, SLOW_MS), ...tickHold(PINCH_D, 400)
    ]);
    const product = rig.overlay.zoomCalls.reduce((s, f) => s * f, 1);
    expect(Math.abs(product - 1.25)).toBeLessThan(1e-6); // ÷0.8
    // 右手绘制
    const idleLeft = null;
    const idleLeftHand = makeZoomHand('Left', { x: 150, y: 400 }, PINCH_D);
    for (let i = 0; i < 12; i++) rig.tick(5000 + i * 16.67, idleLeftHand, makeGestureHand('Right', { x: 460 + i * 4, y: 250 }, true));
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(3);
    void idleLeft;
  });

  it('24. 轴优先：捏合点压在轴上 → 抓轴（不缩放）；拖动期间 0 缩放；松开后不放大', async () => {
    const rig = await makeReadyRig();
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    // 手在轴中点处慢慢捏合（d: 1.1 → 0.1）：捏合点压在轴上 → 抓轴，不产生 ZOOM_OUT
    const frames = [...tickRamp(SPREAD_D, PINCH_D, SLOW_MS), ...tickHold(PINCH_D, 300)];
    let t = 1000;
    for (const f of frames) {
      t += 16.67;
      rig.tick(t, makeZoomHand('Left', grabMid, f.d), makeGestureHand('Right', { x: 460, y: 250 }, false));
    }
    const axisState = (rig.controller as unknown as { axisGrab: { grabbedAxis: string | null } }).axisGrab.grabbedAxis;
    expect(axisState !== null).toBe(true);
    // 捏合后拖动旋转坐标系
    for (let i = 0; i < 15; i++) {
      t += 16.67;
      rig.tick(t, makeZoomHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, PINCH_D), makeGestureHand('Right', { x: 460, y: 250 }, false));
    }
    expect(rig.overlay.zoomCalls.length).toBe(0); // 全程 0 缩放
    expect(rig.overlay.lastFrameQuaternion!.equals(new THREE.Quaternion())).toBe(false); // 但确实旋转了
    // 松开（慢速张开）：抓轴释放后的张开仅基线，不放大
    for (const f of [...tickRamp(PINCH_D, SPREAD_D, SLOW_MS), ...tickHold(SPREAD_D, 300)]) {
      t += 16.67;
      rig.tick(t, makeZoomHand('Left', { x: grabMid.x, y: grabMid.y + 45 }, f.d), makeGestureHand('Right', { x: 460, y: 250 }, false));
    }
    expect(rig.overlay.zoomCalls.length).toBe(0);
  });

  it('25. 缩放不反馈到坐标系几何：边界盒尺寸不变、quaternion 不变；相机距离确实改变', async () => {
    const rig = await makeReadyRig();
    driveLeft(rig, tickHold(SPREAD_D, 100));
    const callsBefore = rig.overlay.workspaceBoundsCalls.length;
    expect(callsBefore).toBeGreaterThanOrEqual(1);
    const dims0 = rig.overlay.workspaceBoundsCalls[callsBefore - 1].slice();
    expect(Math.abs(dims0[0] - rig.overlay.referenceVisibleWidthAtZ0())).toBeLessThan(1e-6);
    const q0 = rig.overlay.lastFrameQuaternion!.clone();
    // 慢速张开（放大一次）
    driveLeft(rig, [
      ...tickHold(PINCH_D, 100),
      ...tickRamp(PINCH_D, SPREAD_D, SLOW_MS), ...tickHold(SPREAD_D, 500)
    ], 2000);
    expect(rig.overlay.simCameraDistance).toBeLessThan(CAM_DIST - 1); // 相机 dolly 了
    expect(rig.overlay.workspaceBoundsCalls.length).toBe(callsBefore);
    for (const d of rig.overlay.workspaceBoundsCalls) expect(d).toEqual(dims0);
    expect(rig.overlay.lastFrameQuaternion!.equals(q0)).toBe(true);
  });

  it('26. 右手绘制与撤销 / 重做在手势缩放特性存在时保持正常', async () => {
    const rig = await makeReadyRig();
    const idleLeft = makeZoomHand('Left', { x: 150, y: 400 }, SPREAD_D);
    for (let i = 0; i < 12; i++) rig.tick(1000 + i * 16.67, idleLeft, makeGestureHand('Right', { x: 420 + i * 4, y: 250 }, true));
    for (let i = 0; i < 12; i++) rig.tick(1200 + i * 16.67, idleLeft, makeGestureHand('Right', { x: 460, y: 250 }, false));
    const doc = (rig.controller as unknown as { strokeDoc: { count: number; undo(): boolean; redo(): boolean } }).strokeDoc;
    expect(doc.count).toBeGreaterThanOrEqual(1);
    expect(doc.undo()).toBe(true);
    expect(doc.redo()).toBe(true);
  });

  it('27. AxisGrabController.grabSuppressed 能力保留（V2.6 起恒传 false，抓轴随时可用）', () => {
    const origin = { x: 400, y: 300 };
    const endpoints: Record<FrameAxis, { x: number; y: number } | null> = {
      x: { x: origin.x + 60, y: origin.y },
      y: { x: origin.x, y: origin.y - 60 },
      z: { x: origin.x, y: origin.y }
    };
    const mid = { x: origin.x + 30, y: origin.y };
    let t = 1;
    const input = (pinch: boolean, suppressed: boolean): AxisGrabInput => ({
      pinch,
      thumb: { x: mid.x - 3, y: mid.y },
      index: { x: mid.x + 3, y: mid.y },
      origin,
      endpoints,
      grabSuppressed: suppressed,
      timeSec: (t += 1 / 60)
    });
    const grab = new AxisGrabController();
    const blocked = grab.update(input(true, true));
    expect(blocked.justGrabbed).toBe(false);
    const allowed = grab.update(input(true, false));
    expect(allowed.justGrabbed).toBe(true);
    expect(allowed.grabbedAxis).toBe('x');
  });

  it('28. 全真实管线（BimanualGestureManager + 身份/状态机）：右手绘制循环零串扰、单次慢相位恰好一次缩放、保持零重复', async () => {
    await makeReadyRig(); // DOM 垫片
    const mgr = new BimanualGestureManager({
      pinch: { startThreshold: 0.28, releaseThreshold: 0.42 },
      graceMs: 350,
      mirrorDisplay: false
    });
    const ctl = new HandZoomController();
    let dist = 200;
    let tMs = 10000;
    const step = (left: DetectedHand | null, right: DetectedHand | null): void => {
      tMs += 16.67;
      const frame = {
        hands: [left, right].filter((h): h is DetectedHand => h !== null),
        stale: false,
        heldMs: 0,
        error: false,
        timestamp: tMs
      };
      const st = mgr.update(frame);
      // 与 V2Controller.tick 相同的握手口径：左手状态 + 轴交互标记（此仿真无抓轴）
      const res = ctl.update({
        hand: st.left.detected
          ? { detected: true, heldMs: st.left.heldMs, landmarks: st.left.landmarks, handednessConfidence: st.left.handednessConfidence }
          : null,
        axisDragActive: false,
        axisHover: false,
        dtSec: 1 / 60,
        timeSec: tMs / 1000,
        videoAspect: VIDEO_W / VIDEO_H
      });
      if (res.zoomFactor !== 1) dist = Math.min(200 * CAMERA_MAX_FACTOR, Math.max(200 * CAMERA_MIN_FACTOR, dist * res.zoomFactor));
    };
    const runSeq = (frames: Array<{ d: number | null; withRight?: DetectedHand }>): void => {
      for (const f of frames) {
        step(
          f.d === null ? null : makeZoomHand('Left', { x: 150, y: 400 }, f.d),
          f.withRight ?? makeGestureHand('Right', { x: 460, y: 250 }, false)
        );
      }
    };
    // 阶段 1：左手静止张开 + 右手捏合/松开循环 10 次 → 0 缩放（身份/通道零串扰）
    const rightDraw = (pinch: boolean, i: number): DetectedHand =>
      makeGestureHand('Right', { x: 450 + i * 3, y: 250 }, pinch);
    const phase1: Array<{ d: number | null; withRight?: DetectedHand }> = tickHold(SPREAD_D, 160);
    for (let k = 0; k < 10; k++) {
      for (let i = 0; i < 15; i++) phase1.push({ d: SPREAD_D, withRight: rightDraw(true, i) });
      for (let i = 0; i < 15; i++) phase1.push({ d: SPREAD_D, withRight: rightDraw(false, i) });
    }
    runSeq(phase1);
    expect(ctl.debugSnapshot().zoomCommandCount).toBe(0);
    expect(dist).toBe(200);
    // 阶段 2：慢速捏合 → 恰好一次 ZOOM_OUT（÷0.8 → 250）；保持捏合 10s → 无更多
    runSeq([...tickRamp(SPREAD_D, PINCH_D, SLOW_MS), ...tickHold(PINCH_D, 10000)]);
    expect(ctl.debugSnapshot().zoomCommandCount).toBe(1);
    expect(Math.abs(dist - 250)).toBeLessThan(1e-6);
    // 阶段 3：慢速张开 → 恰好一次 ZOOM_IN（×0.8 → 200）；保持张开 10s → 无更多
    runSeq([...tickRamp(PINCH_D, SPREAD_D, SLOW_MS), ...tickHold(SPREAD_D, 10000)]);
    expect(ctl.debugSnapshot().zoomCommandCount).toBe(2);
    expect(Math.abs(dist - 200)).toBeLessThan(1e-6);
  });
});

// 诊断用：掌宽（aspect=1）
function computePalmScale(l: NormalizedLandmark[]): number {
  return Math.hypot(l[17].x - l[5].x, l[17].y - l[5].y);
}
