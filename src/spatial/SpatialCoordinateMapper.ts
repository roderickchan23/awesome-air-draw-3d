import * as THREE from 'three';
import { clamp } from '../utils/MathUtils';
import type { CoordinateFrame } from './CoordinateFrame';
import type { SpatialDepthEstimator, DepthEstimateOptions } from './SpatialDepthEstimator';

export interface SpatialWorkspaceConfig {
  widthMm: number;
  heightMm: number;
  depthMm: number;
  nearBoundaryMm: number;
  farBoundaryMm: number;
  depthSensitivity: number;
  mirrorDisplay: boolean;
}

export const DEFAULT_SPATIAL_WORKSPACE: SpatialWorkspaceConfig = {
  widthMm: 300,
  heightMm: 200,
  depthMm: 200,
  nearBoundaryMm: 10,
  farBoundaryMm: 200,
  depthSensitivity: 1,
  mirrorDisplay: true
};

export interface SpatialPointResult {
  /** Calibrated camera-space point in mm, centered on the workspace. */
  camera: THREE.Vector3;
  /** Final Three.js world point after the user coordinate frame transform. */
  world: THREE.Vector3;
  outOfBounds: boolean;
  depthMm: number;
  approximateDepth: true;
}

/**
 * Unified chain:
 * MediaPipe normalized -> Camera Coordinates -> Calibrated Workspace Coordinates
 * -> User Coordinate Frame -> Three.js World Coordinates.
 *
 * X = left/right, Y = up/down, Z = front/back (approximate, calibrated).
 * Historical points are stored in world coordinates and never re-transformed
 * when the left hand rotates the frame.
 */
export class SpatialCoordinateMapper {
  map(
    tip: { x: number; y: number },
    palmWidth: number,
    facingFactor: number,
    estimator: SpatialDepthEstimator,
    frame: CoordinateFrame,
    timestampMs: number,
    config: SpatialWorkspaceConfig,
    depthOptions: Partial<DepthEstimateOptions> = {}
  ): SpatialPointResult {
    const displayX = config.mirrorDisplay ? 1 - tip.x : tip.x;
    const halfW = config.widthMm / 2;
    const halfH = config.heightMm / 2;
    const rawX = (displayX - 0.5) * config.widthMm;
    const rawY = (0.5 - tip.y) * config.heightMm;
    const outX = Math.abs(rawX) > halfW;
    const outY = Math.abs(rawY) > halfH;

    const estimate = estimator.estimate(palmWidth, facingFactor, timestampMs, {
      nearBoundaryMm: config.nearBoundaryMm,
      farBoundaryMm: config.farBoundaryMm,
      depthSensitivity: config.depthSensitivity,
      ...depthOptions
    });
    const outZ = estimate.clamped;
    const camera = new THREE.Vector3(
      clamp(rawX, -halfW, halfW),
      clamp(rawY, -halfH, halfH),
      estimate.depthMm - config.depthMm / 2
    );
    return {
      camera,
      world: frame.toWorld(camera),
      outOfBounds: outX || outY || outZ,
      depthMm: estimate.depthMm,
      approximateDepth: true
    };
  }
}
