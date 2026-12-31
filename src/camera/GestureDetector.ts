import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import type { Point2D } from '../utils/Constants';
import {
  LANDMARK_INDEX_TIP,
  LANDMARK_PALM_LEFT,
  LANDMARK_PALM_RIGHT,
  LANDMARK_THUMB_TIP
} from '../utils/Constants';
import { distance } from '../utils/MathUtils';

export interface PinchConfig {
  startThreshold: number;
  releaseThreshold: number;
  /** Video width / height, used to make normalized distances isotropic. */
  aspectRatio?: number;
  /** EMA smoothing factor for pinch distance (0 = raw, 0.45 recommended). */
  smoothing?: number;
  /** Consecutive frames required to confirm pinch start/release (1 = immediate). */
  stabilizeFrames?: number;
  /** Milliseconds of hand loss tolerated before releasing an active pinch. */
  graceMs?: number;
  /**
   * V2.4.3：手掌投影宽度的「慢收缩」系数（0~1，每帧）。
   * 手掌转向侧立 / 手背朝镜头时投影掌宽会骤然变小，若掌宽直接参与归一化，
   * 捏合比例会被瞬间抬高 → 正在拖拽的捏合被误判释放。
   * 掌宽变大立即跟随、变小按该系数缓慢收缩，保证旋转过程中捏合判定稳定。
   */
  scaleShrinkRate?: number;
}

export interface PinchState {
  pinching: boolean;
  normalizedDistance: number;
  /** True on the exact frame where pinch transitions from false to true. */
  justStarted: boolean;
  /** True on the exact frame where pinch transitions from true to false. */
  justReleased: boolean;
  /** True when a hand was present on this frame. */
  handDetected: boolean;
  /** True when the hand is temporarily lost but the pinch is held within graceMs. */
  trackingLost: boolean;
  /** Milliseconds elapsed since the last genuine hand detection. */
  heldMs: number;
  /** V2.4.3 调试：本帧使用的掌宽尺度（与 normalizedDistance 的分母一致）。 */
  handScale?: number;
  /** V2.4.3 调试：未经尺度保持的原始比例（当前投影掌宽归一化）。 */
  rawNormalizedDistance?: number;
}

export const NO_HAND_STATE: PinchState = {
  pinching: false,
  normalizedDistance: Infinity,
  justStarted: false,
  justReleased: false,
  handDetected: false,
  trackingLost: false,
  heldMs: 0
};

/**
 * 捏合笔尖：拇指尖 (4) 与食指尖 (8) 的中点（归一化视频坐标）。
 * 画笔落笔点 / 左手抓轴光标记号都统一用两指交汇处，而不是单独的食指尖。
 */
export function pinchTip(
  landmarks: readonly { x: number; y: number }[] | null | undefined
): { x: number; y: number } | null {
  if (!landmarks || landmarks.length === 0) return null;
  const index = landmarks[LANDMARK_INDEX_TIP];
  if (!index) return null;
  const thumb = landmarks[LANDMARK_THUMB_TIP];
  if (!thumb) return { x: index.x, y: index.y };
  return { x: (thumb.x + index.x) / 2, y: (thumb.y + index.y) / 2 };
}

/**
 * Pinch detection using palm-width normalized thumb-tip/index-tip distance,
 * dual-threshold hysteresis, temporal distance smoothing, frame confirmation
 * and a short hand-loss grace period to prevent spurious stroke breaks.
 */
export class GestureDetector {
  private pinching = false;
  private startThreshold: number;
  private releaseThreshold: number;
  private aspectRatio: number;
  private smoothing: number;
  private stabilizeFrames: number;
  private graceMs: number;
  private smoothedDistance: number | null = null;
  private startFrames = 0;
  private releaseFrames = 0;
  private lastHandTime = -Infinity;
  /** Recent index fingertip history (normalized coordinates), capped for memory safety. */
  private pointHistory: Point2D[] = [];
  /** V2.4.3：慢收缩的掌宽尺度（归一化单位）；丢失重置后为 null。 */
  private handScale: number | null = null;
  private scaleShrinkRate: number;

  constructor(config: PinchConfig = {
    startThreshold: 0.28,
    releaseThreshold: 0.38,
    aspectRatio: 4 / 3
  }) {
    this.startThreshold = config.startThreshold;
    this.releaseThreshold = config.releaseThreshold;
    this.aspectRatio = config.aspectRatio ?? 4 / 3;
    this.smoothing = config.smoothing ?? 0;
    this.stabilizeFrames = Math.max(1, Math.round(config.stabilizeFrames ?? 1));
    this.graceMs = Math.max(0, config.graceMs ?? 0);
    this.scaleShrinkRate = Math.max(0.5, Math.min(0.999, config.scaleShrinkRate ?? 0.94));
  }

  configure(config: PinchConfig): void {
    this.startThreshold = Math.max(0.01, config.startThreshold);
    this.releaseThreshold = Math.max(this.startThreshold + 0.01, config.releaseThreshold);
    if (config.aspectRatio && Number.isFinite(config.aspectRatio) && config.aspectRatio > 0) {
      this.aspectRatio = config.aspectRatio;
    }
    if (config.smoothing !== undefined) this.smoothing = Math.min(0.95, Math.max(0, config.smoothing));
    if (config.stabilizeFrames !== undefined) {
      this.stabilizeFrames = Math.max(1, Math.round(config.stabilizeFrames));
    }
    if (config.graceMs !== undefined) this.graceMs = Math.max(0, config.graceMs);
    if (config.scaleShrinkRate !== undefined) {
      this.scaleShrinkRate = Math.max(0.5, Math.min(0.999, config.scaleShrinkRate));
    }
  }

  reset(): void {
    this.pinching = false;
    this.smoothedDistance = null;
    this.startFrames = 0;
    this.releaseFrames = 0;
    this.lastHandTime = -Infinity;
    this.pointHistory = [];
    this.handScale = null;
  }

  get history(): readonly Point2D[] {
    return this.pointHistory;
  }

  /** V2.4.3：当前使用的慢收缩掌宽尺度（调试 / 测试观察）。 */
  get currentHandScale(): number | null {
    return this.handScale;
  }

  update(
    landmarks: readonly NormalizedLandmark[] | null,
    mirroredIndexTip?: Point2D,
    timestampMs = performance.now()
  ): PinchState {
    if (!landmarks || landmarks.length < 21) {
      const heldMs = Number.isFinite(this.lastHandTime) ? Math.max(0, timestampMs - this.lastHandTime) : Infinity;
      this.pointHistory = [];
      if (this.pinching && heldMs <= this.graceMs) {
        // Short detection drop: keep the stroke open, but do not emit new points.
        return {
          pinching: true,
          normalizedDistance: this.smoothedDistance ?? Infinity,
          justStarted: false,
          justReleased: false,
          handDetected: false,
          trackingLost: true,
          heldMs
        };
      }
      const wasPinching = this.pinching;
      this.pinching = false;
      this.smoothedDistance = null;
      this.startFrames = 0;
      this.releaseFrames = 0;
      this.handScale = null;
      return { ...NO_HAND_STATE, justReleased: wasPinching, heldMs };
    }

    this.lastHandTime = timestampMs;
    const thumb = landmarks[LANDMARK_THUMB_TIP];
    const index = landmarks[LANDMARK_INDEX_TIP];
    const palmLeft = landmarks[LANDMARK_PALM_LEFT];
    const palmRight = landmarks[LANDMARK_PALM_RIGHT];

    // Scale normalized X by the video aspect ratio so both distances are isotropic
    // and the pinch ratio stays stable across 4:3 and 16:9 camera resolutions.
    const ar = this.aspectRatio;
    const palmWidth = Math.hypot((palmRight.x - palmLeft.x) * ar, palmRight.y - palmLeft.y);
    const pinchDistance = Math.hypot((thumb.x - index.x) * ar, thumb.y - index.y);
    // V2.4.3：旋转稳定的掌宽尺度 —— 变大立即跟随，变小缓慢收缩。
    // 手掌转向侧立时投影掌宽骤减，若直接用当前掌宽归一化，捏合比例会被瞬间抬高，
    // 连续 stabilizeFrames 帧超阈值就会把正在拖拽的捏合误判为松开（连续旋转中断的成因之一）。
    if (this.handScale === null || palmWidth >= this.handScale) {
      this.handScale = palmWidth;
    } else {
      this.handScale = this.handScale * this.scaleShrinkRate + palmWidth * (1 - this.scaleShrinkRate);
    }
    const scale = Math.max(this.handScale, 1e-4);
    const rawDistance = pinchDistance / scale;
    const rawByCurrentWidth = palmWidth > 1e-4 ? pinchDistance / palmWidth : Infinity;
    this.smoothedDistance = this.smoothedDistance === null || this.smoothing <= 0
      ? rawDistance
      : this.smoothedDistance + this.smoothing * (rawDistance - this.smoothedDistance);
    const normalizedDistance = this.smoothedDistance;

    const wasPinching = this.pinching;
    if (!this.pinching) {
      this.startFrames = normalizedDistance <= this.startThreshold ? this.startFrames + 1 : 0;
      this.releaseFrames = 0;
      if (this.startFrames >= this.stabilizeFrames) {
        this.pinching = true;
        this.pointHistory = [];
      }
    } else {
      this.releaseFrames = normalizedDistance >= this.releaseThreshold ? this.releaseFrames + 1 : 0;
      this.startFrames = 0;
      if (this.releaseFrames >= this.stabilizeFrames) {
        this.pinching = false;
      }
    }

    if (mirroredIndexTip) {
      this.pointHistory.push(mirroredIndexTip);
      if (this.pointHistory.length > 120) this.pointHistory.shift();
    }

    return {
      pinching: this.pinching,
      normalizedDistance,
      justStarted: !wasPinching && this.pinching,
      justReleased: wasPinching && !this.pinching,
      handDetected: true,
      trackingLost: false,
      heldMs: 0,
      handScale: this.handScale ?? undefined,
      rawNormalizedDistance: Number.isFinite(rawByCurrentWidth) ? rawByCurrentWidth : undefined
    };
  }
}

export { distance };
