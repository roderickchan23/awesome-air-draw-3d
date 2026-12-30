import type { Point2D } from '../utils/Constants';

/**
 * Maps MediaPipe's normalized landmark coordinates to the drawing canvas' logical
 * coordinate system. The camera video is mirrored with CSS when mirror=true; applying
 * the same horizontal flip here guarantees the skeleton, fingertip and ink align exactly.
 *
 * Because the camera stage and drawing canvas share the same video aspect ratio,
 * Canvas_X = Normalized_X * Canvas_Width and Canvas_Y = Normalized_Y * Canvas_Height
 * hold without letterbox offset.
 */
export class CoordinateMapper {
  constructor(private mirror = true) {}

  setMirror(mirror: boolean): void {
    this.mirror = mirror;
  }

  get isMirrored(): boolean {
    return this.mirror;
  }

  /** Returns normalized display coordinates in [0, 1]. */
  mapNormalized(x: number, y: number): Point2D {
    return { x: this.mirror ? 1 - x : x, y };
  }

  /** Converts normalized display coordinates into logical canvas pixel coordinates. */
  toCanvasPixels(point: Point2D, width: number, height: number): Point2D {
    return { x: point.x * width, y: point.y * height };
  }

  /** Converts a DOM pointer event to normalized canvas coordinates. */
  fromPointerEvent(event: PointerEvent, canvas: HTMLCanvasElement): Point2D {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
    };
  }
}
