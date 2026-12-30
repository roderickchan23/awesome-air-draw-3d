import type { Landmark, NormalizedLandmark } from '@mediapipe/tasks-vision';
import type { Point2D } from '../utils/Constants';
import { GestureDetector, NO_HAND_STATE, type PinchConfig, type PinchState } from './GestureDetector';
import { OneEuroFilter2D } from '../geometry/OneEuroFilter';
import type { DetectedHand, HandRole } from './BimanualTypes';

export type TrackingState = 'detected' | 'held' | 'lost';

export interface HandRuntimeState {
  role: HandRole;
  tracking: TrackingState;
  detected: boolean;
  /**
   * True while the hand is temporarily lost but still inside the grace window
   * (tracking === 'held'). Consumers such as the axis-grab controller use this
   * to freeze interactions instead of dropping them immediately (V2.3.4).
   */
  trackingLost?: boolean;
  heldMs: number;
  pinch: PinchState;
  /** Filtered normalized display coordinates (mirrored if display mirror enabled). */
  tip: Point2D | null;
  worldLandmarks: Landmark[] | null;
  landmarks: NormalizedLandmark[] | null;
  handednessConfidence: number;
  timestamp: number;
}

/**
 * Independent per-hand state machine: tracking, pinch, One Euro filter and
 * last-detection timestamp. One hand's loss or gesture never affects the other.
 */
export class HandStateManager {
  private readonly gesture: GestureDetector;
  private readonly filter: OneEuroFilter2D;
  private lastDetectionTime = -Infinity;
  private lastTip: Point2D | null = null;
  private tracking: TrackingState = 'lost';

  constructor(
    readonly role: HandRole,
    config: PinchConfig = { startThreshold: 0.28, releaseThreshold: 0.42 }
  ) {
    this.gesture = new GestureDetector(config);
    this.filter = new OneEuroFilter2D();
  }

  configure(config: PinchConfig, filter?: { minCutoff: number; beta: number; dCutoff: number }): void {
    this.gesture.configure(config);
    if (filter) this.filter.configure(filter.minCutoff, filter.beta, filter.dCutoff);
  }

  reset(): void {
    this.gesture.reset();
    this.filter.reset();
    this.lastDetectionTime = -Infinity;
    this.lastTip = null;
    this.tracking = 'lost';
  }

  update(
    hand: DetectedHand | null,
    timestampMs: number,
    mirroredTip?: Point2D | null,
    graceMs = 350
  ): HandRuntimeState {
    if (!hand) {
      const heldMs = Number.isFinite(this.lastDetectionTime) ? Math.max(0, timestampMs - this.lastDetectionTime) : Infinity;
      const withinGrace = heldMs <= graceMs;
      this.tracking = withinGrace ? 'held' : 'lost';
      const pinch = this.gesture.update(null, undefined, timestampMs);
      if (!withinGrace) {
        this.filter.reset();
        this.lastTip = null;
      }
      return {
        role: this.role,
        tracking: this.tracking,
        detected: false,
        trackingLost: withinGrace,
        heldMs,
        pinch: withinGrace ? pinch : { ...NO_HAND_STATE, justReleased: pinch.justReleased, heldMs },
        tip: withinGrace ? this.lastTip : null,
        worldLandmarks: null,
        landmarks: null,
        handednessConfidence: 0,
        timestamp: timestampMs
      };
    }

    this.lastDetectionTime = timestampMs;
    this.tracking = 'detected';
    const tip = mirroredTip
      ? this.filter.filter(mirroredTip.x, mirroredTip.y, timestampMs / 1000)
      : null;
    this.lastTip = tip;
    const pinch = this.gesture.update(hand.landmarks, mirroredTip ?? undefined, timestampMs);
    return {
      role: this.role,
      tracking: 'detected',
      detected: true,
      trackingLost: false,
      heldMs: 0,
      pinch,
      tip,
      worldLandmarks: hand.worldLandmarks,
      landmarks: hand.landmarks,
      handednessConfidence: hand.handednessConfidence,
      timestamp: hand.timestamp
    };
  }

  get pinchHistory(): readonly Point2D[] {
    return this.gesture.history;
  }

  get currentTracking(): TrackingState {
    return this.tracking;
  }
}
