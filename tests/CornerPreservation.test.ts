import { describe, it } from 'node:test';
import * as THREE from 'three';
import { expect } from './assertHelpers';
import { smoothSpatialStroke } from '../src/spatial/SpatialSmoothing';
import { IsotropicOneEuroFilter2D } from '../src/geometry/OneEuroFilter';
import { buildSpatialTube } from '../src/modeling/SpatialTubeBuilder';

/** 确定性伪随机（mulberry32），保证测试可复现。 */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** V 形折线：两段直腿在原点拐弯，沿路径每 stepMm 采样并加 ±jitterMm 均匀噪声。 */
function vStroke(
  turnDeg: number,
  aMm = 55,
  bMm = 50,
  jitterMm = 0,
  seed = 1,
  stepMm = 1.5
): { points: THREE.Vector3[]; vertex: THREE.Vector3 } {
  const r = (turnDeg * Math.PI) / 180;
  const rnd = rng(seed);
  const points: THREE.Vector3[] = [];
  const leg1 = new THREE.Vector3(-1, 0, 0);
  const leg2 = new THREE.Vector3(Math.cos(r), Math.sin(r), 0);
  for (let s = aMm; s > 0; s -= stepMm) {
    points.push(leg1.clone().multiplyScalar(s));
  }
  points.push(new THREE.Vector3(0, 0, 0));
  for (let s = stepMm; s <= bMm; s += stepMm) {
    points.push(leg2.clone().multiplyScalar(s));
  }
  if (jitterMm > 0) {
    for (let i = 1; i < points.length - 1; i++) {
      points[i].x += (rnd() * 2 - 1) * jitterMm;
      points[i].y += (rnd() * 2 - 1) * jitterMm;
      points[i].z += (rnd() * 2 - 1) * jitterMm * 0.5;
    }
  }
  return { points, vertex: new THREE.Vector3(0, 0, 0) };
}

/** 输出折线在拐角附近（3mm 弦）的最大转角与最靠近理想顶点的点距。 */
function cornerMetrics(out: readonly THREE.Vector3[], vertex: THREE.Vector3): { turn: number; dist: number } {
  let turn = 0;
  let dist = Infinity;
  for (let i = 0; i < out.length; i++) {
    dist = Math.min(dist, out[i].distanceTo(vertex));
    let a = i - 1;
    let b = i + 1;
    while (a > 0 && out[i].distanceTo(out[a]) < 3) a--;
    while (b < out.length - 1 && out[b].distanceTo(out[i]) < 3) b++;
    if (a >= 0 && b < out.length && a < i && b > i) {
      const w1 = new THREE.Vector3().subVectors(out[i], out[a]);
      const w2 = new THREE.Vector3().subVectors(out[b], out[i]);
      if (w1.lengthSq() > 1e-12 && w2.lengthSq() > 1e-12) {
        turn = Math.max(turn, THREE.MathUtils.radToDeg(w1.angleTo(w2)));
      }
    }
  }
  return { turn, dist };
}

describe('V2.3.2 锐角/拐角保持（保角自适应平滑 + 双带直线拟合）', () => {
  it('clean 60°/90°/140° corners keep their turning angle and vertex', () => {
    for (const deg of [60, 90, 140]) {
      const { points, vertex } = vStroke(deg, 55, 50, 0.12, deg);
      const out = smoothSpatialStroke(points, { level: 35 }).smoothed;
      const m = cornerMetrics(out, vertex);
      expect(m.turn).toBeGreaterThan(deg - 14);
      expect(m.dist).toBeLessThan(1.2);
    }
  });

  it('noisy 45° corner stays a sharp acute angle (≥ 32° turn, vertex ≤ 2mm)', () => {
    for (const seed of [3, 7, 11]) {
      const { points, vertex } = vStroke(45, 50, 45, 0.28, seed);
      const out = smoothSpatialStroke(points, { level: 35 }).smoothed;
      const m = cornerMetrics(out, vertex);
      expect(m.turn).toBeGreaterThan(32);
      expect(m.dist).toBeLessThan(2.0);
    }
  });

  it('noisy 60° and 90° corners keep sharpness (robust over seeds)', () => {
    for (const deg of [60, 90]) {
      for (const seed of [5, 9, 13]) {
        const { points, vertex } = vStroke(deg, 55, 50, 0.3, seed);
        const out = smoothSpatialStroke(points, { level: 35 }).smoothed;
        const m = cornerMetrics(out, vertex);
        expect(m.turn).toBeGreaterThan(deg - 14);
        expect(m.dist).toBeLessThan(1.8);
      }
    }
  });

  it('circle/arc strokes are not broken by false corners', () => {
    const R = 18;
    const rnd = rng(42);
    const raw: THREE.Vector3[] = [];
    const sweep = (240 * Math.PI) / 180;
    for (let s = 0; s <= R * sweep; s += 1.6) {
      const a = s / R;
      raw.push(
        new THREE.Vector3(
          R * Math.sin(a) + (rnd() * 2 - 1) * 0.28,
          R - R * Math.cos(a) + (rnd() * 2 - 1) * 0.28,
          (rnd() * 2 - 1) * 0.2
        )
      );
    }
    const out = smoothSpatialStroke(raw, { level: 35 }).smoothed;
    let maxStep = 0;
    for (let i = 1; i < out.length - 1; i++) {
      const v1 = new THREE.Vector3().subVectors(out[i], out[i - 1]);
      const v2 = new THREE.Vector3().subVectors(out[i + 1], out[i]);
      if (v1.lengthSq() > 1e-12 && v2.lengthSq() > 1e-12) {
        maxStep = Math.max(maxStep, THREE.MathUtils.radToDeg(v1.angleTo(v2)));
      }
    }
    // 3mm 重采样下 R18 圆弧的理论单步转角 ≈ 10°，噪声下不超过 ~28°；出现误检拐角会跳到 40°+
    expect(maxStep).toBeLessThan(30);
    for (const p of out) {
      expect(Math.abs(Math.hypot(p.x, p.y - R) - R)).toBeLessThan(1.6);
    }
  });

  it('smoothing level does not erase a 90° corner (level 0 / 35 / 70)', () => {
    const { points, vertex } = vStroke(90, 55, 50, 0.15, 21);
    for (const level of [0, 35, 70]) {
      const out = smoothSpatialStroke(points, { level }).smoothed;
      const m = cornerMetrics(out, vertex);
      expect(m.turn).toBeGreaterThan(74);
      expect(m.dist).toBeLessThan(1.5);
    }
  });

  it('tube built from a sharp corner stroke stays watertight and reaches the vertex', () => {
    const { points, vertex } = vStroke(60, 30, 30, 0.15, 4);
    const tube = buildSpatialTube(points, { diameterMm: 2, radialSegments: 8, smoothingLevel: 35 });
    expect(tube.watertight).toBe(true);
    // 管壁外沿应到达拐角顶点附近（距顶点 ≤ 半径 + 1.5mm 容差）
    const pos = tube.geometry.getAttribute('position');
    let nearest = Infinity;
    for (let i = 0; i < pos.count; i++) {
      const d = Math.hypot(pos.getX(i) - vertex.x, pos.getY(i) - vertex.y, pos.getZ(i) - vertex.z);
      nearest = Math.min(nearest, d);
    }
    expect(nearest).toBeLessThan(2.6);
    const normals = tube.geometry.getAttribute('normal');
    expect(normals.count).toBe(pos.count);
  });
});

describe('V2.3.2 各向同性 One-Euro 滤波（旋转不变，不把圆弧拉弯）', () => {
  it('stationary jitter is strongly smoothed', () => {
    const f = new IsotropicOneEuroFilter2D(0.5, 0.12, 0.8);
    const rnd = rng(7);
    let sum = 0;
    let n = 0;
    for (let i = 0; i < 120; i++) {
      const o = f.filter(100 + (rnd() * 2 - 1), 200 + (rnd() * 2 - 1), 10 + i / 60);
      if (i > 60) {
        sum += (o.x - 100) ** 2 + (o.y - 200) ** 2;
        n++;
      }
    }
    const rms = Math.sqrt(sum / n);
    // 输入每轴均匀 ±1（2D RMS≈0.816），输出实测约 0.26（约 3 倍降噪）
    expect(rms).toBeLessThan(0.3);
  });

  it('tracks a fast straight line with bounded lag (< 2.5 units at 600 units/s)', () => {
    const f = new IsotropicOneEuroFilter2D(0.5, 0.12, 0.8);
    let lastErr = 0;
    for (let i = 0; i < 60; i++) {
      const o = f.filter(i * 10, 50, i / 60);
      lastErr = Math.abs(i * 10 - o.x);
    }
    expect(lastErr).toBeLessThan(2.5);
  });

  it('keeps a noisy arc round (max radial error < 1.5mm, rotation invariant)', () => {
    const R = 50;
    for (const speed of [120, 250]) {
      for (const seed of [1, 4, 9]) {
        const f = new IsotropicOneEuroFilter2D(0.5, 0.12, 0.8);
        const rnd = rng(seed * 17 + 3);
        const dt = 1 / 60;
        const steps = Math.floor((R * 2.2) / (speed * dt));
        let maxRad = 0;
        for (let i = 0; i <= steps; i++) {
          const a = (i * speed * dt) / R;
          const x = R * Math.sin(a) + (rnd() * 2 - 1) * 0.45;
          const y = R - R * Math.cos(a) + (rnd() * 2 - 1) * 0.45;
          const o = f.filter(x, y, i * dt);
          if (i > 20) maxRad = Math.max(maxRad, Math.abs(Math.hypot(o.x, o.y - R) - R));
        }
        expect(maxRad).toBeLessThan(1.5);
      }
    }
  });

  it('does not distort a diagonal arc differently from an axis-aligned arc (rotation invariance)', () => {
    const R = 40;
    const speed = 150;
    const run = (rotDeg: number): number => {
      const f = new IsotropicOneEuroFilter2D(0.5, 0.12, 0.8);
      const rnd = rng(5);
      const rot = (rotDeg * Math.PI) / 180;
      const dt = 1 / 60;
      const steps = Math.floor((R * 1.8) / (speed * dt));
      let maxRad = 0;
      for (let i = 0; i <= steps; i++) {
        const a = (i * speed * dt) / R;
        // 先按噪声给相对圆弧的扰动，再整体旋转（含噪声方向），两轴做同样的事
        const lx = R * Math.sin(a) + (rnd() * 2 - 1) * 0.45;
        const ly = R - R * Math.cos(a) + (rnd() * 2 - 1) * 0.45;
        const x = lx * Math.cos(rot) - (ly - R) * Math.sin(rot);
        const y = lx * Math.sin(rot) + (ly - R) * Math.cos(rot);
        const o = f.filter(x, y, i * dt);
        if (i > 20) maxRad = Math.max(maxRad, Math.abs(Math.hypot(o.x, o.y) - R));
      }
      return maxRad;
    };
    for (const rot of [0, 30, 45]) {
      expect(run(rot)).toBeLessThan(1.6);
    }
  });
});
