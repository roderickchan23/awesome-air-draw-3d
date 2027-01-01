import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

/**
 * V2.5 手势式增量缩放（纯逻辑，不依赖 DOM / WebGL，可直接单测）。
 *
 * 交互（替代 V2.4.5 连续缩放——手保持任何姿势不动时，相机绝不移动）：
 *   闭合手掌 →（张开）→ 完全张开 = 触发一次「放大」：距离 × (1 − step)
 *   张开手掌 →（收拢）→ 完全闭合 = 触发一次「缩小」：距离 ÷ (1 − step)
 *   （÷(1−step) 与 ×(1−step) 互逆：一次放大 + 一次缩小精确还原，0.8 → ÷0.8 → 1.0）
 *
 * 姿态分类（滞后双阈值 + 时间确认；阈值经两段真实视频画幅修正后标定：
 *   全开 openness ≈ 0.92-1.0、捏合姿势（用户实际「收拢」手势）≈ 0.60-0.74（max 0.777））：
 *   openness ≥ openThreshold(0.85) → OPEN；≤ closedThreshold(0.78) → CLOSED；其间 → TRANSITION。
 *   注：任务书建议的 closed=0.30 会让真实捏合姿势（0.60-0.74）永远落在 TRANSITION，
 *   缩小手势不可达 → 按实拍数据把 CLOSED 线定在捏合簇上沿之上。
 *
 * 状态机：UNKNOWN →（≥ stablePoseSec 稳定保持）确立 OPEN/CLOSED → 转换到对侧稳定姿态
 *   → 触发恰好一次缩放事件并进入冷却（cooldownSec）。同侧保持不触发；冷却吞掉的
 *   转换仍更新稳定姿态（冷却后可正常进行下一次手势）。
 *
 * 相机动画：事件启动一次有限动画（smoothStep，animationSec），每帧输出距离乘子，
 *   由现有 tick 循环经 overlay.zoomByFactor 应用（不新建 rAF；组合乘积精确等于目标）。
 *   动画中若发生新事件（冷却 < 动画时长时可能）安全重基：以当前动画位置为新起点。
 *
 * 质量门控（V2.5）：非有限坐标 / 投影掌宽过小（MIN_PALM_SCALE）/ 掌心单帧跳变
 *   （MAX_PALM_JUMP）→ 本帧不可信：取消待确认姿态并复位状态机（不产生事件，
 *   重获后需重新确立稳定姿态）。画幅修正：x 轴按真实视频宽高比还原（videoAspect）。
 * 抓轴优先：拖轴期间不解释手势（复位）；捏合在轴附近会真正抓轴 → dragState ≠ IDLE
 *   → 同样复位。捏合本身不再让缩放让位（V2.4.5 连续模式的规则——手势式缩小
 *   以捏合姿势结束，若让位则缩小不可达；真实抓轴由 AxisGrabController 独立完成）。
 */
export interface HandZoomConfig {
  /** OPEN 姿态阈值：滤波后张开度 ≥ 该值判为张开手。 */
  openThreshold: number;
  /** CLOSED 姿态阈值：≤ 该值判为闭合手；(closed, open) 之间为 TRANSITION。 */
  closedThreshold: number;
  /** 姿态时间确认时长（秒）：连续保持 ≥ 该时长才确立为「稳定姿态」。 */
  stablePoseSec: number;
  /** 事件冷却（秒）：冷却内完成的转换不产生事件（防误触连发）。 */
  cooldownSec: number;
  /** 单次缩放动画时长（秒，smoothStep 插值）。 */
  animationSec: number;
  /** 每次手势的缩放步长（0.20 = 放大 20%：×0.8；缩小 ÷0.8 可精确还原）。 */
  step: number;
  /** 张开度低通滤波系数（0..1，越大越跟手；按时间归一化）。 */
  smoothingAlpha: number;
  /** 手部置信度低于该值不参与手势。 */
  minConfidence: number;
  /** 相机距离下限 = 基准距离 × minFactor（由 overlay 应用层夹紧）。 */
  minFactor: number;
  /** 相机距离上限 = 基准距离 × maxFactor。 */
  maxFactor: number;
}

export const DEFAULT_HAND_ZOOM_CONFIG: HandZoomConfig = {
  openThreshold: 0.85,
  closedThreshold: 0.78,
  stablePoseSec: 0.18,
  cooldownSec: 0.35,
  animationSec: 0.25,
  step: 0.20,
  smoothingAlpha: 0.25,
  minConfidence: 0.5,
  minFactor: 0.35,
  maxFactor: 2.2
};

/** 相机距离夹紧因子（CameraOverlayWorkspace 与本模块共用，避免两处发散）。 */
export const CAMERA_MIN_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.minFactor;
export const CAMERA_MAX_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.maxFactor;

export type HandPose = 'OPEN' | 'CLOSED' | 'TRANSITION';
export type StablePose = 'UNKNOWN' | 'OPEN' | 'CLOSED';
export type ZoomEvent = 'ZOOM_IN' | 'ZOOM_OUT';

export interface HandZoomHandInput {
  detected: boolean;
  /** 手部状态机宽限时长（>0 表示当前是 held 陈旧帧 → 不用于手势）。 */
  heldMs: number;
  landmarks: NormalizedLandmark[] | null;
  handednessConfidence: number;
  /** 左手捏合状态。V2.5：捏合不再让缩放让位（见类注释）；仅用于诊断。 */
  pinching: boolean;
}

export interface HandZoomUpdateInput {
  hand: HandZoomHandInput | null;
  /** 左手是否正在抓轴拖动（抓轴优先级更高，手势状态机复位）。 */
  axisDragActive: boolean;
  /** 帧间隔（秒），确认/冷却/动画全部按时间计算保证帧率无关。 */
  dtSec: number;
  /** 当前时间戳（秒）。 */
  timeSec: number;
  /**
   * 推理视频的真实宽高比（videoWidth / videoHeight）。
   * 张开度全部是归一化坐标的比值度量，x 轴按该比例还原成各向同性几何：
   * 标定视频（16:9）与电脑摄像头（默认 4:3）画幅不同时，同一姿势的
   * openness 才一致。缺省 4/3（历史默认）。
   */
  videoAspect?: number;
}

export interface HandZoomUpdateResult {
  /** 本帧触发的缩放事件（每个手势仅在确立稳定姿态的那一帧为非 null）。 */
  event: ZoomEvent | null;
  /** 本帧滤波后的姿态分类。 */
  pose: HandPose;
  /** 已确立的稳定姿态（UNKNOWN = 尚未确立 / 已复位）。 */
  stablePose: StablePose;
  /** 本帧相机距离乘子（动画进行中 ≠ 1；其余恒为 1——手不动则相机不动）。 */
  zoomFactor: number;
  /** 滤波后张开度（0..1）。 */
  openness: number;
  /** 缩放动画是否进行中（指示徽标用）。 */
  animating: boolean;
  /** 本帧是否因不可信输入 / 拖轴 / 手丢失而复位状态机。 */
  justReset: boolean;
  resetReason?: 'hand-lost' | 'unstable' | 'axis-drag';
}

/** 纵横比修正后的 2D 距离。 */
function dist2(a: { x: number; y: number }, b: { x: number; y: number }, aspectRatio: number): number {
  return Math.hypot((a.x - b.x) * aspectRatio, a.y - b.y);
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

/** 四指（index/middle/ring/little）的 tip/wrist ÷ pip/wrist 伸展比的有效区间。 */
const FINGER_CLOSED_RATIO = 0.85;
const FINGER_OPEN_RATIO = 1.35;
/** 拇指张开度有效区间（跨度 ÷ 掌宽）。 */
const THUMB_CLOSED_SPAN = 0.85;
const THUMB_OPEN_SPAN = 1.2;

/**
 * 最小可信投影掌宽（归一化坐标，画幅修正后）——V2.5 质量门控。
 * 低于该值视为「手太小 / 太远 / 误检」：MediaPipe 在此尺度下的关键点噪声
 * 会使比值度量失真。正常操作距离下掌宽 ≈0.08-0.25；0.015 约对应手仅占
 * 画面高度 ~3% 的退化场景，只拦截真正的退化检测，不影响远距离正常使用。
 */
export const MIN_PALM_SCALE = 0.015;
/** 单帧掌心跳变上限（归一化坐标）：超过视为身份切换/误检，本帧不可信。 */
export const MAX_PALM_JUMP = 0.35;

const MISSING_OPENNESS = {
  openness: 0,
  fingers: [0, 0, 0, 0, 0],
  valid: false,
  palmScale: 0
};

export interface OpennessResult {
  /** 归一化张开度（0 = 全收拢，1 = 全张开）。 */
  openness: number;
  /** 五指各自的归一化伸展度（index/middle/ring/little/thumb）。 */
  fingers: number[];
  /** 几何有效性：landmark 完整/有限，且投影掌宽不低于最小可信尺度。 */
  valid: boolean;
  /** 归一化投影掌宽（dist(5,17)，画幅修正后）——手在画面中的尺度代理。 */
  palmScale: number;
}

/**
 * 计算五指张开度。
 * - 四指：tip↔wrist 与 pip↔wrist 的距离比（对手掌前后倾斜近似不变——两段同时缩放）；
 * - 拇指：拇指尖↔小指根的跨度 ÷ 掌宽（食指 MCP 5 ↔ 小指 MCP 17）。
 * 全部为比值度量 → 对手的左右/镜像与整体缩放（手远近距离）不敏感；
 * x 轴按 aspectRatio 还原 → 对摄像头画幅（4:3 / 16:9）也不敏感。
 */
export function computeOpenness(
  lm: NormalizedLandmark[] | null | undefined,
  aspectRatio = 4 / 3
): OpennessResult {
  if (!lm || lm.length < 21) return { ...MISSING_OPENNESS, fingers: [...MISSING_OPENNESS.fingers] };
  // V2.5 质量门控：任何非有限坐标 → 本帧几何不可信（不产生任何手势结论）。
  for (const p of lm) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return { ...MISSING_OPENNESS, fingers: [...MISSING_OPENNESS.fingers] };
  }
  const w = lm[0];
  const palmWidth = Math.max(dist2(lm[5], lm[17], aspectRatio), 1e-6);
  const palmScale = palmWidth;
  if (palmScale < MIN_PALM_SCALE) return { openness: 0, fingers: [0, 0, 0, 0, 0], valid: false, palmScale };
  const pairs: Array<[number, number]> = [[8, 6], [12, 10], [16, 14], [20, 18]];
  const fingers = pairs.map(([tip, pip]) => {
    const pipDist = Math.max(dist2(lm[pip], w, aspectRatio), 1e-6);
    const ratio = dist2(lm[tip], w, aspectRatio) / pipDist;
    return clamp01((ratio - FINGER_CLOSED_RATIO) / (FINGER_OPEN_RATIO - FINGER_CLOSED_RATIO));
  });
  const thumbSpan = dist2(lm[4], lm[17], aspectRatio) / palmWidth;
  // 退化保护（真实数据实测：手出画/侧立极值时 span 可达 5~31）→ 拇指维度记 0（倾向不激活）
  fingers.push(thumbSpan > 3 ? 0 : clamp01((thumbSpan - THUMB_CLOSED_SPAN) / (THUMB_OPEN_SPAN - THUMB_CLOSED_SPAN)));
  const openness = fingers.reduce((s, v) => s + v, 0) / fingers.length;
  return { openness, fingers, valid: true, palmScale };
}

/** smoothStep 缓动（任务书 §7）。 */
function smoothStep(t: number): number {
  return t * t * (3 - 2 * t);
}

export class HandZoomController {
  private cfg: HandZoomConfig;
  private smoothed: number | null = null;
  // 姿态确认
  private pendingPose: HandPose | null = null;
  private pendingHeldMs = 0;
  private _stablePose: StablePose = 'UNKNOWN';
  private cooldownUntilSec = -1;
  // 动画（factor 空间）：组合各帧乘子 = 精确的 from → to
  private animFrom = 1;
  private animTo = 1;
  private animStartSec = -1;
  private lastAppliedFactor = 1;
  // 诊断
  private lastRaw = 0;
  private lastPalmScale = 0;
  private lastReject: string | null = null;
  private lastPalmCenter: { x: number; y: number } | null = null;
  private lastFingers: number[] = [];
  private lastPose: HandPose = 'TRANSITION';
  private lastAnimating = false;
  private lastZoomFactor = 1;
  private lastEvent: ZoomEvent | null = null;

  constructor(config: Partial<HandZoomConfig> = {}) {
    this.cfg = { ...DEFAULT_HAND_ZOOM_CONFIG, ...config };
  }

  get state(): StablePose {
    return this._stablePose;
  }

  get openness(): number {
    return this.smoothed ?? 0;
  }

  configure(patch: Partial<HandZoomConfig>): void {
    this.cfg = { ...this.cfg, ...patch };
  }

  /** 完整复位（关闭功能 / 模式切换）：姿态机 + 动画全部清空（移动即停）。 */
  reset(): void {
    this.smoothed = null;
    this.pendingPose = null;
    this.pendingHeldMs = 0;
    this._stablePose = 'UNKNOWN';
    this.cooldownUntilSec = -1;
    this.animFrom = 1;
    this.animTo = 1;
    this.animStartSec = -1;
    this.lastAppliedFactor = 1;
    this.lastPalmCenter = null;
    this.lastReject = null;
  }

  /** 仅复位姿态状态机（手丢失/不可信/拖轴）：已触发的有限动画继续走完。 */
  private resetPoseMachine(): void {
    this.smoothed = null;
    this.pendingPose = null;
    this.pendingHeldMs = 0;
    this._stablePose = 'UNKNOWN';
    this.lastPalmCenter = null;
    this.lastReject = null;
  }

  /** V2.5 诊断快照（?debugHands=1 面板用）：不改变任何行为。 */
  debugSnapshot(): {
    stablePose: StablePose;
    pendingPose: HandPose | null;
    pendingHeldMs: number;
    pose: HandPose;
    rawOpenness: number;
    filteredOpenness: number;
    event: ZoomEvent | null;
    zoomFactor: number;
    animating: boolean;
    fingers: number[];
    palmScale: number;
    rejected: string | null;
    openThreshold: number;
    closedThreshold: number;
    step: number;
  } {
    return {
      stablePose: this._stablePose,
      pendingPose: this.pendingPose,
      pendingHeldMs: this.pendingHeldMs,
      pose: this.lastPose,
      rawOpenness: this.lastRaw,
      filteredOpenness: this.smoothed ?? 0,
      event: this.lastEvent,
      zoomFactor: this.lastZoomFactor,
      animating: this.lastAnimating,
      fingers: [...this.lastFingers],
      palmScale: this.lastPalmScale,
      rejected: this.lastReject,
      openThreshold: this.cfg.openThreshold,
      closedThreshold: this.cfg.closedThreshold,
      step: this.cfg.step
    };
  }

  update(input: HandZoomUpdateInput): HandZoomUpdateResult {
    const res: HandZoomUpdateResult = {
      event: null,
      pose: this.lastPose,
      stablePose: this._stablePose,
      zoomFactor: 1,
      openness: this.smoothed ?? 0,
      animating: this.animStartSec >= 0,
      justReset: false
    };

    // 动画推进与输入无关（有限动画必须走完；新事件在下方重基）。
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
      // 永远不使用陈旧关键点做手势：取消待确认姿态并复位（不产生事件，动画走完）。
      if (this._stablePose !== 'UNKNOWN' || this.pendingPose !== null) {
        res.justReset = true;
        res.resetReason = hand && hand.detected && hand.heldMs > 1 ? 'unstable' : 'hand-lost';
      }
      this.resetPoseMachine();
      res.stablePose = 'UNKNOWN';
      res.pose = 'TRANSITION';
      this.lastPose = 'TRANSITION';
      applyAnim(input.timeSec);
      return res;
    }

    // 画幅各向同性修正：x 轴按真实视频宽高比还原（标定与运行时统一）。
    const videoAspect =
      Number.isFinite(input.videoAspect) && input.videoAspect! > 0 ? input.videoAspect! : 4 / 3;
    const geo = computeOpenness(hand!.landmarks, videoAspect);
    this.lastRaw = geo.openness;
    this.lastPalmScale = geo.palmScale;
    this.lastFingers = [...geo.fingers];

    // 质量门控 ①：几何无效（非有限坐标 / 投影掌宽 < MIN_PALM_SCALE）。
    if (!geo.valid) {
      this.lastReject = `invalid-geometry(palm=${geo.palmScale.toFixed(4)})`;
      if (this._stablePose !== 'UNKNOWN' || this.pendingPose !== null) {
        res.justReset = true;
        res.resetReason = 'unstable';
      }
      this.resetPoseMachine();
      res.stablePose = 'UNKNOWN';
      res.pose = 'TRANSITION';
      this.lastPose = 'TRANSITION';
      applyAnim(input.timeSec);
      return res;
    }

    // 质量门控 ②：掌心单帧跳变超限（身份切换 / 误检特征）。
    const palmCenter = {
      x: (hand!.landmarks![5].x + hand!.landmarks![17].x) / 2,
      y: (hand!.landmarks![5].y + hand!.landmarks![17].y) / 2
    };
    const prev = this.lastPalmCenter;
    this.lastPalmCenter = palmCenter;
    if (prev && Math.hypot(palmCenter.x - prev.x, palmCenter.y - prev.y) > MAX_PALM_JUMP) {
      this.lastReject = 'palm-jump';
      if (this._stablePose !== 'UNKNOWN' || this.pendingPose !== null) {
        res.justReset = true;
        res.resetReason = 'unstable';
      }
      this.resetPoseMachine();
      res.stablePose = 'UNKNOWN';
      res.pose = 'TRANSITION';
      this.lastPose = 'TRANSITION';
      applyAnim(input.timeSec);
      return res;
    }
    this.lastReject = null;

    // 优先级：抓轴拖动 > 手势。拖轴期间不解释手势（复位姿态机，动画走完）。
    if (input.axisDragActive) {
      if (this._stablePose !== 'UNKNOWN' || this.pendingPose !== null) {
        res.justReset = true;
        res.resetReason = 'axis-drag';
      }
      this.resetPoseMachine();
      res.stablePose = 'UNKNOWN';
      res.pose = 'TRANSITION';
      this.lastPose = 'TRANSITION';
      applyAnim(input.timeSec);
      return res;
    }

    const opennessRaw = geo.openness;
    // 低通滤波按时间归一化（以 60fps 为基准）：帧率不同时轨迹一致。
    const a = 1 - Math.pow(1 - this.cfg.smoothingAlpha, Math.max(0, input.dtSec) * 60);
    this.smoothed = this.smoothed === null ? opennessRaw : a * opennessRaw + (1 - a) * this.smoothed;
    res.openness = this.smoothed;

    // 姿态分类（滞后双阈值）
    const pose: HandPose =
      this.smoothed >= this.cfg.openThreshold ? 'OPEN'
        : this.smoothed <= this.cfg.closedThreshold ? 'CLOSED'
          : 'TRANSITION';
    res.pose = pose;
    this.lastPose = pose;

    // 时间确认：仅 OPEN/CLOSED 参与稳定确认；TRANSITION 重置待确认计时。
    if (pose === 'TRANSITION') {
      if (this.pendingPose !== null) {
        this.pendingPose = null;
        this.pendingHeldMs = 0;
      }
    } else if (pose !== this.pendingPose) {
      this.pendingPose = pose;
      this.pendingHeldMs = Math.max(0, input.dtSec) * 1000;
    } else {
      this.pendingHeldMs += Math.max(0, input.dtSec) * 1000;
    }

    // 稳定姿态确立 + 转换检测（每转换恰好一次事件）
    // pendingPose 在此处只可能为 null / 'OPEN' / 'CLOSED'（TRANSITION 分支已清空）
    if (
      this.pendingPose !== null &&
      this.pendingHeldMs >= this.cfg.stablePoseSec * 1000 &&
      this._stablePose !== this.pendingPose
    ) {
      const previous = this._stablePose;
      this._stablePose = this.pendingPose;
      res.stablePose = this._stablePose;
      if (previous !== 'UNKNOWN' && input.timeSec >= this.cooldownUntilSec) {
        this.cooldownUntilSec = input.timeSec + this.cfg.cooldownSec;
        res.event = previous === 'CLOSED' ? 'ZOOM_IN' : 'ZOOM_OUT';
        this.lastEvent = res.event;
        this.startAnimation(res.event, input.timeSec);
      }
    }

    applyAnim(input.timeSec);
    return res;
  }

  /** 事件 → 启动（或安全重基）一次有限缩放动画。 */
  private startAnimation(event: ZoomEvent, timeSec: number): void {
    const stepFactor = event === 'ZOOM_IN' ? 1 - this.cfg.step : 1 / Math.max(1e-6, 1 - this.cfg.step);
    if (this.animStartSec >= 0) {
      // 动画进行中 → 以当前动画位置为新起点（保持平滑，无跳变）。
      this.animFrom = this.lastAppliedFactor;
    } else {
      // 新动画：相对「事件时刻的相机距离」从乘子 1 → stepFactor。
      // 必须重置 lastAppliedFactor（残留上一动画终值会把组合乘子放大成
      // stepFactor / 上一终值，破坏 IN/OUT 互逆性——见 V2.5 测试 24）。
      this.animFrom = 1;
      this.lastAppliedFactor = 1;
    }
    this.animTo = this.animFrom * stepFactor;
    this.animStartSec = timeSec;
  }
}
