import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import { SpatialDepthEstimator } from '../src/spatial/SpatialDepthEstimator';

/**
 * V2.3.4 深度标定回归测试。
 *
 * 标定模型：  d = d_ref · (w_ref / w)^p
 * 拟合指数：  p = ln(d_near / d_ref) / ln(w_ref / w_near)
 *
 * V2.3.3 及之前 fittedSensitivity() 把 p 取了倒数，导致「近点」标定值无法复现
 * （例如 d_ref=120 / d_near=60 / w_ref=0.10 / w_near=0.16 时，近点会被算成 ~87mm）。
 */

interface CalConfig {
  wRef: number;
  dRef: number;
  wNear: number;
  dNear: number;
}

const CONFIGS: CalConfig[] = [
  { wRef: 0.10, dRef: 120, wNear: 0.16, dNear: 60 },   // p ≈ 1.4747
  { wRef: 0.08, dRef: 200, wNear: 0.20, dNear: 40 },   // p ≈ 1.7565
  { wRef: 0.12, dRef: 100, wNear: 0.30, dNear: 70 }    // p ≈ 0.3893
];

/** 解析解 p。 */
function expectedP(c: CalConfig): number {
  return Math.log(c.dNear / c.dRef) / Math.log(c.wRef / c.wNear);
}

function makeEstimator(c: CalConfig): SpatialDepthEstimator {
  const est = new SpatialDepthEstimator();
  est.calibrateReference(c.wRef, c.dRef);
  est.calibrateNear(c.wNear, c.dNear);
  return est;
}

/** 连续喂同一个掌宽，让 One-Euro 与跳变限制收敛，取最后一帧的深度。 */
function steadyDepth(est: SpatialDepthEstimator, width: number, frames = 40): number {
  let depth = 0;
  for (let i = 0; i < frames; i++) {
    depth = est.estimate(width, 1, 1000 + i * 16.67, { nearBoundaryMm: 1, farBoundaryMm: 2000 }).depthMm;
  }
  return depth;
}

describe('V2.3.4 深度标定：幂指数拟合', () => {
  it('拟合指数等于解析解 p = ln(d_near/d_ref) / ln(w_ref/w_near)', () => {
    for (const c of CONFIGS) {
      const est = makeEstimator(c);
      expect(est.state.calibrated).toBe(true);
      expect(Math.abs(est.fittedExponent - expectedP(c))).toBeLessThan(1e-9);
    }
  });

  it('回归：指数不得取倒数（旧实现返回 1/p）', () => {
    const c = CONFIGS[0];
    const est = makeEstimator(c);
    const p = expectedP(c);
    expect(Math.abs(p - 1 / p)).toBeGreaterThan(0.5); // 该配置下 1/p ≈ 0.678，与 p 差别明显
    expect(Math.abs(est.fittedExponent - 1 / p)).toBeGreaterThan(0.5);
  });

  it('两个标定点都能复现记录的深度', () => {
    for (const c of CONFIGS) {
      const est = makeEstimator(c);
      const atRef = steadyDepth(est, c.wRef);
      const atNear = steadyDepth(est, c.wNear);
      expect(Math.abs(atRef - c.dRef)).toBeLessThan(Math.max(0.5, c.dRef * 0.01));
      expect(Math.abs(atNear - c.dNear)).toBeLessThan(Math.max(0.5, c.dNear * 0.015));
    }
  });

  it('中间深度单调且落在两个标定点之间', () => {
    for (const c of CONFIGS) {
      const est = makeEstimator(c);
      let prev = -Infinity;
      for (let i = 0; i <= 8; i++) {
        const w = c.wNear + ((c.wRef - c.wNear) * i) / 8;
        const d = steadyDepth(est, w, 25);
        expect(Number.isFinite(d)).toBe(true);
        // 采样从近点（掌宽更大）走向参考点（掌宽更小）→ 深度单调增大
        expect(d).toBeGreaterThanOrEqual(prev - 1e-6);
        expect(d).toBeGreaterThanOrEqual(c.dNear - 1);
        expect(d).toBeLessThanOrEqual(c.dRef + 1);
        prev = d;
      }
    }
  });

  it('中间深度变化平滑（相邻采样不出现跳变）', () => {
    const c = CONFIGS[0];
    const est = makeEstimator(c);
    const samples: number[] = [];
    for (let i = 0; i <= 10; i++) {
      const w = c.wNear + ((c.wRef - c.wNear) * i) / 10;
      samples.push(steadyDepth(est, w, 20));
    }
    for (let i = 1; i < samples.length; i++) {
      expect(Math.abs(samples[i] - samples[i - 1])).toBeLessThan((c.dRef - c.dNear) * 0.35);
    }
  });
});

describe('V2.3.4 深度标定：非法输入与数值稳定性', () => {
  it('非法标定输入被忽略', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(0, 120);
    est.calibrateReference(-1, 120);
    est.calibrateReference(Number.NaN, 120);
    expect(est.state.referenceWidth).toBe(0);
    expect(est.state.calibrated).toBe(false);

    est.calibrateNear(0, 60);
    est.calibrateNear(Number.NaN, 60);
    expect(est.state.nearWidth).toBe(0);
    expect(est.state.calibrated).toBe(false);
  });

  it('两个标定宽度相同 → 视为未标定，退化为中性幂 1', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(0.10, 120);
    est.calibrateNear(0.10, 60);
    expect(est.state.calibrated).toBe(false);
    expect(est.fittedExponent).toBe(1);
  });

  it('近点宽度小于参考点（标定顺序反了）→ 不标定，不产生负指数', () => {
    const est = new SpatialDepthEstimator();
    est.calibrateReference(0.20, 120);
    est.calibrateNear(0.10, 60);
    expect(est.state.calibrated).toBe(false);
    expect(est.fittedExponent).toBe(1);
    const d = steadyDepth(est, 0.10);
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBeGreaterThan(0);
  });

  it('零宽 / NaN / 负宽度不会产生 NaN 或 Infinity', () => {
    const est = makeEstimator(CONFIGS[0]);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const out = est.estimate(bad, 1, 2000);
      expect(Number.isFinite(out.depthMm)).toBe(true);
      expect(out.clamped).toBe(true);
    }
  });

  it('极小掌宽被钳制在近边界，不产生巨大深度', () => {
    const est = makeEstimator(CONFIGS[0]);
    const out = est.estimate(1e-9, 1, 2000, { nearBoundaryMm: 10, farBoundaryMm: 200 });
    expect(Number.isFinite(out.depthMm)).toBe(true);
    expect(out.depthMm).toBeGreaterThanOrEqual(10);
    expect(out.depthMm).toBeLessThanOrEqual(200);
  });

  it('掌宽测量带噪声时深度稳定且有限', () => {
    const c = CONFIGS[0];
    const est = makeEstimator(c);
    let sum = 0;
    let n = 0;
    let worst = 0;
    for (let i = 0; i < 60; i++) {
      const noise = 1 + 0.03 * Math.sin(i * 1.7);
      const out = est.estimate(c.wRef * noise, 1, 3000 + i * 16.67, { nearBoundaryMm: 1, farBoundaryMm: 2000 });
      expect(Number.isFinite(out.depthMm)).toBe(true);
      sum += out.depthMm;
      n++;
      worst = Math.max(worst, Math.abs(out.depthMm - c.dRef));
    }
    expect(Math.abs(sum / n - c.dRef)).toBeLessThan(c.dRef * 0.05);
    expect(worst).toBeLessThan(c.dRef * 0.25);
  });

  it('手掌旋转导致投影变窄时（facingFactor<1）深度相应变远，且不产生 NaN', () => {
    const c = CONFIGS[0];
    const est = makeEstimator(c);
    const facing = steadyDepth(est, c.wRef * 0.8);
    expect(Number.isFinite(facing)).toBe(true);
    expect(facing).toBeGreaterThan(c.dRef); // 变窄 → 判定更远
  });

  it('resetCalibration 后回到中性状态', () => {
    const est = makeEstimator(CONFIGS[0]);
    est.resetCalibration();
    expect(est.state.calibrated).toBe(false);
    expect(est.fittedExponent).toBe(1);
  });
});
