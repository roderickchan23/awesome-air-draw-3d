import type { Point2D } from '../utils/Constants';
import { computeBounds, distance } from '../utils/MathUtils';
import type { RenderOverlay } from './DrawingState';

const COLORS = {
  background: '#0d141c',
  gridMinor: '#1b2836',
  gridMajor: '#26394b',
  center: '#3c5a74',
  stroke: '#4fd1c5',
  selected: '#f6ad55',
  active: '#63b3ed',
  processed: '#f687b3',
  fingertip: '#f7fafc',
  pinch: '#f56565',
  trackingLost: '#f6ad55',
  bbox: '#718096'
};

export class CanvasRenderer {
  private ctx: CanvasRenderingContext2D;
  private width = 0;
  private height = 0;

  constructor(public readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法获取 Canvas 2D 绘图上下文。');
    this.ctx = ctx;
    this.resize();
  }

  get logicalWidth(): number {
    return this.width;
  }

  get logicalHeight(): number {
    return this.height;
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    this.width = w;
    this.height = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private toPx(p: Point2D): Point2D {
    return { x: p.x * this.width, y: p.y * this.height };
  }

  private drawPath(points: readonly Point2D[], color: string, lineWidth: number, closed = false): void {
    if (points.length < 2) return;
    const ctx = this.ctx;
    ctx.beginPath();
    const first = this.toPx(points[0]);
    ctx.moveTo(first.x, first.y);
    for (let i = 1; i < points.length; i++) {
      const p = this.toPx(points[i]);
      ctx.lineTo(p.x, p.y);
    }
    if (closed) ctx.closePath();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  private drawGrid(showGrid: boolean, showCenterLines: boolean, transparent: boolean): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);
    if (!transparent) {
      ctx.fillStyle = COLORS.background;
      ctx.fillRect(0, 0, this.width, this.height);
    }
    const step = 40;
    if (showGrid) {
      for (let x = 0; x <= this.width; x += step) {
        ctx.strokeStyle = x % (step * 5) === 0 ? COLORS.gridMajor : COLORS.gridMinor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, this.height);
        ctx.stroke();
      }
      for (let y = 0; y <= this.height; y += step) {
        ctx.strokeStyle = y % (step * 5) === 0 ? COLORS.gridMajor : COLORS.gridMinor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(this.width, y + 0.5);
        ctx.stroke();
      }
    }
    if (showCenterLines) {
      ctx.strokeStyle = COLORS.center;
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(this.width / 2 + 0.5, 0);
      ctx.lineTo(this.width / 2 + 0.5, this.height);
      ctx.moveTo(0, this.height / 2 + 0.5);
      ctx.lineTo(this.width, this.height / 2 + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  render(
    strokes: readonly (readonly Point2D[])[],
    activeStroke: readonly Point2D[] | null,
    selectedIndex: number,
    overlay: RenderOverlay
  ): void {
    if (this.width !== this.canvas.clientWidth || this.height !== this.canvas.clientHeight) {
      this.resize();
    }
    const ctx = this.ctx;
    this.drawGrid(overlay.showGrid, overlay.showCenterLines, overlay.overlayMode ?? false);

    const effectiveSelected = selectedIndex >= 0 ? selectedIndex : strokes.length - 1;
    strokes.forEach((stroke, index) => {
      const closed = stroke.length > 2 && distance(stroke[0], stroke[stroke.length - 1]) < 1e-6;
      const color = index === effectiveSelected ? COLORS.selected : COLORS.stroke;
      this.drawPath(stroke, color, index === effectiveSelected ? 2.6 : 2.0, closed);
      if (overlay.showMarkers && stroke.length > 0) {
        const start = this.toPx(stroke[0]);
        const end = this.toPx(stroke[stroke.length - 1]);
        ctx.fillStyle = '#68d391';
        ctx.beginPath();
        ctx.arc(start.x, start.y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#fc8181';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(end.x, end.y, 4, 0, Math.PI * 2);
        ctx.stroke();
      }
    });

    if (activeStroke) {
      this.drawPath(activeStroke, COLORS.active, 2.6);
    }

    if (overlay.processedPreview && overlay.processedPreview.length >= 2) {
      const closed = distance(
        overlay.processedPreview[0],
        overlay.processedPreview[overlay.processedPreview.length - 1]
      ) < 1e-6;
      this.drawPath(overlay.processedPreview, COLORS.processed, 2.2, closed);
    }

    if (overlay.closureGapLine) {
      const { from, to } = overlay.closureGapLine;
      ctx.strokeStyle = COLORS.selected;
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(from.x * this.width, from.y * this.height);
      ctx.lineTo(to.x * this.width, to.y * this.height);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (overlay.fingertip) {
      const p = this.toPx(overlay.fingertip);
      const lost = overlay.trackingLost ?? false;
      ctx.fillStyle = lost ? COLORS.trackingLost : (overlay.pinching ? COLORS.pinch : COLORS.fingertip);
      ctx.strokeStyle = '#0d141c';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, overlay.pinching ? 8 : 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (overlay.pinching) {
        ctx.strokeStyle = lost ? COLORS.trackingLost : COLORS.pinch;
        ctx.lineWidth = 1.5;
        if (lost) ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
        ctx.stroke();
        if (lost) ctx.setLineDash([]);
      }
    }

    if (overlay.showRawOverlay && strokes.length > 0) {
      const bounds = computeBounds(strokes[effectiveSelected] ?? strokes[0]);
      const x = bounds.minX * this.width;
      const y = bounds.minY * this.height;
      ctx.strokeStyle = COLORS.bbox;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(x, y, bounds.width * this.width, bounds.height * this.height);
      ctx.setLineDash([]);
    }
  }
}
