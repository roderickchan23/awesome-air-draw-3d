import * as THREE from 'three';
import type { HandRuntimeState } from '../camera/HandStateManager';
import { CoordinateFrame, type CoordinateFrameStatus } from './CoordinateFrame';
import { computePalmOrientation } from './PalmOrientation';
import { QuaternionFilter, quaternionAngleDeg, type QuaternionFilterConfig } from './QuaternionFilter';

export interface SpatialControllerConfig extends Partial<QuaternionFilterConfig> {
  /** Rotation gain applied to the relative palm rotation (0.25 - 2.0). */
  sensitivity: number;
  /** Video aspect ratio for isotropic palm frame. */
  aspectRatio: number;
}

export const DEFAULT_SPATIAL_CONTROLLER: SpatialControllerConfig = {
  sensitivity: 1.0,
  aspectRatio: 4 / 3,
  smoothing: 0.82,
  deadZoneDeg: 1.5,
  maxJumpDeg: 65,
  maxSpeedDegPerSec: 220
};

export interface SpatialControllerStatus extends CoordinateFrameStatus {
  detected: boolean;
  controlActive: boolean;
}

function scaleRotation(q: THREE.Quaternion, factor: number): THREE.Quaternion {
  const angleDeg = quaternionAngleDeg(q, new THREE.Quaternion());
  if (angleDeg < 1e-5) return new THREE.Quaternion();
  const axis = new THREE.Vector3(q.x, q.y, q.z).normalize();
  const scaled = Math.min(180, angleDeg * factor) * Math.PI / 180;
  return new THREE.Quaternion().setFromAxisAngle(axis, scaled);
}

/**
 * Left hand = spatial controller. Pinch starts orientation control; palm
 * rotation drives the virtual coordinate frame via relative quaternion;
 * release locks the frame; hand loss freezes it without recentering.
 */
export class SpatialController {
  readonly frame = new CoordinateFrame();
  private filter: QuaternionFilter;
  private config: SpatialControllerConfig;
  private anchorPalm: THREE.Quaternion | null = null;
  private frameBase: THREE.Quaternion = new THREE.Quaternion();
  private lastTime = 0;
  private controlActive = false;

  constructor(config: Partial<SpatialControllerConfig> = {}) {
    this.config = { ...DEFAULT_SPATIAL_CONTROLLER, ...config };
    this.filter = new QuaternionFilter(this.config);
  }

  configure(config: Partial<SpatialControllerConfig>): void {
    this.config = { ...this.config, ...config };
    this.filter.configure(this.config);
  }

  reset(): void {
    this.frame.reset();
    this.filter.reset();
    this.anchorPalm = null;
    this.frameBase.identity();
    this.controlActive = false;
  }

  /** Recenter to the identity orientation without discarding strokes. */
  recenter(): void {
    this.frame.setQuaternion(new THREE.Quaternion(), true);
    this.filter.reset(this.frame.quaternion);
    this.anchorPalm = null;
    this.frameBase.identity();
    this.controlActive = false;
  }

  get status(): SpatialControllerStatus {
    return {
      ...this.frame.status,
      detected: false,
      controlActive: this.controlActive
    };
  }

  update(left: HandRuntimeState | null, nowMs: number): SpatialControllerStatus {
    const dtMs = this.lastTime > 0 ? nowMs - this.lastTime : 16.67;
    this.lastTime = nowMs;

    if (!left || !left.detected) {
      // Freeze orientation on hand loss; never auto-reset.
      if (this.controlActive) {
        this.frame.setQuaternion(this.filter.value, true);
        this.controlActive = false;
      }
      this.anchorPalm = null;
      return { ...this.frame.status, detected: false, controlActive: false };
    }

    const palm = computePalmOrientation(left.worldLandmarks ?? left.landmarks ?? [], this.config.aspectRatio);
    if (!palm) {
      return { ...this.frame.status, detected: true, controlActive: this.controlActive };
    }

    const pinching = left.pinch.pinching;
    if (pinching && !this.controlActive) {
      // Capture the initial palm quaternion and current frame as the control anchor.
      this.anchorPalm = palm.quaternion.clone();
      this.frameBase.copy(this.frame.quaternion);
      this.filter.reset(this.frame.quaternion);
      this.frame.locked = false;
      this.controlActive = true;
    }

    if (this.controlActive && pinching && this.anchorPalm) {
      const relative = palm.quaternion.clone().multiply(this.anchorPalm.clone().invert());
      const scaled = scaleRotation(relative, this.config.sensitivity);
      const target = scaled.multiply(this.frameBase);
      const smoothed = this.filter.update(target, dtMs);
      this.frame.setQuaternion(smoothed, false);
    } else if (!pinching && this.controlActive) {
      this.frame.setQuaternion(this.filter.value, true);
      this.controlActive = false;
      this.anchorPalm = null;
    }

    return { ...this.frame.status, detected: true, controlActive: this.controlActive };
  }
}
