export interface Point2D {
  x: number;
  y: number;
}

export interface Bounds2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export type SmoothingMode = 'low' | 'medium' | 'high';
export type WorkspaceStage = 'capture' | 'draw' | 'design' | 'build';

export const MODEL_ASSET_PATH = 'models/hand_landmarker.task';
export const WASM_BASE_PATH = 'wasm';

/** Logical canvas width corresponding to 100 mm in the original reference frame. */
export const REFERENCE_CANVAS_WIDTH_MM = 100;

export interface AppSettings {
  pinchStartThreshold: number;
  pinchReleaseThreshold: number;
  minTrackingConfidence: number;
  handLossGraceMs: number;
  pinchStabilizeFrames: number;
  pinchSmoothing: number;
  autoCpuFallback: boolean;
  autoStopOnClosed: boolean;
  minCutoff: number;
  beta: number;
  dCutoff: number;
  minPointDistance: number;
  maxPointJump: number;
  rdpEpsilon: number;
  smoothingIntensity: number;
  smoothingMode: SmoothingMode;
  autoCloseThreshold: number;
  targetWidthMm: number;
  targetHeightMm: number;
  thicknessMm: number;
  aspectRatioLock: boolean;
  cameraResolution: '640x480' | '960x540';
  showSkeleton: boolean;
  showGrid: boolean;
  showCenterLines: boolean;
  showRawOverlay: boolean;
  mirrorCamera: boolean;
  delegate: 'GPU' | 'CPU';
  splitView: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  pinchStartThreshold: 0.28,
  pinchReleaseThreshold: 0.42,
  minTrackingConfidence: 0.35,
  handLossGraceMs: 350,
  pinchStabilizeFrames: 2,
  pinchSmoothing: 0.45,
  autoCpuFallback: true,
  autoStopOnClosed: true,
  minCutoff: 1.2,
  beta: 0.05,
  dCutoff: 1.0,
  minPointDistance: 0.004,
  maxPointJump: 0.12,
  rdpEpsilon: 0.0025,
  smoothingIntensity: 45,
  smoothingMode: 'medium' as SmoothingMode,
  autoCloseThreshold: 0.06,
  targetWidthMm: 80,
  targetHeightMm: 60,
  thicknessMm: 5,
  aspectRatioLock: false,
  cameraResolution: '640x480' as '640x480' | '960x540',
  showSkeleton: true,
  showGrid: true,
  showCenterLines: true,
  showRawOverlay: false,
  mirrorCamera: true,
  delegate: 'GPU' as 'GPU' | 'CPU',
  splitView: false
};

export const HAND_CONNECTIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];

export const LANDMARK_INDEX_TIP = 8;
export const LANDMARK_THUMB_TIP = 4;
export const LANDMARK_PALM_LEFT = 5;
export const LANDMARK_PALM_RIGHT = 17;
