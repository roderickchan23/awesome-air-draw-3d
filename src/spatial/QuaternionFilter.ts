import * as THREE from 'three';

export interface QuaternionFilterConfig {
  /** 0 = immediate, 0.95 = heavily smoothed. */
  smoothing: number;
  /** Ignore tiny tremor below this angle (degrees). */
  deadZoneDeg: number;
  /** Reject a single-frame target jump above this angle (degrees). */
  maxJumpDeg: number;
  /** Clamp angular velocity (degrees/second). */
  maxSpeedDegPerSec: number;
}

export const DEFAULT_QUATERNION_FILTER: QuaternionFilterConfig = {
  smoothing: 0.82,
  deadZoneDeg: 1.5,
  maxJumpDeg: 65,
  maxSpeedDegPerSec: 220
};

export function quaternionAngleDeg(a: THREE.Quaternion, b: THREE.Quaternion): number {
  const dot = Math.min(1, Math.max(-1, Math.abs(a.dot(b))));
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

/** Slerp-based orientation smoothing with dead zone, speed limit and jump rejection. */
export class QuaternionFilter {
  private current = new THREE.Quaternion();
  private config: QuaternionFilterConfig;

  constructor(config: Partial<QuaternionFilterConfig> = {}) {
    this.config = { ...DEFAULT_QUATERNION_FILTER, ...config };
  }

  configure(config: Partial<QuaternionFilterConfig>): void {
    this.config = { ...this.config, ...config };
  }

  reset(quaternion: THREE.Quaternion = new THREE.Quaternion()): void {
    this.current.copy(quaternion).normalize();
  }

  get value(): THREE.Quaternion {
    return this.current.clone();
  }

  update(target: THREE.Quaternion, dtMs: number): THREE.Quaternion {
    const desired = target.clone().normalize();
    const angleDeg = quaternionAngleDeg(this.current, desired);
    if (angleDeg < this.config.deadZoneDeg) return this.value;
    if (angleDeg > this.config.maxJumpDeg) return this.value;

    const dt = Math.max(1, Math.min(200, dtMs));
    const smoothing = Math.min(0.98, Math.max(0, this.config.smoothing));
    const timeAlpha = 1 - Math.pow(smoothing, dt / 16.67);
    const maxStepRad = (this.config.maxSpeedDegPerSec * Math.PI / 180) * (dt / 1000);
    const totalRad = (angleDeg * Math.PI) / 180;
    const stepRad = Math.min(totalRad * Math.max(0.01, timeAlpha), maxStepRad);
    const t = Math.min(1, stepRad / Math.max(totalRad, 1e-9));
    this.current.slerp(desired, t).normalize();
    return this.value;
  }
}
