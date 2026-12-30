import * as THREE from 'three';

export interface CameraProjectionOptions {
  /** 垂直视场角（度），默认 55。真实摄像头内参未知时的近似值。 */
  fovDeg?: number;
}

const DEFAULT_FOV_DEG = 55;
const BASE_VIDEO_HEIGHT = 1080;
const NEAR = 1;
const FAR = 2000;

/**
 * 虚拟透视相机投影模块：将 Three.js 虚拟相机与摄像头画面像素坐标对齐。
 *
 * 采用针孔相机模型：
 *   fy = fx = (videoH / 2) / tan(fovY / 2)
 *   cx = videoW / 2, cy = videoH / 2
 *
 * 相机空间约定与 Three.js 默认一致：相机位于原点，朝 -Z 方向观察，
 * up 为 (0, 1, 0)，即相机空间中 X 向右、Y 向上、Z 指向观察者背后。
 */
export class CameraProjection {
  readonly camera: THREE.PerspectiveCamera;

  private _fovDeg: number;

  constructor(videoAspect: number, options?: CameraProjectionOptions) {
    const fovDeg = options?.fovDeg ?? DEFAULT_FOV_DEG;
    this._fovDeg = fovDeg;

    this.camera = new THREE.PerspectiveCamera(
      fovDeg,
      videoAspect,
      NEAR,
      FAR,
    );
    this.camera.position.set(0, 0, 0);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(0, 0, -1);
    this.camera.updateProjectionMatrix();
  }

  /** 更新相机宽高比并刷新投影矩阵。 */
  setVideoAspect(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  /** 垂直视场角（度）。 */
  get fovDeg(): number {
    return this._fovDeg;
  }

  /** 以 1080 为基准高度计算的焦距（像素）。 */
  get focalLengthPx(): number {
    const fovYRad = THREE.MathUtils.degToRad(this._fovDeg);
    return (BASE_VIDEO_HEIGHT / 2) / Math.tan(fovYRad / 2);
  }

  /**
   * 视频像素坐标 + 深度(mm) → 相机空间坐标（mm）。
   *
   * 针孔模型：fx = fy = (videoH / 2) / tan(fovY / 2)；cx = videoW / 2；cy = videoH / 2。
   *   X_camera = (u - cx) * depth / fx
   *   Y_camera = -(v - cy) * depth / fy
   *   Z_camera = -depth
   *
   * depthMm 必须 > 0（内部 clamp 最小 1mm）；videoW / videoH 为实际视频分辨率像素。
   */
  cameraSpaceFromVideoPixel(
    uPx: number,
    vPx: number,
    depthMm: number,
    videoW: number,
    videoH: number,
  ): THREE.Vector3 {
    const safeDepth = Math.max(depthMm, 1);
    const fovYRad = THREE.MathUtils.degToRad(this._fovDeg);
    const f = (videoH / 2) / Math.tan(fovYRad / 2);
    const cx = videoW / 2;
    const cy = videoH / 2;

    const x = ((uPx - cx) * safeDepth) / f;
    const y = (-(vPx - cy) * safeDepth) / f;
    const z = -safeDepth;

    return new THREE.Vector3(x, y, z);
  }

  /**
   * 相机空间点（Z < 0）→ 视频像素坐标。Z >= 0 时返回 { uPx: -1, vPx: -1 }。
   */
  videoPixelFromCameraSpace(
    p: THREE.Vector3,
    videoW: number,
    videoH: number,
  ): { uPx: number; vPx: number } {
    if (p.z >= 0) {
      return { uPx: -1, vPx: -1 };
    }

    const depth = -p.z;
    const fovYRad = THREE.MathUtils.degToRad(this._fovDeg);
    const f = (videoH / 2) / Math.tan(fovYRad / 2);
    const cx = videoW / 2;
    const cy = videoH / 2;

    const uPx = (p.x * f) / depth + cx;
    const vPx = (-p.y * f) / depth + cy;

    return { uPx, vPx };
  }

  /**
   * 相机空间点 → NDC（-1 ~ 1，y 向上），使用 this.camera 的投影矩阵。
   * Z >= 0 返回 { x: 0, y: 0 }。
   */
  projectToNdc(p: THREE.Vector3): { x: number; y: number } {
    if (p.z >= 0) {
      return { x: 0, y: 0 };
    }

    const projected = p.clone().project(this.camera);
    return { x: projected.x, y: projected.y };
  }
}