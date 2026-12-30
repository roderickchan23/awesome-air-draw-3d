import * as THREE from 'three';

export interface RotationAngles {
  yaw: number;
  pitch: number;
  roll: number;
}

export interface CoordinateFrameStatus extends RotationAngles {
  locked: boolean;
  quaternion: THREE.Quaternion;
}

/** User-controlled 3D coordinate frame driven by the left hand. */
export class CoordinateFrame {
  readonly origin = new THREE.Vector3();
  readonly quaternion = new THREE.Quaternion();
  locked = false;

  setQuaternion(q: THREE.Quaternion, locked = this.locked): void {
    this.quaternion.copy(q).normalize();
    this.locked = locked;
  }

  setOrigin(v: THREE.Vector3): void {
    this.origin.copy(v);
  }

  reset(): void {
    this.origin.set(0, 0, 0);
    this.quaternion.identity();
    this.locked = false;
  }

  toWorld(local: THREE.Vector3): THREE.Vector3 {
    return local.clone().applyQuaternion(this.quaternion).add(this.origin);
  }

  fromWorld(world: THREE.Vector3): THREE.Vector3 {
    return world.clone().sub(this.origin).applyQuaternion(this.quaternion.clone().invert());
  }

  anglesDeg(): RotationAngles {
    const euler = new THREE.Euler().setFromQuaternion(this.quaternion, 'YXZ');
    return {
      yaw: (euler.y * 180) / Math.PI,
      pitch: (euler.x * 180) / Math.PI,
      roll: (euler.z * 180) / Math.PI
    };
  }

  get status(): CoordinateFrameStatus {
    return { ...this.anglesDeg(), locked: this.locked, quaternion: this.quaternion.clone() };
  }
}

/** Frame axis name (used by the left-hand grab interaction). */
export type FrameAxis = 'x' | 'y' | 'z';

/** 坐标轴默认颜色（与 createAxisGizmo 一致）。 */
export const AXIS_BASE_COLORS: Record<FrameAxis, number> = {
  x: 0xe05252,
  y: 0x4caf7d,
  z: 0x4a90d9
};

/** 手指捏住（hover / selected）时的轴高亮颜色。 */
export const AXIS_HIGHLIGHT_COLORS: Record<FrameAxis, number> = {
  x: 0xffa3a3,
  y: 0x96f7bd,
  z: 0x9bcbff
};

/** 空间画布中坐标轴 gizmo 的长度（mm）；V2Controller 的抓取命中检测复用此值。 */
export const FRAME_GIZMO_SIZE = 60;

/** Visual XYZ axis gizmo attached to the user coordinate frame (never exported). */
export function createAxisGizmo(size = 60): THREE.Group {
  const group = new THREE.Group();
  group.name = 'userFrameGizmo';
  const origin = new THREE.Vector3(0, 0, 0);
  const defs: Array<[FrameAxis, THREE.Vector3]> = [
    ['x', new THREE.Vector3(1, 0, 0)],
    ['y', new THREE.Vector3(0, 1, 0)],
    ['z', new THREE.Vector3(0, 0, 1)]
  ];
  for (const [axis, dir] of defs) {
    const arrow = new THREE.ArrowHelper(dir, origin, size, AXIS_BASE_COLORS[axis], size * 0.18, size * 0.09);
    arrow.userData.axis = axis;
    group.add(arrow);
  }
  const dot = new THREE.Mesh(
    new THREE.SphereGeometry(size * 0.035, 12, 8),
    new THREE.MeshBasicMaterial({ color: 0x1f2933 })
  );
  group.add(dot);
  return group;
}
