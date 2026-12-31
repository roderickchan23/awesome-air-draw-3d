import { clamp } from '../utils/MathUtils';
import { OneEuroFilter } from '../geometry/OneEuroFilter';

export interface DepthCalibration {
  referenceWidth: number;
  referenceDepthMm: number;
  nearWidth: number;
  nearDepthMm: number;
  calibrated: boolean;
}

export interface DepthEstimateOptions {
  /** User gain on the depth curve (0.25 - 3). */
  depthSensitivity: number;
  nearBoundaryMm: number;
  farBoundaryMm: number;
  /** Maximum allowed depth change between consecutive frames (mm). */
  maxJumpMmPerFrame: number;
  smoothing: number;
}

export interface DepthEstimate {
  /** Approximate, calibrated relative depth — NOT a true metric sensor measurement. */
  depthMm: number;
  clamped: boolean;
  approximate: true;
}

export const DEFAULT_DEPTH_OPTIONS: DepthEstimateOptions = {
  depthSensitivity: 1,
  nearBoundaryMm: 10,
  farBoundaryMm: 200,
  maxJumpMmPerFrame: 25,
  smoothing: 0.6
};

/**
 * Single-camera approximate depth estimator based on apparent palm width
 * (landmarks 5-17), corrected for palm orientation foreshortening.
 * Users calibrate two reference distances to fit the power-law exponent.
 */
export class SpatialDepthEstimator {
  private calibration: DepthCalibration = {
    referenceWidth: 0,
    referenceDepthMm: 120,
    nearWidth: 0,
    nearDepthMm: 60,
    calibrated: false
  };
  private filter = new OneEuroFilter(1.2, 0.05, 1.0);
  private lastDepth: number | null = null;

  get state(): DepthCalibration {
    return { ...this.calibration };
  }

  resetCalibration(): void {
    this.calibration = {
      referenceWidth: 0,
      referenceDepthMm: 120,
      nearWidth: 0,
      nearDepthMm: 60,
      calibrated: false
    };
    this.resetFilter();
  }

  resetFilter(): void {
    this.filter.reset();
    this.lastDepth = null;
  }

  /** STEP 1-3: record the projected palm width (px) at the reference distance. */
  calibrateReference(palmWidth: number, depthMm = 120): void {
    if (!Number.isFinite(palmWidth) || palmWidth <= 1e-5) return;
    if (!Number.isFinite(depthMm) || depthMm <= 0) return;
    this.calibration.referenceWidth = palmWidth;
    this.calibration.referenceDepthMm = clamp(depthMm, 20, 500);
    this.calibration.calibrated = false;
    this.resetFilter();
  }

  /** STEP 4-5: record the projected palm width at a closer distance to fit sensitivity. */
  calibrateNear(palmWidth: number, depthMm = 60): void {
    if (!Number.isFinite(palmWidth) || palmWidth <= 1e-5) return;
    if (!Number.isFinite(depthMm) || depthMm <= 0) return;
    const nearDepth = clamp(depthMm, 10, this.calibration.referenceDepthMm - 10);
    if (!Number.isFinite(nearDepth) || nearDepth <= 0 || nearDepth >= this.calibration.referenceDepthMm) return;
    this.calibration.nearWidth = palmWidth;
    this.calibration.nearDepthMm = nearDepth;
    this.calibration.calibrated =
      this.calibration.referenceWidth > 0 &&
      this.calibration.nearWidth > this.calibration.referenceWidth;
    this.resetFilter();
  }

  /**
   * 拟合幂指数 p（V2.3.4 修正）。
   *
   * 标定模型：  d = d_ref · (w_ref / w)^p
   * 两个标定点必须同时成立：
   *   (w_ref, d_ref) → d_ref · 1^p = d_ref                ✔ 恒成立
   *   (w_near, d_near) → d_ref · (w_ref/w_near)^p = d_near
   * 因此  p = ln(d_near/d_ref) / ln(w_ref/w_near)
   *
   * 注意：w_near > w_ref（手更近 → 投影更宽），d_near < d_ref，
   * 两个对数同时为负 → p > 0。
   *
   * V2.3.3 及之前的实现把 p 取了倒数（返回 1/p），导致标定曲线在两个标定点
   * 都无法复现记录深度（参考点会被算成 d_ref^(1/p) 量级的错误值）。
   */
  private fittedSensitivity(): number {
    const cal = this.calibration;
    if (!cal.calibrated) return 1;
    const widthRatio = cal.referenceWidth / cal.nearWidth;
    const depthRatio = cal.nearDepthMm / cal.referenceDepthMm;
    if (!Number.isFinite(widthRatio) || !Number.isFinite(depthRatio)) return 1;
    // 物理前提：手更近 → 投影更宽（w_near > w_ref → w_ref/w_near < 1）且深度更浅
    //（d_near < d_ref → d_near/d_ref < 1）；两个对数同为负 → p > 0。
    if (widthRatio <= 0 || widthRatio >= 1) return 1;
    if (depthRatio <= 0 || depthRatio >= 1) return 1;
    const lnWidth = Math.log(widthRatio);
    if (Math.abs(lnWidth) < 1e-6) return 1; // 两个标定宽度几乎相同 → 无有效信息
    const exponent = Math.log(depthRatio) / lnWidth;
    if (!Number.isFinite(exponent) || exponent <= 0) return 1;
    // 保留合理区间但不得破坏标定点复现：区间外的极端标定退化为中性幂 1
    return clamp(exponent, 0.1, 10);
  }

  /** 当前拟合出的幂指数 p（仅供调试 / 文档与测试查看，不参与对外接口契约）。 */
  get fittedExponent(): number {
    return this.fittedSensitivity();
  }

  /**
   * 单目深度估算（V2.4.1）。
   *
   *   d = d_ref · (w_ref / w)^p
   *
   * 其中 w 必须由 `measurePalmWidthPixels` 从**归一化图像 landmark** 与原始视频尺寸
   * 计算得到（标定与运行时使用同一函数）。
   *
   * `facingFactor` 参数保留以兼容旧调用方，但**不再参与深度计算**：旧版把运行时
   * 掌宽乘以 facingFactor 而标定存的是未修正宽度，导致手掌倾斜时同一距离的深度
   * 漂移到 (1/f)^p 倍；在没有可靠的双向姿态补偿前，禁用该修正比静默产生错误深度更安全。
   */
  estimate(
    palmWidth: number,
    _facingFactor: number,
    timestampMs: number,
    options: Partial<DepthEstimateOptions> = {}
  ): DepthEstimate {
    const opt = { ...DEFAULT_DEPTH_OPTIONS, ...options };
    const fallback = clamp(opt.farBoundaryMm * 0.6, opt.nearBoundaryMm, opt.farBoundaryMm);
    if (!Number.isFinite(palmWidth) || palmWidth <= 1e-5 || !Number.isFinite(timestampMs)) {
      return { depthMm: fallback, clamped: true, approximate: true };
    }
    const reference = this.calibration.referenceWidth > 0 ? this.calibration.referenceWidth : palmWidth;
    // depthSensitivity 是用户的“深度增益”：默认 1 时指数即为拟合出的 p，
    // 两个标定点可以精确复现；区间放宽到 [0.05, 20] 以免夹断合法标定。
    const exponent = clamp(this.fittedSensitivity() * opt.depthSensitivity, 0.05, 20);
    const raw = this.calibration.referenceDepthMm * Math.pow(reference / palmWidth, exponent);
    if (!Number.isFinite(raw)) {
      return { depthMm: fallback, clamped: true, approximate: true };
    }
    const filtered = this.filter.filter(raw, timestampMs / 1000);
    const bounded = this.lastDepth === null
      ? filtered
      : clamp(filtered, this.lastDepth - opt.maxJumpMmPerFrame, this.lastDepth + opt.maxJumpMmPerFrame);
    this.lastDepth = bounded;
    const depthMm = clamp(bounded, opt.nearBoundaryMm, opt.farBoundaryMm);
    return { depthMm, clamped: depthMm !== bounded || depthMm === opt.nearBoundaryMm || depthMm === opt.farBoundaryMm, approximate: true };
  }
}
