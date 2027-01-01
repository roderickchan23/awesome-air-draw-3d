/**
 * V2.5 左手手势式增量缩放测试（替代 V2.4.5 连续缩放）。
 * - 纯逻辑：computeOpenness / HandZoomController（合成 landmark，确定性）
 *   核心不变量：手保持任何姿势不动 → zoomFactor 恒为 1（相机绝不移动）；
 *   一次完整姿态转换（CLOSED→OPEN / OPEN→CLOSED）→ 恰好一次固定比例缩放事件。
 * - 抓轴优先：AxisGrabController 语义 + 拖轴期间手势复位
 * - 真实控制器集成：V2Controller.tick()（FakeOverlay 记录缩放与指示徽标）
 */
import { describe, it, before, after } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import {
  computeOpenness, HandZoomController, CAMERA_MIN_FACTOR, CAMERA_MAX_FACTOR, MIN_PALM_SCALE,
  type HandPose, type ZoomEvent, type HandZoomUpdateResult
} from '../src/spatial/HandZoomController';
import { AxisGrabController, type AxisGrabInput } from '../src/spatial/AxisGrabController';
import { V2Controller, type V2Host } from '../src/v2/V2Controller';
import { DEFAULT_SETTINGS } from '../src/utils/Constants';
import type { BimanualFrame, DetectedHand } from '../src/camera/BimanualTypes';
import type { CameraManager } from '../src/camera/CameraManager';
import type { HandTracker } from '../src/camera/HandTracker';
import type { CameraOverlayWorkspace } from '../src/ui/CameraOverlayWorkspace';
import type { FrameAxis } from '../src/spatial/CoordinateFrame';
import { FRAME_GIZMO_SIZE } from '../src/spatial/CoordinateFrame';

// =====================================================================
// 合成手构造（确定性；比例度量与标定一致）
// =====================================================================

const WX = 0.5;
const WY = 0.55;
const PALM_HALF = 0.09;

function lm(x: number, y: number): NormalizedLandmark {
  return { x, y, z: 0, visibility: 0.99 };
}

/** ext = [index, middle, ring, little, thumb] 的 0..1 伸展度；rotateDeg 绕手腕旋转。 */
function makeHandLM(ext: [number, number, number, number, number], rotateDeg = 0): NormalizedLandmark[] {
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, () => lm(WX, WY));
  const rot = (x: number, y: number): [number, number] => {
    if (!rotateDeg) return [x, y];
    const r = THREE.MathUtils.degToRad(rotateDeg);
    const dx = x - WX;
    const dy = y - WY;
    return [WX + dx * Math.cos(r) - dy * Math.sin(r), WY + dx * Math.sin(r) + dy * Math.cos(r)];
  };
  const put = (i: number, x: number, y: number) => {
    const [rx, ry] = rot(x, y);
    l[i] = lm(rx, ry);
  };
  const dirs = [-0.35, -0.12, 0.1, 0.33];
  const tips = [8, 12, 16, 20];
  const pips = [6, 10, 14, 18];
  const dips = [7, 11, 15, 19];
  const mcps = [5, 9, 13, 17];
  for (let f = 0; f < 4; f++) {
    const dirX = Math.sin(dirs[f]);
    const dirY = Math.cos(dirs[f]);
    const mcpD = 0.28;
    const pipD = 0.46;
    const dipD = 0.6;
    const tipD = pipD * (0.65 + 0.9 * ext[f]);
    const px = (d: number) => WX + dirX * d;
    const py = (d: number) => WY + dirY * d;
    put(mcps[f], px(mcpD), py(mcpD));
    put(pips[f], px(pipD), py(pipD));
    put(dips[f], px(dipD), py(dipD));
    put(tips[f], px(tipD), py(tipD));
  }
  // 掌宽 = dist(5,17)；拇指张开度 = dist(4,17)/掌宽
  put(5, WX - PALM_HALF, WY);
  put(17, WX + PALM_HALF, WY);
  const spanD = 0.18 * (0.75 + 0.6 * ext[4]);
  put(2, WX - 0.06, WY - 0.05);
  put(3, WX + PALM_HALF - spanD * 0.55, WY - 0.03);
  put(4, WX + PALM_HALF - spanD, WY);
  return l;
}

const OPEN: [number, number, number, number, number] = [1, 1, 1, 1, 1];            // openness ≈ 1.0 → OPEN
const FIST: [number, number, number, number, number] = [0, 0, 0, 0, 0];            // ≈ 0 → CLOSED
/** 真实「捏合」姿势（四指伸直、拇指食指收拢）——实拍 openness≈0.60-0.74 → CLOSED。 */
const PINCH_POSE: [number, number, number, number, number] = [0.15, 1, 1, 1, 0];
/** 全部五指同伸展度 e → openness ≈ 1.7829·e − 0.3771（合成几何拟合）。 */
const HALF: [number, number, number, number, number] = [0.5, 0.5, 0.5, 0.5, 0.5];              // ≈0.514 → TRANSITION
const MID_BAND: [number, number, number, number, number] = [0.666, 0.666, 0.666, 0.666, 0.666]; // ≈0.810 → TRANSITION（紧贴 OPEN 线下）
const JUST_CLOSED: [number, number, number, number, number] = [0.629, 0.629, 0.629, 0.629, 0.629]; // ≈0.744 → CLOSED（紧贴 CLOSED 线下）

interface ZoomHand {
  detected: boolean;
  heldMs: number;
  landmarks: NormalizedLandmark[] | null;
  handednessConfidence: number;
  pinching: boolean;
}

function zoomHand(landmarks: NormalizedLandmark[] | null, pinching = false, opts: { detected?: boolean; heldMs?: number; conf?: number } = {}): ZoomHand {
  return {
    detected: opts.detected ?? true,
    heldMs: opts.heldMs ?? 0,
    landmarks,
    handednessConfidence: opts.conf ?? 0.95,
    pinching
  };
}

interface DriveFrame {
  ext: [number, number, number, number, number] | null;
  pinching?: boolean;
  dt?: number;
  heldMs?: number;
  detected?: boolean;
  conf?: number;
  /** 额外覆盖 axisDragActive（默认 false）。 */
  axisDrag?: boolean;
}

interface DriveResult {
  events: ZoomEvent[];
  eventCount: number;
  last: HandZoomUpdateResult;
  /** 模拟相机距离（base=200mm，按帧乘子累乘并按 overlay 规则夹紧）。 */
  dist: number;
  framesWithZoom: number;
  resetCount: number;
}

/** drive 的持久时钟（秒）：跨调用单调递增，保证动画/冷却时间戳不被重置破坏。 */
let DRIVE_T_SEC = 10;

/** 驱动若干帧；记录事件序列并按 overlay 规则累乘模拟相机距离（含夹紧）。
 *  startDist：本段驱动的起始相机距离（跨 drive 调用延续时传入上一段的 dist）。 */
function drive(ctl: HandZoomController, frames: DriveFrame[], startDist = 200): DriveResult {
  const min = 200 * CAMERA_MIN_FACTOR;
  const max = 200 * CAMERA_MAX_FACTOR;
  let dist = Math.min(max, Math.max(min, startDist));
  let last: HandZoomUpdateResult | null = null;
  const events: ZoomEvent[] = [];
  let framesWithZoom = 0;
  let resetCount = 0;
  let tMs = DRIVE_T_SEC * 1000;
  for (const f of frames) {
    tMs += (f.dt ?? 1 / 60) * 1000;
    last = ctl.update({
      hand: f.ext === null
        ? null
        : zoomHand(makeHandLM(f.ext), f.pinching ?? false, { heldMs: f.heldMs, detected: f.detected, conf: f.conf }),
      axisDragActive: f.axisDrag ?? false,
      dtSec: f.dt ?? 1 / 60,
      timeSec: tMs / 1000,
      videoAspect: 1 // 合成手为各向同性构造 → 用 aspect=1 表达纯几何
    });
    if (last.event) events.push(last.event);
    if (last.justReset) resetCount++;
    if (last.zoomFactor !== 1) framesWithZoom++;
    dist = Math.min(max, Math.max(min, dist * last.zoomFactor));
  }
  DRIVE_T_SEC = tMs / 1000;
  return { events, eventCount: events.length, last: last!, dist, framesWithZoom, resetCount };
}

const F60 = 1 / 60;
/** hold(ext, seconds) → 以 60fps 保持某姿势的帧序列。 */
function hold(ext: [number, number, number, number, number] | null, seconds: number, dt = F60, extra: Partial<DriveFrame> = {}): DriveFrame[] {
  return Array.from({ length: Math.round(seconds / dt) }, () => ({ ext, dt, ...extra }));
}

// =====================================================================
// 张开度识别（度量层——与手势模型解耦）
// =====================================================================
describe('V2.5 五指张开度识别', () => {
  it('1. 全部五指伸展 → openness≈1（OPEN 区）；全部收拢 → openness≈0（CLOSED 区）', () => {
    const o = computeOpenness(makeHandLM(OPEN), 1);
    expect(o.openness).toBeGreaterThan(0.95);
    expect(o.valid).toBe(true);
    const f = computeOpenness(makeHandLM(FIST), 1);
    expect(f.openness).toBeLessThan(0.05);
  });

  it('2. 姿态分类边界：OPEN(1.0) / CLOSED(捏合 0.6、半开 0.51) / TRANSITION(滞后带 0.78-0.85)', () => {
    const ctl = new HandZoomController();
    const probe = (ext: [number, number, number, number, number]): HandPose => {
      // 长时间保持以越过滤波收敛，读稳定分类
      let res: HandZoomUpdateResult | null = null;
      for (let i = 0; i < 30; i++) {
        res = ctl.update({ hand: zoomHand(makeHandLM(ext)), axisDragActive: false, dtSec: F60, timeSec: 10 + i / 60, videoAspect: 1 });
      }
      return res!.pose;
    };
    expect(probe(OPEN)).toBe('OPEN');
    expect(probe(PINCH_POSE)).toBe('CLOSED');   // 真实收拢手势（捏合姿势 0.60）必须可达 CLOSED
    expect(probe(HALF)).toBe('CLOSED');         // 半开 0.514 ≤ 0.78 → CLOSED（靠近握拳的收拢端）
    expect(probe(MID_BAND)).toBe('TRANSITION'); // ≈0.81：滞后带 [0.78, 0.85] 内
    expect(probe(JUST_CLOSED)).toBe('CLOSED');  // ≈0.744：紧贴 CLOSED 线下方
  });

  it('3. 手部旋转（30°/60°）→ 张开度几乎不变（距离比度量的旋转不变性）', () => {
    const base = computeOpenness(makeHandLM(OPEN), 1).openness;
    expect(Math.abs(computeOpenness(makeHandLM(OPEN, 30), 1).openness - base)).toBeLessThan(0.02);
    expect(Math.abs(computeOpenness(makeHandLM(OPEN, 60), 1).openness - base)).toBeLessThan(0.02);
    const fist = computeOpenness(makeHandLM(FIST), 1).openness;
    expect(Math.abs(computeOpenness(makeHandLM(FIST, 45), 1).openness - fist)).toBeLessThan(0.02);
  });

  it('4. 左右手区分：同一几何在 Left/Right 标签下张开度一致（度量与镜像/手性无关）', () => {
    const a = computeOpenness(makeHandLM(OPEN), 1).openness;
    const b = computeOpenness(makeHandLM(OPEN).map((p) => ({ ...p, x: 1 - p.x })), 1).openness;
    expect(Math.abs(a - b)).toBeLessThan(1e-9);
  });

  it('5. 尺度不变性：手远离摄像头（画面占比缩小到 35%）→ 张开度与手势行为完全不变', () => {
    const base = makeHandLM(OPEN);
    const scaled = base.map((p) => ({ ...p, x: WX + (p.x - WX) * 0.35, y: WY + (p.y - WY) * 0.35 }));
    const a = computeOpenness(base, 1).openness;
    const b = computeOpenness(scaled, 1).openness;
    expect(Math.abs(a - b)).toBeLessThan(1e-9);
    // 远距离小手同样能完成 CLOSED→OPEN 手势（时间确认按真实时钟计）
    const scale35 = (ext: [number, number, number, number, number]): NormalizedLandmark[] =>
      makeHandLM(ext).map((p) => lm(WX + (p.x - WX) * 0.35, WY + (p.y - WY) * 0.35));
    const ctl = new HandZoomController();
    const events: ZoomEvent[] = [];
    let t = 10;
    for (const f of [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.4)]) {
      t += F60;
      const res = ctl.update({
        hand: zoomHand(scale35(f.ext as [number, number, number, number, number])),
        axisDragActive: false, dtSec: F60, timeSec: t, videoAspect: 1
      });
      if (res.event) events.push(res.event);
    }
    expect(events).toEqual(['ZOOM_IN']);
  });

  it('6. 画幅不变性：同一物理姿势在 16:9（标定视频 568×320）与 4:3（电脑摄像头 640×480）下张开度一致', () => {
    const W1 = 568, H1 = 320;
    const W2 = 640, H2 = 480;
    const pixel = makeHandLM(OPEN).map((p) => ({ x: p.x * W1, y: p.y * H1 }));
    const lm16 = pixel.map((p) => lm(p.x / W1, p.y / H1));
    const lm43 = pixel.map((p) => lm(p.x / W2, p.y / H2));
    const a = computeOpenness(lm16, W1 / H1).openness;
    const b = computeOpenness(lm43, W2 / H2).openness;
    expect(a).toBeGreaterThan(0.9);
    expect(Math.abs(a - b)).toBeLessThan(1e-9);
  });
});

// =====================================================================
// 基本手势（任务书 §12.1）
// =====================================================================
describe('V2.5 基本手势：一次完整转换 = 一次缩放', () => {
  it('7. CLOSED → OPEN 产生恰好一次 ZOOM_IN；组合乘子 = 0.8（放大 20%）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.4)]);
    expect(r.events).toEqual(['ZOOM_IN']);
    // 动画完成后组合乘子精确 0.8
    const ctl2 = new HandZoomController();
    const r2 = drive(ctl2, [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.6)]);
    const expectedDist = 200 * (1 - 0.20);
    expect(Math.abs(r2.dist - expectedDist)).toBeLessThan(1e-9);
  });

  it('8. OPEN → CLOSED 产生恰好一次 ZOOM_OUT；组合乘子 = 1/0.8（与放大互逆）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...hold(OPEN, 0.3), ...hold(PINCH_POSE, 0.4)]);
    expect(r.events).toEqual(['ZOOM_OUT']);
    const ctl2 = new HandZoomController();
    const r2 = drive(ctl2, [...hold(OPEN, 0.3), ...hold(PINCH_POSE, 0.6)]);
    expect(Math.abs(r2.dist - 200 / (1 - 0.20))).toBeLessThan(1e-9);
  });

  it('9. 从 UNKNOWN 直接保持 OPEN 10 秒 → 0 事件（首个稳定姿态不触发）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, hold(OPEN, 10));
    expect(r.eventCount).toBe(0);
    expect(r.dist).toBe(200); // 相机纹丝不动
  });

  it('10. 从 UNKNOWN 直接保持 CLOSED 10 秒 → 0 事件', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, hold(PINCH_POSE, 10));
    expect(r.eventCount).toBe(0);
    expect(r.dist).toBe(200);
  });

  it('11. 保持 OPEN 额外 10 秒（事件之后）→ 不产生更多事件（动画早已结束）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 10.4)]);
    expect(r.events).toEqual(['ZOOM_IN']);
    expect(Math.abs(r.dist - 200 * 0.8)).toBeLessThan(1e-9); // 保持张开不叠加缩放
  });

  it('12. 保持 CLOSED 额外 10 秒（事件之后）→ 不产生更多事件', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...hold(OPEN, 0.3), ...hold(PINCH_POSE, 10.4)]);
    expect(r.events).toEqual(['ZOOM_OUT']);
    expect(Math.abs(r.dist - 200 / 0.8)).toBeLessThan(1e-9);
  });

  it('13. CLOSED → OPEN → CLOSED 产生恰好两次事件（IN, OUT）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.5), ...hold(PINCH_POSE, 0.5)]);
    expect(r.events).toEqual(['ZOOM_IN', 'ZOOM_OUT']);
    // 一次放大 + 一次缩小精确还原
    expect(Math.abs(r.dist - 200)).toBeLessThan(1e-9);
  });

  it('14. OPEN → CLOSED → OPEN 产生恰好两次事件（OUT, IN）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...hold(OPEN, 0.3), ...hold(PINCH_POSE, 0.5), ...hold(OPEN, 0.5)]);
    expect(r.events).toEqual(['ZOOM_OUT', 'ZOOM_IN']);
    expect(Math.abs(r.dist - 200)).toBeLessThan(1e-9);
  });
});

// =====================================================================
// 防误触（任务书 §12.2 噪声）
// =====================================================================
describe('V2.5 防误触：滞后阈值 + 时间确认', () => {
  it('15. 张开度在 OPEN 阈值附近波动（80ms 交替）→ 0 事件', () => {
    const ctl = new HandZoomController();
    const frames: DriveFrame[] = [];
    for (let i = 0; i < 40; i++) frames.push(...hold(i % 2 === 0 ? OPEN : MID_BAND, 0.08));
    const r = drive(ctl, frames);
    expect(r.eventCount).toBe(0);
    expect(r.dist).toBe(200);
  });

  it('16. 张开度在 CLOSED 阈值附近波动 → 0 事件', () => {
    const ctl = new HandZoomController();
    const frames: DriveFrame[] = [];
    for (let i = 0; i < 40; i++) frames.push(...hold(i % 2 === 0 ? JUST_CLOSED : MID_BAND, 0.08));
    const r = drive(ctl, frames);
    expect(r.eventCount).toBe(0);
    expect(r.dist).toBe(200);
  });

  it('17. 短暂中间姿态（滞后带内数帧）不破坏转换检测 → 仍恰好一次事件', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...hold(PINCH_POSE, 0.3),
      ...hold(MID_BAND, 4 * F60),
      ...hold(OPEN, 0.5)
    ]);
    expect(r.events).toEqual(['ZOOM_IN']);
  });

  it('18. 关键点缺失 / 短暂跟踪丢失 → 0 事件、状态机复位；重获需重新完成完整转换', () => {
    const ctl = new HandZoomController();
    // 先确立 CLOSED，随后手消失
    const r1 = drive(ctl, [...hold(PINCH_POSE, 0.3), ...hold(null, 0.2)]);
    expect(r1.resetCount).toBeGreaterThan(0);
    expect(r1.last.stablePose).toBe('UNKNOWN');
    // 重获后直接张开：稳定 OPEN 确立但 previous=UNKNOWN → 不触发
    const r2 = drive(ctl, hold(OPEN, 0.5));
    expect(r2.eventCount).toBe(0);
    // 之后完成一次完整转换：OPEN→CLOSED（此时 stable=OPEN）→ 恰好 ZOOM_OUT
    const r3 = drive(ctl, hold(PINCH_POSE, 0.5));
    expect(r3.events).toEqual(['ZOOM_OUT']);
  });

  it('19. 非有限坐标 → 本帧无效：不产生事件、状态机复位', () => {
    const bad = makeHandLM(OPEN);
    bad[8] = { ...bad[8], x: NaN };
    expect(computeOpenness(bad, 1).valid).toBe(false);
    const ctl = new HandZoomController();
    const r1 = drive(ctl, hold(PINCH_POSE, 0.3));
    expect(r1.last.stablePose).toBe('CLOSED');
    const res = ctl.update({ hand: zoomHand(bad), axisDragActive: false, dtSec: F60, timeSec: 11, videoAspect: 1 });
    expect(res.justReset).toBe(true);
    expect(res.stablePose).toBe('UNKNOWN');
    // 后续 OPEN 从 UNKNOWN 确立 → 无事件；需重新完成完整转换才触发
    const r3 = drive(ctl, hold(OPEN, 0.4));
    expect(r3.eventCount).toBe(0);
  });

  it('20. 极小投影手（掌宽 < 1.5% 画面宽）→ 质量门控拒绝：永不触发事件', () => {
    const tiny = makeHandLM(OPEN).map((p) => lm(WX + (p.x - WX) * 0.05, WY + (p.y - WY) * 0.05));
    const r = computeOpenness(tiny, 1);
    expect(r.valid).toBe(false);
    expect(r.palmScale).toBeLessThan(MIN_PALM_SCALE);
    const ctl = new HandZoomController();
    const events: ZoomEvent[] = [];
    let t = 10;
    // CLOSED 正常确立，随后「张开阶段」全部是极小投影手 → 每帧被门控拒绝 → 永不触发
    for (let i = 0; i < 18; i++) {
      t += F60;
      const res = ctl.update({ hand: zoomHand(makeHandLM(PINCH_POSE)), axisDragActive: false, dtSec: F60, timeSec: t, videoAspect: 1 });
      if (res.event) events.push(res.event);
    }
    for (let i = 0; i < 24; i++) {
      t += F60;
      const res = ctl.update({ hand: zoomHand(tiny), axisDragActive: false, dtSec: F60, timeSec: t, videoAspect: 1 });
      if (res.event) events.push(res.event);
    }
    expect(events.length).toBe(0);
    expect(ctl.state).toBe('UNKNOWN');
  });

  it('21. 掌心单帧跳变（身份切换特征）→ 复位；重获需重新确立稳定姿态', () => {
    const ctl = new HandZoomController();
    const r1 = drive(ctl, hold(PINCH_POSE, 0.3));
    expect(r1.last.stablePose).toBe('CLOSED');
    // 下一帧同一姿势但掌心瞬移 0.5（> MAX_PALM_JUMP 0.35）
    const jumped = makeHandLM(PINCH_POSE).map((p) => lm(p.x + 0.5, p.y));
    const res = ctl.update({ hand: zoomHand(jumped), axisDragActive: false, dtSec: F60, timeSec: 11, videoAspect: 1 });
    expect(res.justReset).toBe(true);
    expect(res.resetReason).toBe('unstable');
    expect(res.stablePose).toBe('UNKNOWN');
    // 重获后直接 OPEN：从 UNKNOWN 确立，不触发事件
    const r3 = drive(ctl, hold(OPEN, 0.4));
    expect(r3.eventCount).toBe(0);
  });
});

// =====================================================================
// 相机数学与动画（任务书 §12.3）
// =====================================================================
describe('V2.5 相机数学与动画', () => {
  it('22. 动画精确收尾：组合各帧乘子 = 目标步长（无浮点残差），且动画期间单调推进', () => {
    const ctl = new HandZoomController();
    let t = 10;
    let cumulative = 1;
    const factors: number[] = [];
    let eventSeen = false;
    for (const f of [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.5)]) {
      t += F60;
      const res = ctl.update({
        hand: f.ext === null ? null : zoomHand(makeHandLM(f.ext)),
        axisDragActive: false, dtSec: F60, timeSec: t, videoAspect: 1
      });
      if (res.event) eventSeen = true;
      if (res.zoomFactor !== 1) {
        factors.push(res.zoomFactor);
        cumulative *= res.zoomFactor;
      }
    }
    expect(eventSeen).toBe(true);
    expect(factors.length).toBeGreaterThan(10); // ≈250ms @60fps
    expect(Math.abs(cumulative - 0.8)).toBeLessThan(1e-9); // 精确到达目标
    // 动画结束后不再有非 1 乘子（不重启、不累积）
    const after = drive(ctl, hold(OPEN, 0.4));
    expect(after.framesWithZoom).toBe(0);
  });

  it('23. 动画时长 ≈ animationSec（250ms @60fps ≈ 15 帧有缩放）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.5)]);
    expect(r.framesWithZoom).toBeGreaterThanOrEqual(13);
    expect(r.framesWithZoom).toBeLessThanOrEqual(18);
  });

  it('24. 反复缩放一致：3 个完整开合循环 → 精确回到原距离（每对 IN/OUT 互逆）', () => {
    const ctl = new HandZoomController();
    let frames: DriveFrame[] = [...hold(PINCH_POSE, 0.3)];
    for (let k = 0; k < 3; k++) frames = frames.concat(hold(OPEN, 0.45), hold(PINCH_POSE, 0.45));
    frames = frames.concat(hold(PINCH_POSE, 0.1)); // 尾帧：让最后一个动画完整走完
    const r = drive(ctl, frames);
    expect(r.events).toEqual(['ZOOM_IN', 'ZOOM_OUT', 'ZOOM_IN', 'ZOOM_OUT', 'ZOOM_IN', 'ZOOM_OUT']);
    expect(Math.abs(r.dist - 200)).toBeLessThan(1e-9);
  });

  it('25. 相机夹紧：快速连续开合（0.28s/相）→ 同向事件连发，放大至 minFactor / 缩小至 maxFactor 不越界', () => {
    // 快节奏交替：稳定确认间隔 0.28s < 冷却 0.35s → 对侧确认被冷却吞掉、同侧每 2 次确认
    // 放行 1 个事件 → 同向连发直至撞夹紧（滤波滞后 ≈3 帧，0.28s 相位仍满足 0.18s 确认）。
    const ctl = new HandZoomController();
    const frames: DriveFrame[] = [...hold(PINCH_POSE, 0.3)];
    for (let k = 0; k < 40; k++) frames.push(...hold(k % 2 === 0 ? OPEN : PINCH_POSE, 0.28));
    const r = drive(ctl, frames);
    expect(r.dist).toBeCloseTo(200 * CAMERA_MIN_FACTOR, 6);
    const ctl2 = new HandZoomController();
    const frames2: DriveFrame[] = [...hold(OPEN, 0.3)];
    for (let k = 0; k < 40; k++) frames2.push(...hold(k % 2 === 0 ? PINCH_POSE : OPEN, 0.28));
    const r2 = drive(ctl2, frames2);
    expect(r2.dist).toBeCloseTo(200 * CAMERA_MAX_FACTOR, 6);
  });

  it('26. 动画中发生新事件 → 安全重基（无跳变，动画走完并稳定）', () => {
    const ctl = new HandZoomController({ cooldownSec: 0.1, animationSec: 0.5 });
    // CLOSED 确立 → OPEN 确立触发 ZOOM_IN（动画 0.5s）→ 0.28s 后 CLOSED 确立触发 ZOOM_OUT（动画中途重基）
    const r = drive(ctl, [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.31), ...hold(PINCH_POSE, 1.0)]);
    expect(r.events).toEqual(['ZOOM_IN', 'ZOOM_OUT']);
    // 重基语义：ZOOM_OUT 以「事件时刻的动画位置」为新起点 ÷0.8 → 位置在 (200, 250) 区间
    expect(r.dist).toBeGreaterThan(200);
    expect(r.dist).toBeLessThan(250);
    // 动画走完后距离稳定（延续 r.dist 继续驱动）
    const after = drive(ctl, hold(PINCH_POSE, 0.5), r.dist);
    expect(after.framesWithZoom).toBe(0);
    expect(after.dist).toBe(r.dist);
  });

  it('27. 帧率无关：同一手势时间线在 30fps 与 60fps 下事件与最终距离一致', () => {
    const run = (fps: number): { events: ZoomEvent[]; dist: number } => {
      const ctl = new HandZoomController();
      const dt = 1 / fps;
      const r = drive(ctl, [...hold(PINCH_POSE, 0.3, dt), ...hold(OPEN, 0.5, dt)]);
      return { events: r.events, dist: r.dist };
    };
    const a = run(60);
    const b = run(30);
    expect(a.events).toEqual(['ZOOM_IN']);
    expect(b.events).toEqual(['ZOOM_IN']);
    expect(Math.abs(a.dist - b.dist)).toBeLessThan(1e-6);
  });
});

// =====================================================================
// 交互优先级（抓轴）
// =====================================================================
describe('V2.5 交互优先级：抓轴优先，手势不干扰抓轴', () => {
  it('28. 拖轴期间手势状态机复位：不产生事件、稳定姿态保持 UNKNOWN', () => {
    const ctl = new HandZoomController();
    // 拖轴期间张开度剧烈变化也不解释为手势（每帧先复位、永不进入确认流程）
    const dragFrames: DriveFrame[] = [];
    for (let i = 0; i < 30; i++) dragFrames.push({ ext: i % 2 === 0 ? OPEN : PINCH_POSE, axisDrag: true });
    const r = drive(ctl, dragFrames);
    expect(r.eventCount).toBe(0);
    expect(r.last.stablePose).toBe('UNKNOWN');
    // 拖轴结束后：UNKNOWN → 张开确立（无事件），随后的闭合转换触发 ZOOM_OUT
    const r2 = drive(ctl, hold(OPEN, 0.4));
    expect(r2.eventCount).toBe(0);
    const r3 = drive(ctl, hold(PINCH_POSE, 0.4));
    expect(r3.events).toEqual(['ZOOM_OUT']);
  });

  it('29. 拖轴期间已触发的有限动画继续走完（相机平滑到位，不冻结在半路）', () => {
    const ctl = new HandZoomController();
    const r1 = drive(ctl, [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.3)]);
    expect(r1.eventCount).toBe(1); // 事件已触发，动画进行中（0.25s 未走完）
    expect(r1.dist).toBeGreaterThan(200 * 0.8); // 动画中途：尚未到位
    // 拖轴期间动画继续推进
    const r2 = drive(ctl, hold(OPEN, 0.1, F60, { axisDrag: true }), r1.dist);
    expect(r2.framesWithZoom).toBeGreaterThan(0); // 动画尚未结束 → 仍在平滑推进
    // 拖轴继续至动画结束后：距离精确到位且不再变化
    const r3 = drive(ctl, hold(OPEN, 0.4, F60, { axisDrag: true }), r2.dist);
    expect(r3.dist).toBeCloseTo(200 * 0.8, 6);
    const r4 = drive(ctl, hold(OPEN, 0.3, F60, { axisDrag: true }), r3.dist);
    expect(r4.framesWithZoom).toBe(0); // 动画已结束 → 不再移动
    expect(r4.dist).toBe(r3.dist);
  });

  it('30. AxisGrabController.grabSuppressed 能力保留：V2.5 起传 false（抓轴随时可用）', () => {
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
});

// =====================================================================
// V2.5 尺度 / 噪声（度量层补充——种子随机）
// =====================================================================

/** mulberry32 种子随机数（确定性，可复现）。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 高斯噪声扰动 landmark（模拟低分辨率摄像头的关键点抖动）。 */
function noisyLM(l: NormalizedLandmark[], sigma: number, rnd: () => number): NormalizedLandmark[] {
  const g = () => {
    const u = Math.max(rnd(), 1e-9);
    const v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  return l.map((p) => lm(p.x + g() * sigma, p.y + g() * sigma));
}

describe('V2.5 低分辨率噪声下的手势稳定性', () => {
  it('31. σ=0.005 噪声：静止张开手 10 秒 → 0 事件（噪声不伪造手势）', () => {
    const rnd = mulberry32(42);
    const ctl = new HandZoomController();
    let t = 10;
    let events = 0;
    for (let i = 0; i < 600; i++) {
      t += F60;
      const res = ctl.update({
        hand: zoomHand(noisyLM(makeHandLM(OPEN), 0.005, rnd)),
        axisDragActive: false, dtSec: F60, timeSec: t, videoAspect: 1
      });
      if (res.event) events++;
    }
    expect(events).toBe(0);
  });

  it('32. σ=0.005 噪声：真实 CLOSED→OPEN 转换 → 恰好一次 ZOOM_IN', () => {
    const rnd = mulberry32(7);
    const ctl = new HandZoomController();
    const events: ZoomEvent[] = [];
    let t = 10;
    for (const f of [...hold(PINCH_POSE, 0.3), ...hold(OPEN, 0.5)]) {
      t += F60;
      const res = ctl.update({
        hand: zoomHand(noisyLM(makeHandLM(f.ext as [number, number, number, number, number]), 0.005, rnd)),
        axisDragActive: false, dtSec: F60, timeSec: t, videoAspect: 1
      });
      if (res.event) events.push(res.event);
    }
    expect(events).toEqual(['ZOOM_IN']);
  });
});

// ---------------- 最小 DOM 垫片（仅测试进程内；V2Controller 构造需要 document） ----------------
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

// =====================================================================
// 真实 V2Controller 集成（tick 管线）
// =====================================================================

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

function makeGestureHand(role: 'Left' | 'Right', mid: { x: number; y: number }, pinching: boolean, openFingers = false): DetectedHand {
  const cx = mid.x / VW;
  const cy = mid.y / VH;
  // 非捏合间距必须使归一化距离 > 释放阈值 0.42（0.10/0.18 ≈ 0.556），否则笔画永不提交
  const d = pinching ? 0.004 : 0.10;
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) => lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002));
  l[0] = lm(cx, cy + 0.12);
  l[5] = lm(cx - PALM_HALF, cy + 0.06);
  l[9] = lm(cx, cy + 0.04);
  l[17] = lm(cx + PALM_HALF, cy + 0.06);
  l[4] = lm(cx - d / 2, cy);
  l[8] = lm(cx + d / 2, cy);
  if (openFingers) {
    // 五指伸直（tip 距腕 > pip 距腕）+ 拇指张开（拇指尖远离小指根）
    const dirs = [-0.35, -0.12, 0.1, 0.33];
    const tips = [8, 12, 16, 20];
    const pips = [6, 10, 14, 18];
    for (let f = 0; f < 4; f++) {
      const tipD = 0.75;
      const pipD = 0.5;
      put(l, tips[f], cx + Math.sin(dirs[f]) * tipD, cy - Math.cos(dirs[f]) * tipD * 0.8);
      put(l, pips[f], cx + Math.sin(dirs[f]) * pipD, cy - Math.cos(dirs[f]) * pipD * 0.8);
    }
    l[4] = lm(cx - 0.16, cy - 0.02); // 拇指向左张开（远离 17）
  }
  return { landmarks: l, worldLandmarks: null, handedness: role, handednessConfidence: 0.99, timestamp: performance.now() };
}

function put(l: NormalizedLandmark[], i: number, x: number, y: number): void {
  l[i] = lm(x, y);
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
  viewportW(): number { return VW; }
  viewportH(): number { return VH; }
  visibleWidthAtZ0(): number { return 2 * CAM_DIST * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH); }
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
  setCoordinateFrame(): void {}
  setHandStates(): void {}
  setWorkspaceBounds(): void {}
  setPlaneHelper(): void {}
  setAxisHighlight(): void {}
  setCursor(): void {}
  setBrushTip(): void {}
  setCursorState(): void {}
  setPreviewLine(): void {}
  zoomByFactor(f: number): void { this.zoomCalls.push(f); }
  get cameraZoomPercent(): number { return 100; }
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

describe('V2.5 真实 V2Controller 集成（手势式缩放）', () => {
  it('33. 左手 CLOSED→OPEN 一次手势 → 恰好一次缩放（组合乘子 ≈0.8）+ 徽标动画期间激活；右手捏合绘制同时继续', async () => {
    const rig = await makeReadyRig();
    const idleRight = makeGestureHand('Right', { x: 460, y: 250 }, false);
    // CLOSED（捏合姿势、远离轴）保持 0.3s → OPEN 保持 0.5s
    for (let i = 0; i < 18; i++) rig.tick(1000 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, true), idleRight);
    for (let i = 0; i < 40; i++) rig.tick(1300 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, false, true), idleRight);
    // 组合乘子 = 0.8（动画已完整走完）
    const product = rig.overlay.zoomCalls.reduce((s, f) => s * f, 1);
    expect(rig.overlay.zoomCalls.length).toBeGreaterThan(10);
    expect(Math.abs(product - 0.8)).toBeLessThan(1e-6);
    // 徽标在动画结束后关闭
    expect(rig.overlay.zoomIndicator.active).toBe(false);
    // 右手捏合绘制在缩放特性存在时继续产生采样
    for (let i = 0; i < 12; i++) {
      rig.tick(3000 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, false, true), makeGestureHand('Right', { x: 460 + i * 4, y: 250 }, true));
    }
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(3);
  });

  it('34. 手保持张开 10 秒（600 帧）→ zoomCalls 不再增长（手不动则相机不动的集成级验证）', async () => {
    const rig = await makeReadyRig();
    const idleRight = makeGestureHand('Right', { x: 460, y: 250 }, false);
    for (let i = 0; i < 18; i++) rig.tick(1000 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, true), idleRight);
    // OPEN 保持 1s：事件 + 250ms 动画在此窗口内完整结束
    for (let i = 0; i < 60; i++) rig.tick(1300 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, false, true), idleRight);
    const countAfterAnimation = rig.overlay.zoomCalls.length;
    expect(countAfterAnimation).toBeGreaterThan(0);
    // 继续保持张开 600 帧（10s）
    for (let i = 0; i < 600; i++) rig.tick(3000 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, false, true), idleRight);
    expect(rig.overlay.zoomCalls.length).toBe(countAfterAnimation);
  });

  it('35. 左手捏合抓轴拖动 → 手势状态机复位、拖动期间 0 缩放；轴抓取照常工作', async () => {
    const rig = await makeReadyRig();
    const idleRight = makeGestureHand('Right', { x: 460, y: 250 }, false);
    // 先做一次手势（CLOSED→OPEN）进入 OPEN 稳定姿态
    for (let i = 0; i < 18; i++) rig.tick(1000 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, true), idleRight);
    for (let i = 0; i < 30; i++) rig.tick(1300 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, false, true), idleRight);
    const zoomAfterGesture = rig.overlay.zoomCalls.length;
    expect(zoomAfterGesture).toBeGreaterThan(0);
    // 左手捏合抓轴并拖动（拖动期间开放度变化不解释为手势）
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    for (let i = 0; i < 12; i++) {
      rig.tick(3000 + i * 16.67, makeGestureHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), idleRight);
    }
    const axisState = (rig.controller as unknown as { axisGrab: { grabbedAxis: string | null } }).axisGrab.grabbedAxis;
    expect(axisState !== null).toBe(true);
    const zoomDuringDrag = rig.overlay.zoomCalls.length;
    for (let i = 0; i < 20; i++) {
      rig.tick(3300 + i * 16.67, makeGestureHand('Left', { x: grabMid.x, y: grabMid.y + 40 + (i % 2) * 10 }, true), idleRight);
    }
    expect(rig.overlay.zoomCalls.length).toBe(zoomDuringDrag); // 拖动期间 0 缩放
  });

  it('36. 右手绘制与撤销 / 重做在手势缩放特性存在时保持正常', async () => {
    const rig = await makeReadyRig();
    const idleLeft = makeGestureHand('Left', { x: 100, y: 500 }, false);
    for (let i = 0; i < 12; i++) rig.tick(1000 + i * 16.67, idleLeft, makeGestureHand('Right', { x: 420 + i * 4, y: 250 }, true));
    for (let i = 0; i < 12; i++) rig.tick(1200 + i * 16.67, idleLeft, makeGestureHand('Right', { x: 460, y: 250 }, false));
    const doc = (rig.controller as unknown as { strokeDoc: { count: number; undo(): boolean; redo(): boolean } }).strokeDoc;
    expect(doc.count).toBeGreaterThanOrEqual(1);
    expect(doc.undo()).toBe(true);
    expect(doc.redo()).toBe(true);
  });
});
