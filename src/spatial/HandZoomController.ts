import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

/**
 * V2.10 双手距离缩放（Two-Hand Open-Palm Distance Zoom，连续控制）。
 *
 * 交互（触屏双指缩放的双手版）：
 *   · 摄像头同时检测到两只手，且**两只手都处于张开状态**（Open Palm，不捏合）；
 *   · 连续 confirmSec(0.08s) 双手张开 → 进入缩放模式，记录
 *       initialSeparation（双手掌心距离，掌宽单位）与 entryZoomPercent（当前相机缩放百分比）；
 *   · 缩放模式期间**连续**控制（不是一次性手势）：
 *       targetPercent = entryZoomPercent × (currentSeparation ÷ initialSeparation)^sensitivity
 *       双手向外拉开（距离增加）→ 放大；向内压（距离减少）→ 缩小；
 *   · 任一只手握拳 / 捏合 / 离开画面 / 跟踪丢失 → 退出缩放模式（有 lostExitSec 容差防闪烁）；
 *     下次重新张开双手时重新校准基线（不产生跳变）。
 *
 * 稳定性机制（规格要求）：
 *   · Activation Threshold：双手张开需持续 ≥ confirmSec 才激活；
 *   · Gesture Exit：双手不都张开持续 ≥ lostExitSec 才退出；
 *   · Smoothing：掌心距离做时间归一化低通（60fps 基准 α=smoothingAlpha 0.35）；
 *   · Dead Zone：距离变化 < deadZoneRatio(2%) 不响应（手部自然抖动）；
 *   · Scale Clamp：缩放百分比夹紧在相机距离安全范围
 *       [100×minFactor? — 相机距离 ∈ [base×minFactor, base×maxFactor]
 *        → zoomPercent ∈ [100/maxFactor, 100/minFactor]]，与 overlay 夹紧一致；
 *   · Baseline Reset：每次重新进入缩放模式重新记录基线。
 *
 * 掌心（Palm Center）= landmark [0, 5, 9, 13, 17] 均值（手腕 + 四掌指关节，规格口径）。
 * 张开手掌判定 = 5 组「指尖/指节到掌心距离比」（[8,6],[12,10],[16,14],[20,18],[4,3]）
 * 中 ≥ openFingerRatio(1.12) 的数量 ≥ openMinExtended(4)——对手掌旋转鲁棒（不用指尖 Y 坐标）。
 * 真实桌面会话 Session 001 验证：该方法识别出的双手张开区间与已知自然双手张开时段吻合；
 * 拇指对 [4,3] 单独区分度弱（张开/捏合中位 1.09 vs 1.08），由「≥4/5」规则与
 * GestureDetector 捏合标志兜底。
 *
 * 与绘画 / 抓轴的冲突处理：
 *   · 缩放模式要求双手都张开 → 右手捏合绘画、左手捏合抓轴时天然不参与；
 *   · 缩放激活期间由 V2Controller 抑制右手绘画（防止 grace 窗口内误起笔）；
 *   · 抓轴拖动中 → 状态机立即复位（轴优先）。
 *
 * 缩放只改变相机（经由 overlay.zoomByFactor 的逐帧乘子，overlay 内部夹紧距离），
 * 不修改任何已画笔迹 / 坐标系 / STL 几何——相机 dolly 只改观察视角（V2.5.1 已验证的架构）。
 *
 * 防重复执行字段（gestureEventCount 等）在连续模型下恒为 0（无离散事件），
 * 保留字段以维持会话 schema（v1/v2）与回放比对兼容。
 */
export interface HandZoomConfig {
  /** 张开手掌判定：指尖/指节到掌心距离比的最小值。规格默认 1.12。 */
  openFingerRatio: number;
  /** 张开手掌判定：5 组手指中至少几组伸直。规格默认 4。 */
  openMinExtended: number;
  /** 手部置信度低于该值不参与手势。 */
  minConfidence: number;
  /** 缩放灵敏度：targetPercent = entry × ratio^sensitivity。V2.10.1 实机调参默认 0.6
   *  （1.0 时「双手收拢」这类日常动作会一次吞掉 >50% 缩放，实机反馈太灵敏）。 */
  sensitivity: number;
  /** 掌心距离低通的时间归一化系数（60fps 基准 alpha）。规格建议 0.15–0.25，默认 0.30。 */
  smoothingAlpha: number;
  /** 死区：双手距离变化比例低于该值不响应。规格默认 0.02（2%）。 */
  deadZoneRatio: number;
  /** 激活确认：双手张开需持续该时长才进入缩放模式（秒）。对应「连续 3 帧」。默认 0.08。 */
  confirmSec: number;
  /** 退出容差：双手不都张开持续该时长才退出（秒）。对应「连续丢失 2–3 帧」。默认 0.18。 */
  lostExitSec: number;
  /** 激活时的最小双手间距（掌宽倍数）——防止双手重叠时基线退化。默认 0.6。 */
  minSeparationPw: number;
  /** V2.10.1：缩放模式中双手的最近合法间距（掌宽倍数）——收拢/重叠不是合法缩放姿态，
   *  低于该值视为无效帧（走退出容差）。默认 0.5。 */
  minActiveSeparationPw: number;
  /** V2.10.1：单次手势（一次激活到退出）允许的最大缩放幅度（0.30 = entry ±30%）。
   *  到顶后暂停响应；手停 ≥ rearmSec 自动重整基线可继续。实机反馈「太灵敏」的主防护。默认 0.30。 */
  perGestureMaxDelta: number;
  /** V2.10.1：幅度到顶后的重整基线所需静止时长（秒）。默认 0.35。 */
  rearmSec: number;
  /** 相机距离下限 = 基准距离 × minFactor（由 overlay 应用层夹紧）。 */
  minFactor: number;
  /** 相机距离上限 = 基准距离 × maxFactor。 */
  maxFactor: number;
}

export const DEFAULT_HAND_ZOOM_CONFIG: HandZoomConfig = {
  openFingerRatio: 1.12,
  openMinExtended: 4,
  minConfidence: 0.5,
  sensitivity: 0.6,
  smoothingAlpha: 0.30,
  deadZoneRatio: 0.02,
  confirmSec: 0.08,
  lostExitSec: 0.18,
  minSeparationPw: 0.6,
  minActiveSeparationPw: 0.5,
  perGestureMaxDelta: 0.30,
  rearmSec: 0.35,
  minFactor: 0.35,
  maxFactor: 2.2
};

/** 相机距离夹紧因子（CameraOverlayWorkspace 与本模块共用，避免两处发散）。 */
export const CAMERA_MIN_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.minFactor;
export const CAMERA_MAX_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.maxFactor;

/** 最小可信投影掌宽（归一化坐标，画幅修正后）——质量门控。 */
export const MIN_PALM_SCALE = 0.015;
/** 单帧掌心跳变上限（归一化坐标）：超过视为身份切换/误检。 */
export const MAX_PALM_JUMP = 0.35;

/** 离散缩放事件类型：连续模型恒不产生，保留供会话 schema（v1/v2）兼容。 */
export type ZoomEvent = 'ZOOM_IN' | 'ZOOM_OUT';

/**
 * 手势状态：
 *   INACTIVE  双手未同时张开 / 输入无效 / 确认中（不缩放）
 *   ACTIVE    双手张开、基线已校准 → 距离比连续控制缩放
 */
export type GestureState = 'INACTIVE' | 'ACTIVE';
/** 兼容旧导入名（会话 schema 字段 currentPose 使用该联合类型）。 */
export type PinchPose = GestureState;
/** 诊断 / 会话记录用相位。 */
export type ZoomPhase = 'IDLE' | 'ZOOMING';

export interface HandZoomHandInput {
  detected: boolean;
  /** 手部状态机宽限时长（>0 表示 held 陈旧帧 → 不用于手势）。 */
  heldMs: number;
  landmarks: NormalizedLandmark[] | null;
  handednessConfidence: number;
}

export interface HandZoomUpdateInput {
  /** 左手输入（null = 无手）。 */
  left: HandZoomHandInput | null;
  /** 右手输入（null = 无手）。 */
  right: HandZoomHandInput | null;
  /** 左手当前捏合状态（GestureDetector）：捏合手不算张开手。 */
  leftPinching?: boolean;
  /** 右手当前捏合状态（GestureDetector）：捏合手不算张开手。 */
  rightPinching?: boolean;
  /** 左手抓轴拖动中（轴优先：状态机立即复位）。 */
  axisDragActive: boolean;
  /** 帧间隔（秒）。 */
  dtSec: number;
  /** 当前时间戳（秒）。 */
  timeSec: number;
  /** 推理视频的真实宽高比（videoWidth / videoHeight），把 x 轴还原成各向同性几何。 */
  videoAspect?: number;
  /** 当前相机缩放百分比（overlay.cameraZoomPercent，100 = 基准）。激活时作为 initialScale。 */
  cameraZoomPercent: number;
}

export interface HandZoomUpdateResult {
  /** 恒为 null（连续模型无离散事件；保留供会话 schema 兼容）。 */
  event: ZoomEvent | null;
  /** 恒为 0（连续模型无离散事件）。 */
  sequenceId: number;
  /** 手势状态（INACTIVE / ACTIVE）。 */
  pose: PinchPose;
  /** 相位（IDLE / ZOOMING）。 */
  phase: ZoomPhase;
  /** 左手归一化捏合距离（仅诊断，不参与本手势判定；无有效手 null）。 */
  pinchDistance: number | null;
  /** 双手掌心距离（掌宽倍数）；双手张开且几何可信的帧有值，其余 null。 */
  separation: number | null;
  /** 本帧双手是否都张开且几何可信（含确认期）。 */
  bothOpen: boolean;
  /** 缩放模式已持续时长（ms）；INACTIVE 为 0。 */
  motionMs: number;
  /** 恒为 0（无锁定概念；保留供会话 schema 兼容）。 */
  dwellMs: number;
  /** 本帧相机距离乘子 = 目标缩放百分比 ÷ 当前实际百分比（overlay.zoomByFactor 直接可用）。 */
  zoomFactor: number;
  /** 目标相机缩放百分比（夹紧后；激活帧 = entryPercent）。 */
  zoomPercent: number;
  /** 恒为 false（连续模型无离散动画；徽标用 pose==='ACTIVE'）。 */
  animating: boolean;
  /** 本帧是否复位了状态机（手丢失 / 不都张开超时 / 轴拖动 / 几何不可信）。 */
  justReset: boolean;
  resetReason?: 'hand-lost' | 'unstable' | 'axis-drag' | 'not-open' | 'too-close';
  /** 恒为 0（连续模型无离散事件；保留供会话 schema 兼容）。 */
  gestureEventCount: number;
  /** 恒为 0（连续模型无离散命令；保留供会话 schema 兼容）。 */
  zoomCommandCount: number;
  lastProcessedSequenceId: number;
}

/** 纵横比修正后的 2D 距离。 */
function dist2(a: { x: number; y: number }, b: { x: number; y: number }, aspectRatio: number): number {
  return Math.hypot((a.x - b.x) * aspectRatio, a.y - b.y);
}

/** 单手几何评估结果（张开手掌判定 + 位置/尺度度量）。 */
export interface HandGeometryEval {
  /** 画幅修正后的掌宽（5↔17）。 */
  palmWidth: number;
  /** 掌心（landmark [0,5,9,13,17] 均值）归一化坐标（未做画幅修正的原始归一化值）。 */
  palmCenterX: number;
  palmCenterY: number;
  /** 画幅修正后的掌心坐标。 */
  palmCenterAx: number;
  palmCenterAy: number;
  /** 归一化拇指-食指间距 d = dist(4,8) ÷ 掌宽（仅诊断）。 */
  pinchDistance: number;
  /** 5 组手指（[8,6],[12,10],[16,14],[20,18],[4,3]）的伸直比（tip÷pip 到掌心距离）。 */
  fingerRatios: number[];
  /** 伸直指数（≥ openFingerRatio 的组数）。 */
  extendedCount: number;
  /** 是否张开手掌（extendedCount ≥ openMinExtended；不含 GestureDetector 捏合标志）。 */
  open: boolean;
}

/**
 * 评估单手几何：掌心（规格口径 [0,5,9,13,17] 均值）、掌宽、张开判定（5 组伸直比）。
 * 纯函数，供控制器与诊断 / 测试共用。
 */
export function evaluateHandGeometry(
  lm: NormalizedLandmark[] | null | undefined,
  aspectRatio: number,
  openFingerRatio: number = DEFAULT_HAND_ZOOM_CONFIG.openFingerRatio,
  openMinExtended: number = DEFAULT_HAND_ZOOM_CONFIG.openMinExtended
): HandGeometryEval | null {
  if (!lm || lm.length < 21) return null;
  for (const p of lm) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
  }
  const pcIdx = [0, 5, 9, 13, 17];
  let cx = 0;
  let cy = 0;
  for (const i of pcIdx) {
    cx += lm[i].x;
    cy += lm[i].y;
  }
  cx /= pcIdx.length;
  cy /= pcIdx.length;
  const pc = { x: cx, y: cy }; // 原始归一化掌心（dist2 内部再做画幅修正）
  const pcA = { x: cx * aspectRatio, y: cy };
  const palmWidth = dist2(lm[5], lm[17], aspectRatio);
  const pairs: Array<[number, number]> = [[8, 6], [12, 10], [16, 14], [20, 18], [4, 3]];
  const fingerRatios = pairs.map(([tip, pip]) => {
    const pipDist = Math.max(dist2(lm[pip], pc, aspectRatio), 1e-6);
    return dist2(lm[tip], pc, aspectRatio) / pipDist;
  });
  const extendedCount = fingerRatios.reduce((n, r) => (r >= openFingerRatio ? n + 1 : n), 0);
  const pinchDistance = dist2(lm[4], lm[8], aspectRatio) / Math.max(palmWidth, 1e-4);
  return {
    palmWidth,
    palmCenterX: cx,
    palmCenterY: cy,
    palmCenterAx: pcA.x,
    palmCenterAy: pcA.y,
    pinchDistance,
    fingerRatios,
    extendedCount,
    open: extendedCount >= openMinExtended
  };
}

export class HandZoomController {
  private cfg: HandZoomConfig;
  private state: GestureState = 'INACTIVE';
  /** 双手张开连续确认时长（秒）。 */
  private confirmSec = 0;
  /** 双手不都张开连续时长（秒）——ACTIVE 期间累计到 lostExitSec 才退出。 */
  private lostSec = 0;
  /** 激活基线：双手掌心距离（掌宽单位，原始值）。 */
  private initialSep = 0;
  /** 激活时的相机缩放百分比（initialScale）。 */
  private entryPercent = 100;
  /** 平滑后的当前双手掌心距离（掌宽单位）；null = 未初始化。 */
  private smoothSep: number | null = null;
  /** ACTIVE 起始时间（秒）；用于 motionMs。 */
  private activeStartSec = 0;
  /** V2.10.1：原始间距的静止锚点（掌宽单位）与连续静止时长（秒）。 */
  private anchorRaw = 0;
  private stillSec = 0;
  // 质量门控状态
  private lastPalmCenterL: { x: number; y: number } | null = null;
  private lastPalmCenterR: { x: number; y: number } | null = null;
  // 诊断
  private lastPalmScale = 0;
  private lastReject: string | null = null;
  private lastPinchDistance: number | null = null;
  private lastSeparation: number | null = null;
  private lastZoomFactor = 1;
  private lastZoomPercent = 100;
  private lastMotionMs = 0;
  private lastBothOpen = false;
  private activations = 0;

  constructor(config: Partial<HandZoomConfig> = {}) {
    this.cfg = { ...DEFAULT_HAND_ZOOM_CONFIG, ...config };
  }

  /** 当前手势状态。 */
  get stateValue(): GestureState {
    return this.state;
  }

  /** 当前双手间距（掌宽倍数，最近一次有效帧）。 */
  get separation(): number | null {
    return this.lastSeparation;
  }

  /** 本会话（自构造 / reset 起）缩放模式激活次数（诊断）。 */
  get activationCount(): number {
    return this.activations;
  }

  /** V2.8：当前生效配置的只读副本（会话记录 / 回放复现同一配置）。 */
  getConfig(): HandZoomConfig {
    return { ...this.cfg };
  }

  configure(patch: Partial<HandZoomConfig>): void {
    this.cfg = { ...this.cfg, ...patch };
  }

  /** 完整复位：退出缩放模式并清空基线 / 门控状态（关闭功能 / 模式切换）。 */
  reset(): void {
    this.state = 'INACTIVE';
    this.confirmSec = 0;
    this.lostSec = 0;
    this.initialSep = 0;
    this.entryPercent = 100;
    this.smoothSep = null;
    this.activeStartSec = 0;
    this.lastPalmCenterL = null;
    this.lastPalmCenterR = null;
    this.lastReject = null;
    this.lastSeparation = null;
    this.lastPinchDistance = null;
    this.lastZoomFactor = 1;
    this.lastZoomPercent = 100;
    this.lastMotionMs = 0;
    this.lastBothOpen = false;
  }

  /** V2.10 诊断快照（?debugHands=1 面板用）：不改变任何行为。 */
  debugSnapshot(): {
    pose: PinchPose;
    phase: ZoomPhase;
    openBoth: boolean;
    bothOpen: boolean;
    separation: number | null;
    initialSeparation: number;
    entryZoomPercent: number;
    zoomPercent: number;
    activeMs: number;
    motionMs: number;
    confirmMs: number;
    confirmNeedMs: number;
    lostMs: number;
    rawPinchDistance: number;
    pinchDistance: number | null;
    lastPhaseMs: number | null;
    event: ZoomEvent | null;
    zoomFactor: number;
    animating: boolean;
    palmScale: number;
    rejected: string | null;
    openFingerRatio: number;
    openMinExtended: number;
    sensitivity: number;
    smoothingAlpha: number;
    deadZoneRatio: number;
    gestureEventCount: number;
    zoomCommandCount: number;
    lastProcessedSequenceId: number;
    transitionSeq: number;
    perGestureMaxDelta: number;
    rearmSec: number;
    minActiveSeparationPw: number;
    stillMs: number;
  } {
    return {
      pose: this.state,
      phase: this.state === 'ACTIVE' ? 'ZOOMING' : 'IDLE',
      openBoth: this.lastBothOpen,
      bothOpen: this.lastBothOpen,
      separation: this.lastSeparation,
      initialSeparation: this.initialSep,
      entryZoomPercent: this.entryPercent,
      zoomPercent: this.lastZoomPercent,
      activeMs: this.lastMotionMs,
      motionMs: this.lastMotionMs,
      confirmMs: Math.round(this.confirmSec * 1000),
      confirmNeedMs: Math.round(this.cfg.confirmSec * 1000),
      lostMs: Math.round(this.lostSec * 1000),
      rawPinchDistance: this.lastPinchDistance ?? 0,
      pinchDistance: this.lastPinchDistance,
      lastPhaseMs: null,
      event: null,
      zoomFactor: this.lastZoomFactor,
      animating: false,
      palmScale: this.lastPalmScale,
      rejected: this.lastReject,
      openFingerRatio: this.cfg.openFingerRatio,
      openMinExtended: this.cfg.openMinExtended,
      sensitivity: this.cfg.sensitivity,
      smoothingAlpha: this.cfg.smoothingAlpha,
      deadZoneRatio: this.cfg.deadZoneRatio,
      gestureEventCount: 0,
      zoomCommandCount: 0,
      lastProcessedSequenceId: 0,
      transitionSeq: this.activations,
      perGestureMaxDelta: this.cfg.perGestureMaxDelta,
      rearmSec: this.cfg.rearmSec,
      minActiveSeparationPw: this.cfg.minActiveSeparationPw,
      stillMs: Math.round(this.stillSec * 1000)
    };
  }

  update(input: HandZoomUpdateInput): HandZoomUpdateResult {
    const res: HandZoomUpdateResult = {
      event: null,
      sequenceId: 0,
      pose: this.state,
      phase: this.state === 'ACTIVE' ? 'ZOOMING' : 'IDLE',
      pinchDistance: null,
      separation: null,
      bothOpen: false,
      motionMs: 0,
      dwellMs: 0,
      zoomFactor: 1,
      zoomPercent: this.lastZoomPercent,
      animating: false,
      justReset: false,
      gestureEventCount: 0,
      zoomCommandCount: 0,
      lastProcessedSequenceId: 0
    };

    /**
     * 无效帧处理：INACTIVE → 清零确认计时；ACTIVE → 累计退出容差（lostSec），
     * 满 lostExitSec 才退出并清空基线（容差期内保持 ACTIVE、不产生缩放输入）。
     * 立即退出的唯一例外是抓轴拖动（轴优先，见 axisDragActive 分支）。
     */
    const invalidate = (reason: 'hand-lost' | 'unstable' | 'not-open' | 'too-close'): HandZoomUpdateResult => {
      this.confirmSec = 0;
      this.lastBothOpen = false;
      if (this.state === 'ACTIVE') {
        this.lostSec += dt;
        if (this.lostSec >= this.cfg.lostExitSec) {
          res.justReset = true;
          res.resetReason = reason;
          this.state = 'INACTIVE';
          this.lostSec = 0;
          this.initialSep = 0;
          this.entryPercent = 100;
          this.smoothSep = null;
          this.activeStartSec = 0;
          this.anchorRaw = 0;
          this.stillSec = 0;
          this.lastPalmCenterL = null;
          this.lastPalmCenterR = null;
          this.lastMotionMs = 0;
          this.lastZoomFactor = 1;
          res.pose = 'INACTIVE';
          res.phase = 'IDLE';
          return res;
        }
        // 容差期内：保持 ACTIVE，不产生新的缩放输入。
        res.pose = 'ACTIVE';
        res.phase = 'ZOOMING';
        res.motionMs = this.lastMotionMs;
        res.zoomPercent = this.lastZoomPercent;
        return res;
      }
      res.pose = 'INACTIVE';
      res.phase = 'IDLE';
      return res;
    };

    const t = input.timeSec;
    const dt = Math.max(1 / 240, Math.min(0.1, Number.isFinite(input.dtSec) && input.dtSec > 0 ? input.dtSec : 1 / 60));

    // 轴优先：抓轴拖动中 → 立即复位（不走退出容差）。
    if (input.axisDragActive) {
      this.confirmSec = 0;
      if (this.state !== 'INACTIVE') {
        res.justReset = true;
        res.resetReason = 'axis-drag';
      }
      this.state = 'INACTIVE';
      this.lostSec = 0;
      this.initialSep = 0;
      this.entryPercent = 100;
      this.smoothSep = null;
      this.activeStartSec = 0;
      this.anchorRaw = 0;
      this.stillSec = 0;
      this.lastPalmCenterL = null;
      this.lastPalmCenterR = null;
      this.lastBothOpen = false;
      this.lastMotionMs = 0;
      this.lastZoomFactor = 1;
      res.pose = 'INACTIVE';
      res.phase = 'IDLE';
      return res;
    }

    // 手必须「新鲜」：双手都检测到、非宽限陈旧帧、landmark 完整、置信度足够。
    const isFresh = (h: HandZoomHandInput | null): boolean =>
      Boolean(
        h &&
        h.detected &&
        h.heldMs <= 1 &&
        h.landmarks &&
        h.landmarks.length >= 21 &&
        Number.isFinite(h.handednessConfidence) &&
        h.handednessConfidence >= this.cfg.minConfidence
      );
    const left = input.left;
    const right = input.right;
    if (!isFresh(left) || !isFresh(right)) {
      const stale =
        (left && left.detected && left.heldMs > 1) || (right && right.detected && right.heldMs > 1);
      return invalidate(stale ? 'unstable' : 'hand-lost');
    }

    // 质量门控 ①：非有限坐标 → 本帧几何不可信。
    for (const lm of [left!.landmarks!, right!.landmarks!]) {
      for (const p of lm) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
          this.lastReject = 'non-finite';
          return invalidate('unstable');
        }
      }
    }
    const aspect = Number.isFinite(input.videoAspect) && input.videoAspect! > 0 ? input.videoAspect! : 4 / 3;
    const geoL = evaluateHandGeometry(left!.landmarks, aspect, this.cfg.openFingerRatio, this.cfg.openMinExtended)!;
    const geoR = evaluateHandGeometry(right!.landmarks, aspect, this.cfg.openFingerRatio, this.cfg.openMinExtended)!;
    this.lastPalmScale = (geoL.palmWidth + geoR.palmWidth) / 2;
    // 左手捏合距离仅作诊断（与 GestureDetector 同口径）。
    this.lastPinchDistance = geoL.pinchDistance;

    // 质量门控 ②：投影掌宽过小（手太小/太远/误检）。
    if (geoL.palmWidth < MIN_PALM_SCALE || geoR.palmWidth < MIN_PALM_SCALE) {
      this.lastReject = `invalid-geometry(palm=${Math.min(geoL.palmWidth, geoR.palmWidth).toFixed(4)})`;
      return invalidate('unstable');
    }
    // 质量门控 ③：掌心单帧跳变超限（身份切换 / 误检特征）。
    const cL = { x: geoL.palmCenterX, y: geoL.palmCenterY };
    const cR = { x: geoR.palmCenterX, y: geoR.palmCenterY };
    const jumped =
      (this.lastPalmCenterL && Math.hypot(cL.x - this.lastPalmCenterL.x, cL.y - this.lastPalmCenterL.y) > MAX_PALM_JUMP) ||
      (this.lastPalmCenterR && Math.hypot(cR.x - this.lastPalmCenterR.x, cR.y - this.lastPalmCenterR.y) > MAX_PALM_JUMP);
    this.lastPalmCenterL = cL;
    this.lastPalmCenterR = cR;
    if (jumped) {
      this.lastReject = 'palm-jump';
      return invalidate('unstable');
    }
    this.lastReject = null;

    // 双手都张开（5 组伸直比 ≥4 组）且都未捏合。
    const openBoth =
      geoL.open && geoR.open && !input.leftPinching && !input.rightPinching;
    this.lastBothOpen = openBoth;
    if (!openBoth) {
      return invalidate('not-open');
    }

    // —— 双手都张开的有效帧 ——
    this.lostSec = 0;
    const meanPalm = Math.max(this.lastPalmScale, 1e-4);
    const sepPw = dist2(
      { x: geoL.palmCenterAx, y: geoL.palmCenterAy },
      { x: geoR.palmCenterAx, y: geoR.palmCenterAy },
      1 // 已是画幅修正坐标
    ) / meanPalm;
    res.separation = sepPw;
    this.lastSeparation = sepPw;
    res.pinchDistance = geoL.pinchDistance;

    if (this.state === 'INACTIVE') {
      // 激活确认：连续双手张开 ≥ confirmSec 才进入缩放模式。
      this.confirmSec += dt;
      if (this.confirmSec < this.cfg.confirmSec) {
        res.pose = 'INACTIVE';
        res.phase = 'IDLE';
        return res;
      }
      // 激活：记录 initialDistance 与 initialScale（当前相机缩放百分比）。
      if (!(sepPw >= this.cfg.minSeparationPw)) {
        // 双手几乎重叠：基线退化 → 等待分开一些再激活（保持确认计时）。
        this.lastReject = 'too-close';
        res.pose = 'INACTIVE';
        res.phase = 'IDLE';
        return res;
      }
      this.lastReject = null;
      this.state = 'ACTIVE';
      this.activations++;
      this.initialSep = sepPw;
      this.entryPercent =
        Number.isFinite(input.cameraZoomPercent) && input.cameraZoomPercent > 0 ? input.cameraZoomPercent : 100;
      this.smoothSep = sepPw; // 从原始值起步（首帧 ratio = 1）
      this.activeStartSec = t;
      this.anchorRaw = sepPw;
      this.stillSec = 0;
      this.lastMotionMs = 0;
      this.lastZoomPercent = this.entryPercent;
      this.lastZoomFactor = 1;
      res.pose = 'ACTIVE';
      res.phase = 'ZOOMING';
      res.zoomPercent = this.entryPercent;
      res.zoomFactor = 1; // 激活帧只建立基线（规格：激活帧 return，不缩放）
      return res;
    }

    // —— ACTIVE：连续距离比控制 ——
    // V2.10.1：双手收拢/重叠（< minActiveSeparationPw）不是合法缩放姿态 → 视为无效帧
    // （走退出容差），防止「双手收在一起」把相机一路打到夹紧下限（实机反馈太灵敏的主因）。
    if (sepPw < this.cfg.minActiveSeparationPw) {
      this.lastReject = `too-close(sep=${sepPw.toFixed(2)}pw)`;
      return invalidate('too-close');
    }
    this.activeStartSec = this.activeStartSec || t;
    const alpha = 1 - Math.pow(1 - this.cfg.smoothingAlpha, dt * 60);
    this.smoothSep = (this.smoothSep ?? sepPw) + alpha * (sepPw - (this.smoothSep ?? sepPw));
    let ratio = this.smoothSep / Math.max(this.initialSep, 1e-6);
    // 死区：距离变化 < deadZoneRatio 不响应（手部自然抖动）。
    if (Math.abs(ratio - 1) < this.cfg.deadZoneRatio) ratio = 1;
    const minPercent = 100 / this.cfg.maxFactor;
    const maxPercent = 100 / this.cfg.minFactor;
    const entry = this.entryPercent > 0 ? this.entryPercent : 100;
    // V2.10.1：单次手势幅度上限——目标百分比限制在 entry ± perGestureMaxDelta 内，
    // 防止一次连续动作（如双手大幅收拢）吞掉远超预期的缩放量。
    const lo = Math.max(minPercent, entry * (1 - this.cfg.perGestureMaxDelta));
    const hi = Math.min(maxPercent, entry * (1 + this.cfg.perGestureMaxDelta));
    let target = Math.min(hi, Math.max(lo, entry * Math.pow(ratio, this.cfg.sensitivity)));
    // 静止检测 + 到顶重整基线：手在锚点附近停 ≥ rearmSec → 以当前值重新校准
    // （entry = 当前百分比、initialSep = 当前平滑间距），可继续下一档缩放。
    if (Math.abs(sepPw - this.anchorRaw) > this.cfg.deadZoneRatio * Math.max(this.anchorRaw, 1e-6)) {
      this.anchorRaw = sepPw;
      this.stillSec = 0;
    } else {
      this.stillSec += dt;
    }
    const capped = target <= lo + 1e-9 || target >= hi - 1e-9;
    if (capped && this.stillSec >= this.cfg.rearmSec) {
      this.entryPercent = target;
      this.initialSep = Math.max(this.smoothSep, 1e-6);
      this.anchorRaw = sepPw;
      this.stillSec = 0;
    }
    const curPercent =
      Number.isFinite(input.cameraZoomPercent) && input.cameraZoomPercent > 0 ? input.cameraZoomPercent : entry;
    // 逐帧距离乘子 = 当前实际百分比 ÷ 目标百分比（zoomFactor 语义 = 相机距离乘子，与
    // overlay.zoomByFactor 一致：距离 ×factor；percent = 100/距离因子 → 取倒数）。
    // overlay 若已夹紧距离，该比值自纠正，不会越夹越偏。
    const factor = curPercent / target;
    res.zoomFactor = Math.abs(factor - 1) < 1e-6 ? 1 : factor;
    res.zoomPercent = target;
    this.lastZoomFactor = res.zoomFactor;
    this.lastZoomPercent = target;
    this.lastMotionMs = Math.round((t - this.activeStartSec) * 1000);
    res.motionMs = this.lastMotionMs;
    res.pose = 'ACTIVE';
    res.phase = 'ZOOMING';
    return res;
  }
}
