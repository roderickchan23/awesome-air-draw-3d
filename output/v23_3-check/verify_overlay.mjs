// V2.3.3 叠加层验证：手部骨架可见性 + 每帧 updateMapping 不再清空骨架 + 预览线加粗
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = os.tmpdir();
const PROFILE = path.join(TMP, 'chrome-v233-overlay-profile');
const SHOTS = path.resolve('output/v23_3-check');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9231;
const APP = 'http://127.0.0.1:5173/';
fs.mkdirSync(SHOTS, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=1600,1000', 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function jsonGet(url) {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error('Chrome CDP 不可用');
}
let ws, nextId = 1;
const pending = new Map();
const exceptions = [];
const consoleMsgs = [];
function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('页面异常: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
  return r.result.value;
}
async function waitFor(expr, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await evaluate(expr)) return;
    await sleep(150);
  }
  throw new Error('等待超时: ' + expr);
}
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const f = path.join(SHOTS, name);
  fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
  return f;
}

// 21 个归一化 landmark 的合成手（食指/拇指靠近，便于看到捏合点光标）
function handExpr(side) {
  // side: 'L' | 'R'
  return `(() => {
    const cx = ${side === 'R' ? 0.62 : 0.26}, cy = 0.62;
    const lm = [];
    const push = (x, y) => lm.push({ x, y, z: 0, visibility: 1 });
    // 0 腕
    push(cx, cy + 0.20);
    // 1-4 拇指链（向掌心内收）
    push(cx - 0.05, cy + 0.14); push(cx - 0.09, cy + 0.09); push(cx - 0.10, cy + 0.05); push(cx - 0.06, cy + 0.01);
    // 5-8 食指链（与拇指尖汇合）
    push(cx - 0.02, cy + 0.02); push(cx + 0.00, cy - 0.05); push(cx + 0.02, cy - 0.09); push(cx + 0.03, cy - 0.02);
    // 9-12 中指
    push(cx + 0.05, cy + 0.04); push(cx + 0.07, cy - 0.03); push(cx + 0.09, cy - 0.08); push(cx + 0.10, cy - 0.01);
    // 13-16 无名指
    push(cx + 0.10, cy + 0.07); push(cx + 0.13, cy + 0.01); push(cx + 0.15, cy - 0.04); push(cx + 0.15, cy + 0.02);
    // 17-20 小指
    push(cx + 0.14, cy + 0.11); push(cx + 0.17, cy + 0.06); push(cx + 0.18, cy + 0.02); push(cx + 0.18, cy + 0.07);
    return {
      role: '${side === 'R' ? 'Right' : 'Left'}',
      tracking: 'detected', detected: true, heldMs: 0,
      pinch: { pinching: false, justPinched: false, justReleased: false, heldMs: 0, handDetected: true, strength: 0, distance: 0.2 },
      tip: null, worldLandmarks: null, landmarks: lm, handednessConfidence: 0.9, timestamp: performance.now()
    };
  })()`;
}

const report = { steps: [], exceptions };
try {
  const targets = await jsonGet(`http://127.0.0.1:${PORT}/json/list`);
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    } else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) {
      consoleMsgs.push(m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 300));
    }
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: APP });
  await waitFor(`!!window.__airDrawDebug && document.querySelectorAll('#spatialViewport canvas').length >= 2 && document.querySelector('[data-ta="toggleCapture"]').textContent.includes('结束')`, 25000);
  await waitFor(`document.querySelector('#spatialViewport video')?.videoWidth > 0`, 8000);
  report.steps.push('初始化完成，视频就绪');

  // 冻结 tick（避免假摄像头无手状态覆盖我们注入的合成手），保持视频流继续出帧
  await evaluate(`(() => { const d = window.__airDrawDebug; d.controller.tick = () => {}; d.controller.captureActive = false; return true; })()`);
  // 注入左右手
  await evaluate(`(() => { const d = window.__airDrawDebug; d.overlay.setHandStates(${handExpr('L')}, ${handExpr('R')}); return true; })()`);
  await sleep(300);
  // 模拟 tick 每帧调用 updateMapping 10 次：修复前每次都会清空 2D 骨架画布
  await evaluate(`(() => { const d = window.__airDrawDebug; const v = document.querySelector('#spatialViewport video'); for (let i = 0; i < 10; i++) d.overlay.updateMapping(v.videoWidth, v.videoHeight); return true; })()`);
  await sleep(250);
  const canvasStats = await evaluate(`(() => {
    const c = document.querySelector('.overlay-hand-canvas');
    const ctx = c.getContext('2d');
    const img = ctx.getImageData(0, 0, c.width, c.height).data;
    let opaque = 0, teal = 0, orange = 0, white = 0, dark = 0;
    for (let i = 0; i < img.length; i += 4) {
      const [r, g, b, a] = [img[i], img[i+1], img[i+2], img[i+3]];
      if (a > 40) {
        opaque++;
        if (g > 150 && b > 140 && r < 140) teal++;
        else if (r > 180 && g > 110 && b < 120) orange++;
        else if (r > 220 && g > 220 && b > 220) white++;
        else if (r < 90 && g < 90 && b < 90) dark++;
      }
    }
    return { w: c.width, h: c.height, opaque, teal, orange, white, dark };
  })()`);
  report.steps.push('2D 叠加层像素统计 (updateMapping x10 之后): ' + JSON.stringify(canvasStats));
  await shot('01-skeleton-overlay.png');

  // 画一笔（鼠标拖拽），按下不放时截图看预览线粗细
  const vp = await evaluate(`(() => { const r = document.getElementById('spatialViewport').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  const P = (fx, fy) => [Math.round(vp.x + vp.w * fx), Math.round(vp.y + vp.h * fy)];
  const path2d = [];
  for (let i = 0; i <= 24; i++) path2d.push(P(0.30 + i * 0.016, 0.70 + Math.sin(i * 0.55) * 0.06));
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: path2d[0][0], y: path2d[0][1], button: 'left', clickCount: 1 });
  for (let i = 1; i < path2d.length; i++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: path2d[i][0], y: path2d[i][1], button: 'left', buttons: 1 });
    await sleep(16);
  }
  await sleep(120);
  const previewInfo = await evaluate(`(() => {
    const d = window.__airDrawDebug; const o = d.overlay.scene.getObjectByName('spatialStrokePreview');
    if (!o) return { found: false };
    return { found: true, visible: o.visible, type: o.type, linewidth: o.material.linewidth, resolution: [o.material.resolution.x, o.material.resolution.y], color: o.material.color.getHexString(), instances: o.geometry.instanceCount };
  })()`);
  report.steps.push('预览线对象: ' + JSON.stringify(previewInfo));
  const dbgPrev = await evaluate(`(() => {
    const d = window.__airDrawDebug; const o = d.overlay.scene.getObjectByName('spatialStrokePreview');
    const pts = d.controller.spatialDrawing.strokes.current?.points ?? [];
    const scr = pts.map((p) => { const s = d.overlay.worldToScreen(p); return s ? [Math.round(s.x), Math.round(s.y)] : null; });
    const g = o.geometry;
    const start = g.attributes.instanceStart;
    const buf = Array.from(start.data.array.slice(0, 12));
    return {
      n: pts.length,
      world: pts.slice(0, 3).map((p) => [p.x.toFixed(1), p.y.toFixed(1), p.z.toFixed(1)]),
      worldLast: pts.length ? [pts[pts.length-1].x.toFixed(1), pts[pts.length-1].y.toFixed(1)] : null,
      scr: scr.slice(0, 4), scrLast: scr[scr.length - 1],
      buf, instanceCount: g.instanceCount, visible: o.visible, parent: !!o.parent,
      mat: { linewidth: o.material.linewidth, opacity: o.material.opacity, depthTest: o.material.depthTest, res: [o.material.resolution.x, o.material.resolution.y], worldUnits: o.material.worldUnits, transparent: o.material.transparent }
    };
  })()`);
  report.steps.push('预览线调试: ' + JSON.stringify(dbgPrev));
  // 放大预览线排查：改洋红 + 20px
  await evaluate(`(() => {
    const d = window.__airDrawDebug; const o = d.overlay.scene.getObjectByName('spatialStrokePreview');
    o.material.color.setHex(0xff00ff); o.material.linewidth = 20; o.material.needsUpdate = true;
    const info = d.overlay.renderer.info;
    return JSON.stringify({ calls: info.render.calls, triangles: info.render.triangles, lines: info.render.lines, programs: info.programs?.length });
  })()`).then((v) => report.steps.push('renderer.info: ' + v));
  await shot('02-preview-line-mid-drag.png');
  {
    const clip = { x: vp.x + vp.w * 0.22, y: vp.y + vp.h * 0.52, width: vp.w * 0.56, height: vp.h * 0.38, scale: 2 };
    const r = await send('Page.captureScreenshot', { format: 'png', clip });
    fs.writeFileSync(path.join(SHOTS, '02b-preview-zoom.png'), Buffer.from(r.data, 'base64'));
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: path2d[path2d.length - 1][0], y: path2d[path2d.length - 1][1], button: 'left', clickCount: 1 });
  await sleep(400);
  const afterRelease = await evaluate(`(() => { const o = window.__airDrawDebug.overlay.scene.getObjectByName('spatialStrokePreview'); return o ? { visible: o.visible } : null; })()`);
  report.steps.push('松开后预览线: ' + JSON.stringify(afterRelease));
  await shot('03-after-stroke.png');
} catch (e) {
  report.fatal = e.message;
} finally {
  if (ws) ws.close();
  chrome.kill('SIGKILL');
  fs.writeFileSync(path.join(SHOTS, 'result.json'), JSON.stringify({ ...report, consoleMsgs }, null, 2));
  console.log(JSON.stringify({ ...report, consoleMsgs }, null, 2));
}
