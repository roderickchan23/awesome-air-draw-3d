import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { HAND_CONNECTIONS, LANDMARK_INDEX_TIP, LANDMARK_THUMB_TIP } from '../utils/Constants';
import type { DetectedHand } from './BimanualTypes';

export class SkeletonRenderer {
  private ctx: CanvasRenderingContext2D;
  private width = 0;
  private height = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('骨架叠加画布不可用。');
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

  /** Backward-compatible single-hand rendering. */
  render(landmarks: readonly NormalizedLandmark[] | null, mirror: boolean, visible: boolean): void {
    if (this.width !== this.canvas.clientWidth || this.height !== this.canvas.clientHeight) {
      this.resize();
    }
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);
    if (!landmarks || !visible) return;
    this.drawHand(landmarks, mirror, 'rgba(79, 209, 197, 0.85)', null);
  }

  /** Draws both hands with distinct colors and explicit L/R labels. */
  renderHands(hands: readonly DetectedHand[], mirror: boolean, visible: boolean): void {
    if (this.width !== this.canvas.clientWidth || this.height !== this.canvas.clientHeight) {
      this.resize();
    }
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);
    if (!visible) return;
    for (const hand of hands) {
      const color = hand.handedness === 'Left' ? 'rgba(79, 209, 197, 0.9)' : 'rgba(246, 173, 85, 0.9)';
      this.drawHand(hand.landmarks, mirror, color, hand.handedness);
    }
  }

  private drawHand(
    landmarks: readonly NormalizedLandmark[],
    mirror: boolean,
    strokeColor: string,
    label: 'Left' | 'Right' | null
  ): void {
    const ctx = this.ctx;
    const map = (lm: NormalizedLandmark): { x: number; y: number } => ({
      x: (mirror ? 1 - lm.x : lm.x) * this.width,
      y: lm.y * this.height
    });
    const pts = landmarks.map(map);

    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 2;
    for (const [a, b] of HAND_CONNECTIONS) {
      ctx.beginPath();
      ctx.moveTo(pts[a].x, pts[a].y);
      ctx.lineTo(pts[b].x, pts[b].y);
      ctx.stroke();
    }
    for (let i = 0; i < pts.length; i++) {
      ctx.fillStyle = i === LANDMARK_INDEX_TIP ? '#63b3ed' :
        i === LANDMARK_THUMB_TIP ? '#f6ad55' : '#e2e8f0';
      ctx.beginPath();
      ctx.arc(pts[i].x, pts[i].y, i === LANDMARK_INDEX_TIP || i === LANDMARK_THUMB_TIP ? 5 : 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (label && pts.length > 9) {
      const wrist = pts[0];
      ctx.font = '600 12px system-ui, sans-serif';
      ctx.fillStyle = strokeColor;
      ctx.fillText(label === 'Left' ? '左手 L' : '右手 R', wrist.x + 8, wrist.y + 14);
    }
  }
}
