import type { CoordinateMapper } from '../camera/CoordinateMapper';
import type { PinchState } from '../camera/GestureDetector';
import { OneEuroFilter2D } from '../geometry/OneEuroFilter';
import type { Point2D } from '../utils/Constants';
import { distance } from '../utils/MathUtils';
import { CanvasRenderer } from './CanvasRenderer';
import type { DrawingStatus, RenderOverlay } from './DrawingState';
import { StrokeManager } from './StrokeManager';

export type DemoShapeKind = 'circle' | 'leaf' | 'polygon';

export interface DrawingSettings {
  minCutoff: number;
  beta: number;
  dCutoff: number;
  minPointDistance: number;
  showGrid: boolean;
  showCenterLines: boolean;
  showRawOverlay: boolean;
  showMarkers: boolean;
}

const DEFAULT_DRAWING_SETTINGS: DrawingSettings = {
  minCutoff: 1.2,
  beta: 0.05,
  dCutoff: 1.0,
  minPointDistance: 0.004,
  showGrid: true,
  showCenterLines: true,
  showRawOverlay: false,
  showMarkers: true
};

/** Deterministic pseudo-random jitter so demo strokes resemble real hand input. */
function jitter(i: number, amplitude: number): number {
  const v = Math.sin(i * 12.9898) * 43758.5453;
  return ((v - Math.floor(v)) * 2 - 1) * amplitude;
}

export function generateDemoShape(kind: DemoShapeKind): Point2D[] {
  const points: Point2D[] = [];
  if (kind === 'circle') {
    for (let i = 0; i <= 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      const r = 0.24 + jitter(i, 0.008);
      points.push({ x: 0.5 + Math.cos(a) * r, y: 0.5 + Math.sin(a) * r * 0.92 });
    }
  } else if (kind === 'leaf') {
    for (let i = 0; i <= 120; i++) {
      const t = (i / 120) * Math.PI * 2;
      // Parametric leaf-like contour with pointed tips at t=0 and t=PI.
      const x = 0.5 + 0.32 * Math.cos(t) * (0.72 + 0.28 * Math.sin(t) ** 2);
      const y = 0.5 + 0.22 * Math.sin(t) * (1 - 0.35 * Math.cos(t));
      points.push({ x: x + jitter(i, 0.004), y: y + jitter(i, 0.004) });
    }
  } else {
    const vertices: Point2D[] = [
      { x: 0.24, y: 0.28 }, { x: 0.46, y: 0.18 }, { x: 0.74, y: 0.26 },
      { x: 0.80, y: 0.52 }, { x: 0.64, y: 0.78 }, { x: 0.36, y: 0.82 },
      { x: 0.20, y: 0.60 }
    ];
    for (let i = 0; i < vertices.length; i++) {
      const a = vertices[i];
      const b = vertices[(i + 1) % vertices.length];
      for (let s = 0; s < 16; s++) {
        const t = s / 16;
        points.push({
          x: a.x + (b.x - a.x) * t + jitter(i * 16 + s, 0.003),
          y: a.y + (b.y - a.y) * t + jitter(i * 16 + s + 7, 0.003)
        });
      }
    }
    points.push({ ...points[0] });
  }
  return points;
}

export class DrawingManager {
  readonly strokes = new StrokeManager();
  private settings: DrawingSettings = { ...DEFAULT_DRAWING_SETTINGS };
  private filter = new OneEuroFilter2D();
  private fingertip: Point2D | null = null;
  private paused = false;
  private handDetected = false;
  private pinchDetected = false;
  private trackingLost = false;
  private lossRecoveryCount = 0;
  private inputSource: 'camera' | 'mouse' | 'demo' = 'camera';
  private mouseDrawing = false;
  private processedPreview: Point2D[] | null = null;
  private closureGapLine: { from: Point2D; to: Point2D } | null = null;
  private lastPointTime = 0;
  /** Maximum normalized jump tolerated when resuming after a brief tracking loss. */
  private readonly resumeJumpLimit = 0.12;
  private overlayMode = true;
  private onChange?: () => void;

  constructor(
    private readonly renderer: CanvasRenderer,
    private readonly mapper: CoordinateMapper,
    onChange?: () => void
  ) {
    this.onChange = onChange;
    this.configure(this.settings);
    this.bindPointerEvents();
  }

  configure(settings: Partial<DrawingSettings>): void {
    this.settings = { ...this.settings, ...settings };
    this.filter.configure(this.settings.minCutoff, this.settings.beta, this.settings.dCutoff);
    this.render();
  }

  getOptions(): DrawingSettings {
    return { ...this.settings };
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused && this.strokes.currentStroke) {
      this.strokes.finishStroke();
      this.filter.reset();
      this.onChange?.();
    }
    this.render();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  resetFilters(): void {
    this.filter.reset();
  }

  /** Processes one camera frame with the fingertip position (normalized display coords). */
  handleCameraFrame(
    rawIndexTip: Point2D | null,
    pinch: PinchState,
    timestampMs: number,
    stale = false
  ): void {
    // Never let a camera frame interrupt an active mouse stroke.
    if (this.mouseDrawing) return;
    const wasTrackingLost = this.trackingLost;
    this.handDetected = pinch.handDetected;
    this.pinchDetected = pinch.pinching;
    this.trackingLost = pinch.trackingLost || (stale && this.strokes.currentStroke !== null);
    const timeSec = timestampMs / 1000;
    this.fingertip = rawIndexTip;

    if (pinch.trackingLost) {
      // Brief detection drop: hold the stroke open without adding fabricated points.
      this.render();
      return;
    }

    if (!rawIndexTip || !pinch.handDetected) {
      // Genuine loss: terminate camera strokes immediately; never bridge the gap.
      this.trackingLost = false;
      if (this.inputSource === 'camera' && this.strokes.currentStroke) {
        this.strokes.finishStroke();
        this.filter.reset();
        this.onChange?.();
      }
      this.render();
      return;
    }

    if (this.trackingLost) {
      // Stale held landmarks from HandTracker: keep the stroke open, skip point insertion.
      this.render();
      return;
    }

    if (this.inputSource === 'mouse' && !this.strokes.currentStroke) {
      this.inputSource = 'camera';
    }
    if (this.paused) {
      this.render();
      return;
    }

    const filtered = this.filter.filter(rawIndexTip.x, rawIndexTip.y, timeSec);
    if (pinch.justStarted) {
      this.inputSource = 'camera';
      this.filter.reset();
      const start = this.filter.filter(rawIndexTip.x, rawIndexTip.y, timeSec);
      this.strokes.beginStroke(start);
      this.lastPointTime = timeSec;
    } else if (pinch.pinching) {
      const active = this.strokes.currentStroke;
      if (wasTrackingLost && active && active.length > 0) {
        const last = active[active.length - 1];
        if (distance(last, filtered) > this.resumeJumpLimit) {
          // Re-acquired hand far away: end the old stroke rather than draw a bridging line.
          this.strokes.finishStroke();
          this.filter.reset();
          this.onChange?.();
          this.render();
          return;
        }
        this.lossRecoveryCount++;
      }
      if (active && active.length > 0) {
        const last = active[active.length - 1];
        if (
          distance(last, filtered) >= this.settings.minPointDistance &&
          timeSec - this.lastPointTime >= 0.008
        ) {
          this.strokes.appendPoint(filtered);
          this.lastPointTime = timeSec;
        }
      }
    } else if (pinch.justReleased && this.strokes.currentStroke) {
      this.strokes.finishStroke();
      this.filter.reset();
      this.onChange?.();
    }
    this.render();
  }

  /** Mouse fallback drawing; works independently of the camera. */
  private bindPointerEvents(): void {
    const canvas = this.renderer.canvas;
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic or already-released pointer */ }
      const p = this.mapper.fromPointerEvent(e, canvas);
      this.inputSource = 'mouse';
      this.fingertip = p;
      this.pinchDetected = true;
      this.filter.reset();
      this.mouseDrawing = true;
      if (!this.paused) {
        this.strokes.beginStroke(p);
      }
      this.render();
    });
    canvas.addEventListener('pointermove', (e) => {
      const p = this.mapper.fromPointerEvent(e, canvas);
      this.fingertip = p;
      if (!this.mouseDrawing || this.paused) {
        this.render();
        return;
      }
      const filtered = this.filter.filter(p.x, p.y, performance.now() / 1000);
      const active = this.strokes.currentStroke;
      if (active && active.length > 0) {
        const last = active[active.length - 1];
        if (distance(last, filtered) >= this.settings.minPointDistance) {
          this.strokes.appendPoint(filtered);
        }
      }
      this.render();
    });
    const end = () => {
      if (!this.mouseDrawing) return;
      this.mouseDrawing = false;
      this.pinchDetected = false;
      this.filter.reset();
      if (this.strokes.currentStroke) {
        this.strokes.finishStroke();
        this.onChange?.();
      }
      this.render();
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', () => {
      if (!this.mouseDrawing) {
        this.fingertip = null;
        this.render();
      }
    });
  }

  undo(): void {
    this.strokes.undo();
    this.filter.reset();
    this.onChange?.();
    this.render();
  }

  redo(): void {
    this.strokes.redo();
    this.filter.reset();
    this.onChange?.();
    this.render();
  }

  clear(): void {
    this.strokes.clear();
    this.processedPreview = null;
    this.closureGapLine = null;
    this.filter.reset();
    this.onChange?.();
    this.render();
  }

  deleteSelectedStroke(): void {
    this.strokes.deleteSelectedStroke();
    this.processedPreview = null;
    this.closureGapLine = null;
    this.onChange?.();
    this.render();
  }

  finishStroke(): void {
    if (this.strokes.currentStroke) {
      this.strokes.finishStroke();
      this.filter.reset();
      this.onChange?.();
      this.render();
    }
  }

  /** Explicitly closes the selected stroke with a straight closing segment. */
  closeSelectedStroke(): boolean {
    const stroke = this.strokes.selectedStroke;
    if (!stroke || stroke.length < 3) return false;
    if (distance(stroke[0], stroke[stroke.length - 1]) < 1e-6) return true;
    this.strokes.replaceSelectedStroke([...stroke, { ...stroke[0] }]);
    this.onChange?.();
    this.render();
    return true;
  }

  loadDemo(kind: DemoShapeKind): void {
    this.inputSource = 'demo';
    this.strokes.loadStrokes([generateDemoShape(kind)]);
    this.processedPreview = null;
    this.closureGapLine = null;
    this.onChange?.();
    this.render();
  }

  resetDemo(): void {
    this.clear();
    this.inputSource = 'camera';
  }

  setProcessedPreview(points: Point2D[] | null, gapLine?: { from: Point2D; to: Point2D } | null): void {
    this.processedPreview = points;
    this.closureGapLine = gapLine ?? null;
    this.render();
  }

  getStatus(): DrawingStatus {
    const current = this.strokes.currentStroke;
    let length = 0;
    if (current) {
      for (let i = 1; i < current.length; i++) length += distance(current[i - 1], current[i]);
    }
    return {
      active: !this.paused,
      paused: this.paused,
      handDetected: this.handDetected,
      pinchDetected: this.pinchDetected,
      trackingLost: this.trackingLost,
      lossRecoveryCount: this.lossRecoveryCount,
      strokeCount: this.strokes.strokeCount,
      selectedStrokeIndex: this.strokes.selectedStrokeIndex,
      recordedPoints: this.strokes.totalPoints,
      currentStrokeLength: length,
      fingertip: this.fingertip,
      inputSource: this.inputSource
    };
  }

  setOverlayMode(overlay: boolean): void {
    this.overlayMode = overlay;
    this.render();
  }

  render(): void {
    const overlay: RenderOverlay = {
      fingertip: this.fingertip,
      pinching: this.pinchDetected,
      trackingLost: this.trackingLost,
      processedPreview: this.processedPreview,
      showGrid: this.settings.showGrid,
      showCenterLines: this.settings.showCenterLines,
      showRawOverlay: this.settings.showRawOverlay,
      showMarkers: this.settings.showMarkers,
      overlayMode: this.overlayMode,
      closureGapLine: this.closureGapLine
    };
    this.renderer.render(
      this.strokes.committedStrokes,
      this.strokes.currentStroke,
      this.strokes.selectedStrokeIndex,
      overlay
    );
  }
}
