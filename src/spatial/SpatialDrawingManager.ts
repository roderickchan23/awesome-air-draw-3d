import * as THREE from 'three';
import type { HandRuntimeState } from '../camera/HandStateManager';
import { pinchTip } from '../camera/GestureDetector';
import type { CoordinateFrame } from './CoordinateFrame';
import { measurePalmWidthPixels } from './PalmOrientation';
import { OneEuroFilter3D } from './SpatialSmoothing';
import { IsotropicOneEuroFilter2D, OneEuroFilter } from '../geometry/OneEuroFilter';
import { SpatialCoordinateMapper, DEFAULT_SPATIAL_WORKSPACE, type SpatialWorkspaceConfig } from './SpatialCoordinateMapper';
import { SpatialDepthEstimator, type DepthEstimateOptions } from './SpatialDepthEstimator';
import { SpatialStrokeCollection, type SpatialStroke } from './SpatialStroke';

export interface SpatialDrawingStatus {
  drawing: boolean;
  outOfBounds: boolean;
  tipWorld: THREE.Vector3 | null;
  /** 笔尖屏幕位置（CSS px，已平滑）；未检测到右手为 null。 */
  tipScreen: { x: number; y: number } | null;
  depthMm: number | null;
  currentPointCount: number;
  strokeFinished: SpatialStroke | null;
  /**
   * 相机射线与绘图平面几乎平行、本帧无法求交（V2.4 新增）。
   * 为 true 时本帧不采样，但笔画保持打开（不打断）。
   */
  intersectionInvalid?: boolean;
}

export interface SpatialDrawingUpdateOptions {
  minPointDistanceMm?: number;
  maxJumpMm?: number;
  confidence?: number;
  /** 笔尖屏幕位置（CSS px，摄像头统一映射后的「拇指+食指」中点）。 */
  screenTip?: { x: number; y: number } | null;
  /**
   * 屏幕点 + 世界 z 深度 → 相机空间点（单位 mm）。
   * 提供后走「屏幕射线 + 深度」路径：笔迹在屏幕上严格贴住指尖，
   * 深度抖动不会通过透视把笔迹横向/纵向拉歪。
   */
  unprojectAtDepth?: (screen: { x: number; y: number }, worldZ: number) => THREE.Vector3 | null;
  /**
   * 屏幕点 + 坐标系局部深度 → **世界空间**绘图点（V2.4 双手耦合）。
   *
   * 与 unprojectAtDepth 的区别：
   *  - 结果已是世界坐标（内部不再做 frame.toWorld）；
   *  - 绘图平面附着在当前坐标系上（随左手旋转而移动），因此右手静止、坐标系转动时
   *    笔尖仍会在世界中移动并产生采样（Mode B）。
   * 返回 null 表示射线与平面几乎平行：本帧不采样，笔画保持打开。
   */
  unprojectOnFramePlane?: (screen: { x: number; y: number }, depthLocalMm: number) => THREE.Vector3 | null;
  /**
   * V2.4.1：当前坐标系的刚体变换矩阵 M_current（含旋转与平移，世界空间）。
   * 提供时启用「活动笔画刚体坐标变换」：
   *   D_axis(t) = M_current · inverse(M_start)
   *   P_draw(t) = D_axis(t) · P_hand(t)
   * M_start 在笔画开始那一帧捕获一次，不逐帧重捕，也不重复变换已采样点。
   */
  axisMatrix?: THREE.Matrix4;
  /** 原始视频像素宽高（用于从归一化图像 landmark 测量掌宽，非 CSS 画布尺寸）。 */
  videoWidth?: number;
  videoHeight?: number;
  /** 坐标系突变阈值（度）：超过该值视为坐标系归中/重置，触发笔画分段（默认 40°）。 */
  maxAxisStepDeg?: number;
}

/**
 * Right hand = drawing hand. Pinch point = midpoint of thumb tip (4) and index
 * tip (8). Pinch starts/stops a spatial stroke; the pinch point is recorded as
 * a world-space Vector3. Left-hand frame changes only affect newly recorded
 * points; historical points keep their original world coordinates.
 */
export class SpatialDrawingManager {
  readonly strokes = new SpatialStrokeCollection();
  readonly depthEstimator = new SpatialDepthEstimator();
  private readonly mapper = new SpatialCoordinateMapper();
  /** 轻量 3D 滤波：抹平残余抖动，同时保留快速书写的跟随性。 */
  private readonly filter = new OneEuroFilter3D(1.4, 0.07, 1.0);
  /** 屏幕空间平滑（CSS px）：静止/慢速时滤掉关键点高频抖动，快速划动时截止频率随速度升高（β=0.05）以保留锐角与低延迟。 */
  private readonly screenFilter = new IsotropicOneEuroFilter2D(0.5, 0.12, 0.8);
  /** 深度重低通：单目手掌宽度估算的深度噪声远大于 XY，必须重度平滑。 */
  private readonly depthFilter = new OneEuroFilter(0.25, 0.02, 0.5);
  private config: SpatialWorkspaceConfig = { ...DEFAULT_SPATIAL_WORKSPACE };
  private depthOptions: Partial<DepthEstimateOptions> = {};
  private lastWorld: THREE.Vector3 | null = null;
  private drawing = false;
  private outOfBounds = false;
  private tipWorld: THREE.Vector3 | null = null;
  private tipScreen: { x: number; y: number } | null = null;
  private depthMm: number | null = null;
  /** 当前笔画开始时的坐标系矩阵 M_start（只捕获一次）。 */
  private strokeStartMatrix: THREE.Matrix4 | null = null;
  /** 上一帧坐标系矩阵，用于检测归中/重置造成的突变。 */
  private lastAxisMatrix: THREE.Matrix4 | null = null;

  /** 当前活动笔画的坐标系起始矩阵（调试 / 测试用）。 */
  get activeStrokeStartMatrix(): THREE.Matrix4 | null {
    return this.strokeStartMatrix ? this.strokeStartMatrix.clone() : null;
  }

  configure(
    config: Partial<SpatialWorkspaceConfig>,
    depthOptions: Partial<DepthEstimateOptions> = {},
    filter?: { minCutoff: number; beta: number; dCutoff: number }
  ): void {
    this.config = { ...this.config, ...config };
    this.depthOptions = depthOptions;
    if (filter) this.filter.configure(filter.minCutoff, filter.beta, filter.dCutoff);
  }

  reset(): void {
    this.filter.reset();
    this.screenFilter.reset();
    this.depthFilter.reset();
    this.strokes.clear();
    this.drawing = false;
    this.lastWorld = null;
    this.tipWorld = null;
    this.tipScreen = null;
    this.depthMm = null;
    this.outOfBounds = false;
    this.strokeStartMatrix = null;
    this.lastAxisMatrix = null;
    this.depthEstimator.resetFilter();
  }

  finishStroke(): SpatialStroke | null {
    this.drawing = false;
    this.lastWorld = null;
    this.strokeStartMatrix = null;
    this.filter.reset();
    this.screenFilter.reset();
    this.depthFilter.reset();
    return this.strokes.finishStroke();
  }

  update(
    right: HandRuntimeState | null,
    frame: CoordinateFrame,
    nowMs: number,
    options: SpatialDrawingUpdateOptions = {}
  ): SpatialDrawingStatus {
    const minDist = options.minPointDistanceMm ?? 1.2;
    const maxJump = options.maxJumpMm ?? 70;
    let finished: SpatialStroke | null = null;

    // 手离开画面：笔尖必须立刻消失，不能把上一次的位置留在原地；
    // 同时重置深度滤波与“上一帧深度”，避免下一只手/重新捕获时复用陈旧深度（V2.4.2）。
    if (!right || !right.detected) {
      this.clearTip();
      this.depthEstimator.resetFilter();
      if (this.drawing && !right?.pinch.trackingLost) {
        finished = this.finishStroke();
      }
      return this.status(finished);
    }

    const tip = pinchTip(right.landmarks);
    if (!tip) {
      this.clearTip();
      if (this.drawing) finished = this.finishStroke();
      return this.status(finished);
    }

    const starting = right.pinch.justStarted || (right.pinch.pinching && !this.drawing);
    if (starting) {
      // 新的一笔：从原始位置开始，不继承上一笔的滤波状态，也不继承上一笔的 M_start。
      this.filter.reset();
      this.screenFilter.reset();
      this.depthFilter.reset();
      this.strokeStartMatrix = null;
    }

    const tSec = nowMs / 1000;
    // V2.4.1：掌宽统一由「归一化图像 landmark + 原始视频像素尺寸」测量；
    // 标定与运行时使用同一个函数，绝不使用 worldLandmarks（米制、距离无关）。
    const width = measurePalmWidthPixels(right.landmarks, options.videoWidth ?? 0, options.videoHeight ?? 0) ?? 0;
    const mapped = this.mapper.map(
      tip, width, 1,
      this.depthEstimator, frame, nowMs,
      this.config,
      this.depthOptions
    );

    let depthMm = mapped.depthMm;
    let world = mapped.world;
    // V2.4 遗留平面路径仅在未提供 axisMatrix 时启用（向后兼容）
    const framePlane = !options.axisMatrix && Boolean(options.screenTip && options.unprojectOnFramePlane);
    const screenAligned = !framePlane && Boolean(options.screenTip && options.unprojectAtDepth);
    let intersectionInvalid = false;

    if (framePlane) {
      const screen = this.screenFilter.filter(options.screenTip!.x, options.screenTip!.y, tSec);
      depthMm = Math.max(
        this.config.nearBoundaryMm,
        Math.min(this.config.farBoundaryMm, this.depthFilter.filter(mapped.depthMm, tSec))
      );
      const depthLocal = depthMm - this.config.depthMm / 2;
      const p = options.unprojectOnFramePlane!(screen, depthLocal);
      this.tipScreen = screen;
      if (p && Number.isFinite(p.x + p.y + p.z) && p.length() <= MAX_WORLD_POINT_RADIUS_MM) {
        world = p;
      } else {
        intersectionInvalid = true;
      }
      this.outOfBounds = depthMm <= this.config.nearBoundaryMm + 0.01 || depthMm >= this.config.farBoundaryMm - 0.01;
    } else if (screenAligned) {
      // 屏幕对齐路径：平滑后的屏幕笔尖 + 平滑后的深度 → 相机射线 ∩ 全局深度平面 → 基础世界点 P_hand。
      // 它只表达右手位置（未含坐标系刚体变换），后续在 V2.4.1 路径中再乘 D_axis(t)。
      const screen = this.screenFilter.filter(options.screenTip!.x, options.screenTip!.y, tSec);
      depthMm = Math.max(
        this.config.nearBoundaryMm,
        Math.min(this.config.farBoundaryMm, this.depthFilter.filter(mapped.depthMm, tSec))
      );
      const worldZ = depthMm - this.config.depthMm / 2;
      const cam = options.unprojectAtDepth!(screen, worldZ);
      this.tipScreen = screen;
      if (cam) world = frame.toWorld(cam);
      this.outOfBounds = depthMm <= this.config.nearBoundaryMm + 0.01 || depthMm >= this.config.farBoundaryMm - 0.01;
    } else {
      world = mapped.world;
      this.tipScreen = null;
      this.outOfBounds = mapped.outOfBounds;
    }

    // ---- V2.4.1 活动笔画刚体坐标变换 ----
    // D_axis(t) = M_current · inverse(M_start)，P_draw(t) = D_axis(t) · P_hand(t)
    // M_start 只在笔画开始（或分段重启）时捕获一次；每帧由当前手点与当前轴矩阵重新计算，
    // 绝不重复变换已采样点。
    const axisMatrix = options.axisMatrix;
    if (axisMatrix && this.drawing && right.pinch.pinching && this.lastAxisMatrix) {
      const rel = axisMatrix.clone().multiply(this.lastAxisMatrix.clone().invert());
      const relQ = new THREE.Quaternion().setFromRotationMatrix(rel);
      const angleDeg = THREE.MathUtils.radToDeg(2 * Math.acos(Math.min(1, Math.abs(relQ.w))));
      if (angleDeg > (options.maxAxisStepDeg ?? 40)) {
        // 坐标系归中/重置造成的不连续：分段转场（结束当前段，下一段以新姿态为 M_start）
        finished = this.finishStroke();
        this.filter.reset();
        this.screenFilter.reset();
        this.depthFilter.reset();
        this.strokeStartMatrix = null;
        this.drawing = false;
      }
    }
    if (axisMatrix && right.pinch.pinching && (starting || !this.strokeStartMatrix)) {
      this.strokeStartMatrix = axisMatrix.clone(); // 仅笔画开始 / 分段重启时捕获
    }
    if (axisMatrix) {
      if (this.strokeStartMatrix && right.pinch.pinching && !intersectionInvalid) {
        const deltaAxis = axisMatrix.clone().multiply(this.strokeStartMatrix.clone().invert());
        world = world.clone().applyMatrix4(deltaAxis);
      }
      this.lastAxisMatrix = axisMatrix.clone();
    }

    this.depthMm = depthMm;
    this.tipWorld = intersectionInvalid ? null : world; // 虚拟绘制光标 = P_draw

    if (right.pinch.pinching) {
      this.drawing = true;
      if (intersectionInvalid) {
        // 本帧无法求交：保持笔画打开、不采样、不重置 lastWorld（恢复后继续同一笔）
        return this.status(finished, true);
      }
      const filtered = framePlane || screenAligned
        ? world.clone()
        : this.filter.filter(world, tSec);
      if (this.lastWorld) {
        const jump = filtered.distanceTo(this.lastWorld);
        if (jump > maxJump) {
          // Never bridge a tracking discontinuity with a straight line.
          finished = this.finishStroke();
          return this.status(finished);
        }
        if (jump < minDist) return this.status(finished);
      }
      this.strokes.appendPoint(filtered, nowMs, options.confidence ?? right.handednessConfidence);
      this.lastWorld = filtered.clone();
    } else if (!right.pinch.pinching && this.drawing) {
      finished = this.finishStroke();
    }

    return this.status(finished, intersectionInvalid);
  }

  private clearTip(): void {
    this.tipWorld = null;
    this.tipScreen = null;
    this.depthMm = null;
    this.outOfBounds = false;
    // 跟踪丢失：同时清空深度滤波历史，返回后按全新观测处理（V2.4.2）
    this.depthFilter.reset();
  }

  private status(finished: SpatialStroke | null, intersectionInvalid = false): SpatialDrawingStatus {
    return {
      drawing: this.drawing,
      outOfBounds: this.outOfBounds,
      tipWorld: this.tipWorld?.clone() ?? null,
      tipScreen: this.tipScreen ? { x: this.tipScreen.x, y: this.tipScreen.y } : null,
      depthMm: this.depthMm,
      currentPointCount: this.strokes.current?.points.length ?? 0,
      strokeFinished: finished,
      intersectionInvalid
    };
  }
}

export { DEFAULT_SPATIAL_WORKSPACE };

/**
 * 双手耦合路径下允许的最大世界点半径（mm）。
 * 工作区对角线约 400mm；坐标系接近侧立时射线与平面夹角极小、交点会跑到很远，
 * 超过该半径一律视为「本帧无效」（不采样），避免极端坐标与断线。
 */
const MAX_WORLD_POINT_RADIUS_MM = 4000;
