import * as THREE from 'three';
import type { FrameAxis } from './CoordinateFrame';
import { OneEuroFilter2D } from '../geometry/OneEuroFilter';

export interface ScreenPoint {
  x: number;
  y: number;
}

/**
 * 每帧喂给 AxisGrabController 的输入。
 * 屏幕坐标均为视口 CSS 像素（与 CameraOverlayMapper 统一映射一致）。
 */
export interface AxisGrabInput {
  /** 左手捏合（拇指+食指）是否处于捏合状态。 */
  pinch: boolean;
  /** 拇指尖（landmark 4）屏幕坐标；未检测到为 null。 */
  thumb: ScreenPoint | null;
  /** 食指尖（landmark 8）屏幕坐标；未检测到为 null。 */
  index: ScreenPoint | null;
  /** 世界原点 (0,0,0) 的屏幕投影（= 虚拟球球心在屏幕上的位置）。 */
  origin: ScreenPoint;
  /** 三根轴端点（世界原点 + 轴方向 × FRAME_GIZMO_SIZE）的屏幕投影；不可投影为 null。 */
  endpoints: Record<FrameAxis, ScreenPoint | null>;
  /**
   * 左手当前是否「可跟踪」（V2.3.4 新增，缺省 true）。
   * false 表示手部关键点暂时丢失（仍处于手部状态机的宽限期内）：
   * 已抓住的轴会被保留、旋转被冻结，而不是立刻释放。
   */
  trackingAvailable?: boolean;
  /**
   * 手部已丢失的时长（毫秒，V2.3.4 新增，可选）。
   * 由 HandStateManager 的 heldMs 提供时，与手部状态机的宽限期严格一致；
   * 不提供时由控制器用自己的计时（timeSec）兜底。
   */
  trackingLostForMs?: number;
  /**
   * V2.4.5：true 时抑制「新的抓取」（左手五指缩放激活期间，交互优先级：
   * 缩放进行中不允许开始抓轴）。对已抓住的拖动无影响。
   */
  grabSuppressed?: boolean;
  /** 时间戳（秒），用于拖动点平滑；缺省按 60fps 自增。 */
  timeSec?: number;
}

export interface AxisGrabResult {
  /** 当前捏合点悬停/命中的轴（无则 null）。 */
  hoverAxis: FrameAxis | null;
  /** 当前被捏住（抓取中）的轴；无则 null。 */
  grabbedAxis: FrameAxis | null;
  /** 本帧产生的增量旋转（世界空间四元数，左乘到当前坐标系）；无旋转为 null。 */
  delta: THREE.Quaternion | null;
  justGrabbed: boolean;
  justReleased: boolean;
}

/** V2.4.3：释放原因（诊断面板 / 测试观察）。 */
export type AxisReleaseReason =
  | 'pinch-released'
  | 'tracking-lost-timeout'
  | 'no-landmarks'
  | 'reset';

/**
 * V2.4.3：抓取状态机的外显状态。
 *  - IDLE      未抓取（采集新抓取需要完整的命中测试 + 捏合）；
 *  - DRAGGING  已抓住且跟踪可用：只依赖「同一只手仍在跟踪 + 捏合仍在」，
 *              **不再每帧重跑初始命中测试**（手掌转动改变指尖投影不影响已抓取的拖拽）；
 *  - FROZEN    跟踪暂时丢失（宽限期内）：保留轴与旋转，冻结更新。
 */
export type AxisDragState = 'IDLE' | 'DRAGGING' | 'FROZEN';

export interface AxisGrabConfig {
  /** 捏合点（两指尖中点）到轴的屏幕距离阈值（CSS px）。 */
  grabRadiusPx: number;
  /** 每个指尖到轴的最大距离（CSS px）：两指都“碰到”轴才算命中。 */
  fingerRadiusPx: number;
  /** 轴屏幕投影短于该像素时视为一个「点手柄」（例如 Z 轴正对摄像头时投影成一个点）。 */
  dotThresholdPx: number;
  /** 点到原点距离小于该值时，点手柄优先于共线段的末端（原点处捏合 = 抓点状轴）。 */
  dotHitRadiusPx: number;
  /** 非点手柄的轴：捏合点距原点至少这么远才允许抓取（否则「原点→捏合点」方向退化）。 */
  minOriginDistancePx: number;
  /**
   * 虚拟球最小半径（屏幕 px）：捏合点距原点投影很近（如抓 Z 点手柄）时，
   * 球半径取该下限，避免视角方向轻微移动就产生巨大旋转。
   */
  minBallRadiusPx: number;
  /** 单帧允许的最大旋转角（度）：手快速划过时不会让坐标系瞬间翻转。 */
  maxStepDeg: number;
  /** 旋转角小于该值（度）时不更新（抑制像素级抖动）。 */
  deadbandDeg: number;
  /** 拖动点 One-Euro 平滑：最小截止频率（Hz）。 */
  dragMinCutoff: number;
  /** 拖动点 One-Euro 平滑：速度系数。 */
  dragBeta: number;
  /** 拖动点 One-Euro 平滑：导数截止频率（Hz）。 */
  dragDCutoff: number;
  /**
   * 手部跟踪丢失后的宽限期（秒，V2.3.4 新增，默认 0.35 = 350ms）。
   * 宽限期内保留已抓住的轴并冻结旋转；超时后才释放。
   */
  trackingGraceSec: number;
}

export const DEFAULT_AXIS_GRAB_CONFIG: AxisGrabConfig = {
  grabRadiusPx: 24,
  fingerRadiusPx: 64,
  dotThresholdPx: 16,
  dotHitRadiusPx: 15,
  minOriginDistancePx: 15,
  minBallRadiusPx: 45,
  maxStepDeg: 35,
  deadbandDeg: 0.15,
  dragMinCutoff: 0.8,
  dragBeta: 0.04,
  dragDCutoff: 0.4,
  trackingGraceSec: 0.35
};

function dist2D(a: ScreenPoint, b: ScreenPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 点 p 到线段 [a,b] 的最短距离（CSS px）。 */
export function pointSegmentDistance(p: ScreenPoint, a: ScreenPoint, b: ScreenPoint): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = a.x + t * vx;
  const cy = a.y + t * vy;
  return Math.hypot(p.x - cx, p.y - cy);
}

/**
 * 屏幕捏合点 → 虚拟球面上的方向（V2.3.2 立体抓轴）。
 *
 * 以原点投影为球心、R 为半径做逆球极投影：
 *   P(v) = normalize( 2R·dx, -2R·dy, R² − r² )      r = |v|，dx/dy 为屏幕偏移（y 向下）
 * 性质：
 *   - 手在原点投影上（r=0）→ P = +Z（指向镜头方向）；
 *   - 手在抓取半径 r=R 上 → P 落在屏幕平面内（仰角 90°），且方向 = 手相对原点的屏幕方向；
 *     所以「抓住的轴」在抓取瞬间正好沿原方向，拖动时轴尖跟着手走；
 *   - 手再往外（r>R）→ 仰角继续增大越过水平面，轴朝屏幕后方倒（绕原点翻过去），不会卡死；
 *   - 任何屏幕方向的手部位移都会产生对应轴的立体旋转（不是只在屏幕平面内打转）。
 */
export function virtualBallDirection(v: ScreenPoint, origin: ScreenPoint, radiusPx: number): THREE.Vector3 {
  const dx = v.x - origin.x;
  const dy = v.y - origin.y;
  const r2 = dx * dx + dy * dy;
  const R = Math.max(1, radiusPx);
  // 屏幕 y 向下，世界 y 向上 → 取负
  return new THREE.Vector3(2 * R * dx, -2 * R * dy, R * R - r2).normalize();
}

/** 两单位向量的夹角（弧度）。 */
function angleBetween(a: THREE.Vector3, b: THREE.Vector3): number {
  return Math.acos(Math.max(-1, Math.min(1, a.dot(b))));
}

/**
 * 左手「抓住坐标轴旋转坐标系」控制器（V2.3.2）：虚拟球 / 立体跟随。
 *
 * 交互逻辑：
 *  1. 普通捏合（指尖没碰到任何轴）→ 什么都不做。
 *  2. 拇指尖 + 食指尖都靠近某根轴的屏幕投影（捏合中点在阈值内）→ 该轴成为候选（高亮）。
 *  3. 保持捏合 → 抓住该轴：
 *     - 以原点投影为球心、R = max(抓取时捏合点到原点的屏幕距离, minBallRadiusPx) 建虚拟球；
 *     - 抓取帧 P0 = 球面方向（= 抓取点方向），不产生旋转（首帧不跳）；
 *     - 拖动时每帧把平滑后的捏合点映射到球面得 P(t)，delta = setFromUnitVectors(P_prev, P(t))，
 *       左乘到整个坐标系：轴尖跟着手指在球面上走 —— 横向/纵向/斜向/径向都转，真正的立体旋转；
 *     - 原点锁死、三轴作为刚体一起转并始终保持两两垂直；单帧限速、过原点附近不翻面。
 *  4. 松开捏合 → 释放。
 *
 * 跟踪中断处理（V2.3.4）：
 *  - 手部关键点暂时丢失（仍在手部状态机的 350ms 宽限期内）时，**不释放**已抓住的轴：
 *    保留抓取状态与当前旋转，冻结旋转更新（delta = null），画面上也不产生跳动；
 *  - 宽限期到期（手确实离开）才释放，并按「松开」流程提交旋转；
 *  - 重新捕获到同一只手时，以新的捏合点**重置拖动参考方向**（不产生旋转），
 *    之后继续跟手，避免恢复瞬间出现突兀的角度跳变；
 *  - 恢复瞬间若发现用户已松开捏合 → 直接释放。
 *
 * V2.9 抓取时机细化（真实桌面会话审计）：
 *  - 抓轴只在**捏合起始就在轴上**（捏合开始的那一帧命中某根轴）时成立；
 *  - 已在外侧捏合的手再滑到轴上 **不再抢占**（否则缩放动作中段会被拖轴打断：
 *    真实会话里 43.0s 在轴外捏合、45.6s 滑到轴上被抓起，导致随后的张开放大丢失）；
 *  - 松开捏合后锁存清零，下一次捏合重新判定。
 *
 * 纯逻辑，不依赖 DOM / WebGL，可直接单元测试。
 */
export class AxisGrabController {
  private readonly cfg: AxisGrabConfig;
  private grabbed: FrameAxis | null = null;
  /** 拖动参考方向（虚拟球面上的单位向量，世界空间）。 */
  private dir: THREE.Vector3 | null = null;
  private ballRadiusPx = 0;
  private readonly dragFilter: OneEuroFilter2D;
  private clockSec = 0;
  private hover: FrameAxis | null = null;
  /** 跟踪中断的起始时刻（秒）；null 表示当前没有中断。 */
  private interruptedSinceSec: number | null = null;
  /** 最近一次 update() 的时间戳（秒），供归中重建基准时使用。 */
  private lastTimeSec = 0;
  /** V2.4.3：最近一次释放的原因（诊断 / 测试）。 */
  private lastReleaseReason: AxisReleaseReason | null = null;
  /** V2.9：上一帧捏合状态（检测捏合起始边沿）。 */
  private prevPinch = false;
  /** V2.9：本次捏合是否起始于轴上（抓轴仅在此情形下允许；松开捏合清零）。 */
  private pinchOnAxis = false;

  constructor(config: Partial<AxisGrabConfig> = {}) {
    this.cfg = { ...DEFAULT_AXIS_GRAB_CONFIG, ...config };
    this.dragFilter = new OneEuroFilter2D(this.cfg.dragMinCutoff, this.cfg.dragBeta, this.cfg.dragDCutoff);
  }

  get grabbedAxis(): FrameAxis | null {
    return this.grabbed;
  }

  get hoverAxis(): FrameAxis | null {
    return this.hover;
  }

  /** 供单元测试/调试观察：当前抓取的参考方向与虚拟球半径。 */
  get debugState(): { axis: FrameAxis | null; dir: THREE.Vector3 | null; ballRadiusPx: number } {
    return {
      axis: this.grabbed,
      dir: this.dir ? this.dir.clone() : null,
      ballRadiusPx: this.ballRadiusPx
    };
  }

  /** 供单元测试/调试观察：当前是否处于「跟踪中断（冻结旋转）」状态。 */
  get trackingInterrupted(): boolean {
    return this.interruptedSinceSec !== null;
  }

  /** V2.4.3：抓取状态机外显状态（诊断面板 / 测试）。 */
  get dragState(): AxisDragState {
    if (!this.grabbed) return 'IDLE';
    return this.interruptedSinceSec !== null ? 'FROZEN' : 'DRAGGING';
  }

  /** V2.4.3：最近一次释放的原因；抓取中或尚未释放过为 null。 */
  get releaseReason(): AxisReleaseReason | null {
    return this.lastReleaseReason;
  }

  /**
   * V2.9：本次捏合是否起始于坐标轴上。
   * 只有 true 时本次捏合才具备抓轴资格；缩放控制器用它区分「轴上捏合=抓轴」与
   * 「外侧捏合后滑到轴上=仍在缩放」。
   */
  get pinchStartedOnAxis(): boolean {
    return this.pinchOnAxis;
  }

  /** 清空抓取状态（停止采集 / 重置跟踪时调用）。 */
  reset(): void {
    this.grabbed = null;
    this.dir = null;
    this.hover = null;
    this.ballRadiusPx = 0;
    this.interruptedSinceSec = null;
    this.dragFilter.reset();
    this.lastReleaseReason = 'reset';
    this.prevPinch = false;
    this.pinchOnAxis = false;
  }

  /**
   * V2.4.2：坐标系归中 / 重置后重建拖动基准。
   *
   * 归中会把视觉坐标系瞬间转回初始姿态；若继续沿用归中前的球面参考方向 `dir`，
   * 下一帧（或松手时）会产生一次与视觉状态不一致的旋转跳变。这里保留已抓住的轴，
   * 用当前捏合点在新坐标系下重新锚定虚拟球方向与拖动滤波，本帧不产生 delta。
   * 若当前没有可用的捏合点，则清除 dir，使下一帧 update() 安全释放且不产生旋转。
   */
  rebaseDragReference(
    origin: ScreenPoint | null,
    mid: ScreenPoint | null,
    timeSec = this.lastTimeSec
  ): void {
    if (!this.grabbed || !origin || !mid) {
      this.dir = null;
      this.interruptedSinceSec = null;
      this.dragFilter.reset();
      return;
    }
    this.ballRadiusPx = Math.max(dist2D(mid, origin), this.cfg.minBallRadiusPx);
    this.dir = virtualBallDirection(mid, origin, this.ballRadiusPx);
    this.interruptedSinceSec = null;
    this.dragFilter.reset();
    this.dragFilter.filter(mid.x, mid.y, timeSec);
  }

  update(input: AxisGrabInput): AxisGrabResult {
    const result: AxisGrabResult = {
      hoverAxis: null,
      grabbedAxis: this.grabbed,
      delta: null,
      justGrabbed: false,
      justReleased: false
    };
    const timeSec = input.timeSec ?? (this.clockSec += 1 / 60);
    this.lastTimeSec = timeSec;

    const hasBoth = input.thumb !== null && input.index !== null;
    const mid: ScreenPoint | null = hasBoth
      ? { x: (input.thumb!.x + input.index!.x) / 2, y: (input.thumb!.y + input.index!.y) / 2 }
      : null;
    // 跟踪可用 = 关键点存在 且 上游声明手部可跟踪（V2.3.4）
    const trackingAvailable = (input.trackingAvailable ?? true) && hasBoth;

    const candidate = trackingAvailable && mid
      ? this.pickAxis(mid, input.thumb!, input.index!, input.origin, input.endpoints)
      : null;
    this.hover = candidate;
    result.hoverAxis = candidate;

    // V2.9：捏合起始锁存 —— 抓轴只在「捏合开始的那一帧捏合点就在轴上」时成立。
    // 已在外侧捏合的手滑到轴上不再抢占（缩放中段保持手势连续性）。
    if (!input.pinch) {
      this.pinchOnAxis = false;
    } else if (!this.prevPinch) {
      this.pinchOnAxis = candidate !== null;
    }
    this.prevPinch = input.pinch;

    // --- 已抓住 ---
    // V2.4.3 语义：DRAGGING 状态只依赖「同一只手仍在跟踪 + 捏合仍在」，
    // 绝不重跑初始命中测试 —— 手掌转动改变指尖投影不应打断已建立的抓取。
    if (this.grabbed) {
      // ① 跟踪中断：冻结旋转、保留抓取状态，宽限期内不释放（V2.3.4）
      if (!trackingAvailable) {
        if (this.interruptedSinceSec === null) this.interruptedSinceSec = timeSec;
        const lostForMs = input.trackingLostForMs
          ?? Math.max(0, (timeSec - this.interruptedSinceSec) * 1000);
        if (lostForMs >= this.cfg.trackingGraceSec * 1000) {
          this.release(result, 'tracking-lost-timeout'); // 宽限期到期：手确实丢了 → 释放
        } else {
          result.grabbedAxis = this.grabbed; // 保持抓取，旋转冻结（delta 保持 null）
        }
        return result;
      }

      // ② 重新捕获到同一只手：重置拖动参考，避免突然的旋转跳变（V2.3.4）
      if (this.interruptedSinceSec !== null) {
        this.interruptedSinceSec = null;
        if (!input.pinch || !mid || !this.dir) {
          // 中断期间（或恢复瞬间）用户已松开捏合 → 释放
          this.release(result, input.pinch ? 'no-landmarks' : 'pinch-released');
          return result;
        }
        // 以新的捏合点重新锚定参考方向：坐标系不跳变，后续移动继续驱动旋转
        this.dir = virtualBallDirection(mid, input.origin, this.ballRadiusPx);
        this.dragFilter.reset();
        this.dragFilter.filter(mid.x, mid.y, timeSec);
        result.grabbedAxis = this.grabbed;
        return result; // 本帧不产生旋转
      }

      // ③ 正常拖动：松开捏合 → 释放；否则按虚拟球映射跟随手指
      if (!input.pinch) {
        this.release(result, 'pinch-released');
        return result;
      }
      if (!mid || !this.dir) {
        this.release(result, 'no-landmarks');
        return result;
      }
      const p = this.filteredDirection(mid, input.origin, timeSec);
      const angle = angleBetween(this.dir, p);
      if (angle >= THREE.MathUtils.degToRad(this.cfg.deadbandDeg)) {
        let delta = new THREE.Quaternion().setFromUnitVectors(this.dir, p);
        const maxStep = THREE.MathUtils.degToRad(this.cfg.maxStepDeg);
        if (angle > maxStep) {
          const axis = new THREE.Vector3(delta.x, delta.y, delta.z);
          if (axis.lengthSq() > 1e-12) {
            axis.normalize();
            delta = new THREE.Quaternion().setFromAxisAngle(axis, maxStep);
          }
        }
        result.delta = delta;
        this.dir.applyQuaternion(delta).normalize();
      }
      result.grabbedAxis = this.grabbed;
      return result;
    }

    // --- 未抓住：捏合起始于轴上且指尖命中某根轴 → 开始抓取（缩放激活期间被抑制，V2.4.5） ---
    if (input.pinch && candidate && mid && this.pinchOnAxis && !input.grabSuppressed) {
      const r0 = dist2D(mid, input.origin);
      this.ballRadiusPx = Math.max(r0, this.cfg.minBallRadiusPx);
      this.dir = virtualBallDirection(mid, input.origin, this.ballRadiusPx);
      // 拖动点滤波器从抓取点开始（首帧用原始位置，不继承上一次的滤波状态）
      this.dragFilter.reset();
      this.dragFilter.filter(mid.x, mid.y, timeSec);
      this.grabbed = candidate;
      this.interruptedSinceSec = null;
      this.lastReleaseReason = null;
      result.grabbedAxis = candidate;
      result.justGrabbed = true;
    }
    return result;
  }

  private release(result: AxisGrabResult, reason: AxisReleaseReason): void {
    this.grabbed = null;
    this.dir = null;
    this.ballRadiusPx = 0;
    this.interruptedSinceSec = null;
    this.dragFilter.reset();
    this.lastReleaseReason = reason;
    result.grabbedAxis = null;
    result.justReleased = true;
  }

  /** 平滑后的捏合点映射到虚拟球面得到的方向。 */
  private filteredDirection(mid: ScreenPoint, origin: ScreenPoint, timeSec: number): THREE.Vector3 {
    const f = this.dragFilter.filter(mid.x, mid.y, timeSec);
    return virtualBallDirection(f, origin, this.ballRadiusPx);
  }

  /**
   * 选择命中的轴：
   *  - 投影退化成点（轴正对摄像头）的轴视为「点手柄」，在原点附近捏合时优先选中；
   *  - 其余按捏合点到轴线段的最短距离选最近者；
   *  - 要求拇指、食指两指都靠近该轴（两指都“碰到”）。
   */
  private pickAxis(
    mid: ScreenPoint,
    thumb: ScreenPoint,
    index: ScreenPoint,
    origin: ScreenPoint,
    endpoints: Record<FrameAxis, ScreenPoint | null>
  ): FrameAxis | null {
    const R = this.cfg.grabRadiusPx;
    const FR = this.cfg.fingerRadiusPx;
    const order: FrameAxis[] = ['x', 'y', 'z'];
    interface Cand {
      axis: FrameAxis;
      isDot: boolean;
      dMid: number;
      dFinger: number;
    }
    const cands: Cand[] = [];
    for (const axis of order) {
      const e = endpoints[axis];
      if (!e) continue;
      const len = dist2D(e, origin);
      const isDot = len < this.cfg.dotThresholdPx;
      if (!isDot && dist2D(mid, origin) < this.cfg.minOriginDistancePx) continue;
      const dThumb = isDot ? dist2D(thumb, e) : pointSegmentDistance(thumb, origin, e);
      const dIndex = isDot ? dist2D(index, e) : pointSegmentDistance(index, origin, e);
      const dMid = isDot ? dist2D(mid, e) : pointSegmentDistance(mid, origin, e);
      const dFinger = Math.max(dThumb, dIndex);
      if (dMid <= R && dFinger <= FR) {
        cands.push({ axis, isDot, dMid, dFinger });
      }
    }
    if (cands.length === 0) return null;

    // 点手柄（轴正对镜头）优先级：仅在捏合点足够靠近该点时成立
    const dots = cands.filter((c) => c.isDot).sort((a, b) => a.dMid - b.dMid);
    if (dots.length > 0 && dots[0].dMid <= this.cfg.dotHitRadiusPx) {
      return dots[0].axis;
    }
    const segs = cands
      .filter((c) => !c.isDot)
      .sort((a, b) => (a.dMid !== b.dMid ? a.dMid - b.dMid : a.dFinger - b.dFinger));
    return segs[0]?.axis ?? null;
  }
}
