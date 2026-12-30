import * as THREE from 'three';
import { OneEuroFilter } from '../geometry/OneEuroFilter';

export class OneEuroFilter3D {
  private readonly x = new OneEuroFilter();
  private readonly y = new OneEuroFilter();
  private readonly z = new OneEuroFilter();

  constructor(minCutoff = 1.2, beta = 0.05, dCutoff = 1.0) {
    this.configure(minCutoff, beta, dCutoff);
  }

  configure(minCutoff: number, beta: number, dCutoff = 1.0): void {
    this.x.configure(minCutoff, beta, dCutoff);
    this.y.configure(minCutoff, beta, dCutoff);
    this.z.configure(minCutoff, beta, dCutoff);
  }

  reset(): void {
    this.x.reset();
    this.y.reset();
    this.z.reset();
  }

  filter(p: THREE.Vector3, timestampSeconds: number): THREE.Vector3 {
    return new THREE.Vector3(
      this.x.filter(p.x, timestampSeconds),
      this.y.filter(p.y, timestampSeconds),
      this.z.filter(p.z, timestampSeconds)
    );
  }
}

function pointToSegmentDistance3D(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  const ab = new THREE.Vector3().subVectors(b, a);
  const lenSq = ab.lengthSq();
  if (lenSq < 1e-12) return p.distanceTo(a);
  const t = Math.max(0, Math.min(1, new THREE.Vector3().subVectors(p, a).dot(ab) / lenSq));
  return p.distanceTo(a.clone().addScaledVector(ab, t));
}

/** 3D Ramer-Douglas-Peucker simplification preserving endpoints. */
export function rdp3d(points: readonly THREE.Vector3[], epsilon: number): THREE.Vector3[] {
  if (points.length <= 2) return points.map((p) => p.clone());
  let maxDist = 0;
  let index = 0;
  const first = points[0];
  const last = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = pointToSegmentDistance3D(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdp3d(points.slice(0, index + 1), epsilon);
    const right = rdp3d(points.slice(index), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first.clone(), last.clone()];
}

/** Centripetal 3D Catmull-Rom sampling. */
export function catmullRom3d(
  points: readonly THREE.Vector3[],
  samplesPerSegment = 6,
  closed = false
): THREE.Vector3[] {
  if (points.length < 2) return points.map((p) => p.clone());
  const curve = new THREE.CatmullRomCurve3(points.map((p) => p.clone()), closed, 'centripetal');
  const segments = Math.max(2, (points.length - (closed ? 0 : 1)) * samplesPerSegment);
  return curve.getSpacedPoints(segments);
}

/**
 * Uniform arc-length resampling so tube segments stay even.
 * 从起点起每隔 stepMm 取一点；不足一步的尾段由调用方决定是否补上末点（见 resampleStroke）。
 */
export function resampleByArcLength3d(
  points: readonly THREE.Vector3[],
  stepMm: number
): THREE.Vector3[] {
  if (points.length < 2) return points.map((p) => p.clone());
  const step = Math.max(0.2, stepMm);
  const out: THREE.Vector3[] = [points[0].clone()];
  let accumulated = 0;
  let nextDist = step;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const segLen = a.distanceTo(b);
    if (segLen < 1e-9) continue;
    while (accumulated + segLen >= nextDist) {
      const t = (nextDist - accumulated) / segLen;
      out.push(a.clone().lerp(b, t));
      nextDist += step;
    }
    accumulated += segLen;
  }
  return out;
}

/** 一次二项（1-2-1）平滑；开放曲线端点固定，闭合曲线首尾环绕。 */
export function binomialSmooth3d(
  points: readonly THREE.Vector3[],
  closed = false
): THREE.Vector3[] {
  const n = points.length;
  if (n < 3) return points.map((p) => p.clone());
  const out: THREE.Vector3[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = points[i];
    if (!closed && (i === 0 || i === n - 1)) {
      out[i] = p.clone();
      continue;
    }
    const a = points[(i - 1 + n) % n];
    const b = points[(i + 1) % n];
    out[i] = new THREE.Vector3(
      a.x * 0.25 + p.x * 0.5 + b.x * 0.25,
      a.y * 0.25 + p.y * 0.5 + b.y * 0.25,
      a.z * 0.25 + p.z * 0.5 + b.z * 0.25
    );
  }
  return out;
}

/** 开放曲线重采样并保留末点（分段端点 = 笔画端点/拐角顶点，必须精确落在结果里）；闭合曲线不重复首尾。 */
function resampleStroke(points: readonly THREE.Vector3[], step: number, closed: boolean): THREE.Vector3[] {
  if (points.length < 2) return points.map((p) => p.clone());
  if (!closed) {
    const out = resampleByArcLength3d(points, step);
    const tail = points[points.length - 1];
    if (out[out.length - 1].distanceTo(tail) > 1e-9) out.push(tail.clone());
    return out;
  }
  const loop = [...points, points[0].clone()];
  const out = resampleByArcLength3d(loop, step);
  if (out.length > 1 && out[0].distanceTo(out[out.length - 1]) < step * 0.5) out.pop();
  return out;
}

/** 弧长最近的点索引。 */
function nearestIndex(s: readonly number[], arc: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < s.length; i++) {
    const d = Math.abs(s[i] - arc);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/** 一组点的主方向直线拟合（总最小二乘）；不足 3 点或退化返回 null。 */
function fitBandLine(points: readonly THREE.Vector3[]): { c: THREE.Vector3; v: THREE.Vector3; rms: number } | null {
  if (points.length < 3) return null;
  const c = points.reduce((sum, p) => sum.add(p), new THREE.Vector3()).multiplyScalar(1 / points.length);
  const v = principalDirection(points, c);
  if (!v) return null;
  let sum = 0;
  for (const p of points) {
    const d = p.clone().sub(c);
    const along = d.dot(v);
    sum += Math.max(0, d.lengthSq() - along * along);
  }
  return { c, v, rms: Math.sqrt(sum / points.length) };
}

export interface LineCornerOptions {
  /** 判定为硬拐角的最小转角（度，真实转角），默认 34。 */
  cornerDeg?: number;
  /** 近带弧长区间 [from, to]（mm），默认 [2, 9]（避开顶点两侧 2mm 内的圆滑过渡）。 */
  nearFromMm?: number;
  nearToMm?: number;
  /** 远带外端（mm），默认 15（与近带一起做饱和比检验）。 */
  farToMm?: number;
  /** 饱和比下限：近带转角 / 远带转角。均匀圆弧 ≈ 0.33~0.55，硬拐角 ≈ 0.85~1。默认 0.62。 */
  minSaturation?: number;
  /** 间隙集中度下限：顶点 ±gapMm 的局部折角 / 拟合转角。圆弧 R30 ≈ 0.2，硬拐角 ≈ 0.6~1。默认 0.48。 */
  minGapRatio?: number;
  gapMm?: number;
  /** 两带直线交点与候选点的最大允许距离（mm），默认 3。 */
  maxVertexDistMm?: number;
  /** 相邻拐角最小弧长间隔（mm），默认 6。 */
  minSeparationMm?: number;
  closed?: boolean;
}

export interface DetectedCorner {
  /** 在输入折线中的索引。 */
  index: number;
  /** 弧长位置（mm）。 */
  s: number;
  /** 两带直线交点（mm）。 */
  vertex: THREE.Vector3;
  /** 拟合转角（度，真实转角）。 */
  angle: number;
}

/**
 * 双带直线拟合硬拐角检测（对噪声稳健、对圆弧/弯道不敏感）：
 * 1) 在候选点前后各取弧长 [nearFrom, nearTo] 的点分别拟合直线（总最小二乘），
 *    两方向都取向「远离候选点」，补角即转角；转角 ≥ cornerDeg 才可能是拐角；
 * 2) 间隙集中度：候选点 ±gapMm 的局部折角必须占拟合转角的 minGapRatio 以上（圆弧的转角摊在整段弧上，比值很小）；
 * 3) 饱和比：再取 [nearTo, farTo] 的远带拟合直线，硬拐角的转角在两种带距下饱和（比值 ≈ 1），
 *    圆弧的转角随带中心距离线性增长（比值 ≈ 0.4~0.5）；远带被相邻拐角污染（残差大）时收窄到 3mm 带重试；
 * 4) 两带直线求交点作顶点（顶点须离候选点 ≤ maxVertexDistMm）；
 * 5) 以转角降序贪心非极大抑制（弧长间隔 ≥ minSeparationMm）。
 */
export function detectLineCorners(
  points: readonly THREE.Vector3[],
  options: LineCornerOptions = {}
): DetectedCorner[] {
  const n = points.length;
  if (n < 12) return [];
  const closed = options.closed ?? false;
  const s0 = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) s0[i] = s0[i - 1] + points[i].distanceTo(points[i - 1]);
  const total = s0[n - 1];
  if (total < 2 * (options.nearToMm ?? 9) + 2) return [];
  if (!closed) return detectLineCornersOpen(points, s0, 0, options);
  // 闭合：三份拼接，只在中间一份上取结果
  const ext = [...points, ...points, ...points];
  const sExt = new Array<number>(ext.length).fill(0);
  for (let i = 1; i < ext.length; i++) sExt[i] = sExt[i - 1] + ext[i].distanceTo(ext[i - 1]);
  const hits = detectLineCornersOpen(ext, sExt, n, options).filter((h) => h.index >= n && h.index < 2 * n);
  const out: DetectedCorner[] = [];
  for (const h of hits) {
    const idx = h.index - n;
    out.push({ index: idx, s: s0[idx], vertex: h.vertex, angle: h.angle });
  }
  return out;
}

function detectLineCornersOpen(
  dense: readonly THREE.Vector3[],
  s: readonly number[],
  offset: number,
  options: LineCornerOptions
): DetectedCorner[] {
  const n = dense.length;
  const total = s[n - 1];
  const cornerDeg = options.cornerDeg ?? 34;
  const nearFrom = Math.max(1, options.nearFromMm ?? 2);
  const nearTo = Math.max(nearFrom + 1, options.nearToMm ?? 9);
  const farTo = Math.max(nearTo + 3, options.farToMm ?? 15);
  const minSat = options.minSaturation ?? 0.62;
  const minGap = options.minGapRatio ?? 0.48;
  const gapMm = options.gapMm ?? 2;
  const maxVd = options.maxVertexDistMm ?? 3;
  const minSep = Math.max(1, options.minSeparationMm ?? 6);
  const lo = offset + Math.max(1, Math.round(nearFrom));
  const hi = offset + n - 1;
  const sMin = s[offset] + nearTo + 0.5;
  const sMax = total - nearTo - 0.5;
  const collect = (i: number, dir: 1 | -1, from: number, to: number): THREE.Vector3[] => {
    const out: THREE.Vector3[] = [];
    const c = s[i];
    if (dir > 0) {
      for (let j = i + 1; j < n; j++) {
        const d = s[j] - c;
        if (d > to) break;
        if (d >= from) out.push(dense[j]);
      }
    } else {
      for (let j = i - 1; j >= 0; j--) {
        const d = c - s[j];
        if (d > to) break;
        if (d >= from) out.push(dense[j]);
      }
    }
    return out;
  };
  const oriented = (f: { c: THREE.Vector3; v: THREE.Vector3 }, p: THREE.Vector3): THREE.Vector3 =>
    f.v.clone().multiplyScalar(f.c.clone().sub(p).dot(f.v) >= 0 ? 1 : -1);
  const g1 = new THREE.Vector3();
  const g2 = new THREE.Vector3();
  const cands: DetectedCorner[] = [];
  for (let i = lo; i < hi; i++) {
    const p = dense[i];
    const c = s[i];
    if (c < sMin || c > sMax) continue;
    // 间隙局部折角（顶点 ±gapMm）
    let jm = i;
    while (jm > offset && c - s[jm] < gapMm) jm--;
    let jp = i;
    while (jp < n - 1 && s[jp] - c < gapMm) jp++;
    if (!(c - s[jm] >= gapMm * 0.7 && s[jp] - c >= gapMm * 0.7)) continue;
    const fa = fitBandLine(collect(i, -1, nearFrom, nearTo));
    const fb = fitBandLine(collect(i, 1, nearFrom, nearTo));
    if (!fa || !fb) continue;
    const va = oriented(fa, p);
    const vb = oriented(fb, p);
    const ang = 180 - THREE.MathUtils.radToDeg(va.angleTo(vb));
    if (ang < cornerDeg) continue;
    g1.subVectors(p, dense[jm]);
    g2.subVectors(dense[jp], p);
    if (g1.lengthSq() < 1e-9 || g2.lengthSq() < 1e-9) continue;
    if (THREE.MathUtils.radToDeg(g1.angleTo(g2)) < minGap * ang) continue;
    // 远带饱和比检验
    let faF = fitBandLine(collect(i, -1, nearTo, farTo));
    let fbF = fitBandLine(collect(i, 1, nearTo, farTo));
    if (!faF || !fbF || faF.rms > 0.75 || fbF.rms > 0.75) {
      faF = fitBandLine(collect(i, -1, nearTo, nearTo + 3));
      fbF = fitBandLine(collect(i, 1, nearTo, nearTo + 3));
      if (!faF || !fbF) continue;
    }
    const angFar = 180 - THREE.MathUtils.radToDeg(oriented(faF, p).angleTo(oriented(fbF, p)));
    if (ang < minSat * angFar) continue;
    // 两带直线交点
    const w = fa.c.clone().sub(fb.c);
    const B = va.dot(vb);
    const den = 1 - B * B;
    if (den < 1e-3) continue;
    const D = va.dot(w);
    const E = vb.dot(w);
    const sc = (B * E - D) / den;
    const tc = (E - B * D) / den;
    const p1 = fa.c.clone().addScaledVector(va, sc);
    const p2 = fb.c.clone().addScaledVector(vb, tc);
    if (p1.distanceTo(p2) > 2.5) continue;
    const vertex = p1.add(p2).multiplyScalar(0.5);
    if (vertex.distanceTo(p) > maxVd) continue;
    cands.push({ index: i, s: c, vertex, angle: ang });
  }
  cands.sort((a, b) => b.angle - a.angle);
  const out: DetectedCorner[] = [];
  for (const h of cands) {
    if (out.some((o) => Math.abs(o.s - h.s) < minSep)) continue;
    out.push(h);
  }
  out.sort((a, b) => a.s - b.s);
  return out;
}

/** 协方差主方向（幂迭代）；点太少或退化返回 null。 */
function principalDirection(points: readonly THREE.Vector3[], center: THREE.Vector3): THREE.Vector3 | null {
  if (points.length < 2) return null;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (const p of points) {
    const x = p.x - center.x;
    const y = p.y - center.y;
    const z = p.z - center.z;
    xx += x * x; xy += x * y; xz += x * z;
    yy += y * y; yz += y * z; zz += z * z;
  }
  let v = points[points.length - 1].clone().sub(points[0]);
  if (v.lengthSq() < 1e-12) v = new THREE.Vector3(1, 0, 0);
  v.normalize();
  for (let it = 0; it < 12; it++) {
    const nx = xx * v.x + xy * v.y + xz * v.z;
    const ny = xy * v.x + yy * v.y + yz * v.z;
    const nz = xz * v.x + yz * v.y + zz * v.z;
    v = new THREE.Vector3(nx, ny, nz);
    if (v.lengthSq() < 1e-14) return null;
    v.normalize();
  }
  return v;
}

/** 收集拐点前后各 [minOffsetMm, spanMm] 弧长内的采样点（最多各 8 个）。 */
function collectCornerSides(
  points: readonly THREE.Vector3[],
  index: number,
  closed: boolean,
  spanMm: number,
  minOffsetMm: number
): { before: THREE.Vector3[]; after: THREE.Vector3[] } {
  const n = points.length;
  const origin = points[((index % n) + n) % n];
  const collect = (dir: 1 | -1): THREE.Vector3[] => {
    const list: THREE.Vector3[] = [];
    let arc = 0;
    let prev = origin;
    for (let k = 1; k < n && list.length < 8; k++) {
      const idx = index + dir * k;
      if (!closed && (idx < 0 || idx >= n)) break;
      const p = points[((idx % n) + n) % n];
      arc += prev.distanceTo(p);
      prev = p;
      if (arc > spanMm) break;
      if (arc >= minOffsetMm) list.push(p);
    }
    return list;
  };
  return { before: collect(-1), after: collect(1) };
}

/** 对一侧采样点做主方向直线拟合，并剔除被拐角倒角污染的离群点后重拟合一次。 */
function fitSideLine(points: readonly THREE.Vector3[]): { c: THREE.Vector3; v: THREE.Vector3 } | null {
  const fit = (list: readonly THREE.Vector3[]): { c: THREE.Vector3; v: THREE.Vector3; rms: number } | null => {
    if (list.length < 2) return null;
    const c = list.reduce((s, p) => s.add(p), new THREE.Vector3()).multiplyScalar(1 / list.length);
    const v = principalDirection(list, c);
    if (!v) return null;
    let sum = 0;
    for (const p of list) {
      const d = p.clone().sub(c);
      const along = d.dot(v);
      sum += Math.max(0, d.lengthSq() - along * along);
    }
    return { c, v, rms: Math.sqrt(sum / list.length) };
  };
  const first = fit(points);
  if (!first) return null;
  // 残差门槛：噪声量级（<0.35mm）保留，明显偏离直线的倒角点（≥0.5mm）剔除
  const limit = Math.max(0.45, first.rms * 3);
  const kept = points.filter((p) => {
    const d = p.clone().sub(first.c);
    const along = d.dot(first.v);
    return Math.sqrt(Math.max(0, d.lengthSq() - along * along)) <= limit;
  });
  if (kept.length === points.length || kept.length < 2) return { c: first.c, v: first.v };
  const second = fit(kept);
  return second ? { c: second.c, v: second.v } : { c: first.c, v: first.v };
}

/**
 * 拐角顶点精化：用拐点前后各 [minOffsetMm, spanMm] 弧长内的点分别拟合直线，取两直线最近点（交点）作为真实顶点。
 * 采样点通常落在拐角两侧而不是正好在顶点上，直接用最近采样点会让锐角被「削平」1~3mm。
 * 拟合失败（近似平行、两线不共面/相距过远、顶点离采样点太远）返回 null，调用方退回原采样点。
 */
export function refineCorner3d(
  points: readonly THREE.Vector3[],
  index: number,
  closed = false,
  spanMm = 12,
  minOffsetMm = 2
): THREE.Vector3 | null {
  const n = points.length;
  if (n < 4) return null;
  const { before, after } = collectCornerSides(points, index, closed, spanMm, minOffsetMm);
  const fa = fitSideLine(before);
  const fb = fitSideLine(after);
  if (!fa || !fb) return null;
  const c1 = fa.c;
  const c2 = fb.c;
  const d1 = fa.v;
  let d2 = fb.v;
  if (d1.dot(d2) > 0) d2 = d2.clone().negate();
  const B = d1.dot(d2);
  const denom = 1 - B * B;
  if (denom < 1e-3) return null;
  const w = c1.clone().sub(c2);
  const D = d1.dot(w);
  const E = d2.dot(w);
  const sc = (B * E - D) / denom;
  const tc = (E - B * D) / denom;
  const p1 = c1.clone().addScaledVector(d1, sc);
  const p2 = c2.clone().addScaledVector(d2, tc);
  if (p1.distanceTo(p2) > 2.5) return null;
  const origin = points[((index % n) + n) % n];
  const vertex = p1.add(p2).multiplyScalar(0.5);
  if (vertex.distanceTo(origin) > 6) return null;
  return vertex;
}

/** 两段拟合直线的真实转角（度，0~180）；退化返回 null。 */
function cornerTurnDeg(
  points: readonly THREE.Vector3[],
  index: number,
  closed = false,
  spanMm = 12,
  minOffsetMm = 2
): number | null {
  const n = points.length;
  if (n < 4) return null;
  const { before, after } = collectCornerSides(points, index, closed, spanMm, minOffsetMm);
  const fa = fitSideLine(before);
  const fb = fitSideLine(after);
  if (!fa || !fb) return null;
  const origin = points[((index % n) + n) % n];
  // 两条直线方向都取「指向各自一侧（远离顶点）」，两方向夹角（≈180°）的补角即折线的真实转角
  const a1 = fa.v.dot(fa.c.clone().sub(origin)) >= 0 ? fa.v : fa.v.clone().negate();
  const a2 = fb.v.dot(fb.c.clone().sub(origin)) >= 0 ? fb.v : fb.v.clone().negate();
  return 180 - THREE.MathUtils.radToDeg(a1.angleTo(a2));
}

/**
 * 在硬拐角两侧插入近距离点（距顶点 nearMm），让后续的 Catmull-Rom 管体中心线
 * 在拐角处急剧转向（保持尖锐），而不是用 3mm 步长把拐角抹圆。
 */
export function densifyCorners3d(
  points: readonly THREE.Vector3[],
  closed = false,
  nearMm = 0.7
): THREE.Vector3[] {
  const n = points.length;
  if (n < 3) return points.map((p) => p.clone());
  // 输入多为 3mm 重采样点，直接做双带拟合点数不足：先重采样到 1mm 弧长网格再检测，
  // 再把检出弧长映射回输入点索引（插入点必须落在原折线的顶点上）。
  const dense = resampleStroke(points, 1, closed);
  const hits = detectLineCorners(dense, { closed, cornerDeg: 34, minSeparationMm: 4 });
  if (hits.length === 0) return points.map((p) => p.clone());
  const sInput = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) sInput[i] = sInput[i - 1] + points[i].distanceTo(points[i - 1]);
  const cornerSet = new Set<number>();
  for (const h of hits) {
    const idx = nearestIndex(sInput, h.s);
    if (closed || (idx > 0 && idx < n - 1)) cornerSet.add(idx);
  }
  if (cornerSet.size === 0) return points.map((p) => p.clone());
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < n; i++) {
    const cur = points[i];
    if (!cornerSet.has(i)) {
      out.push(cur.clone());
      continue;
    }
    const prev = points[(i - 1 + n) % n];
    const next = points[(i + 1) % n];
    const dPrev = prev.distanceTo(cur);
    if (dPrev > nearMm * 1.8) out.push(cur.clone().lerp(prev, nearMm / dPrev));
    out.push(cur.clone());
    const dNext = next.distanceTo(cur);
    if (dNext > nearMm * 1.8) out.push(cur.clone().lerp(next, nearMm / dNext));
  }
  return out;
}

export interface SpatialSmoothingOptions {
  /** 0 = preserve shape (light smoothing), 100 = maximum smoothing. */
  level: number;
  /** 保留为尖角的最小转角（度），默认 34。 */
  cornerDeg?: number;
  /** 自适应平滑窗口上限（mm），默认 4 + level/100*8。 */
  maxWindowMm?: number;
  /** 自适应窗口允许的弦偏差 RMS（mm），默认 0.22 + level/100*0.33。 */
  toleranceMm?: number;
  /** 自适应平滑迭代次数，默认 1 + round(level/100*2)。 */
  iterations?: number;
  arcStepMm?: number;
  closed?: boolean;
}

export interface SpatialSmoothingResult {
  /** 进入平滑前的原始折线（已做拷贝）。 */
  filtered: THREE.Vector3[];
  /** 对保角平滑结果做 RDP 简化后的折线（拐角顶点保留）。 */
  simplified: THREE.Vector3[];
  /** 最终平滑 + 弧长重采样后的折线（拐角处保持尖锐、并精确落在拐角顶点）。 */
  smoothed: THREE.Vector3[];
}

const ADAPTIVE_STEP_MM = 1.0;
const CORNER_CUT_MM = 3.0;

/**
 * 保角自适应平滑（1mm 密集折线；输入为已切掉拐角的分段）：
 * 先做 2 遍二项预平滑得到噪声基底 base；每轮按「±k 邻域内中间点到两端弦的 RMS 偏差 ≤ 容差」
 * 为每个点选最大窗口 k，沿弧长把 k 做成 3 点二项平滑的 kField（避免窗口强弱交替起皱），
 * 再用高斯核（σ = k/1.5）加权平均。窗口 k<1.2 的点回退到噪声基底 base（而不是带噪原点）：
 * 端点固定、细碎抖动被抹平，也不会从邻点「借」到大窗口把折点磨圆。
 */
function adaptiveSmoothDense(
  points: readonly THREE.Vector3[],
  maxWindow: number,
  tolerance: number,
  iterations: number,
  closed: boolean
): THREE.Vector3[] {
  const dense = resampleStroke(points, ADAPTIVE_STEP_MM, closed);
  const n = dense.length;
  if (n < 5) return dense;
  let work = dense;
  for (let k = 0; k < 2; k++) work = binomialSmooth3d(work, closed);
  const base = work;
  const wrap = (i: number): number => ((i % n) + n) % n;
  const maxReach = closed ? Math.floor((n - 1) / 2) : 9999;
  const d = new THREE.Vector3();
  const ab = new THREE.Vector3();
  for (let it = 0; it < iterations; it++) {
    // 为每个点选自适应窗口半径 k（弦偏差 RMS ≤ tolerance 的最大窗口）
    const kRaw: number[] = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      const reach = Math.min(Math.round(maxWindow), closed ? maxReach : Math.min(i, n - 1 - i));
      for (let kk = reach; kk >= 1; kk--) {
        const a = closed ? work[wrap(i - kk)] : work[i - kk];
        const b = closed ? work[wrap(i + kk)] : work[i + kk];
        ab.subVectors(b, a);
        const len = ab.length();
        if (len < 1e-6) continue;
        let sum = 0;
        for (let j = i - kk + 1; j < i + kk; j++) {
          const p = closed ? work[wrap(j)] : work[j];
          d.subVectors(p, a);
          const along = d.dot(ab) / len;
          sum += Math.max(0, d.lengthSq() - along * along);
        }
        if (Math.sqrt(sum / (2 * kk - 1)) <= tolerance) {
          kRaw[i] = kk;
          break;
        }
      }
    }
    // 窗口半径沿弧长做 3 点二项平滑，避免 k 在相邻点间 2/3 跳变造成窗口强弱交替起皱
    const kField: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
      if (!closed && (i === 0 || i === n - 1)) {
        kField[i] = kRaw[i];
        continue;
      }
      const a = kRaw[closed ? wrap(i - 1) : i - 1];
      const b = kRaw[closed ? wrap(i + 1) : i + 1];
      kField[i] = 0.25 * a + 0.5 * kRaw[i] + 0.25 * b;
    }
    const next: THREE.Vector3[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const k = kField[i];
      if (k < 1.2) {
        next[i] = base[i].clone();
        continue;
      }
      const sigma = k / 1.5;
      const reach = Math.ceil(Math.min(maxWindow, Math.max(k, 1)));
      const acc = new THREE.Vector3();
      let wsum = 0;
      for (let j = i - reach; j <= i + reach; j++) {
        if (!closed && (j < 0 || j >= n)) continue;
        const w = Math.exp(-0.5 * ((j - i) / sigma) ** 2);
        const p = closed ? work[wrap(j)] : work[j];
        acc.addScaledVector(p, w);
        wsum += w;
      }
      next[i] = acc.multiplyScalar(1 / wsum);
    }
    if (!closed) {
      next[0] = dense[0].clone();
      next[n - 1] = dense[n - 1].clone();
    }
    work = next;
  }
  return work;
}

/**
 * 拐角保持的 3D 笔画平滑：
 *   1) 原始折线 1mm 弧长加密成 dense0；
 *   2) 双带直线拟合检测硬拐角（噪声稳健、对圆弧不敏感），用拐点两侧 [2,12]mm 鲁棒直线拟合精化顶点与真实转角；
 *   3) 在拐角顶点处切段（剔除顶点两侧 3mm 的圆滑过渡点、插入精化顶点）；
 *   4) 每段各自做保角自适应平滑（段内无拐角，噪声可放心抹平），再按 3mm 弧长重采样，拼回完整笔画。
 * 拐角是各段的固定端点，因此锐角/直角不会被平滑或样条圆滑掉；段内保持干净平滑。
 */
export function smoothSpatialStroke(
  points: readonly THREE.Vector3[],
  options: SpatialSmoothingOptions
): SpatialSmoothingResult {
  const level = Math.max(0, Math.min(100, options.level));
  const lv = level / 100;
  const closed = options.closed ?? false;
  const arcStep = options.arcStepMm ?? 3;
  const cornerDeg = options.cornerDeg ?? 34;
  const maxWindow = options.maxWindowMm ?? 4 + lv * 8;
  const tolerance = options.toleranceMm ?? 0.22 + lv * 0.33;
  const iterations = options.iterations ?? Math.max(1, Math.round(1 + lv * 2));

  const src = points.map((p) => p.clone());
  const n = src.length;
  if (n < 3) {
    return {
      filtered: src,
      simplified: src.map((p) => p.clone()),
      smoothed: resampleStroke(src, arcStep, closed)
    };
  }

  // 1mm 密集折线，先做 3 遍二项预平滑（σ≈1.2mm）压掉逐点噪声，再在其上检测/精化拐角
  let dense0 = resampleStroke(src, ADAPTIVE_STEP_MM, closed);
  for (let k = 0; k < 3; k++) dense0 = binomialSmooth3d(dense0, closed);
  const m = dense0.length;
  const ds: number[] = new Array(m).fill(0);
  for (let i = 1; i < m; i++) ds[i] = ds[i - 1] + dense0[i].distanceTo(dense0[i - 1]);
  const totalLen = ds[m - 1];

  // 拐角：双带直线拟合检测 → 顶点精化 → 真实转角校验 → 间隔过滤
  const hits = detectLineCorners(dense0, { closed, cornerDeg, minSeparationMm: 6 });
  interface Corner { index: number; s: number; vertex: THREE.Vector3 }
  const corners: Corner[] = [];
  const sDist = (a: number, b: number): number => {
    const d = Math.abs(a - b);
    return closed ? Math.min(d, totalLen - d) : d;
  };
  for (const hit of hits) {
    const sC = hit.s;
    if (!closed && (sC < 2 || sC > totalLen - 2)) continue;
    const vertex = refineCorner3d(dense0, hit.index, closed, 12, 2) ?? hit.vertex;
    const turn = cornerTurnDeg(dense0, hit.index, closed, 12, 2);
    if (turn !== null && turn < cornerDeg) continue;
    if (corners.some((c) => sDist(c.s, sC) < 4)) continue;
    corners.push({ index: hit.index, s: sC, vertex });
  }
  corners.sort((a, b) => a.s - b.s);

  const smoothSegment = (seg: THREE.Vector3[]): { dense: THREE.Vector3[]; arc: THREE.Vector3[] } => {
    const dense = adaptiveSmoothDense(seg, maxWindow, tolerance, iterations, false);
    return { dense, arc: resampleStroke(dense, arcStep, false) };
  };

  if (corners.length === 0) {
    const dense = adaptiveSmoothDense(src, maxWindow, tolerance, iterations, closed);
    return {
      filtered: src,
      simplified: rdp3d(dense, 0.5 + lv * 1.75),
      smoothed: resampleStroke(dense, arcStep, closed)
    };
  }

  const cut = CORNER_CUT_MM;
  interface Stop { s: number; v: THREE.Vector3 }
  const buildFromStops = (
    stops: Stop[],
    line: readonly THREE.Vector3[],
    lineS: readonly number[]
  ): { out: THREE.Vector3[]; denseAll: THREE.Vector3[] } => {
    const out: THREE.Vector3[] = [];
    const denseAll: THREE.Vector3[] = [];
    for (let k = 0; k < stops.length - 1; k++) {
      const A = stops[k];
      const B = stops[k + 1];
      if (B.s - A.s < 1e-6) continue;
      const seg: THREE.Vector3[] = [A.v.clone()];
      for (let i = 0; i < line.length; i++) {
        const si = lineS[i];
        if (si <= A.s + cut || si >= B.s - cut) continue;
        seg.push(line[i].clone());
      }
      seg.push(B.v.clone());
      const { dense, arc } = smoothSegment(seg);
      if (out.length === 0) {
        out.push(...arc);
        denseAll.push(...dense);
      } else {
        out.push(...arc.slice(1));
        denseAll.push(...dense.slice(1));
      }
    }
    return { out, denseAll };
  };

  if (!closed) {
    const stops: Stop[] = [
      { s: 0, v: dense0[0].clone() },
      ...corners.map((c) => ({ s: c.s, v: c.vertex })),
      { s: totalLen, v: dense0[m - 1].clone() }
    ];
    const { out, denseAll } = buildFromStops(stops, dense0, ds);
    return { filtered: src, simplified: rdp3d(denseAll, 0.5 + lv * 1.75), smoothed: out };
  }

  // 闭合：从第一个拐角处剪开，绕一圈回到起点
  const first = corners[0];
  const rot: THREE.Vector3[] = [];
  for (let k = 0; k < m; k++) rot.push(dense0[(first.index + k) % m].clone());
  rot.push(rot[0].clone());
  const rotS: number[] = new Array(rot.length).fill(0);
  for (let k = 1; k < rot.length; k++) rotS[k] = rotS[k - 1] + rot[k].distanceTo(rot[k - 1]);
  const loopLen = rotS[rot.length - 1];
  const stops: Stop[] = [{ s: 0, v: first.vertex.clone() }];
  for (let ci = 1; ci < corners.length; ci++) {
    const c = corners[ci];
    const k = (c.index - first.index + m) % m;
    stops.push({ s: rotS[k], v: c.vertex.clone() });
  }
  stops.sort((a, b) => a.s - b.s);
  stops.push({ s: loopLen, v: first.vertex.clone() });
  const { out, denseAll } = buildFromStops(stops, rot, rotS);
  if (out.length > 1 && out[0].distanceTo(out[out.length - 1]) < 1e-6) out.pop();
  return { filtered: src, simplified: rdp3d(denseAll, 0.5 + lv * 1.75), smoothed: out };
}
