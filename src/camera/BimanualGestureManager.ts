import { CoordinateMapper } from './CoordinateMapper';
import { HandIdentityManager, type ResolvedHands } from './HandIdentityManager';
import { HandStateManager, type HandRuntimeState } from './HandStateManager';
import type { BimanualFrame, HandRole } from './BimanualTypes';
import type { PinchConfig } from './GestureDetector';

export interface BimanualConfig {
  pinch: PinchConfig;
  graceMs: number;
  filter?: { minCutoff: number; beta: number; dCutoff: number };
  mirrorDisplay: boolean;
}

export interface BimanualState {
  left: HandRuntimeState;
  right: HandRuntimeState;
  resolved: ResolvedHands;
  timestamp: number;
  stale: boolean;
  error: boolean;
}

/**
 * Coordinates hand identity resolution and two completely independent
 * hand state machines. Never shares pinch state or filter state between hands.
 */
export class BimanualGestureManager {
  private readonly identity: HandIdentityManager;
  private readonly states: Record<HandRole, HandStateManager>;
  private readonly mapper: CoordinateMapper;
  private config: BimanualConfig;

  constructor(config: BimanualConfig) {
    this.config = config;
    this.identity = new HandIdentityManager();
    this.states = {
      Left: new HandStateManager('Left', config.pinch),
      Right: new HandStateManager('Right', config.pinch)
    };
    this.mapper = new CoordinateMapper(config.mirrorDisplay);
    this.configure(config);
  }

  configure(config: BimanualConfig): void {
    this.config = config;
    this.mapper.setMirror(config.mirrorDisplay);
    this.states.Left.configure(config.pinch, config.filter);
    this.states.Right.configure(config.pinch, config.filter);
  }

  reset(): void {
    this.identity.reset();
    this.states.Left.reset();
    this.states.Right.reset();
  }

  setCalibrationSwapConfidence(frames: number): void {
    this.identity.configure(frames);
  }

  update(frame: BimanualFrame): BimanualState {
    const resolved = this.identity.resolve(frame);
    const left = this.states.Left.update(
      resolved.left, frame.timestamp,
      resolved.left ? this.mapper.mapNormalized(resolved.left.landmarks[8].x, resolved.left.landmarks[8].y) : null,
      this.config.graceMs
    );
    const right = this.states.Right.update(
      resolved.right, frame.timestamp,
      resolved.right ? this.mapper.mapNormalized(resolved.right.landmarks[8].x, resolved.right.landmarks[8].y) : null,
      this.config.graceMs
    );
    return { left, right, resolved, timestamp: frame.timestamp, stale: frame.stale, error: frame.error };
  }
}
