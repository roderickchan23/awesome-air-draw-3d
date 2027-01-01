/**
 * V2.4.5 左手五指张合缩放测试。
 * - 纯逻辑：computeOpenness / HandZoomController（合成 landmark，确定性）
 * - 抓轴抑制：AxisGrabController.grabSuppressed
 * - 真实控制器集成：V2Controller.tick()（FakeOverlay 记录缩放与指示徽标）
 */
import { describe, it, before, after } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { computeOpenness, HandZoomController, CAMERA_MIN_FACTOR, CAMERA_MAX_FACTOR, MIN_PALM_SCALE } from '../src/spatial/HandZoomController';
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
// 合成手构造（确定性；比例度量与 3.1 节一致）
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
  // 掌宽 = dist(5,17)；拇指张开度 = dist(4,17)/掌宽（握 0.75 → 开 1.35）
  put(5, WX - PALM_HALF, WY);
  put(17, WX + PALM_HALF, WY);
  const spanD = 0.18 * (0.75 + 0.6 * ext[4]);
  put(2, WX - 0.06, WY - 0.05);
  put(3, WX + PALM_HALF - spanD * 0.55, WY - 0.03);
  put(4, WX + PALM_HALF - spanD, WY);
  return l;
}

const OPEN: [number, number, number, number, number] = [1, 1, 1, 1, 1];
const FIST: [number, number, number, number, number] = [0, 0, 0, 0, 0];
const HALF: [number, number, number, number, number] = [0.5, 0.5, 0.5, 0.5, 0.5];
/** 真实「捏合」姿势（四指伸直、拇指食指收拢）——实拍数据（画幅修正后）openness≈0.60-0.74。 */
const PINCH_POSE: [number, number, number, number, number] = [0.15, 1, 1, 1, 0];
/** 死区中心姿势（openness≈0.82 = neutralOpenness，strength≈0）。 */
const NEUTRAL: [number, number, number, number, number] = [0.67, 0.67, 0.67, 0.67, 0.67];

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

/** 驱动若干帧；返回最后一帧结果，并累计模拟相机距离（base=200mm，含 overlay 层夹紧）。 */
function drive(
  ctl: HandZoomController,
  frames: Array<{ ext: [number, number, number, number, number] | null; pinching?: boolean; dt?: number; heldMs?: number; detected?: boolean; conf?: number }>,
  baseDist = 200
): { last: ReturnType<HandZoomController['update']>; dist: number; states: string[] } {
  const min = baseDist * CAMERA_MIN_FACTOR;
  const max = baseDist * CAMERA_MAX_FACTOR;
  let dist = Math.min(max, Math.max(min, baseDist));
  let last: ReturnType<HandZoomController['update']> | null = null;
  const states: string[] = [];
  let t = 10;
  for (const f of frames) {
    t += (f.dt ?? 1 / 60) * 1000;
    last = ctl.update({
      hand: f.ext === null
        ? null
        : zoomHand(makeHandLM(f.ext), f.pinching ?? false, { heldMs: f.heldMs, detected: f.detected, conf: f.conf }),
      axisDragActive: false,
      dtSec: f.dt ?? 1 / 60,
      timeSec: t / 1000,
      videoAspect: 1 // 合成手为各向同性构造 → 用 aspect=1 表达纯几何
    });
    dist = Math.min(max, Math.max(min, dist * last.zoomFactor));
    states.push(last.state);
  }
  return { last: last!, dist, states };
}

// =====================================================================
// 手势识别
// =====================================================================
describe('V2.4.5 五指张开度识别', () => {
  it('1. 全部五指伸展 → openness≈1，连续确认帧后进入 ACTIVE', () => {
    const o = computeOpenness(makeHandLM(OPEN), 1);
    expect(o.openness).toBeGreaterThan(0.95);
    const ctl = new HandZoomController();
    const { last, states } = drive(ctl, [
      { ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN }
    ]);
    expect(states[0]).toBe('PENDING');
    expect(last.state).toBe('ACTIVE');
    expect(last.justActivated).toBe(true);
  });

  it('2. 全部收拢 → openness≈0，永不激活', () => {
    const o = computeOpenness(makeHandLM(FIST), 1);
    expect(o.openness).toBeLessThan(0.05);
    const ctl = new HandZoomController();
    const { last, states } = drive(ctl, Array.from({ length: 20 }, () => ({ ext: FIST })));
    expect(states.every((s) => s === 'INACTIVE')).toBe(true);
    expect(last.zoomFactor).toBe(1);
  });

  it('3. 四指伸展拇指收拢 → openness≈0.8，落在捏合簇与全开簇之间的分隔带，不激活', () => {
    const ext: [number, number, number, number, number] = [1, 1, 1, 1, 0];
    const o = computeOpenness(makeHandLM(ext), 1);
    // 真实标定：捏合姿势可达 0.777，全开簇 ≥0.917；0.8 位于分隔带（0.78-0.92）内
    expect(o.openness).toBeGreaterThan(0.72);
    expect(o.openness).toBeLessThan(0.84); // 低于激活线 0.84
    const ctl = new HandZoomController();
    const { last, states } = drive(ctl, Array.from({ length: 10 }, () => ({ ext })));
    expect(states.every((s) => s === 'INACTIVE')).toBe(true);
    expect(last.zoomFactor).toBe(1);
  });

  it('3b. 真实捏合姿势（openness≈0.6）不激活缩放——不与抓轴手势冲突', () => {
    const o = computeOpenness(makeHandLM(PINCH_POSE), 1);
    expect(o.openness).toBeGreaterThan(0.5);
    expect(o.openness).toBeLessThan(0.78); // 真实捏合簇上沿 0.777
    const ctl = new HandZoomController();
    const { last, states } = drive(ctl, Array.from({ length: 10 }, () => ({ ext: PINCH_POSE })));
    expect(states.every((st) => st === 'INACTIVE')).toBe(true);
    expect(last.zoomFactor).toBe(1);
  });

  it('3c. 激活后收拢到捏合姿势 → strength < 0（真实缩小方向可达）', () => {
    const ctl = new HandZoomController();
    drive(ctl, [{ ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN }]);
    // 平滑滤波需数帧收敛到捏合区间（0.6 + 0.4·0.75ⁿ → n=12 时 ≈0.613）
    let res: ReturnType<HandZoomController['update']> | null = null;
    for (let i = 0; i < 12; i++) {
      res = ctl.update({
        hand: zoomHand(makeHandLM(PINCH_POSE)),
        axisDragActive: false,
        dtSec: 1 / 60,
        timeSec: 10 + i / 60,
        videoAspect: 1
      });
      expect(res.state).toBe('ACTIVE'); // 捏合姿势 openness≈0.6 未触发退出（exitOnRelease=false）
    }
    expect(res!.strength).toBeLessThan(0); // 收拢 → 缩小
    expect(res!.strength).toBeLessThan(-0.4); // 中等缩放速率（中性 0.82、增益 3.2）
    expect(res!.zoomFactor).toBeGreaterThan(1);
  });

  it('4. 仅拇指伸展 → openness≈0.2，不激活', () => {
    const ext: [number, number, number, number, number] = [0, 0, 0, 0, 1];
    const o = computeOpenness(makeHandLM(ext), 1);
    expect(o.openness).toBeLessThan(0.25);
    const ctl = new HandZoomController();
    const { states } = drive(ctl, Array.from({ length: 10 }, () => ({ ext })));
    expect(states.every((s) => s === 'INACTIVE')).toBe(true);
  });

  it('5. 部分伸展（0.5）→ 不激活；激活后稳定处于死区不产生缩放', () => {
    const ctl = new HandZoomController();
    const { states } = drive(ctl, Array.from({ length: 10 }, () => ({ ext: HALF })));
    expect(states.every((s) => s === 'INACTIVE')).toBe(true);
    // 先激活，再回到死区中心（中性姿势）：滤波收敛后 strength=0、无缩放、模式保持
    const ctl2 = new HandZoomController();
    const settled = drive(ctl2, [
      { ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN },
      ...Array.from({ length: 20 }, () => ({ ext: NEUTRAL }))
    ]);
    expect(settled.last.state).toBe('ACTIVE');
    expect(settled.last.strength).toBe(0);
    expect(settled.last.zoomFactor).toBe(1);
    // 继续保持中性姿势 → 距离完全不变（死区防抖）
    const stable = drive(ctl2, Array.from({ length: 10 }, () => ({ ext: NEUTRAL })), settled.dist);
    expect(stable.dist).toBe(settled.dist);
  });

  it('6. 手部旋转（30°/60°）→ 张开度几乎不变（距离比度量的旋转不变性）', () => {
    const base = computeOpenness(makeHandLM(OPEN), 1).openness;
    expect(Math.abs(computeOpenness(makeHandLM(OPEN, 30), 1).openness - base)).toBeLessThan(0.02);
    expect(Math.abs(computeOpenness(makeHandLM(OPEN, 60), 1).openness - base)).toBeLessThan(0.02);
    const fist = computeOpenness(makeHandLM(FIST), 1).openness;
    expect(Math.abs(computeOpenness(makeHandLM(FIST, 45), 1).openness - fist)).toBeLessThan(0.02);
  });

  it('7. 左右手区分：同一几何在 Left/Right 标签下张开度一致（度量与镜像/手性无关）', () => {
    const a = computeOpenness(makeHandLM(OPEN), 1).openness;
    const b = computeOpenness(makeHandLM(OPEN).map((p) => ({ ...p, x: 1 - p.x })), 1).openness; // 水平镜像
    expect(Math.abs(a - b)).toBeLessThan(1e-9);
  });

  it('7b. 尺度不变性：手远离摄像头（画面占比缩小到 35%）→ 张开度与缩放行为完全不变', () => {
    // 真实场景：电脑摄像头下用户手离得远，手在画面里只占很少像素。
    // 所有度量都是「距离比值」→ 手整体缩小不改变任何比值。
    const base = makeHandLM(OPEN);
    const scaled = base.map((p) => ({
      ...p, x: WX + (p.x - WX) * 0.35, y: WY + (p.y - WY) * 0.35
    }));
    const a = computeOpenness(base, 1).openness;
    const b = computeOpenness(scaled, 1).openness;
    expect(Math.abs(a - b)).toBeLessThan(1e-9);
    // 控制器层面：远距离小手同样能在 4 帧确认后激活
    const ctl = new HandZoomController();
    let last: ReturnType<HandZoomController['update']> | null = null;
    for (let i = 0; i < 4; i++) {
      last = ctl.update({
        hand: zoomHand(scaled), axisDragActive: false, dtSec: 1 / 60, timeSec: 10 + i / 60, videoAspect: 1
      });
    }
    expect(last!.state).toBe('ACTIVE');
    expect(last!.justActivated).toBe(true);
  });

  it('7c. 画幅不变性：同一物理姿势在 16:9（标定视频 568×320）与 4:3（电脑摄像头 640×480）下张开度一致', () => {
    // 同一批像素坐标分别按两种画幅归一化 → 各自用真实宽高比修正 → 度量一致。
    // 这是「手机视频标定 → 电脑摄像头运行」阈值可迁移的数学基础。
    const W1 = 568, H1 = 320;
    const W2 = 640, H2 = 480;
    const pixel = makeHandLM(OPEN).map((p) => ({ x: p.x * W1, y: p.y * H1 }));
    const lm16 = pixel.map((p) => lm(p.x / W1, p.y / H1));
    const lm43 = pixel.map((p) => lm(p.x / W2, p.y / H2));
    const a = computeOpenness(lm16, W1 / H1).openness;
    const b = computeOpenness(lm43, W2 / H2).openness;
    expect(a).toBeGreaterThan(0.9); // 全开姿势的量级健全性
    expect(Math.abs(a - b)).toBeLessThan(1e-9);
  });
});

// =====================================================================
// V2.5 尺度 / 噪声 / 质量门控鲁棒性
// =====================================================================

/** 把整只手朝 (cx, cy) 缩放 s 倍（模拟手远离摄像头 / 距离变化）。 */
function scaleLM(l: NormalizedLandmark[], s: number, cx = WX, cy = WY): NormalizedLandmark[] {
  return l.map((p) => lm(cx + (p.x - cx) * s, cy + (p.y - cy) * s));
}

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

describe('V2.5 尺度 / 噪声 / 质量门控鲁棒性', () => {
  const TEST_SCALES = [0.20, 0.35, 0.50, 0.75, 1.00];
  const upd = (
    ctl: HandZoomController,
    lms: NormalizedLandmark[] | null,
    i: number,
    t0 = 10
  ): ReturnType<HandZoomController['update']> =>
    ctl.update({ hand: lms === null ? null : zoomHand(lms), axisDragActive: false, dtSec: 1 / 60, timeSec: t0 + i / 60, videoAspect: 1 });

  it('20. 同一姿势在 5 档投影尺度下 openness 一致（≤0.08），激活决策一致', () => {
    const baseOpen = computeOpenness(makeHandLM(OPEN), 1).openness;
    const basePinch = computeOpenness(makeHandLM(PINCH_POSE), 1).openness;
    for (const s of TEST_SCALES) {
      const oOpen = computeOpenness(scaleLM(makeHandLM(OPEN), s), 1).openness;
      const oPinch = computeOpenness(scaleLM(makeHandLM(PINCH_POSE), s), 1).openness;
      expect(Math.abs(oOpen - baseOpen)).toBeLessThanOrEqual(0.08);
      expect(Math.abs(oPinch - basePinch)).toBeLessThanOrEqual(0.08);
      // 激活决策一致：全开激活、捏合永不激活
      const ctlA = new HandZoomController();
      let lastA: ReturnType<HandZoomController['update']> | null = null;
      for (let i = 0; i < 4; i++) lastA = upd(ctlA, scaleLM(makeHandLM(OPEN), s), i);
      expect(lastA!.state).toBe('ACTIVE');
      const ctlB = new HandZoomController();
      for (let i = 0; i < 10; i++) upd(ctlB, scaleLM(makeHandLM(PINCH_POSE), s), i, 20);
      expect(ctlB.state).toBe('INACTIVE');
    }
  });

  it('21. 低分辨率噪声（σ=0.002 / 0.005）不改变缩放方向；捏合姿势 0 误激活', () => {
    for (const sigma of [0.002, 0.005]) {
      // 张开手：快速激活且平滑后保持在全开区间（噪声不拖偏决策）
      const rnd = mulberry32(42);
      const ctl = new HandZoomController();
      let activatedAt = -1;
      for (let i = 0; i < 60; i++) {
        const res = upd(ctl, noisyLM(makeHandLM(OPEN), sigma, rnd), i);
        if (res.state === 'ACTIVE' && activatedAt < 0) activatedAt = i;
      }
      expect(activatedAt).toBeGreaterThanOrEqual(0);
      expect(activatedAt).toBeLessThan(8);
      expect(ctl.openness).toBeGreaterThan(0.8);
      // 捏合姿势：噪声下永不激活（误激活 = 0）
      const rnd2 = mulberry32(7);
      const ctl2 = new HandZoomController();
      for (let i = 0; i < 60; i++) upd(ctl2, noisyLM(makeHandLM(PINCH_POSE), sigma, rnd2), i, 30);
      expect(ctl2.state).toBe('INACTIVE');
    }
  });

  it('22. 非有限坐标 → 本帧几何无效：不激活 / 激活中立即安全停止', () => {
    const bad = makeHandLM(OPEN);
    bad[8] = { ...bad[8], x: NaN };
    expect(computeOpenness(bad, 1).valid).toBe(false);
    const ctl = new HandZoomController();
    for (let i = 0; i < 4; i++) upd(ctl, makeHandLM(OPEN), i);
    expect(ctl.state).toBe('ACTIVE');
    const res = upd(ctl, bad, 4);
    expect(res.justDeactivated).toBe(true);
    expect(res.reason).toBe('unstable');
    expect(res.zoomFactor).toBe(1);
    expect(ctl.state).toBe('INACTIVE');
  });

  it('23. 极小投影手（掌宽 < 1.5% 画面宽）→ 质量门控拒绝，不激活', () => {
    const tiny = scaleLM(makeHandLM(OPEN), 0.05);
    const r = computeOpenness(tiny, 1);
    expect(r.valid).toBe(false);
    expect(r.palmScale).toBeLessThan(MIN_PALM_SCALE);
    const ctl = new HandZoomController();
    for (let i = 0; i < 10; i++) upd(ctl, tiny, i, 40);
    expect(ctl.state).toBe('INACTIVE');
  });

  it('24. 掌心单帧跳变（身份切换特征）→ 立即停止、不产生缩放、滤波重置', () => {
    const ctl = new HandZoomController();
    for (let i = 0; i < 4; i++) upd(ctl, makeHandLM(OPEN), i, 50);
    expect(ctl.state).toBe('ACTIVE');
    // 下一帧同一姿势但掌心瞬移 0.5（> MAX_PALM_JUMP 0.35）
    const jumped = makeHandLM(OPEN).map((p) => lm(p.x + 0.5, p.y));
    const res = upd(ctl, jumped, 4, 50);
    expect(res.justDeactivated).toBe(true);
    expect(res.reason).toBe('unstable');
    expect(res.zoomFactor).toBe(1);
    expect(ctl.state).toBe('INACTIVE');
    // 重获：滤波已重置 → 需重新确认（无跳变）
    const regain = upd(ctl, makeHandLM(OPEN), 5, 50);
    expect(regain.state).toBe('PENDING');
    expect(regain.zoomFactor).toBe(1);
    // 滤波从新帧起算（重基）：filtered == 当前帧原始值，不与历史混合
    const snap = ctl.debugSnapshot();
    expect(snap.rejected).toBe(null);
    expect(Math.abs(snap.filteredOpenness - snap.rawOpenness)).toBeLessThan(1e-9);
  });
});

// =====================================================================
// 缩放行为
// =====================================================================
describe('V2.4.5 缩放行为', () => {
  it('8. 张开度增大 → 相机距离减小（放大）', () => {
    const ctl = new HandZoomController();
    const { last, dist } = drive(ctl, [
      { ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN },
      ...Array.from({ length: 20 }, () => ({ ext: OPEN }))
    ]);
    expect(last.state).toBe('ACTIVE');
    expect(last.zoomFactor).toBeLessThan(1);
    expect(dist).toBeLessThan(200);
  });

  it('9. 收拢 → 相机距离增大（缩小），握拳可持续缩小直到 maxFactor 夹紧', () => {
    const ctl = new HandZoomController();
    const { dist, states } = drive(ctl, [
      { ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN },
      { ext: FIST }, { ext: FIST }, { ext: FIST },
      ...Array.from({ length: 227 }, () => ({ ext: FIST }))
    ]);
    expect(states[4]).toBe('ACTIVE');
    expect(dist).toBeGreaterThan(200); // 已发生缩小
    // 持续握拳不退出（默认 exitOnRelease=false → §2.2 表语义），最终被 maxFactor 夹紧
    expect(states[states.length - 1]).toBe('ACTIVE');
    expect(dist).toBeCloseTo(200 * CAMERA_MAX_FACTOR, 6);
  });

  it('10. 相机距离夹紧：放大极限 minFactor / 缩小极限 maxFactor', () => {
    const ctl = new HandZoomController();
    const { dist } = drive(ctl, [
      { ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN },
      ...Array.from({ length: 400 }, () => ({ ext: OPEN }))
    ]);
    expect(dist).toBeCloseTo(200 * CAMERA_MIN_FACTOR, 6);
  });

  it('11. 帧率无关：相同累计时间产生相同缩放（60fps vs 30fps vs 24fps）', () => {
    const run = (fps: number, seconds: number): number => {
      const ctl = new HandZoomController();
      const dt = 1 / fps;
      const frames = Math.round(seconds / dt);
      const { dist } = drive(ctl, [
        { ext: OPEN, dt }, { ext: OPEN, dt }, { ext: OPEN, dt }, { ext: OPEN, dt },
        ...Array.from({ length: frames }, () => ({ ext: OPEN, dt }))
      ]);
      return dist;
    };
    const a = run(60, 1.0);
    const b = run(30, 1.0);
    const c = run(24, 1.0);
    // 时间归一化滤波 + 按时间缩放 → 仅剩欧拉离散误差（O(dt)），<1% 相对偏差
    expect(Math.abs(a - b) / a).toBeLessThan(0.01);
    expect(Math.abs(a - c) / a).toBeLessThan(0.015);
  });

  it('12. 跟踪丢失 → 立即停止、滤波重置、距离冻结', () => {
    const ctl = new HandZoomController();
    const first = drive(ctl, [{ ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN }]);
    const distAtActive = first.dist;
    // 手消失（单帧：justDeactivated 只在退出瞬间为 true）
    const lost = drive(ctl, [{ ext: null }], distAtActive);
    expect(lost.last.state).toBe('INACTIVE');
    expect(lost.last.justDeactivated).toBe(true);
    expect(lost.last.zoomFactor).toBe(1);
    expect(lost.dist).toBe(distAtActive);
    // 宽限陈旧帧（heldMs>0）同样不缩放
    const held = drive(ctl, [{ ext: OPEN, heldMs: 120 }], distAtActive);
    expect(held.last.state).toBe('INACTIVE');
    expect(held.dist).toBe(distAtActive);
  });

  it('13. 重获不跳变：恢复帧距离不变，且需重新确认才激活', () => {
    const ctl = new HandZoomController();
    const act = drive(ctl, [{ ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN }]);
    const distAtActive = act.dist;
    drive(ctl, [{ ext: null }], distAtActive);
    const regain = drive(ctl, [{ ext: OPEN }, { ext: OPEN }, { ext: OPEN }], distAtActive);
    expect(regain.dist).toBe(distAtActive); // 确认期内不缩放 → 无跳变
    expect(regain.last.state).toBe('PENDING');
    const reactivated = drive(ctl, [{ ext: OPEN }], distAtActive);
    expect(reactivated.last.state).toBe('ACTIVE');
    expect(reactivated.last.justActivated).toBe(true);
  });
});

// =====================================================================
// 交互优先级
// =====================================================================
describe('V2.4.5 交互优先级', () => {
  it('14. 抓轴拖动期间缩放让位（立即退出 + 不产生缩放）', () => {
    const ctl = new HandZoomController();
    drive(ctl, [{ ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN }]);
    expect(ctl.state).toBe('ACTIVE');
    // 模拟拖轴帧：axisDragActive=true
    const t0 = 10;
    const res = ctl.update({
      hand: zoomHand(makeHandLM(OPEN)),
      axisDragActive: true,
      dtSec: 1 / 60,
      timeSec: t0
    });
    expect(res.justDeactivated).toBe(true);
    expect(res.reason).toBe('axis-drag');
    expect(res.zoomFactor).toBe(1);
    expect(ctl.state).toBe('INACTIVE');
  });

  it('15. 左手捏合（抓轴意图）抢占：缩放立即退出，保证抓轴始终可用', () => {
    const ctl = new HandZoomController();
    drive(ctl, [{ ext: OPEN }, { ext: OPEN }, { ext: OPEN }, { ext: OPEN }]);
    expect(ctl.state).toBe('ACTIVE');
    const res = ctl.update({
      hand: zoomHand(makeHandLM(FIST), true), // 捏合
      axisDragActive: false,
      dtSec: 1 / 60,
      timeSec: 11
    });
    expect(res.justDeactivated).toBe(true);
    expect(res.reason).toBe('axis-drag'); // 捏合 → 让位给抓轴
    expect(ctl.state).toBe('INACTIVE');
  });

  it('16. AxisGrabController.grabSuppressed：缩放激活期间抑制新抓取，不抑制已抓拖动', () => {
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
    expect(blocked.grabbedAxis).toBe(null);
    // 解除抑制后可正常抓取
    const allowed = grab.update(input(true, false));
    expect(allowed.justGrabbed).toBe(true);
    expect(allowed.grabbedAxis).toBe('x');
    // 抓住期间即便再次抑制也不影响已抓住的拖动
    const held = grab.update(input(true, true));
    expect(held.grabbedAxis).toBe('x');
    expect(held.justReleased).toBe(false);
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

describe('V2.4.5 真实 V2Controller 集成', () => {
  it('17. 左手张开 → 确认后 zoomByFactor 生效 + 指示徽标激活；右手捏合绘制同时继续', async () => {
    const rig = await makeReadyRig();
    const idleRight = makeGestureHand('Right', { x: 460, y: 250 }, false);
    // 左手张开确认（4 帧）+ 继续张开产生缩放
    for (let i = 0; i < 12; i++) {
      rig.tick(1000 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, false, true), idleRight);
    }
    expect(rig.overlay.zoomCalls.length).toBeGreaterThan(0);
    expect(rig.overlay.zoomIndicator.active).toBe(true);
    // 右手捏合绘制在缩放期间继续产生采样（笔尖移动 → 多点采样）
    for (let i = 0; i < 12; i++) {
      rig.tick(2000 + i * 16.67, makeGestureHand('Left', { x: 150 + i * 2, y: 400 }, false, true), makeGestureHand('Right', { x: 460 + i * 4, y: 250 }, true));
    }
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    expect(pts.length).toBeGreaterThan(3);
    expect(rig.overlay.zoomIndicator.active).toBe(true);
  });

  it('18. 左手捏合抓轴 → 缩放让位退出、轴抓取成功、徽标关闭', async () => {
    const rig = await makeReadyRig();
    const idleRight = makeGestureHand('Right', { x: 460, y: 250 }, false);
    // 先进入缩放
    for (let i = 0; i < 10; i++) {
      rig.tick(1000 + i * 16.67, makeGestureHand('Left', { x: 150, y: 400 }, false, true), idleRight);
    }
    expect(rig.overlay.zoomIndicator.active).toBe(true);
    // 左手捏合 → 抓轴（缩放立即让位）
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    for (let i = 0; i < 8; i++) {
      rig.tick(2000 + i * 16.67, makeGestureHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), idleRight);
    }
    const axisState = (rig.controller as unknown as { axisGrab: { grabbedAxis: string | null } }).axisGrab.grabbedAxis;
    expect(axisState !== null).toBe(true);
    expect(rig.overlay.zoomIndicator.active).toBe(false);
    // 拖动期间不产生新的缩放调用
    const zoomCountDuringDrag = rig.overlay.zoomCalls.length;
    for (let i = 0; i < 6; i++) {
      rig.tick(3000 + i * 16.67, makeGestureHand('Left', { x: grabMid.x, y: grabMid.y + 30 + i * 4 }, true), idleRight);
    }
    expect(rig.overlay.zoomCalls.length).toBe(zoomCountDuringDrag);
  });

  it('19. 右手绘制与撤销/重做在缩放特性存在时保持正常', async () => {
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
