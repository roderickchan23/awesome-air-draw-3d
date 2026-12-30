import type { Landmark, NormalizedLandmark } from '@mediapipe/tasks-vision';

export type HandRole = 'Left' | 'Right';

export interface DetectedHand {
  /** 21 normalized image coordinates (not mirrored). */
  landmarks: NormalizedLandmark[];
  /** Hand-local 3D landmarks; NOT absolute world coordinates. */
  worldLandmarks: Landmark[] | null;
  /** MediaPipe handedness relative to the subject (not the viewer). */
  handedness: HandRole;
  handednessConfidence: number;
  timestamp: number;
}

export interface BimanualFrame {
  hands: DetectedHand[];
  stale: boolean;
  heldMs: number;
  error: boolean;
  timestamp: number;
}

export const EMPTY_BIMANUAL_FRAME: BimanualFrame = {
  hands: [],
  stale: false,
  heldMs: 0,
  error: false,
  timestamp: 0
};

export function isHandRole(value: string | undefined): value is HandRole {
  return value === 'Left' || value === 'Right';
}
