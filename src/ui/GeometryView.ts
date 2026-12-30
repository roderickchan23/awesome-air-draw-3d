import type { ProcessedContour } from '../geometry/ContourProcessor';
import type { ScaledContour } from '../geometry/GeometryScaler';
import type { Point2D } from '../utils/Constants';
import { computeBounds, distance } from '../utils/MathUtils';

export interface GeometryViewOptions {
  showGrid: boolean;
  showRawOverlay: boolean;
}

export class GeometryView {
  private ctx: CanvasRenderingContext2D;
  private width = 0;
  private height = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('二维几何画布不可用。');
    this.ctx = ctx;
    this.resize();
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(1, Math.round(rect.width));
    this.height = Math.max(1, Math.round(rect.height));
    this.canvas.width = Math.round(this.width * dpr);
    this.canvas.height = Math.round(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  render(
    processed: ProcessedContour | null,
    scaled: ScaledContour | null,
    rawStroke: readonly Point2D[] | null,
    options: GeometryViewOptions
  ): void {
    if (this.width !== this.canvas.clientWidth || this.height !== this.canvas.clientHeight) {
      this.resize();
    }
    const ctx = this.ctx;
    ctx.fillStyle = '#f7f9fc';
    ctx.fillRect(0, 0, this.width, this.height);

    if (options.showGrid) {
      ctx.strokeStyle = '#dfe6ee';
      ctx.lineWidth = 1;
      for (let x = 0; x <= this.width; x += 32) {
        ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, this.height); ctx.stroke();
      }
      for (let y = 0; y <= this.height; y += 32) {
        ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(this.width, y + 0.5); ctx.stroke();
      }
      ctx.strokeStyle = '#b6c4d2';
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(this.width / 2, 0); ctx.lineTo(this.width / 2, this.height);
      ctx.moveTo(0, this.height / 2); ctx.lineTo(this.width, this.height / 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (!processed || processed.points.length < 2) {
      ctx.fillStyle = '#64748b';
      ctx.font = '13px "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无轮廓 — 请在步骤 2 绘图或加载演示图形', this.width / 2, this.height / 2);
      ctx.textAlign = 'left';
      return;
    }

    const points = processed.points;
    const bounds = computeBounds(points);
    const margin = 70;
    const usableW = Math.max(10, this.width - margin * 2);
    const usableH = Math.max(10, this.height - margin * 2);
    const scale = Math.min(usableW / Math.max(bounds.width, 1e-4), usableH / Math.max(bounds.height, 1e-4));
    const offsetX = (this.width - bounds.width * scale) / 2 - bounds.minX * scale;
    const offsetY = (this.height - bounds.height * scale) / 2 - bounds.minY * scale;
    const toPx = (p: Point2D): Point2D => ({ x: p.x * scale + offsetX, y: p.y * scale + offsetY });

    if (options.showRawOverlay && rawStroke && rawStroke.length >= 2) {
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      const first = toPx(rawStroke[0]);
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < rawStroke.length; i++) {
        const p = toPx(rawStroke[i]);
        ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Bounding box
    const boxMin = toPx({ x: bounds.minX, y: bounds.minY });
    const boxMax = toPx({ x: bounds.maxX, y: bounds.maxY });
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.strokeRect(boxMin.x, boxMin.y, boxMax.x - boxMin.x, boxMax.y - boxMin.y);
    ctx.setLineDash([]);

    // Processed contour
    ctx.strokeStyle = processed.validation.valid ? '#2563eb' : '#dc2626';
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    const p0 = toPx(points[0]);
    ctx.moveTo(p0.x, p0.y);
    for (let i = 1; i < points.length; i++) {
      const p = toPx(points[i]);
      ctx.lineTo(p.x, p.y);
    }
    if (processed.closed) ctx.closePath();
    ctx.stroke();

    // Closure gap warning line
    if (!processed.closed && points.length >= 2) {
      const a = toPx(points[0]);
      const b = toPx(points[points.length - 1]);
      ctx.strokeStyle = '#d97706';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#b45309';
      ctx.font = '12px "Segoe UI", sans-serif';
      ctx.fillText(`未闭合缺口 ≈ ${(distance(points[0], points[points.length - 1]) * 100).toFixed(1)} mm`, a.x + 8, (a.y + b.y) / 2);
    }

    // Start / end markers
    const start = toPx(points[0]);
    const end = toPx(points[points.length - 1]);
    ctx.fillStyle = '#16a34a';
    ctx.beginPath(); ctx.arc(start.x, start.y, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 1.8;
    ctx.beginPath(); ctx.arc(end.x, end.y, 4.5, 0, Math.PI * 2); ctx.stroke();

    // Dimension annotations (target mm)
    const widthMm = scaled?.targetWidthMm ?? bounds.width * 100;
    const heightMm = scaled?.targetHeightMm ?? bounds.height * 100;
    ctx.strokeStyle = '#334155';
    ctx.fillStyle = '#0f172a';
    ctx.lineWidth = 1;
    ctx.font = '12px "Consolas", monospace';
    const dimY = boxMin.y - 22;
    ctx.beginPath();
    ctx.moveTo(boxMin.x, dimY); ctx.lineTo(boxMax.x, dimY);
    ctx.moveTo(boxMin.x, dimY - 4); ctx.lineTo(boxMin.x, dimY + 4);
    ctx.moveTo(boxMax.x, dimY - 4); ctx.lineTo(boxMax.x, dimY + 4);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillText(`X = ${widthMm.toFixed(1)} mm`, (boxMin.x + boxMax.x) / 2, dimY - 6);

    const dimX = boxMax.x + 22;
    ctx.beginPath();
    ctx.moveTo(dimX, boxMin.y); ctx.lineTo(dimX, boxMax.y);
    ctx.moveTo(dimX - 4, boxMin.y); ctx.lineTo(dimX + 4, boxMin.y);
    ctx.moveTo(dimX - 4, boxMax.y); ctx.lineTo(dimX + 4, boxMax.y);
    ctx.stroke();
    ctx.save();
    ctx.translate(dimX + 14, (boxMin.y + boxMax.y) / 2);
    ctx.rotate(Math.PI / 2);
    ctx.fillText(`Y = ${heightMm.toFixed(1)} mm`, 0, 0);
    ctx.restore();
    ctx.textAlign = 'left';

    if (scaled) {
      ctx.fillStyle = '#475569';
      ctx.font = '11px "Consolas", monospace';
      ctx.fillText(
        `原始尺寸：${scaled.originalWidthMm.toFixed(1)} × ${scaled.originalHeightMm.toFixed(1)} mm  |  缩放 X=${scaled.scaleX.toFixed(3)}  Y=${scaled.scaleY.toFixed(3)}`,
        16, this.height - 16
      );
    }
  }
}
