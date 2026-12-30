import * as THREE from 'three';

export interface Landmark3D {
  x: number;
  y: number;
  z: number;
}

export interface PalmFrame {
  xAxis: THREE.Vector3;
  yAxis: THREE.Vector3;
  normal: THREE.Vector3;
  quaternion: THREE.Quaternion;
  /** Projected palm width (5-17) in normalized isotropic image units. */
  projectedWidth: number;
  /** cos(angle between palm normal and camera viewing axis) in [0, 1]. */
  facingFactor: number;
}

const WRIST = 0;
const INDEX_MCP = 5;
const MIDDLE_MCP = 9;
const PINKY_MCP = 17;

/**
 * Builds an orthonormal palm frame from landmarks 0, 5, 9, 17.
 * MediaPipe normalized coordinates are mapped to a right-handed camera frame:
 * X right, Y up, Z toward the viewer. `aspectRatio` makes X/Y distances isotropic.
 *
 * Uses two independent palm axes (5->17 and 0->9) plus their cross product —
 * never a single landmark's Z value.
 */
export function computePalmOrientation(
  landmarks: readonly Landmark3D[],
  aspectRatio = 4 / 3
): PalmFrame | null {
  if (landmarks.length < 21) return null;
  const toVec = (lm: Landmark3D): THREE.Vector3 =>
    new THREE.Vector3(lm.x * aspectRatio, -lm.y, -lm.z);
  const wrist = toVec(landmarks[WRIST]);
  const indexMcp = toVec(landmarks[INDEX_MCP]);
  const middleMcp = toVec(landmarks[MIDDLE_MCP]);
  const pinkyMcp = toVec(landmarks[PINKY_MCP]);

  const rawX = new THREE.Vector3().subVectors(pinkyMcp, indexMcp);
  const rawY = new THREE.Vector3().subVectors(middleMcp, wrist);
  const projectedWidth = rawX.length();
  if (rawX.lengthSq() < 1e-12 || rawY.lengthSq() < 1e-12) return null;

  const xAxis = rawX.clone().normalize();
  const yAxis = rawY.clone().addScaledVector(xAxis, -rawY.dot(xAxis));
  if (yAxis.lengthSq() < 1e-12) return null;
  yAxis.normalize();
  const normal = new THREE.Vector3().crossVectors(xAxis, yAxis);
  if (normal.lengthSq() < 1e-12) return null;
  normal.normalize();
  // Re-orthogonalize X from Y and normal for numerical stability.
  xAxis.crossVectors(yAxis, normal).normalize();

  const matrix = new THREE.Matrix4().makeBasis(xAxis, yAxis, normal);
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(matrix).normalize();
  return {
    xAxis,
    yAxis,
    normal,
    quaternion,
    projectedWidth,
    facingFactor: Math.min(1, Math.abs(normal.z))
  };
}

/** Signed/unsigned palm width used by depth estimation and pinch normalization. */
export function palmWidth(
  landmarks: readonly Landmark3D[],
  aspectRatio = 4 / 3
): number {
  if (landmarks.length < 21) return 0;
  const a = landmarks[INDEX_MCP];
  const b = landmarks[PINKY_MCP];
  return Math.hypot((b.x - a.x) * aspectRatio, b.y - a.y);
}
