/**
 * CameraOverlayMapper
 *
 * 纯数学坐标映射模块，不依赖任何第三方库。
 *
 * 背景：摄像头视频通过 CSS `object-fit`（`cover` / `contain`）显示在一个视口容器里，
 * MediaPipe 输出归一化 landmark（0~1）。当视频宽高比与视口宽高比不一致时，
 * 视频会被裁剪（cover）或留黑边（contain）。本模块负责正确处理缩放与裁剪偏移，
 * 使屏幕光标能精确对齐真实指尖。
 */

/** CSS object-fit 支持的两种模式 */
export type VideoFit = 'cover' | 'contain';

/** 视频在视口中的映射参数 */
export interface OverlayMapping {
  /** 显示像素 / 视频原始像素 */
  scale: number;
  /** 视频左上角在视口中的 CSS px 坐标（cover 时为负，contain 时为正） */
  offsetX: number;
  offsetY: number;
}

/** 尺寸为 0 时的安全默认值，避免除零 */
const SAFE_DEFAULT_SIZE = 1;

export class CameraOverlayMapper {
  private _mapping: OverlayMapping = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
  };

  /** 缓存的视口尺寸（CSS px），用于 screenToNdc */
  private _viewportW: number = SAFE_DEFAULT_SIZE;
  private _viewportH: number = SAFE_DEFAULT_SIZE;

  /** 缓存的视频原始尺寸 */
  private _videoW: number = SAFE_DEFAULT_SIZE;
  private _videoH: number = SAFE_DEFAULT_SIZE;

  /** 当前是否水平镜像 */
  private _mirrored: boolean = false;

  constructor() {
    this._mapping = { scale: 1, offsetX: 0, offsetY: 0 };
  }

  /**
   * 更新视口 / 视频尺寸与适配模式，并重新计算缓存 mapping。
   *
   * @param viewportW 视口宽度（CSS px）
   * @param viewportH 视口高度（CSS px）
   * @param videoW    视频原始宽度（像素）
   * @param videoH    视频原始高度（像素）
   * @param fit       CSS object-fit 模式
   * @param mirrored  是否水平镜像（前置摄像头通常为 true）
   */
  public update(
    viewportW: number,
    viewportH: number,
    videoW: number,
    videoH: number,
    fit: VideoFit,
    mirrored: boolean,
  ): void {
    const vw = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : SAFE_DEFAULT_SIZE;
    const vh = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : SAFE_DEFAULT_SIZE;
    const vidW = Number.isFinite(videoW) && videoW > 0 ? videoW : SAFE_DEFAULT_SIZE;
    const vidH = Number.isFinite(videoH) && videoH > 0 ? videoH : SAFE_DEFAULT_SIZE;

    this._viewportW = vw;
    this._viewportH = vh;
    this._videoW = vidW;
    this._videoH = vidH;
    this._mirrored = mirrored;

    const scaleX = vw / vidW;
    const scaleY = vh / vidH;

    let scale: number;
    if (fit === 'cover') {
      scale = Math.max(scaleX, scaleY);
    } else {
      scale = Math.min(scaleX, scaleY);
    }

    // 若因异常输入导致 scale 非有限正数，回退到安全值
    if (!Number.isFinite(scale) || scale <= 0) {
      scale = 1;
    }

    const offsetX = (vw - vidW * scale) / 2;
    const offsetY = (vh - vidH * scale) / 2;

    this._mapping = { scale, offsetX, offsetY };
  }

  /** 获取当前缓存的映射参数 */
  public get mapping(): OverlayMapping {
    return this._mapping;
  }

  /**
   * 归一化 landmark（0~1）→ 视口 CSS 像素坐标。
   * mirrored=true 时水平翻转（u = 1 - nx）。
   *
   * @param nx 归一化视频横坐标（0~1）
   * @param ny 归一化视频纵坐标（0~1）
   * @returns 视口 CSS 像素坐标
   */
  public landmarkToScreen(nx: number, ny: number): { x: number; y: number } {
    const u = this._mirrored ? 1 - nx : nx;
    const { scale, offsetX, offsetY } = this._mapping;
    const x = offsetX + u * this._videoW * scale;
    const y = offsetY + ny * this._videoH * scale;
    return { x, y };
  }

  /**
   * 视口 CSS 像素 → 归一化视频坐标（未镜像的原始视频坐标）。
   * 点落在视频显示区域外时返回 null。
   *
   * @param px 视口 CSS 横坐标
   * @param py 视口 CSS 纵坐标
   * @returns 归一化视频坐标 {u, v}，越界返回 null
   */
  public screenToVideo(px: number, py: number): { u: number; v: number } | null {
    if (!this.isInsideVideo(px, py)) {
      return null;
    }

    const { scale, offsetX, offsetY } = this._mapping;
    // 先还原成镜像前的归一化视频坐标
    let u = (px - offsetX) / (this._videoW * scale);
    const v = (py - offsetY) / (this._videoH * scale);

    if (this._mirrored) {
      u = 1 - u;
    }

    return { u, v };
  }

  /**
   * 视口 CSS 像素 → Three.js NDC（x/y ∈ [-1,1]，y 向上）。
   * 基于当前视口尺寸。
   *
   * @param px 视口 CSS 横坐标
   * @param py 视口 CSS 纵坐标
   * @returns NDC 坐标 {x, y}
   */
  public screenToNdc(px: number, py: number): { x: number; y: number } {
    const x = (px / this._viewportW) * 2 - 1;
    const y = 1 - (py / this._viewportH) * 2;
    return { x, y };
  }

  /**
   * 判断视口 CSS 像素点是否落在视频实际显示区域内。
   *
   * @param px 视口 CSS 横坐标
   * @param py 视口 CSS 纵坐标
   * @returns 是否在视频显示区域内
   */
  public isInsideVideo(px: number, py: number): boolean {
    const { scale, offsetX, offsetY } = this._mapping;
    const displayW = this._videoW * scale;
    const displayH = this._videoH * scale;

    if (!Number.isFinite(displayW) || !Number.isFinite(displayH)) {
      return false;
    }

    return (
      px >= offsetX &&
      px <= offsetX + displayW &&
      py >= offsetY &&
      py <= offsetY + displayH
    );
  }
}