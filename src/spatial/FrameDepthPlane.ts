import * as THREE from 'three';

/**
 * V2.4 双手耦合空间绘制：坐标系附着的深度平面（纯数学，无 DOM / WebGL 依赖）。
 *
 * 旧模型（V2.3 及之前）：
 *   屏幕笔尖 → 相机射线 → 与「全局 z = 常数」平面求交 → 世界点
 *   → 坐标系旋转不会改变笔尖的世界位置（左手转动坐标系时右手静止 = 画面静止）。
 *
 * 新模型（V2.4）：
 *   坐标系姿态 M_axis(t) = [R_axis(t), T_axis(t)]
 *   深度平面附着在坐标系上：
 *     planeOrigin(t) = T_axis(t) + R_axis(t) · (0, 0, depthLocal(t))
 *     planeNormal(t) = R_axis(t) · (0, 0, 1)
 *   屏幕笔尖 → 相机射线 → 与该运动平面求交 → 世界点
 *   → 世界点同时依赖：右手屏幕位置、估计深度、坐标系位置与朝向。
 *   → 右手静止 + 坐标系转动（倾斜）时笔尖在世界中移动 → 产生真实的空间轨迹。
 *
 * 不变量：世界点经相机投影后严格回到笔尖屏幕像素（光标始终贴住指尖）。
 */

export interface FramePose {
  quaternion: THREE.Quaternion;
  origin: THREE.Vector3;
}

export interface DepthPlane {
  origin: THREE.Vector3;
  normal: THREE.Vector3;
}

export interface CameraRay {
  origin: THREE.Vector3;
  direction: THREE.Vector3;
}

/** 屏幕 CSS 像素 → 相机射线（由调用方提供，例如 CameraOverlayWorkspace.rayFromScreen）。 */
export type ScreenRayFn = (screen: { x: number; y: number }) => CameraRay | null;

/** 射线方向与平面法线夹角余弦低于该值时视为「几乎平行」，放弃求交。 */
export const MIN_RAY_PLANE_COS = 1e-3;

export interface RayPlaneOptions {
  /** |dir·n| 下限；低于该值返回 null（避免极端坐标）。 */
  minCos?: number;
  /** 允许的最大射线参数 t（相机到交点的距离，mm）；超出返回 null。 */
  maxDistance?: number;
}

/**
 * 坐标系姿态 + 坐标系局部深度（mm，沿坐标系自身 +Z）→ 世界空间深度平面。
 * 坐标系为单位姿态时退化为「全局 z = depthLocal」平面（与旧实现完全一致）。
 */
export function frameDepthPlane(pose: FramePose, depthLocalMm: number): DepthPlane {
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(pose.quaternion).normalize();
  const origin = new THREE.Vector3(0, 0, depthLocalMm).applyQuaternion(pose.quaternion).add(pose.origin);
  return { origin, normal };
}

/**
 * 射线与平面求交。
 * 平行（|dir·n| < minCos）、背向（t ≤ 0）、非有限或超出 maxDistance 时返回 null，
 * 由调用方决定「本帧不采样」，绝不产生极端坐标或断线。
 */
export function intersectRayWithPlane(
  ray: CameraRay,
  plane: DepthPlane,
  options: RayPlaneOptions = {}
): THREE.Vector3 | null {
  const minCos = options.minCos ?? MIN_RAY_PLANE_COS;
  const denom = ray.direction.dot(plane.normal);
  if (!Number.isFinite(denom) || Math.abs(denom) < minCos) return null;
  const t = plane.origin.clone().sub(ray.origin).dot(plane.normal) / denom;
  if (!Number.isFinite(t) || t <= 1e-6) return null;
  if (options.maxDistance !== undefined && t > options.maxDistance) return null;
  const p = ray.origin.clone().addScaledVector(ray.direction, t);
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
  return p;
}

/** 屏幕笔尖 + 坐标系姿态 + 局部深度 → 世界空间绘图点；无法求交返回 null。 */
export function drawPointOnFramePlane(
  screen: { x: number; y: number },
  pose: FramePose,
  depthLocalMm: number,
  rayOf: ScreenRayFn,
  options?: RayPlaneOptions
): THREE.Vector3 | null {
  const ray = rayOf(screen);
  if (!ray) return null;
  return intersectRayWithPlane(ray, frameDepthPlane(pose, depthLocalMm), options);
}

/**
 * 绘图平面姿态跟随器：把坐标系姿态的突变限制为每帧最大 maxStepDeg。
 *
 * 作用：
 *  - 抓轴瞬间 / 快速转动时，绘图平面不会瞬移 → 笔尖世界坐标连续、不触发断笔；
 *  - 松开坐标轴后平面在若干帧内平滑收敛到最终姿态（无位置跳变）。
 * 姿态不变时跟随器保持收敛状态（跟随误差为 0）。
 */
export class FramePlaneFollower {
  private readonly maxStepRad: number;
  private q: THREE.Quaternion | null = null;
  private readonly origin = new THREE.Vector3();

  constructor(maxStepDeg = 18) {
    this.maxStepRad = THREE.MathUtils.degToRad(Math.max(0, maxStepDeg));
  }

  get initialized(): boolean {
    return this.q !== null;
  }

  get quaternion(): THREE.Quaternion {
    return (this.q ?? new THREE.Quaternion()).clone();
  }

  get pose(): FramePose {
    return { quaternion: this.quaternion, origin: this.origin.clone() };
  }

  reset(): void {
    this.q = null;
    this.origin.set(0, 0, 0);
  }

  /** 首次调用直接对齐；之后每帧最多转 maxStepDeg。返回跟随后的姿态（副本）。 */
  follow(pose: FramePose): FramePose {
    const target = pose.quaternion.clone().normalize();
    if (!this.q) {
      this.q = target.clone();
      this.origin.copy(pose.origin);
      return this.pose;
    }
    const angle = 2 * Math.acos(Math.min(1, Math.abs(this.q.dot(target))));
    if (angle > 1e-7) {
      const t = this.maxStepRad <= 0 ? 1 : Math.min(1, this.maxStepRad / angle);
      this.q.slerp(target, t).normalize();
    }
    // 原点平移同样限速（当前坐标系原点被锁定为 0，此处为防御性处理）
    const delta = pose.origin.clone().sub(this.origin);
    const dist = delta.length();
    if (dist > 1e-7) {
      const maxStepMm = Math.max(1, this.maxStepRad * 200);
      this.origin.addScaledVector(delta, Math.min(1, maxStepMm / dist));
    }
    return this.pose;
  }
}
