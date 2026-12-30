import { describe, it } from 'node:test';
import * as THREE from 'three';
import { expect } from './assertHelpers';
import { AxisGrabController, pointSegmentDistance, virtualBallDirection, type AxisGrabInput } from '../src/spatial/AxisGrabController';
import { SpatialStrokeDocument, type StrokeRecord } from '../src/spatial/SpatialStrokeDocument';
import { ModelManager } from '../src/modeling/ModelManager';
import { SketchPlane } from '../src/modeling/OrientedSketchBuilder';

function circle(cx: number, cy: number, r: number, n = 36): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return pts;
}

function makeRecord(id: string): StrokeRecord {
  return {
    id,
    name: id,
    originalPoints: [new THREE.Vector3(0, 0, 0), new THREE.Vector3(10, 0, 1)],
    radius: 1,
    color: '#4a90d9',
    smoothingLevel: 0,
    closed: false,
    transform: {
      position: new THREE.Vector3(5, 0, 0),
      quaternion: new THREE.Quaternion(),
      scale: new THREE.Vector3(1, 1, 1)
    },
    visible: true,
    locked: false,
    groupId: null,
    creationTimestamp: Date.now()
  };
}

// ---- 模拟 CameraOverlayWorkspace 的虚拟相机：z=+500 看向原点，视口 800x600 ----
const VW = 800;
const VH = 600;
const CAM_DIST = 500;
const AXIS_LEN = 60; // FRAME_GIZMO_SIZE

type Pt = { x: number; y: number };

interface Rig {
  origin: Pt;
  endpoints: Record<'x' | 'y' | 'z', Pt>;
  screenOf: (w: THREE.Vector3) => Pt;
  make: (pinch: boolean, thumb: Pt | null, index: Pt | null, timeSec?: number) => AxisGrabInput;
}

function makeRig(q: THREE.Quaternion = new THREE.Quaternion()): Rig {
  const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
  camera.position.set(0, 0, CAM_DIST);
  camera.up.set(0, 1, 0);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  const screenOf = (w: THREE.Vector3): Pt => {
    const v = w.clone().project(camera);
    return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
  };
  const endpoints = {
    x: screenOf(new THREE.Vector3(1, 0, 0).applyQuaternion(q).multiplyScalar(AXIS_LEN)),
    y: screenOf(new THREE.Vector3(0, 1, 0).applyQuaternion(q).multiplyScalar(AXIS_LEN)),
    z: screenOf(new THREE.Vector3(0, 0, 1).applyQuaternion(q).multiplyScalar(AXIS_LEN))
  };
  const origin = screenOf(new THREE.Vector3(0, 0, 0));
  return {
    origin,
    endpoints,
    screenOf,
    make: (pinch, thumb, index, timeSec) => ({
      pinch,
      thumb,
      index,
      origin,
      endpoints,
      timeSec
    })
  };
}

const rig = makeRig();

/** 以捏合中点 mid 喂一帧（两指尖分别在中点左右 4px）。 */
function pinchAt(mid: Pt, timeSec?: number): AxisGrabInput {
  return rig.make(true, { x: mid.x - 4, y: mid.y }, { x: mid.x + 4, y: mid.y }, timeSec);
}

/** 保持捏合点停在 target，迭代到不再产生旋转（或达到上限），返回累计坐标系旋转与首帧转角。 */
function dragTo(
  ctrl: AxisGrabController,
  target: Pt,
  maxFrames = 400
): { frame: THREE.Quaternion; frames: number; firstStepDeg: number; maxStepDeg: number } {
  const frame = new THREE.Quaternion();
  let firstStepDeg = 0;
  let maxStepDeg = 0;
  let first = true;
  for (let i = 0; i < maxFrames; i++) {
    const res = ctrl.update(pinchAt(target));
    if (res.delta) {
      const deg = THREE.MathUtils.radToDeg(2 * Math.acos(Math.min(1, Math.abs(res.delta.w))));
      if (first) {
        firstStepDeg = deg;
        first = false;
      }
      maxStepDeg = Math.max(maxStepDeg, deg);
      frame.premultiply(res.delta).normalize();
    } else {
      return { frame, frames: i, firstStepDeg, maxStepDeg };
    }
  }
  return { frame, frames: maxFrames, firstStepDeg, maxStepDeg };
}

function axisOf(frame: THREE.Quaternion, axis: 'x' | 'y' | 'z'): THREE.Vector3 {
  const v = axis === 'x' ? new THREE.Vector3(1, 0, 0) : axis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  return v.applyQuaternion(frame);
}

describe('AxisGrabController (V2.3.2 左手抓轴：立体虚拟球旋转)', () => {
  it('pointSegmentDistance clamps at both ends', () => {
    expect(pointSegmentDistance({ x: 500, y: 310 }, { x: 400, y: 300 }, { x: 520, y: 300 })).toBeCloseTo(10, 6);
    expect(pointSegmentDistance({ x: 540, y: 300 }, { x: 400, y: 300 }, { x: 520, y: 300 })).toBeCloseTo(20, 6);
    expect(pointSegmentDistance({ x: 400, y: 300 }, { x: 400, y: 300 }, { x: 400, y: 300 })).toBeCloseTo(0, 6);
  });

  it('hover highlights X axis without pinching; no grab / no rotation', () => {
    const ctrl = new AxisGrabController();
    const res = ctrl.update(rig.make(false, { x: 440, y: 300 }, { x: 432, y: 301 }));
    expect(res.hoverAxis).toBe('x');
    expect(res.grabbedAxis).toBe(null);
    expect(res.delta).toBe(null);
    expect(res.justGrabbed).toBe(false);
  });

  it('ordinary pinch away from every axis has no meaning', () => {
    const ctrl = new AxisGrabController();
    for (let i = 0; i < 3; i++) {
      const res = ctrl.update(rig.make(true, { x: 120, y: 480 }, { x: 126, y: 486 }));
      expect(res.hoverAxis).toBe(null);
      expect(res.grabbedAxis).toBe(null);
      expect(res.delta).toBe(null);
      expect(res.justGrabbed).toBe(false);
    }
  });

  it('requires both fingertips to touch the axis', () => {
    const ctrl = new AxisGrabController();
    // 拇指在 X 轴上，食指远离 → 不能抓
    const res = ctrl.update(rig.make(true, { x: 440, y: 300 }, { x: 440, y: 420 }));
    expect(res.grabbedAxis).toBe(null);
    expect(res.hoverAxis).toBe(null);
    expect(res.delta).toBe(null);
  });

  it('grabbing X and dragging vertically follows the hand in 3D (out of the screen plane), with origin locked', () => {
    const ctrl = new AxisGrabController();
    const grabMid = { x: 450, y: 300 }; // 距原点 50px，虚拟球半径 = 50px → 起始方向恰为 +X
    const grab = ctrl.update(pinchAt(grabMid));
    expect(grab.hoverAxis).toBe('x');
    expect(grab.justGrabbed).toBe(true);
    expect(grab.grabbedAxis).toBe('x');
    expect(grab.delta).toBe(null); // 抓取帧不跳变
    const st = ctrl.debugState;
    expect(st.axis).toBe('x');
    expect(st.ballRadiusPx).toBeCloseTo(50, 6);
    expect(st.dir!.x).toBeCloseTo(1, 2);
    expect(st.dir!.y).toBeCloseTo(0, 2);

    // 向下拖 60px：X 轴必须跟着手向下，而且绕出屏幕平面（不是只在屏幕内打转）
    const target = { x: 450, y: 360 };
    const drag = dragTo(ctrl, target);
    expect(drag.firstStepDeg).toBeGreaterThan(5);
    expect(drag.maxStepDeg).toBeLessThan(35.01);
    const x = axisOf(drag.frame, 'x');
    const expected = virtualBallDirection(target, rig.origin, 50);
    expect(x.dot(expected)).toBeGreaterThan(0.995); // 轴尖落在手指的虚拟球方向
    expect(x.y).toBeLessThan(-0.3);
    // 出了屏幕平面：其他轴不再留在屏幕里（旧实现只会绕 Z 轴平面内旋转）
    const z = axisOf(drag.frame, 'z');
    expect(Math.abs(z.x) + Math.abs(z.y)).toBeGreaterThan(0.1);
    // 刚体 + 原点锁定
    const y = axisOf(drag.frame, 'y');
    expect(x.length()).toBeCloseTo(1, 5);
    expect(y.length()).toBeCloseTo(1, 5);
    expect(z.length()).toBeCloseTo(1, 5);
    expect(x.dot(y)).toBeCloseTo(0, 6);
    expect(x.dot(z)).toBeCloseTo(0, 6);
    expect(y.dot(z)).toBeCloseTo(0, 6);
    expect(new THREE.Vector3(0, 0, 0).applyQuaternion(drag.frame).length()).toBe(0);
  });

  it('grabbing Y and dragging down tilts Y toward the camera instead of doing nothing', () => {
    const ctrl = new AxisGrabController();
    const grabMid = { x: rig.origin.x, y: rig.origin.y - 60 }; // 距原点 60px = R → 起始方向恰为 +Y
    const grab = ctrl.update(pinchAt(grabMid));
    expect(grab.hoverAxis).toBe('y');
    expect(grab.justGrabbed).toBe(true);
    expect(grab.delta).toBe(null);
    expect(ctrl.debugState.dir!.y).toBeCloseTo(1, 2);
    expect(ctrl.debugState.ballRadiusPx).toBeCloseTo(60, 6);

    // 向下拖近 15px（靠向原点投影）→ Y 轴倒向观察者 (+Z)
    const near = { x: rig.origin.x, y: grabMid.y + 15 };
    const first = dragTo(ctrl, near);
    const y1 = axisOf(first.frame, 'y');
    expect(y1.dot(virtualBallDirection(near, rig.origin, 60))).toBeGreaterThan(0.995);
    expect(y1.z).toBeGreaterThan(0.2); // 旧实现这里完全不动（delta 恒为 null）
    expect(y1.y).toBeGreaterThan(0.9);

    // 继续拖过原点投影到下方 → Y 轴翻向下方并继续朝观察者倾斜（连续、无跳变）
    const below = { x: rig.origin.x, y: rig.origin.y + 30 };
    const second = dragTo(ctrl, below);
    expect(second.maxStepDeg).toBeLessThan(35.01);
    const y2 = axisOf(new THREE.Quaternion().multiplyQuaternions(second.frame, first.frame), 'y');
    expect(y2.dot(virtualBallDirection(below, rig.origin, 60))).toBeGreaterThan(0.995);
    expect(y2.y).toBeLessThan(-0.5);
    expect(y2.z).toBeGreaterThan(0.4);
  });

  it('grabbing the Z dot handle at the origin and dragging sideways pulls Z toward the hand', () => {
    const ctrl = new AxisGrabController();
    const grabMid = { x: rig.origin.x + 3, y: rig.origin.y };
    const res = ctrl.update(pinchAt(grabMid));
    expect(res.hoverAxis).toBe('z');
    expect(res.grabbedAxis).toBe('z');
    expect(res.justGrabbed).toBe(true);
    expect(res.delta).toBe(null);
    expect(ctrl.debugState.ballRadiusPx).toBeCloseTo(45, 6); // 近原点 → 用最小球半径
    const target = { x: rig.origin.x + 45, y: rig.origin.y };
    const drag = dragTo(ctrl, target);
    const z = axisOf(drag.frame, 'z');
    expect(z.dot(virtualBallDirection(target, rig.origin, 45))).toBeGreaterThan(0.99);
    expect(z.x).toBeGreaterThan(0.9); // Z 轴从正对镜头转到指向右侧的手指
    expect(drag.maxStepDeg).toBeLessThan(35.01);
  });

  it('grab frame never jumps even when the pinch is slightly off the axis line; jitter at rest is ignored', () => {
    const ctrl = new AxisGrabController();
    // 捏合点在 X 轴上方 5px（仍然在抓取半径内）
    const grabMid = { x: 428, y: 295 };
    const grab = ctrl.update(pinchAt(grabMid));
    expect(grab.grabbedAxis).toBe('x');
    expect(grab.justGrabbed).toBe(true);
    expect(grab.delta).toBe(null); // 抓取瞬间不旋转
    const st = ctrl.debugState;
    const r0 = Math.hypot(grabMid.x - rig.origin.x, grabMid.y - rig.origin.y);
    expect(st.ballRadiusPx).toBeCloseTo(45, 6); // r0≈28px < 45 → 取下限
    expect(st.dir!.distanceTo(virtualBallDirection(grabMid, rig.origin, 45))).toBeLessThan(1e-6);
    expect(st.dir!.x).toBeGreaterThan(0.85);
    expect(st.dir!.y).toBeGreaterThan(0.05);

    // 小步拖动：delta 连续（首尾相接）、单帧不超过限速
    let prevDir = st.dir!.clone();
    let lastY = prevDir.y;
    for (let i = 1; i <= 6; i++) {
      const res = ctrl.update(pinchAt({ x: 428, y: 295 + i * 3 }));
      if (!res.delta) continue;
      const angleDeg = THREE.MathUtils.radToDeg(2 * Math.acos(Math.min(1, Math.abs(res.delta.w))));
      expect(angleDeg).toBeLessThanOrEqual(35.01);
      const nextDir = ctrl.debugState.dir!;
      const moved = prevDir.clone().applyQuaternion(res.delta);
      expect(moved.distanceTo(nextDir)).toBeLessThan(1e-5);
      prevDir = nextDir;
    }
    expect(prevDir.y).toBeLessThan(lastY); // 向下拖动 → 抓取方向朝下走（世界 y 减小）
    expect(r0).toBeLessThan(45);
  });

  it('sub-pixel jitter while holding still produces no rotation (deadband)', () => {
    const ctrl = new AxisGrabController();
    ctrl.update(pinchAt({ x: 450, y: 300 }));
    // 先稳定在抓取点
    dragTo(ctrl, { x: 450, y: 300 }, 30);
    let rotated = 0;
    for (let i = 0; i < 20; i++) {
      const j = (i % 2 === 0 ? 1 : -1) * 0.25;
      const res = ctrl.update(pinchAt({ x: 450 + j, y: 300 - j }));
      if (res.delta) rotated++;
    }
    expect(rotated).toBe(0);
  });

  it('a whole drag accumulates to the finger direction (frame stays rigid & origin-locked) and release ends it', () => {
    const ctrl = new AxisGrabController();
    ctrl.update(pinchAt({ x: 428, y: 300 }));
    const frame = new THREE.Quaternion();
    for (let step = 1; step <= 8; step++) {
      const res = ctrl.update(pinchAt({ x: 428, y: 300 + step * 8 }));
      if (res.delta) frame.premultiply(res.delta).normalize();
    }
    const x = axisOf(frame, 'x');
    const y = axisOf(frame, 'y');
    const z = axisOf(frame, 'z');
    expect(x.y).toBeLessThan(-0.25);
    expect(x.length()).toBeCloseTo(1, 5);
    expect(y.length()).toBeCloseTo(1, 5);
    expect(z.length()).toBeCloseTo(1, 5);
    expect(x.dot(y)).toBeCloseTo(0, 6);
    expect(x.dot(z)).toBeCloseTo(0, 6);
    expect(y.dot(z)).toBeCloseTo(0, 6);
    // 原点锁定：旋转不产生平移
    expect(new THREE.Vector3(0, 0, 0).applyQuaternion(frame).length()).toBe(0);

    const released = ctrl.update(rig.make(false, { x: 424, y: 364 }, { x: 432, y: 364 }));
    expect(released.justReleased).toBe(true);
    expect(released.grabbedAxis).toBe(null);
    expect(released.delta).toBe(null);
    expect(ctrl.grabbedAxis).toBe(null);
    // 松开后继续捏合空处不会复活抓取
    const after = ctrl.update(rig.make(false, { x: 424, y: 364 }, { x: 432, y: 364 }));
    expect(after.grabbedAxis).toBe(null);
    expect(after.delta).toBe(null);
  });
});

describe('SpatialStrokeDocument.rotateAll (坐标系旋转 → 笔画跟着走)', () => {
  it('rotates each stroke transform with one undoable command', () => {
    const doc = new SpatialStrokeDocument();
    doc.add(makeRecord('S01'));
    doc.add(makeRecord('S02'));
    const R = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2); // 绕 Y 转 90°
    expect(doc.rotateAll(R)).toBe(true);

    for (const rec of doc.all) {
      // 位置 (5,0,0) 绕 Y 转 90° → (0,0,-5)
      expect(rec.transform.position.x).toBeCloseTo(0, 6);
      expect(rec.transform.position.z).toBeCloseTo(-5, 6);
      // 原始轨迹点不动（旋转由 transform 承载）
      expect(rec.originalPoints[1].x).toBeCloseTo(10, 6);
      // 世界坐标 = R * point：(10,0,1) 绕 Y 转 90° → (1,0,-10)
      const world = rec.originalPoints[1].clone().applyQuaternion(rec.transform.quaternion);
      expect(world.x).toBeCloseTo(1, 5);
      expect(world.z).toBeCloseTo(-10, 5);
    }
    expect(doc.canUndo).toBe(true);
    expect(doc.undo()).toBe(true);
    for (const rec of doc.all) {
      expect(rec.transform.position.x).toBeCloseTo(5, 6);
      expect(rec.transform.quaternion.w).toBeCloseTo(1, 6);
    }
    expect(doc.redo()).toBe(true);
    expect(doc.all[0].transform.quaternion.w).toBeCloseTo(Math.cos(Math.PI / 4), 6);
  });

  it('returns false when there are no strokes', () => {
    const doc = new SpatialStrokeDocument();
    expect(doc.rotateAll(new THREE.Quaternion())).toBe(false);
  });
});

describe('ModelManager 导出子集选择（只导出勾选的模型）', () => {
  it('getExportMeshes / exportStl honour ids subset', () => {
    const manager = new ModelManager();
    const d0 = manager.addPlanarContours([
      { id: 'O', points: circle(0, 0, 40) },
      { id: 'H', points: circle(0, 0, 15) }
    ], { thicknessMm: 6 });
    const d1 = manager.addSpatialTube([
      new THREE.Vector3(-60, -60, 0),
      new THREE.Vector3(-20, -40, 25),
      new THREE.Vector3(20, -60, 40)
    ], { diameterMm: 2.5, smoothingLevel: 10 });
    const d2 = manager.addOrientedSketch(
      SketchPlane.fromQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7), true),
      [{ id: 'P', points: circle(0, 0, 20) }],
      { thicknessMm: 4 }
    );
    expect(manager.getExportMeshes()).toHaveLength(3);
    expect(manager.getExportMeshes([d0.id, d2.id])).toHaveLength(2);

    const single = manager.exportStl(undefined, [d1.id]);
    expect(single.meshCount).toBe(1);
    expect(single.topology.triangleCount).toBe(d1.validation!.triangleCount);
    expect(single.topology.valid).toBe(true);

    const pair = manager.exportStl(undefined, [d0.id, d2.id]);
    expect(pair.meshCount).toBe(2);
    expect(pair.topology.triangleCount).toBe(d0.validation!.triangleCount + d2.validation!.triangleCount);

    // 空子集：不导出任何模型
    expect(manager.getExportMeshes([])).toHaveLength(0);
    // 高亮材质只影响预览材质，不影响导出几何
    const highlighted = manager.getExportMeshes(undefined, d0.id);
    expect(highlighted).toHaveLength(3);
    expect(highlighted.some((m) => m.userData.modelId === d0.id)).toBe(true);
    manager.dispose();
  });
});
