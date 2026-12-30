import type { Point2D } from '../utils/Constants';

export interface DrawingStatus {
  active: boolean;
  paused: boolean;
  handDetected: boolean;
  pinchDetected: boolean;
  trackingLost: boolean;
  lossRecoveryCount: number;
  strokeCount: number;
  selectedStrokeIndex: number;
  recordedPoints: number;
  currentStrokeLength: number;
  fingertip: Point2D | null;
  inputSource: 'camera' | 'mouse' | 'demo';
}

export interface RenderOverlay {
  fingertip: Point2D | null;
  pinching: boolean;
  trackingLost: boolean;
  processedPreview: Point2D[] | null;
  showGrid: boolean;
  showCenterLines: boolean;
  showRawOverlay: boolean;
  showMarkers: boolean;
  /** When overlaying the camera feed, keep the drawing canvas background transparent. */
  overlayMode?: boolean;
  /** Dashed line showing the straight segment that would close an open contour. */
  closureGapLine?: { from: Point2D; to: Point2D } | null;
}
