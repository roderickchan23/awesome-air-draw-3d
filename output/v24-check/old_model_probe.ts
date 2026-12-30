/** 独立对照：旧模型（全局 z 平面）在模式 B 下的行为 —— 预期不产生任何采样。 */
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { NO_HAND_STATE } from '../../src/camera/GestureDetector';
import type { HandRuntimeState } from '../../src/camera/HandStateManager';
import { CoordinateFrame } from '../../src/spatial/CoordinateFrame';
import { SpatialDrawingManager } from '../../src/spatial/SpatialDrawingManager';
import { DEFAULT_SPATIAL_WORKSPACE } from '../../src/spatial/SpatialCoordinateMapper';

const VW = 800, VH = 600, CAM_DIST = 500;
const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST); camera.up.set(0, 1, 0); camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true); camera.updateProjectionMatrix();
const lm = (x: number, y: number, z = 0): NormalizedLandmark => ({ x, y, z, visibility: 0.99 });
function hand(pinching: boolean, justStarted = false): HandRuntimeState {
  const landmarks: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) => lm(0.5 + (i % 5) * 0.002, 0.5 + Math.floor(i / 5) * 0.002));
  landmarks[0] = lm(0.5, 0.58); landmarks[5] = lm(0.46, 0.5); landmarks[9] = lm(0.5, 0.45); landmarks[17] = lm(0.54, 0.5);
  const d = pinching ? 0.004 : 0.09;
  landmarks[4] = lm(0.5 - d / 2, 0.48); landmarks[8] = lm(0.5 + d / 2, 0.48);
  return { role: 'Right', tracking: 'detected', detected: true, trackingLost: false, heldMs: 0,
    pinch: { ...NO_HAND_STATE, pinching, justStarted, handDetected: true }, tip: { x: 0.5, y: 0.5 },
    worldLandmarks: landmarks, landmarks, handednessConfidence: 0.95, timestamp: 0 };
}
function unprojectAtZ(screen: { x: number; y: number }, worldZ: number): THREE.Vector3 | null {
  const ndc = new THREE.Vector2((screen.x / VW) * 2 - 1, 1 - (screen.y / VH) * 2);
  const rc = new THREE.Raycaster(); rc.setFromCamera(ndc, camera);
  const t = (worldZ - rc.ray.origin.z) / rc.ray.direction.z;
  return t > 1e-3 ? rc.ray.origin.clone().addScaledVector(rc.ray.direction, t) : null;
}
const mgr = new SpatialDrawingManager();
mgr.configure({ ...DEFAULT_SPATIAL_WORKSPACE });
const frame = new CoordinateFrame();          // 用户坐标系（左手转动）
const screenAlignedFrame = new CoordinateFrame(); // 旧版 V2Controller 传给 update() 的恒等坐标系
let t = 1000;
const step = (tip: { x: number; y: number }, justStarted = false) => {
  t += 16.67;
  return mgr.update(hand(true, justStarted), screenAlignedFrame, t, { screenTip: tip, unprojectAtDepth: (s, z) => unprojectAtZ(s, z) });
};
const tip = { x: 460, y: 250 };
step(tip, true);
const before = mgr.strokes.current?.points.length ?? 0;
for (let i = 1; i <= 60; i++) {
  frame.setQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(i)));
  step(tip);
}
const after = mgr.strokes.current?.points.length ?? 0;
console.log(`旧模型（全局 z 平面）模式 B：采样点数 ${before} → ${after}（坐标系转了 60°，右手静止）`);
