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

  /** STEP 1-3: record the palm width at the reference distance. */
  calibrateReference(palmWidth: number, depthMm = 120): void {
    if (!Number.isFinite(palmWidth) || palmWidth <= 0) return;
    this.calibration.referenceWidth = palmWidth;
    this.calibration.referenceDepthMm = clamp(depthMm, 20, 500);
    this.calibration.calibrated = false;
    this.resetFilter();
  }

  /** STEP 4-5: record the palm width at a closer distance to fit sensitivity. */
  calibrateNear(palmWidth: number, depthMm = 60): void {
    if (!Number.isFinite(palmWidth) || palmWidth <= 0) return;
    this.calibration.nearWidth = palmWidth;
    this.calibration.nearDepthMm = clamp(depthMm, 10, this.calibration.referenceDepthMm - 10);
    this.calibration.calibrated =
      this.calibration.referenceWidth > 0 &&
      this.calibration.nearWidth > this.calibration.referenceWidth;
    this.resetFilter();
  }

  private fittedSensitivity(): number {
    if (!this.calibration.calibrated) return 1;
    const ratio = this.calibration.referenceWidth / this.calibration.nearWidth;
    const depthRatio = this.calibration.nearDepthMm / this.calibration.referenceDepthMm;
    const exponent = Math.log(depthRatio) / Math.log(ratio);
    return Number.isFinite(exponent) ? clamp(1 / exponent, 0.25, 3) : 1;
  }

  estimate(
    palmWidth: number,
    facingFactor: number,
    timestampMs: number,
    options: Partial<DepthEstimateOptions> = {}
  ): DepthEstimate {
    const opt = { ...DEFAULT_DEPTH_OPTIONS, ...options };
    const fallback = clamp(opt.farBoundaryMm * 0.6, opt.nearBoundaryMm, opt.farBoundaryMm);
    if (!Number.isFinite(palmWidth) || palmWidth <= 1e-5) {
      return { depthMm: fallback, clamped: true, approximate: true };
    }
    // Foreshortening correction: a rotated palm projects narrower, which would
    // otherwise be mistaken for moving farther away.
    const corrected = Math.max(1e-5, palmWidth * clamp(facingFactor, 0.25, 1));
    const reference = this.calibration.referenceWidth > 0 ? this.calibration.referenceWidth : corrected;
    const exponent = clamp(this.fittedSensitivity() * opt.depthSensitivity, 0.2, 4);
    const raw = this.calibration.referenceDepthMm * Math.pow(reference / corrected, exponent);
    const filtered = this.filter.filter(raw, timestampMs / 1000);
    const bounded = this.lastDepth === null
      ? filtered
      : clamp(filtered, this.lastDepth - opt.maxJumpMmPerFrame, this.lastDepth + opt.maxJumpMmPerFrame);
    this.lastDepth = bounded;
    const depthMm = clamp(bounded, opt.nearBoundaryMm, opt.farBoundaryMm);
    return { depthMm, clamped: depthMm !== bounded || depthMm === opt.nearBoundaryMm || depthMm === opt.farBoundaryMm, approximate: true };
  }
}
