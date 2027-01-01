import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { computeOpenness } from '../../src/spatial/HandZoomController';

const lm = (x: number, y: number): NormalizedLandmark => ({ x, y, z: 0, visibility: 0.99 });
const wx = 0.5, wy = 0.55;
function make(ext: [number, number, number, number, number], rotateDeg = 0): NormalizedLandmark[] {
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, () => lm(wx, wy));
  const rot = (x: number, y: number): [number, number] => {
    if (!rotateDeg) return [x, y];
    const r = THREE.MathUtils.degToRad(rotateDeg);
    const dx = x - wx, dy = y - wy;
    return [wx + dx * Math.cos(r) - dy * Math.sin(r), wy + dx * Math.sin(r) + dy * Math.cos(r)];
  };
  const put = (i: number, x: number, y: number) => { const [rx, ry] = rot(x, y); l[i] = lm(rx, ry); };
  const dirs = [-0.35, -0.12, 0.1, 0.33];
  const tips = [8, 12, 16, 20], pips = [6, 10, 14, 18], dips = [7, 11, 15, 19], mcps = [5, 9, 13, 17];
  const palmHalf = 0.09;
  for (let f = 0; f < 4; f++) {
    const dirX = Math.sin(dirs[f]), dirY = Math.cos(dirs[f]);
    const mcpD = 0.28, pipD = 0.46, dipD = 0.60;
    const tipD = pipD * (0.65 + 0.9 * ext[f]);
    const px = (d: number) => wx + dirX * d, py = (d: number) => wy + dirY * d;
    put(mcps[f], px(mcpD), py(mcpD)); put(pips[f], px(pipD), py(pipD)); put(dips[f], px(dipD), py(dipD)); put(tips[f], px(tipD), py(tipD));
  }
  put(5, wx - palmHalf, wy); put(17, wx + palmHalf, wy);
  const D = 0.18 * (0.75 + 0.6 * ext[4]);
  put(2, wx - 0.06, wy - 0.05); put(3, wx + 0.09 - D * 0.55, wy - 0.03);
  put(4, wx + 0.09 - D, wy);
  return l;
}
for (const [label, ext] of [['全开', [1,1,1,1,1]], ['全握', [0,0,0,0,0]], ['四开拇握', [1,1,1,1,0]], ['仅拇指', [0,0,0,0,1]], ['半开', [0.5,0.5,0.5,0.5,0.5]], ['全开30°', [1,1,1,1,1]]] as [string, [number,number,number,number,number]][]) {
  const o = computeOpenness(make(ext, label === '全开30°' ? 30 : 0), 1);
  console.log(label, 'openness=', o.openness.toFixed(3), 'fingers=', o.fingers.map(v => v.toFixed(2)).join(','));
}
