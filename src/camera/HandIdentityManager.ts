import type { Point2D } from '../utils/Constants';
import { distance } from '../utils/MathUtils';
import type { BimanualFrame, DetectedHand, HandRole } from './BimanualTypes';

export interface ResolvedHands {
  left: DetectedHand | null;
  right: DetectedHand | null;
  /** True when handedness labels were overridden to preserve tracking continuity. */
  continuityOverride: boolean;
  /**
   * V2.4.3：单手帧的身份决策调试信息（供诊断面板 / 测试观察，不影响行为契约）。
   * reported = MediaPipe 原始标签；assigned = 实际采用的角色。
   */
  identityDebug?: {
    reportedRole: HandRole;
    reportedConfidence: number;
    assignedRole: HandRole;
    /** 触发连续性保护的原因；null 表示直接采用了 MediaPipe 标签。 */
    overrideReason: IdentityOverrideReason | null;
    /** 连续几帧「高置信度但与上一帧角色冲突」的计数。 */
    flipStreak: number;
  } | null;
}

/**
 * 身份连续性保护的触发原因（V2.4.3）：
 *  - 'low-confidence-flip'   手掌转动导致标签翻转且置信度低于阈值 → 沿用上一帧角色；
 *  - 'unconfirmed-flip'      置信度尚可但与上一帧角色冲突，等待连续确认 → 暂沿用上一帧角色；
 *  - 'trajectory-swap'       双手交叉时手掌位置明显跳到另一角色轨迹 → 暂沿用原角色。
 */
export type IdentityOverrideReason = 'low-confidence-flip' | 'unconfirmed-flip' | 'trajectory-swap';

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
 *
 * V2.4.3 连续旋转修复（Stage B）：手掌从正对镜头转到侧立 / 手背朝镜头时，
 * MediaPipe 的 handedness 标签可能瞬间翻转且置信度骤降。单手场景引入
 * 「角色连续性 + 置信度滞回」：
 *  1. 标签与上一帧角色冲突且置信度低（< lowConfidence）→ 沿用上一帧角色；
 *  2. 冲突但置信度尚可 → 需连续 swapConfirmFrames 帧确认才接受真正的身份变化；
 *  3. 手掌位置明显跳到另一角色的历史轨迹（真换手 / 交叉）→ 立即接受。
 * 永不永久锁定角色；双手同时在帧内时仍以标签 + 轨迹联合判定。
 */
export class HandIdentityManager {
  private lastPositions = new Map<HandRole, Point2D>();
  private pendingSwap = 0;
  private swapConfirmFrames: number;
  /** 上一帧单手场景采用的角色（双手帧置 null）。 */
  private lastRole: HandRole | null = null;
  /** 连续「高置信度但与上一帧角色冲突」的帧数。 */
  private flipStreak = 0;
  /** 低于该置信度的标签视为不可靠（手掌转动时的典型表现）。 */
  private lowConfidence: number;

  constructor(swapConfirmFrames = 4, lowConfidence = 0.55) {
    this.swapConfirmFrames = Math.max(1, swapConfirmFrames);
    this.lowConfidence = Math.max(0, Math.min(1, lowConfidence));
  }

  configure(swapConfirmFrames: number, lowConfidence?: number): void {
    this.swapConfirmFrames = Math.max(1, Math.round(swapConfirmFrames));
    if (lowConfidence !== undefined) {
      this.lowConfidence = Math.max(0, Math.min(1, lowConfidence));
    }
  }

  reset(): void {
    this.lastPositions.clear();
    this.pendingSwap = 0;
    this.lastRole = null;
    this.flipStreak = 0;
  }

  /** 供诊断面板 / 测试观察的内部状态。 */
  get debugState(): { lastRole: HandRole | null; flipStreak: number; pendingSwap: number } {
    return { lastRole: this.lastRole, flipStreak: this.flipStreak, pendingSwap: this.pendingSwap };
  }

  resolve(frame: BimanualFrame): ResolvedHands {
    const hands = frame.hands;
    const out: ResolvedHands = { left: null, right: null, continuityOverride: false, identityDebug: null };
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
        out.identityDebug = {
          reportedRole: first.handedness,
          reportedConfidence: first.handednessConfidence,
          assignedRole: first.handedness,
          overrideReason: null,
          flipStreak: 0
        };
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
        out.identityDebug = {
          reportedRole: first.handedness,
          reportedConfidence: Math.min(first.handednessConfidence, second.handednessConfidence),
          assignedRole: chosenFirst,
          overrideReason: 'trajectory-swap',
          flipStreak: this.flipStreak
        };
      }
      this.lastRole = null;
    } else {
      // Single hand: reject a transient handedness flip while the other hand is
      // absent unless it persists across several frames (hand-crossing case).
      const hand = hands[0];
      const pos = palmPoint(hand);
      const reported = hand.handedness;
      const confidence = hand.handednessConfidence;
      const prevSame = this.lastPositions.get(reported);
      const prevOther = this.lastPositions.get(other(reported));
      let assigned: HandRole = reported;
      let overrideReason: IdentityOverrideReason | null = null;

      // 手掌位置是否支持新标签（明显跳到该标签的历史轨迹上 → 真换手）。
      const trajectorySupportsReported = Boolean(
        prevSame && (!prevOther || distance(pos, prevSame) < distance(pos, prevOther) * 0.75)
      );
      // 新标签毫无历史轨迹、且位置远离上一角色的轨迹 → 视为一只新手进入画面
      //（如左手离开、右手进入），立即接受，避免新手被旧角色拖住几帧。
      const handEnteredAtNewSpot = !prevSame && prevOther !== undefined && distance(pos, prevOther) > 0.12;

      let acceptReportedNow = false;
      if (
        this.lastRole !== null &&
        reported !== this.lastRole &&
        !trajectorySupportsReported &&
        !handEnteredAtNewSpot
      ) {
        if (confidence < this.lowConfidence) {
          // 手掌转动（侧立 / 手背朝镜头）时标签不可靠：保持角色连续，不积累切换证据。
          assigned = this.lastRole;
          overrideReason = 'low-confidence-flip';
        } else {
          // 置信度尚可但与上一帧冲突：连续 swapConfirmFrames 帧才接受真正的身份变化。
          this.flipStreak += 1;
          if (this.flipStreak < this.swapConfirmFrames) {
            assigned = this.lastRole;
            overrideReason = 'unconfirmed-flip';
          } else {
            this.flipStreak = 0;
            acceptReportedNow = true;
          }
        }
      } else if (reported === this.lastRole) {
        this.flipStreak = 0;
      }

      // 既有交叉保护：位置明显跳到另一角色的轨迹上时，短暂沿用原角色。
      // （新规则刚确认身份切换的那一帧跳过该规则，避免被陈旧轨迹再次覆盖。）
      if (
        !acceptReportedNow &&
        assigned === reported &&
        prevSame && prevOther &&
        distance(pos, prevOther) < distance(pos, prevSame) * 0.75
      ) {
        this.pendingSwap += 1;
        if (this.pendingSwap < this.swapConfirmFrames) {
          assigned = other(reported);
          overrideReason = overrideReason ?? 'trajectory-swap';
        } else {
          this.pendingSwap = 0;
        }
      } else if (assigned === reported) {
        this.pendingSwap = 0;
      }

      assign(out, assigned, hand);
      if (assigned !== reported) out.continuityOverride = true;
      this.lastRole = assigned;
      out.identityDebug = {
        reportedRole: reported,
        reportedConfidence: confidence,
        assignedRole: assigned,
        overrideReason,
        flipStreak: this.flipStreak
      };
    }

    if (out.left) this.lastPositions.set('Left', palmPoint(out.left));
    if (out.right) this.lastPositions.set('Right', palmPoint(out.right));
    return out;
  }
}
