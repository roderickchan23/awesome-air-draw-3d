/**
 * V2.10 双手距离缩放（Two-Hand Open-Palm Distance Zoom，连续控制）测试。
 *
 * 规格要求覆盖的场景：
 *   1. 双手张开向外移动 → 放大（percent 上升）
 *   2. 双手张开向内移动 → 缩小（percent 下降）
 *   3. 一手张开一手闭合 → 不缩放
 *   4. 一只手暂时离开画面 → 退出；重获后重新校准基线（无跳变）
 *   5. 双手保持静止 → 不缩放（factor 恒 1）
 *   6. 手部自然抖动（< 2% 死区）→ 不响应
 *   7. 快速开合移动 → 平滑限幅、方向正确、有界
 *   8. 已有 3D 笔迹可见时缩放 → 只改相机，笔迹世界坐标不变
 *
 * 另含：激活确认（连续帧）、退出容差、轴优先、夹紧自纠正、帧率无关、
 * 真实 V2Controller 集成（缩放期间抑制右手绘画、抓轴兼容、几何不变量）。
 */
import { describe, it, before, after } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import {
  HandZoomController, evaluateHandGeometry, CAMERA_MIN_FACTOR, CAMERA_MAX_FACTOR, MIN_PALM_SCALE,
  type HandZoomUpdateResult, type HandZoomHandInput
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
// 合成手（确定性）
//   掌宽 = 0.18 归一化 x；aspect=4/3 下画幅修正掌宽 = 0.24；掌心 = [0,5,9,13,17] 均值
// =====================================================================

type HandKind = 'open' | 'fist' | 'pinch';

function lm(x: number, y: number): NormalizedLandmark {
  return { x, y, z: 0, visibility: 0.99 };
}

function makeHandLM(cx: number, cy: number, kind: HandKind): NormalizedLandmark[] {
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, () => lm(cx, cy));
  l[0] = lm(cx, cy + 0.16);
  l[1] = lm(cx - 0.11, cy + 0.05);
  l[2] = lm(cx - 0.15, cy + 0.01);
  l[3] = lm(cx - 0.18, cy - 0.02);
  l[4] = lm(cx - 0.20, cy - 0.04);
  l[5] = lm(cx - 0.09, cy + 0.04);
  l[9] = lm(cx - 0.03, cy + 0.02);
  l[13] = lm(cx + 0.03, cy + 0.02);
  l[17] = lm(cx + 0.09, cy + 0.04);
  const fx = [-0.09, -0.03, 0.03, 0.09];
  const pips = [6, 10, 14, 18];
  const dips = [7, 11, 15, 19];
  const tips = [8, 12, 16, 20];
  for (let f = 0; f < 4; f++) {
    if (kind === 'fist') {
      // 握拳：指尖卷回掌心（到掌心距离 < 指节到掌心距离 → 伸直比 < 1）
      l[pips[f]] = lm(cx + fx[f] * 0.6, cy + 0.10);
      l[dips[f]] = lm(cx + fx[f] * 0.45, cy + 0.06);
      l[tips[f]] = lm(cx + fx[f] * 0.25, cy + 0.02);
    } else {
      l[pips[f]] = lm(cx + fx[f], cy - 0.06);
      l[dips[f]] = lm(cx + fx[f], cy - 0.11);
      l[tips[f]] = lm(cx + fx[f], cy - 0.16);
    }
  }
  if (kind === 'pinch') {
    // 拇指尖贴近食指尖 → 归一化捏合距离很小（拇指组不伸直；四指仍伸直）
    l[3] = lm(cx - 0.11, cy - 0.14);
    l[4] = lm(cx - 0.085, cy - 0.16);
  }
  return l;
}

function scaleHandLM(lm21: NormalizedLandmark[], cx: number, cy: number, s: number): NormalizedLandmark[] {
  return lm21.map((p) => lm(cx + (p.x - cx) * s, cy + (p.y - cy) * s));
}

// =====================================================================
// 驱动辅助（纯逻辑控制器）
// =====================================================================

const F60 = 1 / 60;
const CY = 0.55;
/** 中心（中间）位置：掌心水平距 0.20 ≡ 1.111 掌宽。 */
const CENTER_L = 0.40;
const CENTER_R = 0.60;
/** 拉开后位置：0.40 ≡ 2.222 掌宽。 */
const PULLED_L = 0.30;
const PULLED_R = 0.70;
/** 推压后位置：0.12 ≡ 0.667 掌宽。 */
const INNER_L = 0.44;
const INNER_R = 0.56;

interface DriveFrame {
  lx: number | null;
  rx: number | null;
  leftKind?: HandKind;
  rightKind?: HandKind;
  leftPinching?: boolean;
  rightPinching?: boolean;
  axisDrag?: boolean;
  dt?: number;
  leftHeldMs?: number;
  rightHeldMs?: number;
  leftConf?: number;
  rightConf?: number;
  /** 覆盖左手/右手 landmarks（质量门控测试用）。 */
  leftLM?: NormalizedLandmark[];
  rightLM?: NormalizedLandmark[];
}

interface DriveResult {
  last: HandZoomUpdateResult;
  /** 模拟相机缩放百分比（叠加夹紧）。 */
  pct: number;
  /** zoomFactor ≠ 1 的帧数。 */
  framesWithZoom: number;
  resetCount: number;
  /** 激活次数（justReset 的 INACTIVE→ACTIVE 边沿由 pose 序列推导）。 */
  activations: number;
}

let DRIVE_T_SEC = 10;

function makeHandInput(lm21: NormalizedLandmark[] | null, opts: { heldMs?: number; conf?: number } = {}): HandZoomHandInput | null {
  if (lm21 === null) return null;
  return { detected: true, heldMs: opts.heldMs ?? 0, landmarks: lm21, handednessConfidence: opts.conf ?? 0.95 };
}

function drive(ctl: HandZoomController, frames: DriveFrame[], startPct = 100): DriveResult {
  const minPct = 100 / CAMERA_MAX_FACTOR;
  const maxPct = 100 / CAMERA_MIN_FACTOR;
  let pct = Math.min(maxPct, Math.max(minPct, startPct));
  let last: HandZoomUpdateResult | null = null;
  let framesWithZoom = 0;
  let resetCount = 0;
  let activations = 0;
  let prevActive = false;
  let tMs = DRIVE_T_SEC * 1000;
  for (const f of frames) {
    tMs += (f.dt ?? F60) * 1000;
    const leftLM = f.leftLM ?? (f.lx === null ? null : makeHandLM(f.lx, CY, f.leftKind ?? 'open'));
    const rightLM = f.rightLM ?? (f.rx === null ? null : makeHandLM(f.rx, CY, f.rightKind ?? 'open'));
    last = ctl.update({
      left: makeHandInput(leftLM, { heldMs: f.leftHeldMs, conf: f.leftConf }),
      right: makeHandInput(rightLM, { heldMs: f.rightHeldMs, conf: f.rightConf }),
      leftPinching: f.leftPinching ?? false,
      rightPinching: f.rightPinching ?? false,
      axisDragActive: f.axisDrag ?? false,
      dtSec: f.dt ?? F60,
      timeSec: tMs / 1000,
      videoAspect: 4 / 3,
      cameraZoomPercent: pct
    });
    if (last.zoomFactor !== 1) framesWithZoom++;
    if (last.justReset) resetCount++;
    if (last.pose === 'ACTIVE' && !prevActive) activations++;
    prevActive = last.pose === 'ACTIVE';
    // zoomFactor = 距离乘子；percent = 100/距离因子 → pct /= factor
    pct = Math.min(maxPct, Math.max(minPct, pct / last.zoomFactor));
  }
  DRIVE_T_SEC = tMs / 1000;
  return { last: last!, pct, framesWithZoom, resetCount, activations };
}

function holdBoth(lx: number | null, rx: number | null, ms: number, dt = F60, extra: Partial<DriveFrame> = {}): DriveFrame[] {
  return Array.from({ length: Math.max(1, Math.round(ms / 1000 / dt)) }, () => ({ lx, rx, dt, ...extra }));
}

function moveBoth(
  lx0: number, rx0: number, lx1: number, rx1: number, ms: number,
  dt = F60, extra: Partial<DriveFrame> = {}
): DriveFrame[] {
  const n = Math.max(1, Math.round(ms / 1000 / dt));
  return Array.from({ length: n }, (_, i) => {
    const k = (i + 1) / n;
    return { lx: lx0 + (lx1 - lx0) * k, rx: rx0 + (rx1 - rx0) * k, dt, ...extra };
  });
}

// =====================================================================
// 张开手掌判定（规格口径：掌心 [0,5,9,13,17] + 5 组伸直比 ≥1.12，≥4/5）
// =====================================================================
describe('V2.10 张开手掌判定与掌心几何', () => {
  it('1. 张开手 5 组全伸直；握拳 ≤1 组；捏合手四指伸直但拇指组失败（≥4/5 规则 + 捏合标志兜底）', () => {
    const open = evaluateHandGeometry(makeHandLM(0.5, CY, 'open'), 4 / 3)!;
    expect(open.open).toBe(true);
    expect(open.extendedCount).toBe(5);
    const fist = evaluateHandGeometry(makeHandLM(0.5, CY, 'fist'), 4 / 3)!;
    expect(fist.extendedCount).toBeLessThanOrEqual(1);
    expect(fist.open).toBe(false);
    // 捏合手：四指伸直（4 组 ≥1.12）→ 几何上"open"，必须由 GestureDetector 捏合标志排除
    const pinch = evaluateHandGeometry(makeHandLM(0.5, CY, 'pinch'), 4 / 3)!;
    expect(pinch.extendedCount).toBe(4);
    expect(pinch.open).toBe(true);
    expect(pinch.pinchDistance).toBeLessThan(0.28);
  });

  it('2. 掌心 = [0,5,9,13,17] 均值；双手掌心距（掌宽单位）= |Δx|·aspect ÷ 掌宽', () => {
    const g = evaluateHandGeometry(makeHandLM(0.5, CY, 'open'), 4 / 3)!;
    expect(Math.abs(g.palmCenterX - 0.5)).toBeLessThan(1e-9); // 布局左右对称 → 掌心 x = cx
    const sepUnits = Math.abs(0.6 - 0.4) * (4 / 3) / 0.24;
    expect(Math.abs(sepUnits - 1.1111111)).toBeLessThan(1e-6);
  });

  it('3. 距离比对手掌大小 / 摄像头距离尺度不变：整体缩放 0.35× 后 separations 等比 → 缩放结果一致', () => {
    const s = 0.35;
    const ctlA = new HandZoomController();
    const ctlB = new HandZoomController();
    const mk = (ctl: HandZoomController, scale: number): number => {
      const frames: DriveFrame[] = [
        ...holdBoth(0.5 - 0.1 * scale, 0.5 + 0.1 * scale, 200),
        ...moveBoth(0.5 - 0.1 * scale, 0.5 + 0.1 * scale, 0.5 - 0.2 * scale, 0.5 + 0.2 * scale, 1000),
        ...holdBoth(0.5 - 0.2 * scale, 0.5 + 0.2 * scale, 400)
      ].map((f) => (scale === 1 ? f : {
        ...f,
        ...(f.lx !== null ? { leftLM: scaleHandLM(makeHandLM(f.lx, CY, 'open'), f.lx, CY, scale) } : {}),
        ...(f.rx !== null ? { rightLM: scaleHandLM(makeHandLM(f.rx, CY, 'open'), f.rx, CY, scale) } : {})
      }));
      return drive(ctl, frames).pct;
    };
    const a = mk(ctlA, 1);
    const b = mk(ctlB, s);
    expect(Math.abs(a - b)).toBeLessThan(2.0); // 掌宽归一化 → 几乎一致（允许浮点/门控差异）
    expect(a).toBeGreaterThan(125); // ratio 2 × sens 0.6 ≈ 152% → 单次手势上限 130%
  });

  it('4. 极小投影手（掌宽 < 0.015）质量门控拒绝', () => {
    const tiny = scaleHandLM(makeHandLM(0.4, CY, 'open'), 0.4, CY, 0.05);
    const g = evaluateHandGeometry(tiny, 4 / 3)!;
    expect(g.palmWidth).toBeLessThan(MIN_PALM_SCALE);
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...holdBoth(0.4, 0.6, 200).map((f) => ({ ...f, leftLM: tiny, rightLM: scaleHandLM(makeHandLM(0.6, CY, 'open'), 0.6, CY, 0.05) }))
    ]);
    expect(r.last.pose).toBe('INACTIVE');
    expect(r.pct).toBe(100);
  });
});

// =====================================================================
// 激活 / 退出 / 基线（规格稳定性机制）
// =====================================================================
describe('V2.10 激活确认、退出容差与基线校准', () => {
  it('5. 激活确认：双手张开需持续 ≥ confirmSec(80ms)；激活帧只建基线（factor 1、percent = entry）', () => {
    const ctl = new HandZoomController();
    const r1 = drive(ctl, holdBoth(CENTER_L, CENTER_R, 60)); // < 80ms
    expect(r1.last.pose).toBe('INACTIVE');
    expect(r1.pct).toBe(100);
    const ctl2 = new HandZoomController();
    const r2 = drive(ctl2, [...holdBoth(CENTER_L, CENTER_R, 60), ...holdBoth(CENTER_L, CENTER_R, 60)]);
    expect(r2.last.pose).toBe('ACTIVE');
    expect(r2.pct).toBe(100); // 激活 + 静止 → 无缩放
  });

  it('6. 双手几乎重叠（间距 < 0.6 掌宽）不激活', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, holdBoth(0.52, 0.56, 400)); // 0.04·5.556 = 0.22 pw
    expect(r.last.pose).toBe('INACTIVE');
    expect(r.pct).toBe(100);
  });

  it('7. 场景 3：一手张开一手闭合 / 一手捏合 → 不缩放', () => {
    const fist = drive(new HandZoomController(), [
      ...holdBoth(CENTER_L, CENTER_R, 300, F60, { rightKind: 'fist' })
    ]);
    expect(fist.last.pose).toBe('INACTIVE');
    expect(fist.pct).toBe(100);
    const pinch = drive(new HandZoomController(), [
      ...holdBoth(CENTER_L, CENTER_R, 300, F60, { rightKind: 'open', rightPinching: true })
    ]);
    expect(pinch.last.pose).toBe('INACTIVE');
    expect(pinch.pct).toBe(100);
  });

  it('8. 退出容差：单帧手消失不退出；持续 > lostExitSec(180ms) 才退出', () => {
    const ctl = new HandZoomController();
    const r1 = drive(ctl, [
      ...holdBoth(CENTER_L, CENTER_R, 200),      // 激活
      { lx: null, rx: CENTER_R },                // 单帧闪烁
      ...holdBoth(CENTER_L, CENTER_R, 100)
    ]);
    expect(r1.last.pose).toBe('ACTIVE'); // 容差期内恢复 → 仍激活
    expect(r1.resetCount).toBe(0);
    const ctl2 = new HandZoomController();
    const r2 = drive(ctl2, [
      ...holdBoth(CENTER_L, CENTER_R, 200),
      ...holdBoth(null, CENTER_R, 400) // > 180ms
    ]);
    expect(r2.last.pose).toBe('INACTIVE');
    expect(r2.resetCount).toBeGreaterThanOrEqual(1);
    expect(r2.pct).toBe(100);
  });

  it('9. 场景 4：退出后重新张开 → 重新校准基线（新位置移动只产生相对新基线的缩放，无跳变）', () => {
    const ctl = new HandZoomController();
    // 第一段：CENTER → PULLED（ratio 2 → pct ≈200），随后右手握拳退出
    const r1 = drive(ctl, [
      ...holdBoth(CENTER_L, CENTER_R, 250),
      ...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...holdBoth(PULLED_L, PULLED_R, 400),
      ...holdBoth(PULLED_L, PULLED_R, 400, F60, { rightKind: 'fist' })
    ]);
    expect(r1.pct).toBeGreaterThan(125); // ratio 2 × sens 0.6 → 单次上限 130
    expect(r1.last.pose).toBe('INACTIVE');
    // 第二段：双手在 PULLED 重新张开 → 新基线（initialSep = 2.22pw，entry = 当前 pct）
    const r2 = drive(ctl, [
      ...holdBoth(PULLED_L, PULLED_R, 250),
      ...moveBoth(PULLED_L, PULLED_R, 0.34, 0.66, 600), // 间距 −10% → ratio ≈0.9
      ...holdBoth(0.34, 0.66, 400)
    ], r1.pct); // 相机百分比跨段延续（真实相机不会重置）
    expect(r2.last.pose).toBe('ACTIVE');
    expect(r2.pct).toBeLessThan(r1.pct);      // 向内 → 缩小
    expect(r2.pct).toBeGreaterThan(r1.pct * 0.7); // 相对新基线（无跳变回 100）
  });

  it('10. 轴优先：抓轴拖动中立即复位（justReset axis-drag）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...holdBoth(CENTER_L, CENTER_R, 250),
      ...holdBoth(CENTER_L, CENTER_R, 100, F60, { axisDrag: true })
    ]);
    expect(r.resetCount).toBeGreaterThanOrEqual(1);
    expect(r.last.pose).toBe('INACTIVE');
    expect(r.pct).toBe(100);
  });
});

// =====================================================================
// 连续缩放方向与稳定性（规格核心场景 1/2/5/6/7）
// =====================================================================
describe('V2.10 连续距离缩放：方向、死区、平滑与夹紧', () => {
  it('11. 场景 1：双手张开向外拉 → 放大（percent 上升并收敛于 entry×ratio）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...holdBoth(CENTER_L, CENTER_R, 250),
      ...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...holdBoth(PULLED_L, PULLED_R, 600)
    ]);
    expect(r.last.pose).toBe('ACTIVE');
    expect(r.framesWithZoom).toBeGreaterThan(20);
    // 距离比 2.0 × sensitivity 0.6 ≈ 152% → 单次手势上限 130%（V2.10.1 防太灵敏）
    expect(r.pct).toBeGreaterThan(128);
    expect(r.pct).toBeLessThan(131);
  });

  it('12. 场景 2：双手张开向内压 → 缩小（percent 下降）', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...holdBoth(PULLED_L, PULLED_R, 250),
      ...moveBoth(PULLED_L, PULLED_R, INNER_L, INNER_R, 1200),
      ...holdBoth(INNER_L, INNER_R, 600)
    ]);
    // 距离比 0.3 × sens 0.6 ≈ 48.5% → 单次手势下限 entry×0.7 = 70%（V2.10.1）
    expect(r.pct).toBeGreaterThan(69);
    expect(r.pct).toBeLessThan(71);
  });

  it('13. 场景 5：双手保持静止 → factor 恒 1、percent 不变', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, holdBoth(CENTER_L, CENTER_R, 10000));
    expect(r.framesWithZoom).toBe(0);
    expect(r.pct).toBe(100);
    expect(r.last.pose).toBe('ACTIVE');
  });

  it('14. 场景 6：手部自然抖动（±1% 距离噪声）→ 死区内不响应', () => {
    const ctl = new HandZoomController();
    const frames: DriveFrame[] = [...holdBoth(CENTER_L, CENTER_R, 250)];
    for (let i = 0; i < 120; i++) {
      const jitter = (i % 2 === 0 ? 0.01 : -0.01) / 2; // ±0.5% 间距抖动
      frames.push({ lx: CENTER_L - jitter, rx: CENTER_R + jitter });
    }
    const r = drive(ctl, frames);
    expect(Math.abs(r.pct - 100)).toBeLessThan(1.0);
  });

  it('15. 场景 7：快速开合振荡 → 平滑限幅、有界、方向正确；停止后回到 entry 附近', () => {
    const ctl = new HandZoomController();
    const frames: DriveFrame[] = [...holdBoth(CENTER_L, CENTER_R, 250)];
    for (let k = 0; k < 4; k++) {
      frames.push(...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 300));
      frames.push(...moveBoth(PULLED_L, PULLED_R, CENTER_L, CENTER_R, 300));
    }
    frames.push(...holdBoth(CENTER_L, CENTER_R, 800));
    const r = drive(ctl, frames);
    expect(r.pct).toBeGreaterThan(95);
    expect(r.pct).toBeLessThan(106); // 回到基线附近（EMA 收敛余差）
    expect(r.last.pose).toBe('ACTIVE');
  });

  it('16. 夹紧与自纠正：持续拉大到上限 / 压到下限，percent 停在 [100/maxFactor, 100/minFactor]', () => {
    const ctl = new HandZoomController();
    // V2.10.1：大幅拉到几乎出画 → 单次手势上限 130%（相机夹紧 285.7% 之前生效）
    const rOut = drive(ctl, [
      ...holdBoth(CENTER_L, CENTER_R, 250),
      ...moveBoth(CENTER_L, CENTER_R, 0.05, 0.95, 1500),
      ...holdBoth(0.05, 0.95, 800)
    ]);
    expect(rOut.pct).toBeGreaterThan(128);
    expect(rOut.pct).toBeLessThan(131);
    const ctl2 = new HandZoomController();
    // 大幅收拢（近重叠，未触发 minActiveSeparation 0.5pw 的 0.62pw）→ 下限 70%
    const rIn = drive(ctl2, [
      ...holdBoth(PULLED_L, PULLED_R, 250),
      ...moveBoth(PULLED_L, PULLED_R, 0.472, 0.528, 1500),
      ...holdBoth(0.472, 0.528, 800)
    ]);
    expect(rIn.pct).toBeGreaterThan(69);
    expect(rIn.pct).toBeLessThan(71);
  });

  it('17. 灵敏度：sensitivity=2、放开幅度上限时 percent = entry × ratio²（夹紧于相机上限）', () => {
    const ctl = new HandZoomController({ sensitivity: 2, perGestureMaxDelta: 10 });
    const r = drive(ctl, [
      ...holdBoth(CENTER_L, CENTER_R, 250),
      ...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...holdBoth(PULLED_L, PULLED_R, 800)
    ]);
    // ratio → 2 → pct → 400 → 夹紧 285.7
    expect(r.pct).toBeGreaterThan(280);
    expect(r.pct).toBeLessThanOrEqual(100 / CAMERA_MIN_FACTOR + 1e-6);
  });

  it('18. 帧率无关：同一物理时间线在 30fps 与 60fps 下结果一致（<2%）', () => {
    const run = (fps: number): number => {
      const ctl = new HandZoomController();
      const dt = 1 / fps;
      return drive(ctl, [
        ...holdBoth(CENTER_L, CENTER_R, 250, dt),
        ...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200, dt),
        ...holdBoth(PULLED_L, PULLED_R, 600, dt)
      ], 100).pct;
    };
    const a = run(60);
    const b = run(30);
    expect(Math.abs(a - b)).toBeLessThan(2);
    expect(a).toBeGreaterThan(125); // ratio 2 × 0.6 → 上限 130
  });

  it('19. 双手交叉（左右互换位置）→ 分段作废后按新顺序继续，不崩溃不误判方向', () => {
    const ctl = new HandZoomController();
    const r = drive(ctl, [
      ...holdBoth(CENTER_L, CENTER_R, 250),
      ...moveBoth(CENTER_L, CENTER_R, CENTER_R, CENTER_L, 800), // 交叉
      ...holdBoth(CENTER_R, CENTER_L, 300)
    ]);
    expect(r.last.pose).toBe('ACTIVE');
    // 交叉后间距回到原值 → percent 回到 entry 附近
    expect(r.pct).toBeLessThan(115);
  });
});

// =====================================================================
// 真实 V2Controller 集成（缩放抑制绘画 / 抓轴兼容 / 几何不变量 / 笔迹不动）
// =====================================================================

class FakeElement {
  style: Record<string, string> = {};
  textContent = '';
  innerHTML = '';
  classList = { add(): void {}, remove(): void {}, toggle(): boolean { return false; } };
  dataset: Record<string, string> = {};
  appendChild(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
  setAttribute(): void {}
  getAttribute(): string | null { return null; }
  querySelector(): FakeElement { return new FakeElement(); }
  querySelectorAll(): { forEach(): void } & Array<never> {
    return Object.assign([] as never[], { forEach(): void {} });
  }
}

function fakeDoc(): unknown {
  return {
    createElement: () => new FakeElement() as unknown as HTMLElement,
    getElementById: () => new FakeElement() as unknown as HTMLElement,
    // 面板构造器会对根元素 querySelectorAll('[data-s]' 等) → 返回空列表
    querySelector: () => null,
    querySelectorAll: () => [] as unknown as NodeListOf<Element>,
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
const PALM_HALF = 0.09;

const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

function screenOf(p: THREE.Vector3): { x: number; y: number } {
  const v = p.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}

/** 以屏幕像素位置生成张开手掌（左手/右手角色）。 */
function makeOpenHandPx(role: 'Left' | 'Right', mid: { x: number; y: number }): DetectedHand {
  const cx = mid.x / VW;
  const cy = mid.y / VH;
  const l = makeHandLM(cx, cy, 'open');
  return { landmarks: l, worldLandmarks: null, handedness: role, handednessConfidence: 0.99, timestamp: performance.now() };
}

/** 捏合手（绘画 / 抓轴测试）。 */
function makeGestureHand(role: 'Left' | 'Right', mid: { x: number; y: number }, pinching: boolean): DetectedHand {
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
  simCameraDistance = CAM_DIST;
  workspaceBoundsCalls: Array<[number, number, number]> = [];
  lastFrameQuaternion: THREE.Quaternion | null = null;
  viewportW(): number { return VW; }
  viewportH(): number { return VH; }
  visibleWidthAtZ0(): number {
    return 2 * this.simCameraDistance * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH);
  }
  referenceVisibleWidthAtZ0(): number {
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

interface OpenStep { l: number | null; r: number | null; lPinch?: boolean; rPinch?: boolean; lKind?: HandKind; rKind?: HandKind }
const seqHold = (l: number | null, r: number | null, ms: number, extra: Partial<OpenStep> = {}): OpenStep[] =>
  Array.from({ length: Math.max(1, Math.round(ms / 1000 / F60)) }, () => ({ l, r, ...extra }));
const seqMove = (l0: number, r0: number, l1: number, r1: number, ms: number): OpenStep[] => {
  const n = Math.max(1, Math.round(ms / 1000 / F60));
  return Array.from({ length: n }, (_, i) => {
    const k = (i + 1) / n;
    return { l: l0 + (l1 - l0) * k, r: r0 + (r1 - r0) * k };
  });
};

/** 逐 tick 驱动双手（归一化掌心 x + 姿势覆盖）。 */
function runOpen(rig: Rig, steps: OpenStep[], startMs: number): number {
  let t = startMs;
  for (const s of steps) {
    t += 16.67;
    const left = s.l === null ? null : makeOpenHandPx('Left', { x: s.l * VW, y: CY * VH });
    const right = s.r === null ? null : makeOpenHandPx('Right', { x: s.r * VW, y: CY * VH });
    if (s.lKind === 'fist' && left && s.l !== null) {
      (left.landmarks as NormalizedLandmark[]) = makeHandLM(s.l, CY, 'fist');
    }
    rig.tick(t, left, right);
  }
  return t;
}

describe('V2.10 真实 V2Controller 集成（双手距离缩放）', () => {
  it('20. 场景 1（集成）：双手张开向外拉 → 相机距离缩短（放大）；静止 600 帧 0 新缩放；徽标在激活期点亮', async () => {
    const rig = await makeReadyRig();
    const t1 = runOpen(rig, seqHold(CENTER_L, CENTER_R, 250), 1000);
    expect(rig.overlay.zoomIndicator.active).toBe(true); // ACTIVE
    const t2 = runOpen(rig, [
      ...seqMove(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...seqHold(PULLED_L, PULLED_R, 600)
    ], t1);
    expect(rig.overlay.zoomCalls.length).toBeGreaterThan(20);
    expect(rig.overlay.simCameraDistance).toBeLessThan(CAM_DIST * 0.78); // 明显放大（单次上限 130% → 0.769×）
    expect(rig.overlay.cameraZoomPercent).toBeGreaterThan(128);
    const before = rig.overlay.zoomCalls.length;
    runOpen(rig, seqHold(PULLED_L, PULLED_R, 10000), t2);
    expect(rig.overlay.zoomCalls.length).toBe(before); // 静止 → 相机不动
    expect(rig.overlay.zoomIndicator.active).toBe(true);
  });

  it('21. 场景 3（集成）：右手捏合绘画时左手张开移动不触发缩放；笔画正常提交与撤销', async () => {
    const rig = await makeReadyRig();
    let t = 1000;
    for (let i = 0; i < 40; i++) {
      t += 16.67;
      const lx = CENTER_L - (0.10 * i) / 40;
      rig.tick(
        t,
        makeOpenHandPx('Left', { x: lx * VW, y: CY * VH }),
        makeGestureHand('Right', { x: 420 + i * 3, y: 260 }, true)
      );
    }
    expect(rig.overlay.zoomCalls.length).toBe(0); // 右手捏合 → 缩放不参与
    for (let i = 0; i < 12; i++) {
      t += 16.67;
      rig.tick(t, makeOpenHandPx('Left', { x: PULLED_L * VW, y: CY * VH }), makeGestureHand('Right', { x: 540 + i * 2, y: 260 }, false));
    }
    const doc = (rig.controller as unknown as { strokeDoc: { count: number; undo(): boolean; redo(): boolean } }).strokeDoc;
    expect(doc.count >= 1).toBe(true);
    expect(doc.undo()).toBe(true);
    expect(doc.redo()).toBe(true);
  });

  it('22. 缩放激活期间抑制右手绘画（规格：双手缩放时关闭 Draw Mode）；退出后绘画恢复', async () => {
    const rig = await makeReadyRig();
    // 1) 双手张开 → 激活缩放
    let t = runOpen(rig, seqHold(CENTER_L, CENTER_R, 300), 1000);
    expect(rig.overlay.zoomIndicator.active).toBe(true);
    // 2) 缩放激活期间右手捏合并移动：被抑制 → 不产生笔画
    for (let i = 0; i < 8; i++) {
      t += 16.67;
      rig.tick(
        t,
        makeOpenHandPx('Left', { x: CENTER_L * VW, y: CY * VH }),
        makeGestureHand('Right', { x: 420 + i * 6, y: 260 }, true)
      );
    }
    const doc = (rig.controller as unknown as { strokeDoc: { count: number } }).strokeDoc;
    expect(doc.count).toBe(0); // 抑制生效（含退出容差窗口）
    // 3) 缩放已因右手捏合退出（容差 180ms 过后）→ 继续捏合绘画，笔画开始并提交
    for (let i = 0; i < 30; i++) {
      t += 16.67;
      rig.tick(
        t,
        makeOpenHandPx('Left', { x: CENTER_L * VW, y: CY * VH }),
        makeGestureHand('Right', { x: 470 + i * 3, y: 260 }, true)
      );
    }
    for (let i = 0; i < 12; i++) {
      t += 16.67;
      rig.tick(
        t,
        makeOpenHandPx('Left', { x: CENTER_L * VW, y: CY * VH }),
        makeGestureHand('Right', { x: 560 + i * 2, y: 260 }, false)
      );
    }
    expect(doc.count).toBe(1); // 退出后绘画恢复，恰好一笔
  });

  it('23. 轴优先（集成）：左手捏合抓轴拖动 → 全程 0 缩放；坐标系确实旋转', async () => {
    const rig = await makeReadyRig();
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    let t = 1000;
    for (let i = 0; i < 16; i++) {
      t += 16.67;
      rig.tick(t, makeGestureHand('Left', grabMid, true), makeOpenHandPx('Right', { x: CENTER_R * VW, y: CY * VH }));
    }
    const axisGrab = (rig.controller as unknown as { axisGrab: { grabbedAxis: string | null } }).axisGrab;
    expect(axisGrab.grabbedAxis !== null).toBe(true);
    for (let i = 0; i < 15; i++) {
      t += 16.67;
      rig.tick(t, makeGestureHand('Left', { x: grabMid.x, y: grabMid.y + i * 3 }, true), makeOpenHandPx('Right', { x: CENTER_R * VW, y: CY * VH }));
    }
    expect(rig.overlay.zoomCalls.length).toBe(0);
    expect(rig.overlay.lastFrameQuaternion!.equals(new THREE.Quaternion())).toBe(false);
  });

  it('24. 场景 8（集成）：已有 3D 笔迹时缩放 → 相机改变、笔迹世界坐标逐点不变、边界盒不重建', async () => {
    const rig = await makeReadyRig();
    // 先画一笔（右手捏合移动后松开提交；左手在远处张开静止）
    let t = 1000;
    for (let i = 0; i < 30; i++) {
      t += 16.67;
      rig.tick(
        t,
        makeOpenHandPx('Left', { x: 0.08 * VW, y: CY * VH }),
        makeGestureHand('Right', { x: 420 + i * 4, y: 260 }, true)
      );
    }
    for (let i = 0; i < 12; i++) {
      t += 16.67;
      rig.tick(
        t,
        makeOpenHandPx('Left', { x: 0.08 * VW, y: CY * VH }),
        makeGestureHand('Right', { x: 540 + i * 2, y: 260 }, false)
      );
    }
    const strokesMgr = (rig.controller as unknown as { spatialDrawing: { strokes: { all: ReadonlyArray<{ points: THREE.Vector3[] }> } } }).spatialDrawing.strokes;
    expect(strokesMgr.all.length).toBe(1);
    const pointsBefore = strokesMgr.all[0].points.map((p) => p.clone());
    // 双手张开缩放（相机 dolly）
    const callsBefore = rig.overlay.workspaceBoundsCalls.length;
    const q0 = rig.overlay.lastFrameQuaternion!.clone();
    runOpen(rig, [
      ...seqHold(CENTER_L, CENTER_R, 300),
      ...seqMove(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...seqHold(PULLED_L, PULLED_R, 500)
    ], t + 100);
    expect(rig.overlay.simCameraDistance).toBeLessThan(CAM_DIST - 1); // 相机确实缩放
    // 笔迹世界坐标逐点不变（缩放只改观察视角）
    expect(strokesMgr.all.length).toBe(1);
    expect(strokesMgr.all[0].points.length).toBe(pointsBefore.length);
    for (let i = 0; i < pointsBefore.length; i++) {
      expect(strokesMgr.all[0].points[i].distanceTo(pointsBefore[i])).toBeLessThan(1e-9);
    }
    // 坐标系几何不受缩放影响（V2.5.1 不变量）
    expect(rig.overlay.workspaceBoundsCalls.length).toBe(callsBefore);
    expect(rig.overlay.lastFrameQuaternion!.equals(q0)).toBe(true);
  });

  it('25. grabSuppressed 能力保留：抑制新抓取、对已抓取拖动无影响', () => {
    const origin = { x: 400, y: 300 };
    const endpoints: Record<FrameAxis, { x: number; y: number } | null> = {
      x: { x: 460, y: 300 },
      y: { x: 400, y: 240 },
      z: { x: 400, y: 300 }
    };
    const grab = new AxisGrabController();
    const input = (pinch: boolean, suppressed: boolean): AxisGrabInput => ({
      pinch,
      thumb: { x: 427, y: 300 },
      index: { x: 433, y: 300 },
      origin,
      endpoints,
      grabSuppressed: suppressed,
      timeSec: 1
    });
    let res = grab.update(input(true, true));
    expect(res.justGrabbed).toBe(false);
    res = grab.update(input(true, false));
    expect(res.justGrabbed).toBe(true);
    res = grab.update(input(true, true));
    expect(res.grabbedAxis).toBe('x'); // 已抓取拖动不受 grabSuppressed 影响
  });

  it('26. 场景 1+2（集成，放开限幅）：拉开 → 放大、压回 → 缩小，相机精确回到基准；静止段 0 额外缩放', async () => {
    const rig = await makeReadyRig();
    // 关闭单次手势限幅 → 验证连续距离模型的往返可逆数学
    (rig.controller as unknown as { handZoom: { configure(c: Record<string, number>): void } }).handZoom
      .configure({ perGestureMaxDelta: 10 });
    const t = runOpen(rig, [
      ...seqHold(CENTER_L, CENTER_R, 300),
      ...seqMove(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...seqHold(PULLED_L, PULLED_R, 500),
      ...seqMove(PULLED_L, PULLED_R, CENTER_L, CENTER_R, 1200),
      ...seqHold(CENTER_L, CENTER_R, 700)
    ], 1000);
    // 距离回到基线附近（连续模型的往返闭合）
    expect(Math.abs(rig.overlay.simCameraDistance - CAM_DIST)).toBeLessThan(3);
    const before = rig.overlay.zoomCalls.length;
    runOpen(rig, seqHold(CENTER_L, CENTER_R, 10000), t);
    expect(rig.overlay.zoomCalls.length).toBe(before);
  });

  it('27. V2.10.1 防太灵敏（集成）：拉开被限制在 +30%；停顿重整基线后压回只能再动 -30%（路径依赖的一档语义）', async () => {
    const rig = await makeReadyRig();
    runOpen(rig, [
      ...seqHold(CENTER_L, CENTER_R, 300),
      ...seqMove(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 900), // 大幅快速拉开 → 撞单次上限
      ...seqHold(PULLED_L, PULLED_R, 600)                       // 停顿 → 重整基线 @130%
    ], 1000);
    const pctAfterPull = rig.overlay.cameraZoomPercent;
    expect(pctAfterPull).toBeGreaterThan(128);
    expect(pctAfterPull).toBeLessThan(131);
    // 压回原位（ratio ≈0.5 相对新基线 → 130×0.5^0.6 ≈ 85.8，被该手势下限 130×0.7=91 拦住）
    runOpen(rig, [
      ...seqMove(PULLED_L, PULLED_R, CENTER_L, CENTER_R, 1200),
      ...seqHold(CENTER_L, CENTER_R, 600)
    ], 5000);
    const pctBack = rig.overlay.cameraZoomPercent;
    expect(pctBack).toBeGreaterThan(90);
    expect(pctBack).toBeLessThan(92);
    // 静止段：不再额外缩放
    const before = rig.overlay.zoomCalls.length;
    runOpen(rig, seqHold(CENTER_L, CENTER_R, 3000), 8000);
    expect(rig.overlay.zoomCalls.length).toBe(before);
  });
});
