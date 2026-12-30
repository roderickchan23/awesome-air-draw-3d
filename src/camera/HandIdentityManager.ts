import type { Point2D } from '../utils/Constants';
import { distance } from '../utils/MathUtils';
import type { BimanualFrame, DetectedHand, HandRole } from './BimanualTypes';

export interface ResolvedHands {
  left: DetectedHand | null;
  right: DetectedHand | null;
  /** True when handedness labels were overridden to preserve tracking continuity. */
  continuityOverride: boolean;
}

function assign(out: ResolvedHands, role: HandRole, hand: DetectedHand): void {
  if (role === 'Left') out.left = hand;
  else out.right = hand;
}

function palmPoint(hand: DetectedHand): Point2D {
  const lm = hand.landmarks[9] ?? hand.landmarks[0];
  return { x: lm.x, y: lm.y };
}

function other(role: HandRole): HandRole {
  return role === 'Left' ? 'Right' : 'Left';
}

/**
 * Assigns stable Left/Right identities across frames using MediaPipe handedness
 * plus confidence and trajectory continuity. Prevents identity flips when hands
 * cross or when the detection array order changes.
 *
 * Note: MediaPipe handedness refers to the SUBJECT's hands. We feed the raw
 * (unmirrored) camera frame to HandLandmarker and only mirror CSS display, so
 * 'Left'/'Right' here always mean the user's actual left/right hand.
 */
export class HandIdentityManager {
  private lastPositions = new Map<HandRole, Point2D>();
  private pendingSwap = 0;
  private swapConfirmFrames: number;

  constructor(swapConfirmFrames = 4) {
    this.swapConfirmFrames = Math.max(1, swapConfirmFrames);
  }

  configure(swapConfirmFrames: number): void {
    this.swapConfirmFrames = Math.max(1, Math.round(swapConfirmFrames));
  }

  reset(): void {
    this.lastPositions.clear();
    this.pendingSwap = 0;
  }

  resolve(frame: BimanualFrame): ResolvedHands {
    const hands = frame.hands;
    const out: ResolvedHands = { left: null, right: null, continuityOverride: false };
    if (hands.length === 0) return out;

    if (hands.length >= 2) {
      // Two hands: use handedness first; if both report the same label, assign
      // by nearest previous trajectory to avoid losing one identity.
      const first = hands[0];
      const second = hands[1];
      if (first.handedness !== second.handedness) {
        assign(out, first.handedness, first);
        assign(out, second.handedness, second);
        // If the assignment contradicts the previous frame while both hands are
        // present and confident, prefer the confident handedness labels.
        this.pendingSwap = 0;
      } else {
        const a = palmPoint(first);
        const b = palmPoint(second);
        const prevA = this.lastPositions.get(first.handedness);
        const swap = prevA && this.lastPositions.get(other(first.handedness)) &&
          distance(a, this.lastPositions.get(other(first.handedness))!) +
          distance(b, prevA) <
          distance(a, prevA) + distance(b, this.lastPositions.get(other(first.handedness))!);
        const chosenFirst: HandRole = swap ? other(first.handedness) : first.handedness;
        assign(out, chosenFirst, first);
        assign(out, other(chosenFirst), second);
        out.continuityOverride = true;
      }
    } else {
      // Single hand: reject a transient handedness flip while the other hand is
      // absent unless it persists across several frames (hand-crossing case).
      const hand = hands[0];
      const pos = palmPoint(hand);
      const reported = hand.handedness;
      const prevSame = this.lastPositions.get(reported);
      const prevOther = this.lastPositions.get(other(reported));
      let assigned: HandRole = reported;
      if (prevSame && prevOther && distance(pos, prevOther) < distance(pos, prevSame) * 0.75) {
        this.pendingSwap++;
        if (this.pendingSwap < this.swapConfirmFrames) {
          assigned = other(reported);
          out.continuityOverride = true;
        } else {
          this.pendingSwap = 0;
        }
      } else {
        this.pendingSwap = 0;
      }
      assign(out, assigned, hand);
    }

    if (out.left) this.lastPositions.set('Left', palmPoint(out.left));
    if (out.right) this.lastPositions.set('Right', palmPoint(out.right));
    return out;
  }
}
