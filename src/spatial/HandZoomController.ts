import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

/**
 * V2.7 双指捏合缩放（pinch-spread，严格慢速 + 终点驻留确认）。
 *
 * 手势度量：归一化拇指-食指间距（每帧原始值，不做低通）
 *   d = dist(拇指尖 4 ↔ 食指尖 8，画幅修正) ÷ 掌宽(dist(5,17)，画幅修正)
 * 与抓轴捏合（GestureDetector）同一口径：捏合起始阈值 0.28 对齐 pinchedEnter。
 *
 * 状态（滞后带，抑制阈值抖动）：
 *   d ≤ pinchedEnter(0.28) → PINCHED（捏合）   d ≥ spreadEnter(0.80) → SPREAD（张开）
 *   离开带：d > pinchedExit(0.40) 才开始「张开相位」；d < spreadExit(0.65) 才开始「收拢相位」。
 *
 * V2.7 关键修正（实机反馈「太过灵敏，所有动作都识别到了」）：
 *   1) 相位时长用**原始 d** 的穿越时间测量。旧版用 EMA 低通后的 d 测时：实拍视频逐帧复算表明，
 *      真实 33–134ms 的自然快速穿越经滤波滞后被拉长到 200–900ms，几乎任何手指动作都被判「慢」。
 *   2) 慢速阈值默认 400ms（带内 0.40↔0.80 的穿越时间）。两段实拍视频全部自然动作的带内穿越中
 *      13/14 在 33–134ms，唯一的长穿越（366ms）终点驻留为 0 又被规则 3 拦截。
 *   3) 终点驻留确认（默认 200ms）：慢速相位到达对侧态后，必须在该姿态稳住 ≥ arrivalDwellSec
 *      才触发；自然动作扫过极端姿势时不会停留，因此不触发；有意的缩放会在终点停住。
 *   4) 快速相位（< slowPhaseSec）= 准备动作：立即切换状态、不触发、不要求驻留：
 *        · 快速先捏合（准备）→ 再慢慢张开 → 只识别为「放大」
 *        · 慢慢捏合 → 缩小；随后快速张开（准备）不触发放大 → 可连续慢速捏合连续缩小
 *        · 保持 PINCHED / SPREAD 不动 → 相机绝不移动
 *
 * 轴优先（碰到坐标轴 = 操作坐标轴）：
 *   - 抓轴拖动中（axisDragActive）或 捏合点正压在轴上且处于捏合（axisHover && pinching）→
 *     状态机复位，本段手势作废（不缩放）；抓轴释放后的张开只确立 SPREAD 基线，不会放大。
 *   - 收拢相位终点压在轴上 → 抑制缩小并复位（抓轴永远优先）。
 *
 * 防重复执行（沿用 V2.5.1）：稳定转换唯一 sequenceId + acceptTransition 水位闸门 +
 *   动画激活期不启动新动画（命令丢弃，需新的完整慢速相位）；冷却为第三道防线。
 * 质量门控：非有限坐标 / 投影掌宽过小 / 掌心单帧跳变 / 手丢失陈旧帧 → 复位状态机。
 */
export interface HandZoomConfig {
  /** 捏合判定：归一化捏合距离 ≤ 该值 → PINCHED（与抓轴捏合起始阈值同口径）。 */
  pinchedEnter: number;
  /** 离开捏合带的退出阈值（张开相位的运动起点）：d > 该值视为开始张开。 */
  pinchedExit: number;
  /** 张开判定：d ≥ 该值 → SPREAD。 */
  spreadEnter: number;
  /** 离开张开带的退出阈值（收拢相位的运动起点）：d < 该值视为开始收拢。 */
  spreadExit: number;
  /**
   * 慢速相位阈值（秒）：相位带内（exit↔enter）穿越时长 ≥ 该值视为有意的缩放；
   * < 该值为快速准备动作。按原始 d 计时，无滤波滞后。
   */
  slowPhaseSec: number;
  /**
   * 终点驻留确认（秒）：慢速相位到达对侧态后，必须在终点姿态保持 ≥ 该时长才触发事件
   * （自然动作扫过极端姿势不会停留 → 不误触；有意缩放会在终点停住）。
   */
  arrivalDwellSec: number;
  /** 事件冷却（秒）。 */
  cooldownSec: number;
  /** 单次缩放动画时长（秒，smoothStep 插值）。 */
  animationSec: number;
  /** 每次手势的缩放步长（0.20 = 放大 20%：×0.8；缩小 ÷0.8 可精确还原）。 */
  step: number;
  /** 手部置信度低于该值不参与手势。 */
  minConfidence: number;
  /** 相机距离下限 = 基准距离 × minFactor（由 overlay 应用层夹紧）。 */
  minFactor: number;
  /** 相机距离上限 = 基准距离 × maxFactor。 */
  maxFactor: number;
}

export const DEFAULT_HAND_ZOOM_CONFIG: HandZoomConfig = {
  pinchedEnter: 0.28,
  pinchedExit: 0.40,
  spreadEnter: 0.80,
  spreadExit: 0.65,
  slowPhaseSec: 0.40,
  arrivalDwellSec: 0.20,
  cooldownSec: 0.35,
  animationSec: 0.25,
  step: 0.20,
  minConfidence: 0.5,
  minFactor: 0.35,
  maxFactor: 2.2
};

/** 相机距离夹紧因子（CameraOverlayWorkspace 与本模块共用，避免两处发散）。 */
export const CAMERA_MIN_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.minFactor;
export const CAMERA_MAX_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.maxFactor;

/** 终点驻留的容差：d 在 enter 阈值内侧该范围内抖动不打断驻留计时（抗关键点噪声）。 */
export const ARRIVAL_DWELL_SLACK = 0.04;

export type PinchPose = 'UNKNOWN' | 'PINCHED' | 'SPREAD';
export type ZoomEvent = 'ZOOM_IN' | 'ZOOM_OUT';

/** 一次已确认的慢速相位转换事件（唯一 sequenceId → 防重复执行）。 */
export interface GestureTransition {
  from: 'PINCHED' | 'SPREAD';
  to: 'PINCHED' | 'SPREAD';
  sequenceId: number;
  /** 时间戳（秒，与 update.timeSec 同一时钟）。 */
  timestamp: number;
  /** 该相位的带内穿越时长（秒，按原始间距计时）。 */
  phaseDurationSec: number;
}

export interface HandZoomHandInput {
  detected: boolean;
  /** 手部状态机宽限时长（>0 表示 held 陈旧帧 → 不用于手势）。 */
  heldMs: number;
  landmarks: NormalizedLandmark[] | null;
  handednessConfidence: number;
}

export interface HandZoomUpdateInput {
  hand: HandZoomHandInput | null;
  /** 左手正在抓轴拖动（抓轴优先，状态机复位）。 */
  axisDragActive: boolean;
  /**
   * 捏合点是否压在坐标轴上（hover 或已抓住，无论是否捏合）。
   * 收拢相位在轴区内完成 → 视为抓轴意图，抑制缩小并复位（抓轴永远优先）。
   */
  axisHover?: boolean;
  /** 左手当前捏合状态（GestureDetector）。axisHover 且捏合 → 抓轴意图，复位状态机。 */
  pinching?: boolean;
  /** 帧间隔（秒）。 */
  dtSec: number;
  /** 当前时间戳（秒）。 */
  timeSec: number;
  /** 推理视频的真实宽高比（videoWidth / videoHeight），把 x 轴还原成各向同性几何。 */
  videoAspect?: number;
}

export interface HandZoomUpdateResult {
  /** 本帧触发的缩放事件（每个慢速相位仅在完成的那一帧为非 null）。 */
  event: ZoomEvent | null;
  /** 本帧事件对应的转换序号（0 = 本帧无事件）。 */
  sequenceId: number;
  /** 本帧的捏合/张开状态（UNKNOWN = 未确立 / 已复位）。 */
  pose: PinchPose;
  /** 归一化捏合距离（原始值，无手 null）。 */
  pinchDistance: number | null;
  /** 当前相位已运动时长（ms；未在运动中 0）。 */
  motionMs: number;
  /** 当前终点驻留已确认时长（ms；未在驻留确认中 0）。 */
  dwellMs: number;
  /** 本帧相机距离乘子（动画进行中 ≠ 1；其余恒为 1——手不动则相机不动）。 */
  zoomFactor: number;
  /** 缩放动画是否进行中（指示徽标用）。 */
  animating: boolean;
  /** 本帧是否因不可信输入 / 轴交互 / 手丢失而复位状态机。 */
  justReset: boolean;
  resetReason?: 'hand-lost' | 'unstable' | 'axis-drag';
  gestureEventCount: number;
  zoomCommandCount: number;
  lastProcessedSequenceId: number;
}

/** 纵横比修正后的 2D 距离。 */
function dist2(a: { x: number; y: number }, b: { x: number; y: number }, aspectRatio: number): number {
  return Math.hypot((a.x - b.x) * aspectRatio, a.y - b.y);
}

/**
 * 最小可信投影掌宽（归一化坐标，画幅修正后）——V2.5 质量门控。
 * 低于该值视为手太小/太远/误检，本帧不可信。
 */
export const MIN_PALM_SCALE = 0.015;
/** 单帧掌心跳变上限（归一化坐标）：超过视为身份切换/误检，本帧不可信。 */
export const MAX_PALM_JUMP = 0.35;

/** smoothStep 缓动。 */
function smoothStep(t: number): number {
  return t * t * (3 - 2 * t);
}

export class HandZoomController {
  private cfg: HandZoomConfig;
  private pose: PinchPose = 'UNKNOWN';
  /** 当前相位开始时刻（秒；d 离开源态退出阈值的第一帧）。 */
  private motionStartSec: number | null = null;
  /** 慢速候选到达终点态的时刻（秒；驻留确认计时起点）。 */
  private arrivalStartSec: number | null = null;
  /** 到达终点时的带内穿越时长（秒）。 */
  private pendingPhaseSec: number | null = null;
  private lastD: number | null = null;
  private cooldownUntilSec = -1;
  // 动画（factor 空间）：组合各帧乘子 = 精确的 from → to
  private animFrom = 1;
  private animTo = 1;
  private animStartSec = -1;
  private lastAppliedFactor = 1;
  // V2.5.1 防重复执行第二道闸门（sequenceId 水位）
  private transitionSeq = 0;
  private lastProcessedSequenceId = 0;
  private gestureEventCount = 0;
  private zoomCommandCount = 0;
  // 诊断
  private lastRaw = 0;
  private lastPalmScale = 0;
  private lastReject: string | null = null;
  private lastPalmCenter: { x: number; y: number } | null = null;
  private lastEvent: ZoomEvent | null = null;
  private lastAnimating = false;
  private lastZoomFactor = 1;
  private lastMotionMs = 0;
  private lastDwellMs = 0;
  private lastPhaseMs: number | null = null;
  private lastPhaseSlow: boolean | null = null;

  constructor(config: Partial<HandZoomConfig> = {}) {
    this.cfg = { ...DEFAULT_HAND_ZOOM_CONFIG, ...config };
  }

  /** 当前状态（UNKNOWN / PINCHED / SPREAD）。 */
  get state(): PinchPose {
    return this.pose;
  }

  /** 当前归一化捏合距离（原始值）。 */
  get pinchDistance(): number | null {
    return this.lastD;
  }

  configure(patch: Partial<HandZoomConfig>): void {
    this.cfg = { ...this.cfg, ...patch };
  }

  /** 完整复位（关闭功能 / 模式切换）：状态机 + 动画全部清空（移动即停）。 */
  reset(): void {
    this.pose = 'UNKNOWN';
    this.motionStartSec = null;
    this.arrivalStartSec = null;
    this.pendingPhaseSec = null;
    this.lastD = null;
    this.cooldownUntilSec = -1;
    this.animFrom = 1;
    this.animTo = 1;
    this.animStartSec = -1;
    this.lastAppliedFactor = 1;
    this.lastPalmCenter = null;
    this.lastReject = null;
  }

  /** 仅复位手势状态机（手丢失/不可信/轴交互）：已触发的有限动画继续走完。 */
  private resetPoseMachine(): void {
    this.pose = 'UNKNOWN';
    this.motionStartSec = null;
    this.arrivalStartSec = null;
    this.pendingPhaseSec = null;
    this.lastD = null;
    this.lastPalmCenter = null;
    this.lastReject = null;
  }

  /** V2.7 诊断快照（?debugHands=1 面板用）：不改变任何行为。 */
  debugSnapshot(): {
    pose: PinchPose;
    rawPinchDistance: number;
    pinchDistance: number | null;
    motionMs: number;
    dwellMs: number;
    arrivalPending: boolean;
    lastPhaseMs: number | null;
    lastPhaseSlow: boolean | null;
    event: ZoomEvent | null;
    zoomFactor: number;
    animating: boolean;
    palmScale: number;
    rejected: string | null;
    pinchedEnter: number;
    pinchedExit: number;
    spreadEnter: number;
    spreadExit: number;
    slowPhaseMs: number;
    dwellMsCfg: number;
    step: number;
    gestureEventCount: number;
    zoomCommandCount: number;
    lastProcessedSequenceId: number;
    transitionSeq: number;
  } {
    return {
      pose: this.pose,
      rawPinchDistance: this.lastRaw,
      pinchDistance: this.lastD,
      motionMs: this.lastMotionMs,
      dwellMs: this.lastDwellMs,
      arrivalPending: this.arrivalStartSec !== null,
      lastPhaseMs: this.lastPhaseMs,
      lastPhaseSlow: this.lastPhaseSlow,
      event: this.lastEvent,
      zoomFactor: this.lastZoomFactor,
      animating: this.lastAnimating,
      palmScale: this.lastPalmScale,
      rejected: this.lastReject,
      pinchedEnter: this.cfg.pinchedEnter,
      pinchedExit: this.cfg.pinchedExit,
      spreadEnter: this.cfg.spreadEnter,
      spreadExit: this.cfg.spreadExit,
      slowPhaseMs: Math.round(this.cfg.slowPhaseSec * 1000),
      dwellMsCfg: Math.round(this.cfg.arrivalDwellSec * 1000),
      step: this.cfg.step,
      gestureEventCount: this.gestureEventCount,
      zoomCommandCount: this.zoomCommandCount,
      lastProcessedSequenceId: this.lastProcessedSequenceId,
      transitionSeq: this.transitionSeq
    };
  }

  update(input: HandZoomUpdateInput): HandZoomUpdateResult {
    const res: HandZoomUpdateResult = {
      event: null,
      sequenceId: 0,
      pose: this.pose,
      pinchDistance: null,
      motionMs: 0,
      dwellMs: 0,
      zoomFactor: 1,
      animating: this.animStartSec >= 0,
      justReset: false,
      gestureEventCount: this.gestureEventCount,
      zoomCommandCount: this.zoomCommandCount,
      lastProcessedSequenceId: this.lastProcessedSequenceId
    };

    // 动画推进与输入无关（有限动画一旦启动必须走完；动画期间的转换不启动新动画）。
    const applyAnim = (timeSec: number): void => {
      if (this.animStartSec < 0) {
        res.zoomFactor = 1;
        res.animating = false;
        this.lastZoomFactor = 1;
        this.lastAnimating = false;
        return;
      }
      const p = Math.min(1, Math.max(0, (timeSec - this.animStartSec) / Math.max(1e-6, this.cfg.animationSec)));
      const eased = smoothStep(p);
      const cur = this.animFrom + (this.animTo - this.animFrom) * eased;
      const factor = this.lastAppliedFactor > 0 ? cur / this.lastAppliedFactor : 1;
      if (p >= 1) {
        // 精确收尾：组合乘积 = animTo（无浮点残差）
        const finalFactor = this.animTo / this.lastAppliedFactor;
        this.lastAppliedFactor = this.animTo;
        this.animStartSec = -1;
        res.zoomFactor = finalFactor;
        res.animating = false;
      } else {
        this.lastAppliedFactor = cur;
        res.zoomFactor = factor;
        res.animating = true;
      }
      this.lastZoomFactor = res.zoomFactor;
      this.lastAnimating = res.animating;
    };

    // 手必须「新鲜」：检测到、非宽限陈旧帧、landmark 完整、置信度足够。
    const hand = input.hand;
    const fresh = Boolean(
      hand &&
      hand.detected &&
      hand.heldMs <= 1 &&
      hand.landmarks &&
      hand.landmarks.length >= 21 &&
      Number.isFinite(hand.handednessConfidence) &&
      hand.handednessConfidence >= this.cfg.minConfidence
    );
    if (!fresh) {
      // 永远不使用陈旧关键点做手势：取消当前相位并复位（不产生事件，动画走完）。
      if (this.pose !== 'UNKNOWN' || this.motionStartSec !== null) {
        res.justReset = true;
        res.resetReason = hand && hand.detected && hand.heldMs > 1 ? 'unstable' : 'hand-lost';
      }
      this.resetPoseMachine();
      res.pose = 'UNKNOWN';
      res.pinchDistance = null;
      applyAnim(input.timeSec);
      return res;
    }

    const lm = hand!.landmarks!;
    // 质量门控 ①：非有限坐标 → 本帧几何不可信。
    for (const p of lm) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
        this.lastReject = 'non-finite';
        if (this.pose !== 'UNKNOWN' || this.motionStartSec !== null) {
          res.justReset = true;
          res.resetReason = 'unstable';
        }
        this.resetPoseMachine();
        res.pose = 'UNKNOWN';
        res.pinchDistance = null;
        applyAnim(input.timeSec);
        return res;
      }
    }
    // 画幅各向同性修正：x 轴按真实视频宽高比还原（标定与运行时统一）。
    const aspect = Number.isFinite(input.videoAspect) && input.videoAspect! > 0 ? input.videoAspect! : 4 / 3;
    // 质量门控 ②：投影掌宽过小（手太小/太远/误检）。
    const palmW = dist2(lm[5], lm[17], aspect);
    this.lastPalmScale = palmW;
    if (palmW < MIN_PALM_SCALE) {
      this.lastReject = `invalid-geometry(palm=${palmW.toFixed(4)})`;
      if (this.pose !== 'UNKNOWN' || this.motionStartSec !== null) {
        res.justReset = true;
        res.resetReason = 'unstable';
      }
      this.resetPoseMachine();
      res.pose = 'UNKNOWN';
      res.pinchDistance = null;
      applyAnim(input.timeSec);
      return res;
    }
    // 质量门控 ③：掌心单帧跳变超限（身份切换 / 误检特征）。
    const palmCenter = {
      x: (lm[5].x + lm[17].x) / 2,
      y: (lm[5].y + lm[17].y) / 2
    };
    const prevCenter = this.lastPalmCenter;
    this.lastPalmCenter = palmCenter;
    if (prevCenter && Math.hypot(palmCenter.x - prevCenter.x, palmCenter.y - prevCenter.y) > MAX_PALM_JUMP) {
      this.lastReject = 'palm-jump';
      if (this.pose !== 'UNKNOWN' || this.motionStartSec !== null) {
        res.justReset = true;
        res.resetReason = 'unstable';
      }
      this.resetPoseMachine();
      res.pose = 'UNKNOWN';
      res.pinchDistance = null;
      applyAnim(input.timeSec);
      return res;
    }
    this.lastReject = null;

    // 轴优先：抓轴拖动中 / 捏合点压在轴上并处于捏合（抓轴意图）→ 手势作废并复位。
    if (input.axisDragActive || (input.axisHover && input.pinching)) {
      if (this.pose !== 'UNKNOWN' || this.motionStartSec !== null) {
        res.justReset = true;
        res.resetReason = 'axis-drag';
      }
      this.resetPoseMachine();
      res.pose = 'UNKNOWN';
      res.pinchDistance = null;
      applyAnim(input.timeSec);
      return res;
    }

    // 归一化捏合距离（与 GestureDetector 同口径：dist(4,8) ÷ 掌宽，均画幅修正）。
    // V2.7：状态机与测时全部使用**原始值**——不做低通滤波（EMA 滞后会把 30–130ms 的自然
    // 快速穿越拉长到 200–900ms，导致「所有动作都被识别」）。噪声由滞后带 + 终点驻留抵抗。
    const rawD = dist2(lm[4], lm[8], aspect) / Math.max(palmW, 1e-4);
    this.lastRaw = rawD;
    this.lastD = rawD;
    const d = rawD;
    const t = input.timeSec;
    res.pinchDistance = d;

    // ---- 滞后双态 + 相位计时 + 终点驻留确认状态机 ----
    if (this.pose === 'UNKNOWN') {
      this.motionStartSec = null;
      this.arrivalStartSec = null;
      this.pendingPhaseSec = null;
      if (d <= this.cfg.pinchedEnter) {
        this.pose = 'PINCHED'; // 基线（不触发）
      } else if (d >= this.cfg.spreadEnter) {
        this.pose = 'SPREAD'; // 基线（不触发）
      }
    } else if (this.pose === 'PINCHED') {
      if (this.motionStartSec === null) {
        // 离开捏合带 → 张开相位开始计时
        if (d > this.cfg.pinchedExit) this.motionStartSec = t;
      } else if (this.arrivalStartSec === null) {
        if (d >= this.cfg.spreadEnter) {
          const dur = Math.max(0, t - this.motionStartSec);
          if (dur < this.cfg.slowPhaseSec) {
            // 快速相位 = 准备动作：立即切到 SPREAD，不触发
            this.motionStartSec = null;
            this.pose = 'SPREAD';
            this.completePhase('ZOOM_IN', dur, t, res);
          } else {
            // 慢速候选：进入终点驻留确认（手在张开位稳住才触发）
            this.arrivalStartSec = t;
            this.pendingPhaseSec = dur;
          }
        } else if (d <= this.cfg.pinchedEnter) {
          // 中途回落：本次张开作废
          this.motionStartSec = null;
        }
      } else {
        // 慢速候选已到达张开位，等待驻留确认
        if (d < this.cfg.spreadEnter - ARRIVAL_DWELL_SLACK) {
          this.arrivalStartSec = null;
          this.pendingPhaseSec = null;
          if (d <= this.cfg.pinchedEnter) this.motionStartSec = null; // 退回捏合端 → 整段作废
        } else if (t - this.arrivalStartSec >= this.cfg.arrivalDwellSec) {
          const dur = this.pendingPhaseSec ?? 0;
          this.arrivalStartSec = null;
          this.pendingPhaseSec = null;
          this.motionStartSec = null;
          this.pose = 'SPREAD';
          this.completePhase('ZOOM_IN', dur, t, res);
        }
      }
    } else {
      // SPREAD
      if (this.motionStartSec === null) {
        // 离开张开带 → 收拢相位开始计时
        if (d < this.cfg.spreadExit) this.motionStartSec = t;
      } else if (this.arrivalStartSec === null) {
        if (d <= this.cfg.pinchedEnter) {
          const dur = Math.max(0, t - this.motionStartSec);
          if (input.axisHover) {
            // 捏合点压在轴上 → 这是抓轴意图（轴优先），不缩小并复位。
            this.lastPhaseMs = Math.round(dur * 1000);
            this.lastPhaseSlow = null;
            this.motionStartSec = null;
            this.pose = 'UNKNOWN';
            this.lastReject = 'axis-zone';
          } else if (dur < this.cfg.slowPhaseSec) {
            // 快速相位 = 准备动作：立即切到 PINCHED，不触发
            this.motionStartSec = null;
            this.pose = 'PINCHED';
            this.completePhase('ZOOM_OUT', dur, t, res);
          } else {
            // 慢速候选：进入终点驻留确认
            this.arrivalStartSec = t;
            this.pendingPhaseSec = dur;
          }
        } else if (d >= this.cfg.spreadEnter) {
          // 中途回升：本次收拢作废
          this.motionStartSec = null;
        }
      } else {
        // 慢速候选已到达捏合位，等待驻留确认
        if (d > this.cfg.pinchedEnter + ARRIVAL_DWELL_SLACK) {
          this.arrivalStartSec = null;
          this.pendingPhaseSec = null;
          if (d >= this.cfg.spreadEnter) this.motionStartSec = null; // 退回张开端 → 整段作废
        } else if (t - this.arrivalStartSec >= this.cfg.arrivalDwellSec) {
          const dur = this.pendingPhaseSec ?? 0;
          this.arrivalStartSec = null;
          this.pendingPhaseSec = null;
          this.motionStartSec = null;
          this.pose = 'PINCHED';
          this.completePhase('ZOOM_OUT', dur, t, res);
        }
      }
    }

    res.pose = this.pose;
    res.motionMs = this.motionStartSec !== null ? Math.max(0, (t - this.motionStartSec) * 1000) : 0;
    res.dwellMs = this.arrivalStartSec !== null ? Math.max(0, (t - this.arrivalStartSec) * 1000) : 0;
    this.lastMotionMs = res.motionMs;
    this.lastDwellMs = res.dwellMs;

    applyAnim(input.timeSec);
    return res;
  }

  /** 相位完成：慢速（≥ slowPhaseSec，且已在终点驻留确认）→ 生成转换事件并派发。 */
  private completePhase(dir: ZoomEvent, durSec: number, timeSec: number, res: HandZoomUpdateResult): void {
    const durMs = Math.round(durSec * 1000);
    this.lastPhaseMs = durMs;
    this.lastPhaseSlow = durSec >= this.cfg.slowPhaseSec;
    if (!this.lastPhaseSlow) {
      // 快速相位 = 准备动作（不触发）
      return;
    }
    if (timeSec < this.cooldownUntilSec) return;
    const transition: GestureTransition = {
      from: dir === 'ZOOM_IN' ? 'PINCHED' : 'SPREAD',
      to: dir === 'ZOOM_IN' ? 'SPREAD' : 'PINCHED',
      sequenceId: ++this.transitionSeq,
      timestamp: timeSec,
      phaseDurationSec: durSec
    };
    if (this.acceptTransition(transition)) {
      this.cooldownUntilSec = timeSec + this.cfg.cooldownSec;
      res.event = dir;
      res.sequenceId = transition.sequenceId;
      this.lastEvent = dir;
      res.gestureEventCount = this.gestureEventCount;
      res.zoomCommandCount = this.zoomCommandCount;
      res.lastProcessedSequenceId = this.lastProcessedSequenceId;
    }
  }

  /**
   * 防重复执行闸门（V2.5.1，沿用）：
   *  - sequenceId ≤ lastProcessedSequenceId 的重复/过期回调忽略；
   *  - 动画激活期不启动新动画（命令丢弃，不排队不重放；需新完整慢速相位）。
   * 返回 true 表示本次转换真实启动了一条缩放命令。
   */
  acceptTransition(ev: GestureTransition): boolean {
    if (!(ev.sequenceId > this.lastProcessedSequenceId)) return false;
    this.lastProcessedSequenceId = ev.sequenceId;
    this.gestureEventCount++;
    if (this.animStartSec >= 0) return false;
    if (ev.from === 'PINCHED' && ev.to === 'SPREAD') {
      this.zoomCommandCount++;
      this.startAnimation('ZOOM_IN', ev.timestamp);
      return true;
    }
    if (ev.from === 'SPREAD' && ev.to === 'PINCHED') {
      this.zoomCommandCount++;
      this.startAnimation('ZOOM_OUT', ev.timestamp);
      return true;
    }
    return false;
  }

  /** 事件 → 启动一次有限缩放动画（动画激活期由 acceptTransition 闸门拦截）。 */
  private startAnimation(event: ZoomEvent, timeSec: number): void {
    const stepFactor = event === 'ZOOM_IN' ? 1 - this.cfg.step : 1 / Math.max(1e-6, 1 - this.cfg.step);
    // 相对「事件时刻的相机距离」从乘子 1 → stepFactor。必须重置 lastAppliedFactor
    // （残留上一动画终值会把组合乘子放大成 stepFactor / 上一终值，破坏 IN/OUT 互逆性）。
    this.animFrom = 1;
    this.animTo = stepFactor;
    this.lastAppliedFactor = 1;
    this.animStartSec = timeSec;
  }
}
