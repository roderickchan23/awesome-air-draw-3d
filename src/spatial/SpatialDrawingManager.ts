import * as THREE from 'three';
import type { HandRuntimeState } from '../camera/HandStateManager';
import { pinchTip } from '../camera/GestureDetector';
import type { CoordinateFrame } from './CoordinateFrame';
import { computePalmOrientation, palmWidth as measurePalmWidth } from './PalmOrientation';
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
    this.depthEstimator.resetFilter();
  }

  finishStroke(): SpatialStroke | null {
    this.drawing = false;
    this.lastWorld = null;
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

    // 手离开画面：笔尖必须立刻消失，不能把上一次的位置留在原地。
    if (!right || !right.detected) {
      this.clearTip();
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
      // 新的一笔：从原始位置开始，不继承上一笔的滤波状态。
      this.filter.reset();
      this.screenFilter.reset();
      this.depthFilter.reset();
    }

    const tSec = nowMs / 1000;
    const width = right.worldLandmarks
      ? measurePalmWidth(right.worldLandmarks, this.config.widthMm / this.config.heightMm)
      : measurePalmWidth(right.landmarks ?? [], this.config.widthMm / this.config.heightMm);
    const palm = right.worldLandmarks ?? right.landmarks ?? [];
    const palmFrame = computePalmOrientation(palm, this.config.widthMm / this.config.heightMm);
    const facingFactor = palmFrame?.facingFactor ?? 1;
    const mapped = this.mapper.map(
      tip, width, facingFactor,
      this.depthEstimator, frame, nowMs,
      this.config,
      this.depthOptions
    );

    let depthMm = mapped.depthMm;
    let world = mapped.world;
    const framePlane = Boolean(options.screenTip && options.unprojectOnFramePlane);
    const screenAligned = !framePlane && Boolean(options.screenTip && options.unprojectAtDepth);
    let intersectionInvalid = false;

    if (framePlane) {
      // V2.4 双手耦合路径：平滑后的屏幕笔尖 + 平滑后的深度 → 与「附着在坐标系上的深度平面」求交。
      // 结果已是世界坐标；坐标系转动（左手）会移动该平面 → 右手静止时笔尖仍在世界中移动。
      const screen = this.screenFilter.filter(options.screenTip!.x, options.screenTip!.y, tSec);
      depthMm = Math.max(
        this.config.nearBoundaryMm,
        Math.min(this.config.farBoundaryMm, this.depthFilter.filter(mapped.depthMm, tSec))
      );
      const depthLocal = depthMm - this.config.depthMm / 2;
      const p = options.unprojectOnFramePlane!(screen, depthLocal);
      this.tipScreen = screen;
      // 合理性保护：射线几乎平行或交点远离工作区（坐标系接近侧立）时，本帧视为无效，
      // 不采样、不断笔、不产生极端坐标。
      if (p && Number.isFinite(p.x + p.y + p.z) && p.length() <= MAX_WORLD_POINT_RADIUS_MM) {
        world = p;
      } else {
        intersectionInvalid = true;
      }
      this.outOfBounds = depthMm <= this.config.nearBoundaryMm + 0.01 || depthMm >= this.config.farBoundaryMm - 0.01;
    } else if (screenAligned) {
      // 屏幕对齐路径：平滑后的屏幕笔尖 + 平滑后的深度 → 相机射线反投影。
      // 结果在屏幕上的投影严格等于笔尖像素，深度变化只改变 3D 位置不改变 2D 落点。
      const screen = this.screenFilter.filter(options.screenTip!.x, options.screenTip!.y, tSec);
      depthMm = Math.max(
        this.config.nearBoundaryMm,
        Math.min(this.config.farBoundaryMm, this.depthFilter.filter(mapped.depthMm, tSec))
      );
      const worldZ = depthMm - this.config.depthMm / 2;
      const cam = options.unprojectAtDepth!(screen, worldZ);
      this.tipScreen = screen;
      if (cam) world = frame.toWorld(cam);
      // 屏幕全区域都对应有效工作范围，只有深度触到近/远边界才提示越界
      this.outOfBounds = depthMm <= this.config.nearBoundaryMm + 0.01 || depthMm >= this.config.farBoundaryMm - 0.01;
    } else {
      world = mapped.world;
      this.tipScreen = null;
      this.outOfBounds = mapped.outOfBounds;
    }

    this.depthMm = depthMm;
    this.tipWorld = intersectionInvalid ? null : world;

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
