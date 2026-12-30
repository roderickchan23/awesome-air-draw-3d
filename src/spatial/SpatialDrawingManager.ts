import * as THREE from 'three';
import type { HandRuntimeState } from '../camera/HandStateManager';
import type { CoordinateFrame } from './CoordinateFrame';
import { computePalmOrientation, palmWidth as measurePalmWidth } from './PalmOrientation';
import { OneEuroFilter3D } from './SpatialSmoothing';
import { SpatialCoordinateMapper, DEFAULT_SPATIAL_WORKSPACE, type SpatialWorkspaceConfig } from './SpatialCoordinateMapper';
import { SpatialDepthEstimator, type DepthEstimateOptions } from './SpatialDepthEstimator';
import { SpatialStrokeCollection, type SpatialStroke } from './SpatialStroke';

export interface SpatialDrawingStatus {
  drawing: boolean;
  outOfBounds: boolean;
  tipWorld: THREE.Vector3 | null;
  depthMm: number | null;
  currentPointCount: number;
  strokeFinished: SpatialStroke | null;
}

/**
 * Right hand = drawing hand. Pinch starts/stops a spatial stroke; landmark 8
 * is recorded as a world-space Vector3. Left-hand frame changes only affect
 * newly recorded points; historical points keep their original world coordinates.
 */
export class SpatialDrawingManager {
  readonly strokes = new SpatialStrokeCollection();
  readonly depthEstimator = new SpatialDepthEstimator();
  private readonly mapper = new SpatialCoordinateMapper();
  private readonly filter = new OneEuroFilter3D();
  private config: SpatialWorkspaceConfig = { ...DEFAULT_SPATIAL_WORKSPACE };
  private depthOptions: Partial<DepthEstimateOptions> = {};
  private lastWorld: THREE.Vector3 | null = null;
  private drawing = false;
  private outOfBounds = false;
  private tipWorld: THREE.Vector3 | null = null;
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
    this.strokes.clear();
    this.drawing = false;
    this.lastWorld = null;
    this.tipWorld = null;
    this.depthMm = null;
    this.depthEstimator.resetFilter();
  }

  finishStroke(): SpatialStroke | null {
    this.drawing = false;
    this.lastWorld = null;
    this.filter.reset();
    return this.strokes.finishStroke();
  }

  update(
    right: HandRuntimeState | null,
    frame: CoordinateFrame,
    nowMs: number,
    options: { minPointDistanceMm?: number; maxJumpMm?: number; confidence?: number } = {}
  ): SpatialDrawingStatus {
    const minDist = options.minPointDistanceMm ?? 1.2;
    const maxJump = options.maxJumpMm ?? 70;
    let finished: SpatialStroke | null = null;

    if (!right || !right.detected) {
      if (this.drawing && !right?.pinch.trackingLost) {
        finished = this.finishStroke();
      }
      return this.status(finished);
    }

    const tip = right.landmarks?.[8];
    if (!tip) {
      if (this.drawing) finished = this.finishStroke();
      return this.status(finished);
    }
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
    this.outOfBounds = mapped.outOfBounds;
    this.depthMm = mapped.depthMm;
    this.tipWorld = mapped.world;

    if (right.pinch.justStarted || (right.pinch.pinching && !this.drawing)) {
      this.filter.reset();
      this.drawing = true;
      this.lastWorld = null;
    }

    if (right.pinch.pinching && this.drawing) {
      const filtered = this.filter.filter(mapped.world, nowMs / 1000);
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

    return this.status(finished);
  }

  private status(finished: SpatialStroke | null): SpatialDrawingStatus {
    return {
      drawing: this.drawing,
      outOfBounds: this.outOfBounds,
      tipWorld: this.tipWorld?.clone() ?? null,
      depthMm: this.depthMm,
      currentPointCount: this.strokes.current?.points.length ?? 0,
      strokeFinished: finished
    };
  }
}

export { DEFAULT_SPATIAL_WORKSPACE };
