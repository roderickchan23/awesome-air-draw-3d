import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

/**
 * V2.4.5 左手五指张合缩放（纯逻辑，不依赖 DOM / WebGL，可直接单测）。
 *
 * 手势：左手五指（含拇指）连续张合。
 *  - 张开（openness → 1）→ 放大（相机距离缩短）
 *  - 收拢（openness → 0）→ 缩小（相机距离拉远）
 *  - 静止在中间 → 死区内不缩放
 *
 * 激活：张开手掌（openness ≥ enterThreshold）连续 confirmFrames 帧确认；
 * 退出：手丢失 / 不稳定（立即）、开始捏合（抓轴抢占，立即）、抓轴拖动（立即）；
 *       exitOnRelease=true 时 openness < releaseThreshold 也会退出（规范 §3.3 字面语义）。
 *
 * 相机为视口操作：只改相机距离（dolly），不改笔画/文档/网格/导出坐标。
 */
export interface HandZoomConfig {
  /** 进入缩放模式的张开度阈值（0..1）。 */
  enterThreshold: number;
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
  enterThreshold: 0.78,
  releaseThreshold: 0.65,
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

export interface OpennessResult {
  /** 归一化张开度（0 = 全收拢，1 = 全张开）。 */
  openness: number;
  /** 五指各自的归一化伸展度（index/middle/ring/little/thumb）。 */
  fingers: number[];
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
  const missing = { openness: 0, fingers: [0, 0, 0, 0, 0] };
  if (!lm || lm.length < 21) return missing;
  const w = lm[0];
  const pairs: Array<[number, number]> = [[8, 6], [12, 10], [16, 14], [20, 18]];
  const fingers = pairs.map(([tip, pip]) => {
    const pipDist = Math.max(dist2(lm[pip], w, aspectRatio), 1e-6);
    const ratio = dist2(lm[tip], w, aspectRatio) / pipDist;
    return clamp01((ratio - FINGER_CLOSED_RATIO) / (FINGER_OPEN_RATIO - FINGER_CLOSED_RATIO));
  });
  const palmWidth = Math.max(dist2(lm[5], lm[17], aspectRatio), 1e-6);
  const thumbSpan = dist2(lm[4], lm[17], aspectRatio) / palmWidth;
  fingers.push(clamp01((thumbSpan - THUMB_CLOSED_SPAN) / (THUMB_OPEN_SPAN - THUMB_CLOSED_SPAN)));
  const openness = fingers.reduce((s, v) => s + v, 0) / fingers.length;
  return { openness, fingers };
}

export class HandZoomController {
  private cfg: HandZoomConfig;
  private _state: HandZoomState = 'INACTIVE';
  private pendingFrames = 0;
  private smoothed: number | null = null;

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

    const { openness } = computeOpenness(hand!.landmarks, 4 / 3);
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

    // --- ACTIVE：连续映射（0..1 全程：张开→放大、收拢→缩小、中间死区），按时间缩放 ---
    let strength = this.smoothed * 2 - 1;
    if (Math.abs(strength) < this.cfg.deadZone) strength = 0;
    res.strength = strength;
    res.zoomFactor = strength !== 0 ? Math.exp(-this.cfg.speed * strength * Math.max(0, input.dtSec)) : 1;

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
