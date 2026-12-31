import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const BASE = 'http://127.0.0.1:5173';
const SHOTS = 'E:\\各种任务\\awesome-air-draw-3d\\output\\v24_3-check';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9233;
const PROFILE = path.join(os.tmpdir(), 'chrome-v243-e2e-profile');
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=1600,1000', 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonGet = async (url) => {
  for (let i = 0; i < 60; i++) {
    try { const res = await fetch(url); if (res.ok) return await res.json(); } catch {}
    await sleep(200);
  }
  throw new Error('Chrome CDP 不可用');
};

let ws, nextId = 1;
const pending = new Map();
const exceptions = [], consoleErrors = [];
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面表达式异常：${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ''}`);
  return r.result.value;
};
const click = async (selector) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'missing';
    if (el.disabled) return 'disabled';
    el.click();
    return true;
  })()`);
  if (ok !== true) throw new Error(`点击失败 ${selector}: ${ok}`);
  await sleep(180);
};
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(SHOTS, name);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
};
const waitFor = async (expr, label, timeout = 12000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evaluate(expr)) return true;
    await sleep(150);
  }
  throw new Error(`等待超时：${label}`);
};

const report = { steps: [], exceptions, consoleErrors, shots: [], ok: false };
try {
  const targets = await jsonGet(`http://127.0.0.1:${PORT}/json/list`);
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  };
  await send('Runtime.enable');
  await send('Page.enable');

  // ---------- 1. debugHands=1：诊断面板 + 白色遮罩层序 + 默认不透明度 ----------
  await send('Page.navigate', { url: `${BASE}/?debugHands=1` });
  await waitFor(`document.querySelector('#spatialViewport .overlay-video') !== null`, 'spatial viewport');
  await sleep(1200);
  const maskInfo = await evaluate(`(() => {
    const ws = document.querySelector('#spatialViewport.overlay-workspace');
    const video = ws?.querySelector('.overlay-video');
    const mask = ws?.querySelector('.overlay-white-mask');
    const three = ws?.querySelector('.overlay-three-host canvas');
    const hand = ws?.querySelector('.overlay-hand-canvas');
    const order = video && mask && three && hand
      ? [video.compareDocumentPosition(mask) & Node.DOCUMENT_POSITION_FOLLOWING,
         mask.compareDocumentPosition(three) & Node.DOCUMENT_POSITION_FOLLOWING,
         three.compareDocumentPosition(hand) & Node.DOCUMENT_POSITION_FOLLOWING].every(Boolean)
      : false;
    const style = mask ? getComputedStyle(mask) : null;
    const dbg = document.querySelector('.hand-debug-panel');
    return {
      maskExists: !!mask,
      order,
      opacity: style ? Number(style.opacity) : null,
      pointerEvents: style ? style.pointerEvents : null,
      zIndex: style ? style.zIndex : null,
      threeZ: three ? getComputedStyle(three.closest('.overlay-three-host')).zIndex : null,
      handZ: hand ? getComputedStyle(hand).zIndex : null,
      debugPanel: !!dbg,
      debugText: dbg ? dbg.textContent.slice(0, 60) : null
    };
  })()`);
  report.steps.push('遮罩与诊断面板: ' + JSON.stringify(maskInfo));
  if (!maskInfo.maskExists || !maskInfo.order) throw new Error('遮罩缺失或层序错误');
  if (Math.abs(maskInfo.opacity - 0.55) > 0.01) throw new Error(`默认遮罩不透明度 ${maskInfo.opacity} ≠ 0.55`);
  if (maskInfo.pointerEvents !== 'none') throw new Error('遮罩未设置 pointer-events:none');
  if (!maskInfo.debugPanel) throw new Error('?debugHands=1 下诊断面板未创建');
  report.shots.push(await shot('01-debug-panel-mask.png'));

  // ---------- 2. 遮罩不透明度可调（0 / 25 / 55 / 80） ----------
  for (const pct of [80, 25, 0, 55]) {
    await evaluate(`(() => {
      const slider = document.querySelector('#spatialSettings input[data-s="backgroundMaskOpacity"]');
      if (!slider) return 'missing';
      slider.value = String(${pct});
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(120);
    const opacity = await evaluate(`Number(getComputedStyle(document.querySelector('#spatialViewport .overlay-white-mask')).opacity)`);
    report.steps.push(`背景淡化 ${pct}% → opacity=${opacity}`);
    if (Math.abs(opacity - pct / 100) > 0.01) throw new Error(`遮罩不透明度未跟随滑块：${pct}% → ${opacity}`);
  }

  // ---------- 3. 鼠标绘制两条笔画 → 清空全部笔画 → 撤销 / 重做 ----------
  const debugHandle = await evaluate(`(() => {
    const d = window.__airDrawDebug;
    if (!d) return { hasDebug: false };
    return { hasDebug: true, count: d.controller.strokeDoc.count, models: d.controller.modelManager.all.length };
  })()`);
  if (!debugHandle.hasDebug) throw new Error('DEV 调试句柄不可用（__airDrawDebug）');
  report.steps.push('调试句柄: ' + JSON.stringify(debugHandle));
  // 识别中鼠标不能画（captureActive）→ 先结束双手识别，走文档化的鼠标备用绘制流程。
  await click('#spatialTools [data-ta="toggleCapture"]');
  await waitFor(`document.querySelector('#spatialTools [data-ta="toggleCapture"]').textContent.includes('开始双手识别')`, 'capture stopped');
  await sleep(300);
  await click('#spatialTools [data-tool="draw"]');
  await evaluate(`(() => { const b = document.querySelector('#spatialTools [data-constraint="free"]'); if (b && !b.classList.contains('active')) b.click(); return true; })()`);
  const dragPath3d = async (pts) => {
    const p0 = pts[0];
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p0[0], y: p0[1], button: 'left', clickCount: 1 });
    for (let i = 1; i < pts.length; i++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pts[i][0], y: pts[i][1], button: 'left', buttons: 1 });
      await sleep(12);
    }
    const pe = pts[pts.length - 1];
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pe[0], y: pe[1], button: 'left' });
    await sleep(150);
  };
  await dragPath3d([[300, 400], [360, 380], [420, 400], [480, 380]]);
  await dragPath3d([[560, 420], [620, 400], [680, 420]]);
  const beforeClear = await evaluate(`(() => {
    const c = window.__airDrawDebug.controller;
    return { strokes: c.strokeDoc.count, models: c.modelManager.all.length, canUndo: c.strokeDoc.canUndo };
  })()`);
  report.steps.push('清空前: ' + JSON.stringify(beforeClear));
  if (beforeClear.strokes < 2) throw new Error(`鼠标绘制未产生 2 条笔画（实际 ${beforeClear.strokes}）`);
  report.shots.push(await shot('02-before-clear.png'));

  await click('#spatialTools [data-ta="clearAll"]');
  await sleep(250);
  const afterClear = await evaluate(`(() => {
    const c = window.__airDrawDebug.controller;
    return { strokes: c.strokeDoc.count, models: c.modelManager.all.length, canUndo: c.strokeDoc.canUndo, canRedo: c.strokeDoc.canRedo, active: !!c.spatialDrawing.strokes.current };
  })()`);
  report.steps.push('清空后: ' + JSON.stringify(afterClear));
  if (afterClear.strokes !== 0) throw new Error('清空后笔画未清空');
  if (afterClear.models !== beforeClear.models) throw new Error('清空误删了已生成模型');
  if (!afterClear.canUndo) throw new Error('清空后不可撤销');
  report.shots.push(await shot('03-after-clear.png'));

  await click('#spatialTools [data-ta="undo"]');
  await sleep(200);
  const afterUndo = await evaluate(`(() => { const c = window.__airDrawDebug.controller; return { strokes: c.strokeDoc.count, models: c.modelManager.all.length }; })()`);
  report.steps.push('撤销后: ' + JSON.stringify(afterUndo));
  if (afterUndo.strokes !== beforeClear.strokes) throw new Error('撤销未恢复笔画');

  await click('#spatialTools [data-ta="redo"]');
  await sleep(200);
  const afterRedo = await evaluate(`(() => { const c = window.__airDrawDebug.controller; return { strokes: c.strokeDoc.count, models: c.modelManager.all.length }; })()`);
  report.steps.push('重做后: ' + JSON.stringify(afterRedo));
  if (afterRedo.strokes !== 0) throw new Error('重做未再次清空');
  report.shots.push(await shot('04-after-redo.png'));

  // ---------- 4. debugHands 未启用时不创建诊断面板 ----------
  await send('Page.navigate', { url: `${BASE}/` });
  await waitFor(`document.querySelector('#spatialViewport .overlay-video') !== null`, 'spatial viewport');
  await sleep(800);
  const noDebug = await evaluate(`!!document.querySelector('.hand-debug-panel')`);
  report.steps.push('未启用 debugHands 时诊断面板存在: ' + noDebug);
  if (noDebug) throw new Error('默认 URL 下不应创建诊断面板');

  report.ok = exceptions.length === 0 && consoleErrors.length === 0;
} catch (err) {
  report.ok = false;
  report.fatal = String(err);
} finally {
  if (ws) ws.close();
  chrome.kill('SIGKILL');
  fs.writeFileSync(path.join(SHOTS, 'v243_e2e_result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
