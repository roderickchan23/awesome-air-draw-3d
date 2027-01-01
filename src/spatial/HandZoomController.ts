import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

/**
 * V2.4.5 左手五指张合缩放（纯逻辑，不依赖 DOM / WebGL，可直接单测）。
 *
 * 手势：左手五指（含拇指）连续张合（真实手势区间经两段实拍视频逐帧标定，
 *   画幅各向同性修正后：全开 openness≈0.92-1.0，捏合姿势≈0.60-0.74，深收拢≈0.28）。
 *  - 张开 → 放大（相机距离缩短）；收拢 → 缩小；中性点 0.82 附近为死区。
 *
 * 画幅修正：所有度量是归一化坐标比值，x 轴按真实视频宽高比还原（update 的
 *   videoAspect）→ 手在画面里占多少像素、摄像头是 4:3 还是 16:9 都不影响标定。
 *
 * 激活：张开手掌（openness ≥ enterThreshold）连续 confirmFrames 帧确认；
 * 退出：手丢失 / 不稳定（立即）、开始捏合（抓轴抢占，立即）、抓轴拖动（立即）；
 *       exitOnRelease=true 时 openness < releaseThreshold 也会退出（规范 §3.3 字面语义）。
 *
 * 相机为视口操作：只改相机距离（dolly），不改笔画/文档/网格/导出坐标。
 */
export interface HandZoomConfig {
  /** 进入缩放模式的张开度阈值（0..1）。标定：全开≈0.92-1.0、捏合姿势≈0.60-0.74（max 0.777）。 */
  enterThreshold: number;
  /** strength 的中性点（死区中心）：置于捏合簇（0.60-0.74）与全开簇（0.92-1.0）之间的分隔带。 */
  neutralOpenness: number;
  /** strength 增益：strength = clamp((smoothed − neutral) × gain, −1, 1)。 */
  strengthGain: number;
  /** 待确认期（PENDING）的进度重置线；exitOnRelease=true 时也是 ACTIVE 的退出线。 */
  releaseThreshold: number;
  /**
   * 规范冲突解析（V2.4.5）：规范的 §2.2 表（收拢→缩小、握拳→最快缩小）与
   * §3.3「openness 低于 0.65 退出」互相矛盾——若在 0.65 退出，缩小方向不可达
   * （激活带为 0.65–1.0）。默认 false = 采用 §2.2 表语义：ACTIVE 期间全范围
   * 连续映射（握拳=最快缩小），退出仅由「手丢失 / 不稳定 / 开始捏合（抓轴抢占）/
   * 抓轴拖动」触发；置 true = 严格按 §3.3（openness < releaseThreshold 即退出）。
   */
  exitOnRelease: boolean;
  /** 进入确认所需连续帧数。 */
  confirmFrames: number;
  /** 死区：|strength| 低于该值时本帧不缩放（也是「停止缩放」的静区）。 */
  deadZone: number;
  /** 张开度低通滤波系数（0..1，越大越跟手）。 */
  smoothingAlpha: number;
  /** 相机距离下限 = 基准距离 × minFactor（放大极限）。 */
  minFactor: number;
  /** 相机距离上限 = 基准距离 × maxFactor（缩小极限）。 */
  maxFactor: number;
  /** 手部置信度低于该值不激活。 */
  minConfidence: number;
  /** 全开度（strength=1）时的缩放速率（1/秒）。 */
  speed: number;
}

export const DEFAULT_HAND_ZOOM_CONFIG: HandZoomConfig = {
  // 真实视频重标定（V2.4.5 画幅修正后）：全开 0.92-1.0、捏合姿势 0.60-0.74（max 0.777）、
  // 深收拢（近握拳）≈0.28。两簇之间 0.78-0.92 为分隔带。
  enterThreshold: 0.84,
  neutralOpenness: 0.82,
  strengthGain: 3.2,
  releaseThreshold: 0.58,
  exitOnRelease: false,
  confirmFrames: 4,
  deadZone: 0.12,
  smoothingAlpha: 0.25,
  minFactor: 0.35,
  maxFactor: 2.2,
  minConfidence: 0.5,
  speed: 0.45
};

/** 相机距离夹紧因子（CameraOverlayWorkspace 与本模块共用，避免两处发散）。 */
export const CAMERA_MIN_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.minFactor;
export const CAMERA_MAX_FACTOR = DEFAULT_HAND_ZOOM_CONFIG.maxFactor;

export type HandZoomState = 'INACTIVE' | 'PENDING' | 'ACTIVE';

export interface HandZoomHandInput {
  detected: boolean;
  /** 手部状态机宽限时长（>0 表示当前是 held 陈旧帧 → 不用于缩放）。 */
  heldMs: number;
  landmarks: NormalizedLandmark[] | null;
  handednessConfidence: number;
  /** 左手捏合状态：捏合 = 抓轴意图 → 缩放立即让位（抓轴永远可用）。 */
  pinching: boolean;
}

export interface HandZoomUpdateInput {
  hand: HandZoomHandInput | null;
  /** 左手是否正在抓轴拖动（抓轴优先级更高，缩放让位）。 */
  axisDragActive: boolean;
  /** 帧间隔（秒），缩放量按时间计算保证帧率无关。 */
  dtSec: number;
  /** 当前时间戳（秒），用于退出累计计时。 */
  timeSec: number;
  /**
   * 推理视频的真实宽高比（videoWidth / videoHeight）。
   * 张开度全部是归一化坐标的比值度量，x 轴按该比例还原成各向同性几何：
   * 标定视频（16:9）与电脑摄像头（默认 4:3）画幅不同时，同一姿势的
   * openness 才一致 —— 摄像头分辨率 / 画幅切换不影响标定阈值。
   * 缺省 4/3（历史默认）。
   */
  videoAspect?: number;
}

export interface HandZoomUpdateResult {
  state: HandZoomState;
  /** 本帧相机距离乘子（1 = 不动）：exp(-speed · strength · dt)。 */
  zoomFactor: number;
  /** 应用死区后的缩放强度（-1..1；>0 放大，<0 缩小）。 */
  strength: number;
  /** 平滑后的张开度（0..1）。 */
  openness: number;
  justActivated: boolean;
  justDeactivated: boolean;
  reason?: 'axis-drag' | 'hand-lost' | 'low-openness' | 'unstable';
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

const MISSING_OPENNESS: OpennessResult = {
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
 *   规范建议的「拇指尖-IP 距离」是刚性指段长度，几乎不随拇指张合变化
 *   （经验证不成立），故采用跨度度量并同样做归一化。
 * 全部为比值度量 → 对手的左右/镜像与整体缩放不敏感。
 */
export function computeOpenness(
  lm: NormalizedLandmark[] | null | undefined,
  aspectRatio = 4 / 3
): OpennessResult {
  if (!lm || lm.length < 21) return MISSING_OPENNESS;
  // V2.5 质量门控：任何非有限坐标 → 本帧几何不可信（不产生任何手势结论）。
  for (const p of lm) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return MISSING_OPENNESS;
  }
  const w = lm[0];
  const palmWidth = Math.max(dist2(lm[5], lm[17], aspectRatio), 1e-6);
  const palmScale = palmWidth;
  if (palmScale < MIN_PALM_SCALE) return { ...MISSING_OPENNESS, palmScale };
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

export class HandZoomController {
  private cfg: HandZoomConfig;
  private _state: HandZoomState = 'INACTIVE';
  private pendingFrames = 0;
  private smoothed: number | null = null;
  // V2.5 诊断 / 质量门控状态
  private lastRaw = 0;
  private lastPalmScale = 0;
  private lastReject: string | null = null;
  private lastPalmCenter: { x: number; y: number } | null = null;
  private lastStrength = 0;
  private lastZoomFactor = 1;
  private lastFingers: number[] = [];

  constructor(config: Partial<HandZoomConfig> = {}) {
    this.cfg = { ...DEFAULT_HAND_ZOOM_CONFIG, ...config };
  }

  get state(): HandZoomState {
    return this._state;
  }

  get openness(): number {
    return this.smoothed ?? 0;
  }

  configure(patch: Partial<HandZoomConfig>): void {
    this.cfg = { ...this.cfg, ...patch };
  }

  reset(): void {
    this._state = 'INACTIVE';
    this.pendingFrames = 0;
    this.smoothed = null;
    this.lastPalmCenter = null;
    this.lastReject = null;
  }

  /** V2.5 诊断快照（?debugHands=1 面板用）：不改变任何行为。 */
  debugSnapshot(): {
    state: HandZoomState;
    rawOpenness: number;
    filteredOpenness: number;
    strength: number;
    zoomFactor: number;
    fingers: number[];
    palmScale: number;
    rejected: string | null;
    enterThreshold: number;
    neutralOpenness: number;
  } {
    return {
      state: this._state,
      rawOpenness: this.lastRaw,
      filteredOpenness: this.smoothed ?? 0,
      strength: this.lastStrength,
      zoomFactor: this.lastZoomFactor,
      fingers: [...this.lastFingers],
      palmScale: this.lastPalmScale,
      rejected: this.lastReject,
      enterThreshold: this.cfg.enterThreshold,
      neutralOpenness: this.cfg.neutralOpenness
    };
  }

  update(input: HandZoomUpdateInput): HandZoomUpdateResult {
    const res: HandZoomUpdateResult = {
      state: this.state,
      zoomFactor: 1,
      strength: 0,
      openness: this.smoothed ?? 0,
      justActivated: false,
      justDeactivated: false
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
      // 永远不使用陈旧关键点缩放：立即停止并重置滤波（重获后需重新确认 → 无跳变）。
      if (this._state !== 'INACTIVE') {
        res.justDeactivated = true;
        res.reason = hand && hand.detected && hand.heldMs > 1 ? 'unstable' : 'hand-lost';
      }
      this.reset();
      res.state = 'INACTIVE';
      return res;
    }

    // 画幅各向同性修正：x 轴按真实视频宽高比还原（标定与运行时统一，
    // 16:9 手机视频 / 4:3 电脑摄像头 / 16:9 外接摄像头下同一姿势 openness 一致）。
    const videoAspect =
      Number.isFinite(input.videoAspect) && input.videoAspect! > 0 ? input.videoAspect! : 4 / 3;
    const geo = computeOpenness(hand!.landmarks, videoAspect);
    this.lastRaw = geo.openness;
    this.lastPalmScale = geo.palmScale;
    this.lastFingers = [...geo.fingers];
    this.lastStrength = 0;
    this.lastZoomFactor = 1;

    // V2.5 质量门控 ①：几何无效（非有限坐标 / 投影掌宽 < MIN_PALM_SCALE）
    // → 本帧不可信：立即停止缩放并复位滤波（重获后需重新确认 → 无跳变）。
    if (!geo.valid) {
      this.lastReject = `invalid-geometry(palm=${geo.palmScale.toFixed(4)})`;
      if (this._state !== 'INACTIVE') {
        res.justDeactivated = true;
        res.reason = 'unstable';
      }
      this.reset();
      res.state = 'INACTIVE';
      return res;
    }

    // V2.5 质量门控 ②：掌心单帧跳变超限（身份切换 / 误检特征）→ 本帧不可信。
    const palmCenter = {
      x: (hand!.landmarks![5].x + hand!.landmarks![17].x) / 2,
      y: (hand!.landmarks![5].y + hand!.landmarks![17].y) / 2
    };
    const prev = this.lastPalmCenter;
    this.lastPalmCenter = palmCenter;
    if (
      prev &&
      Math.hypot(palmCenter.x - prev.x, palmCenter.y - prev.y) > MAX_PALM_JUMP
    ) {
      this.lastReject = 'palm-jump';
      if (this._state !== 'INACTIVE') {
        res.justDeactivated = true;
        res.reason = 'unstable';
      }
      this.reset();
      res.state = 'INACTIVE';
      return res;
    }
    this.lastReject = null;

    const openness = geo.openness;
    // 低通滤波按时间归一化（以 60fps 为基准）：帧率不同时轨迹一致 → 缩放帧率无关。
    const a = 1 - Math.pow(1 - this.cfg.smoothingAlpha, Math.max(0, input.dtSec) * 60);
    this.smoothed = this.smoothed === null ? openness : a * openness + (1 - a) * this.smoothed;
    res.openness = this.smoothed;

    // 优先级：抓轴 > 缩放。拖轴期间立即让位并复位。
    if (input.axisDragActive) {
      if (this._state !== 'INACTIVE') {
        res.justDeactivated = true;
        res.reason = 'axis-drag';
      }
      this.reset();
      res.state = 'INACTIVE';
      return res;
    }
    // 捏合 = 抓轴意图：缩放立即让位（保证抓轴在任何时刻都可用）。
    if (hand!.pinching && this._state !== 'INACTIVE') {
      this.reset();
      res.state = 'INACTIVE';
      res.justDeactivated = true;
      res.reason = 'axis-drag';
      return res;
    }

    if (this._state === 'INACTIVE' || this._state === 'PENDING') {
      if (this.smoothed >= this.cfg.enterThreshold) {
        this.pendingFrames++;
        if (this.pendingFrames >= Math.max(1, this.cfg.confirmFrames)) {
          this._state = 'ACTIVE';
          res.justActivated = true;
        } else {
          this._state = 'PENDING';
        }
      } else {
        this.pendingFrames = 0;
        this._state = 'INACTIVE';
      }
      res.state = this._state;
      return res; // 未激活不产生缩放
    }

    // --- ACTIVE：连续映射（真实手势区间：捏合≈0.60-0.74 → 缩小端，全开≈0.92-1.0 → 放大端），按时间缩放 ---
    let strength = (this.smoothed - this.cfg.neutralOpenness) * this.cfg.strengthGain;
    strength = Math.max(-1, Math.min(1, strength));
    if (Math.abs(strength) < this.cfg.deadZone) strength = 0;
    res.strength = strength;
    res.zoomFactor = strength !== 0 ? Math.exp(-this.cfg.speed * strength * Math.max(0, input.dtSec)) : 1;
    this.lastStrength = res.strength;
    this.lastZoomFactor = res.zoomFactor;

    // 可选：严格按规范 §3.3，openness < releaseThreshold 即退出（默认关闭，见配置注释）。
    if (this.cfg.exitOnRelease && this.smoothed < this.cfg.releaseThreshold) {
      this.reset();
      res.state = 'INACTIVE';
      res.justDeactivated = true;
      res.reason = 'low-openness';
      res.zoomFactor = 1;
      res.strength = 0;
    }
    res.state = this._state;
    return res;
  }
}
