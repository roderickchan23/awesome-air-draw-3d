import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = os.tmpdir();
const PROFILE = path.join(TMP, 'chrome-v23-e2e-profile');
const DOWNLOADS = path.join(TMP, 'v23-e2e-downloads');
const SHOTS = 'E:\\各种任务\\awesome-air-draw-3d\\output\\v23_2-screens';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9225;
const APP = 'http://127.0.0.1:5173/';

fs.rmSync(PROFILE, { recursive: true, force: true });
fs.rmSync(DOWNLOADS, { recursive: true, force: true });
fs.mkdirSync(DOWNLOADS, { recursive: true });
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
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error('Chrome CDP 端点不可用');
};

let ws;
let nextId = 1;
const pending = new Map();
const exceptions = [];
const consoleErrors = [];

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面表达式异常：${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ''}`);
  return r.result.value;
}

async function click(selector) {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'missing';
    if (el.disabled) return 'disabled';
    el.click();
    return true;
  })()`);
  if (ok !== true) throw new Error(`点击失败 ${selector}: ${ok}`);
  await sleep(180);
}

async function waitFor(expr, label, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evaluate(expr)) return true;
    await sleep(150);
  }
  throw new Error(`等待超时：${label}`);
}

async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(SHOTS, name);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

async function dragPath(pts, moveSleep = 12) {
  const p0 = pts[0];
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p0[0], y: p0[1], button: 'left', clickCount: 1 });
  for (let i = 1; i < pts.length; i++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pts[i][0], y: pts[i][1], button: 'left', buttons: 1 });
    if (moveSleep) await sleep(moveSleep);
  }
  const pe = pts[pts.length - 1];
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pe[0], y: pe[1], button: 'left', clickCount: 1 });
  await sleep(120);
}

function parseStl(file) {
  const bytes = fs.readFileSync(file);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declared = view.getUint32(80, true);
  if (bytes.byteLength !== 84 + declared * 50) throw new Error('STL 大小不符');
  const edges = new Map();
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  let degenerate = 0;
  for (let i = 0; i < declared; i++) {
    const base = 84 + i * 50;
    if (Math.hypot(view.getFloat32(base, true), view.getFloat32(base + 4, true), view.getFloat32(base + 8, true)) < 1e-6) degenerate++;
    const v = [];
    for (let k = 0; k < 3; k++) {
      const off = base + 12 + k * 12;
      const x = view.getFloat32(off, true), y = view.getFloat32(off + 4, true), z = view.getFloat32(off + 8, true);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      v.push(`${Math.round(x / 1e-4)},${Math.round(y / 1e-4)},${Math.round(z / 1e-4)}`);
    }
    for (const [a, b] of [[v[0], v[1]], [v[1], v[2]], [v[2], v[0]]]) {
      const d = `${a}|${b}`;
      edges.set(d, (edges.get(d) ?? 0) + 1);
    }
  }
  let boundary = 0, nonManifold = 0;
  for (const [d, n] of edges) {
    const [a, b] = d.split('|');
    const rev = edges.get(`${b}|${a}`) ?? 0;
    if (n !== rev) boundary += Math.abs(n - rev);
    if (n > 1 || n + rev > 2) nonManifold += Math.max(0, n - 1) + Math.max(0, rev - 1);
  }
  return {
    triangles: declared,
    size: `${(maxX - minX).toFixed(2)} x ${(maxY - minY).toFixed(2)} x ${(maxZ - minZ).toFixed(2)} mm`,
    boundaryEdges: boundary, nonManifoldEdges: nonManifold, degenerateNormals: degenerate,
    watertight: boundary === 0 && nonManifold === 0 && degenerate === 0
  };
}

function readRowsSummary() {
  return evaluate(`Array.from(document.querySelectorAll('#modelList .model-row')).map((row) => {
    const info = row.querySelector('.model-row-info')?.textContent ?? '';
    const m = info.match(/· (\\d+) 三角形/);
    const check = row.querySelector('input.model-export-check');
    return {
      head: row.querySelector('.model-row-head')?.textContent?.replace(/\\s+/g, ' ').trim(),
      info: info.replace(/\\s+/g, ' ').trim(),
      triangles: m ? Number(m[1]) : null,
      checked: check ? check.checked : null,
      checkDisabled: check ? check.disabled : null
    };
  })`);
}

const report = { steps: [], downloads: [], exceptions, consoleErrors, shots: [] };
// V2.4.4：headless 下载偶发迟到（Blob 落盘可能超过 1.5s）→ 轮询等待新文件，最多 6s。
const waitForNewStl = async (beforeNames, timeoutMs = 6000) => {
  const deadline = Date.now() + timeoutMs;
  let files = fs.readdirSync(DOWNLOADS).filter((f) => f.endsWith('.stl'));
  while (Date.now() < deadline) {
    files = fs.readdirSync(DOWNLOADS).filter((f) => f.endsWith('.stl'));
    const fresh = files.filter((f) => !beforeNames.includes(f));
    if (fresh.length > 0) return files;
    await sleep(250);
  }
  return files;
};
try {
  const targets = await jsonGet(`http://127.0.0.1:${PORT}/json/list`);
  const pageTarget = targets.find((t) => t.type === 'page');
  ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  });

  await send('Runtime.enable');
  await send('Page.enable');
  try { await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS }); }
  catch { await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS }); }
  await send('Page.navigate', { url: APP });

  // ---------- 1. 两个步骤导航 + 空间画布初始化 ----------
  await waitFor(
    `document.querySelectorAll('#modeNav [data-mode]').length === 2 && !document.getElementById('view-spatial').classList.contains('hidden') && document.querySelectorAll('#spatialViewport canvas').length >= 2 && document.querySelectorAll('#spatialTools [data-constraint]').length === 2`,
    '空间画布初始化', 20000
  );
  const nav = await evaluate(`({
    modes: Array.from(document.querySelectorAll('#modeNav [data-mode]')).map((b) => b.textContent.trim()),
    active: document.querySelector('#modeNav [data-mode].active')?.dataset.mode,
    constraints: Array.from(document.querySelectorAll('#spatialTools [data-constraint]')).map((b) => b.textContent.trim() + (b.classList.contains('active') ? '*' : '')),
    planeState: document.querySelector('.tool-plane-state')?.textContent,
    hint: document.querySelector('#view-spatial .view-hint')?.textContent
  })`);
  report.steps.push('步骤导航与空间工具栏: ' + JSON.stringify(nav));
  report.shots.push(await shot('01-spatial-initial.png'));

  // 等待自动开始双手识别（headless 假摄像头）并验证「识别中鼠标不能画画」
  const vp = await evaluate(`(() => { const r = document.getElementById('spatialViewport').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  report.steps.push('空间视口矩形: ' + JSON.stringify(vp));
  const vpPt = (fx, fy) => [Math.round(vp.x + vp.w * fx), Math.round(vp.y + vp.h * fy)];

  let captureActive = false;
  try {
    await waitFor(`document.querySelector('[data-ta="toggleCapture"]').textContent.includes('结束')`, '双手识别自动开始', 12000);
    captureActive = true;
  } catch { /* tracker 在 headless 可能未就绪 */ }
  report.steps.push(`进入空间画布自动开始识别: ${captureActive}`);
  if (captureActive) {
    await waitFor(`document.getElementById('chipCamera').textContent.includes('开启') || true`, 'camera chip', 1000).catch(() => {});
    await dragPath([vpPt(0.32, 0.5), vpPt(0.4, 0.48), vpPt(0.5, 0.45), vpPt(0.6, 0.5)]);
    await sleep(500);
    const strokeCountDuringCapture = await evaluate(`document.querySelectorAll('#strokeManagerPanel .stroke-row').length`);
    const toastsDuring = await evaluate(`document.getElementById('toasts')?.textContent ?? ''`);
    report.steps.push(`识别中鼠标拖拽后笔画数=${strokeCountDuringCapture}（期望 0）；toast=${toastsDuring.replace(/\s+/g, ' ').slice(0, 80)}`);
    await click('[data-ta="toggleCapture"]');
    await waitFor(`document.querySelector('[data-ta="toggleCapture"]').textContent.includes('开始')`, '停止双手识别', 8000);
    report.steps.push('已手动结束双手识别（关闭摄像头/跟踪），进入鼠标备用绘图验证');
  } else {
    report.steps.push('headless 下 tracker 未就绪（captureActive=false），直接进入鼠标备用绘图验证');
  }

  // ---------- 2. 2D 平面模式（当前坐标系 XY）画闭合轮廓 → 自动拉伸 ----------
  await click('#spatialTools [data-tool="draw"]');
  await click('[data-constraint="plane"]');
  await sleep(300);
  const planeState2d = await evaluate(`({ text: document.querySelector('.tool-plane-state')?.textContent, locked: document.querySelector('.tool-plane-state')?.classList.contains('locked'), active: document.querySelector('[data-constraint="plane"]')?.classList.contains('active') })`);
  report.steps.push('切到 2D 平面: ' + JSON.stringify(planeState2d));
  report.shots.push(await shot('02-spatial-2d-plane.png'));

  const ellipse = [];
  const N = 34;
  for (let i = 0; i <= N; i++) {
    const a = (i / N) * Math.PI * 2;
    ellipse.push(vpPt(0.52 + Math.cos(a) * 0.11, 0.5 + Math.sin(a) * 0.19));
  }
  await evaluate(`(() => { window.__dbg2 = { pd: 0, pm: 0, pu: 0, targets: [] }; const vp = document.getElementById('spatialViewport'); vp.addEventListener('pointerdown', (e) => { window.__dbg2.pd++; window.__dbg2.targets.push(e.target.tagName + '#' + e.target.id); }, true); vp.addEventListener('pointermove', () => window.__dbg2.pm++, true); vp.addEventListener('pointerup', () => window.__dbg2.pu++, true); return true; })()`);
  await dragPath(ellipse, 14);
  await sleep(900);
  const dbg2d = await evaluate(`({ dbg: window.__dbg2, toasts: document.getElementById('toasts')?.textContent?.replace(/\\s+/g, ' ').slice(0, 240), strokes: document.querySelectorAll('#strokeManagerPanel .stroke-row').length, rows: document.querySelectorAll('#modelList .model-row').length, hud: document.getElementById('spatialHud')?.textContent })`);
  report.steps.push('2D drag debug: ' + JSON.stringify(dbg2d));
  if (dbg2d.toasts.includes('平面轮廓建模失败')) throw new Error('2D 平面轮廓建模失败: ' + dbg2d.toasts);
  await waitFor(`document.getElementById('toasts')?.textContent.includes('平面轮廓已拉伸成实体') || document.getElementById('toasts')?.textContent.includes('平面轮廓建模失败')`, '2D 平面轮廓拉伸结果', 6000);
  const toast2d = await evaluate(`document.getElementById('toasts').textContent.replace(/\\s+/g, ' ').slice(0, 160)`);
  const rowsAfter2d = await readRowsSummary();
  report.steps.push(`2D 平面轮廓绘制后 toast: ${toast2d}`);
  report.steps.push('2D 后模型列表: ' + JSON.stringify(rowsAfter2d));
  report.shots.push(await shot('03-spatial-2d-drawn.png'));

  // ---------- 3. 3D 立体模式画开放曲线 → 空间管实体 ----------
  await click('[data-constraint="free"]');
  await sleep(250);
  const planeState3d = await evaluate(`document.querySelector('.tool-plane-state')?.textContent`);
  report.steps.push('切到 3D 立体: ' + planeState3d);
  const wave = [];
  for (let i = 0; i <= 20; i++) {
    const fy = 0.62 + Math.sin(i * 0.55) * 0.06;
    wave.push(vpPt(0.28 + i * 0.022, fy));
  }
  await dragPath(wave, 14);
  await waitFor(`document.querySelectorAll('#strokeManagerPanel .stroke-row').length >= 1`, '3D 笔画记录', 5000);
  await sleep(700);
  const rowsAfter3d = await readRowsSummary();
  report.steps.push('3D 笔画后模型列表: ' + JSON.stringify(rowsAfter3d.map((r) => ({ head: r.head, triangles: r.triangles, checked: r.checked }))));
  report.shots.push(await shot('04-spatial-3d-drawn.png'));

  // ---------- 3b. 3D 立体模式画一个锐角（90° 拐角）→ 验证拐角保持路径不崩且管体水密 ----------
  const vPts = [];
  for (let i = 0; i <= 14; i++) vPts.push(vpPt(0.50 + i * 0.012, 0.76));
  for (let i = 1; i <= 12; i++) vPts.push(vpPt(0.50 + 14 * 0.012, 0.76 - i * 0.014));
  await dragPath(vPts, 14);
  await sleep(900);
  const rowsAfterCorner = await readRowsSummary();
  report.steps.push('拐角笔画后模型列表: ' + JSON.stringify(rowsAfterCorner.map((r) => ({ head: r.head, info: r.info, triangles: r.triangles }))));
  report.steps.push('拐角笔画 toast: ' + (await evaluate(`document.getElementById('toasts')?.textContent?.replace(/\\s+/g, ' ').slice(0, 200)`)));
  report.shots.push(await shot('04b-spatial-3d-corner.png'));

  // ---------- 4. 第二步「三维模型」：预览 + 勾选导出 ----------
  await click('#modeNav [data-mode="model"]');
  await waitFor(`!document.getElementById('view-build').classList.contains('hidden') && !document.getElementById('modelPanel').classList.contains('hidden')`, '三维模型视图', 8000);
  await sleep(900);
  const modelView = await evaluate(`({
    toolbarHidden: document.getElementById('toolbar').classList.contains('hidden'),
    propsHidden: document.getElementById('properties').classList.contains('hidden'),
    spatialHidden: document.getElementById('view-spatial').classList.contains('hidden'),
    activeMode: document.querySelector('#modeNav [data-mode].active')?.dataset.mode,
    kicker: document.querySelector('#view-build .view-kicker')?.textContent,
    hint: document.querySelector('#view-build .view-hint')?.textContent,
    previewCanvases: Array.from(document.querySelectorAll('#preview3d canvas')).map((c) => ({ w: c.width, h: c.height })),
    exportBtn: document.getElementById('btnModelExport')?.textContent,
    exportDisabled: document.getElementById('btnModelExport')?.disabled,
    hudStatus: document.getElementById('hudStatus')?.textContent
  })`);
  report.steps.push('三维模型视图: ' + JSON.stringify(modelView));
  const rowsModel = await readRowsSummary();
  report.steps.push('模型列表: ' + JSON.stringify(rowsModel));
  report.shots.push(await shot('05-model-preview.png'));

  // 取消勾选除第二个（3D 波浪）以外的模型 → 只剩 1 个可导出（每次点击后列表会重渲染，需重新查询）
  await evaluate(`(() => { const n = document.querySelectorAll('#modelList .model-row input.model-export-check').length; for (let i = 0; i < n; i++) { if (i === 1) continue; const b = document.querySelectorAll('#modelList .model-row input.model-export-check')[i]; if (b && b.checked) b.click(); } return true; })()`);
  await sleep(250);
  const afterUncheck = await evaluate(`({ btn: document.getElementById('btnModelExport')?.textContent, disabled: document.getElementById('btnModelExport')?.disabled })`);
  const rowsSel = await readRowsSummary();
  report.steps.push('取消勾选第一个模型后按钮: ' + JSON.stringify(afterUncheck) + ' 勾选状态=' + JSON.stringify(rowsSel.map((r) => r.checked)));
  // 「打印检查」只覆盖所选子集
  await click('[data-ma="printCheck"]');
  await sleep(400);
  const reportText = await evaluate(`document.getElementById('modelPanelReport')?.textContent?.replace(/\\s+/g, ' ').slice(0, 200)`);
  report.steps.push('打印检查(所选子集): ' + reportText);
  // 导出所选子集
  const beforeFirst = fs.readdirSync(DOWNLOADS).filter((f) => f.endsWith('.stl'));
  await click('#btnModelExport');
  let files = await waitForNewStl(beforeFirst);
  for (const f of files) report.downloads.push({ file: f, ...parseStl(path.join(DOWNLOADS, f)) });
  const checkedRow = rowsSel.find((r) => r.checked);
  report.steps.push(`导出所选 1 个：期望三角形=${checkedRow?.triangles} 实际下载=${JSON.stringify(report.downloads.map((d) => ({ triangles: d.triangles, watertight: d.watertight, size: d.size, boundary: d.boundaryEdges, nonManifold: d.nonManifoldEdges })))}`);

  // 重新全部勾选（列表每次点击后重渲染，按索引重新查询）→ 导出全部
  await evaluate(`(() => { const n = document.querySelectorAll('#modelList .model-row input.model-export-check').length; for (let pass = 0; pass < 3; pass++) { for (let i = 0; i < n; i++) { const b = document.querySelectorAll('#modelList .model-row input.model-export-check')[i]; if (b && !b.checked) { b.click(); break; } } } return true; })()`);
  await sleep(300);
  const rowsAll = await readRowsSummary();
  const btnAll = await evaluate(`document.getElementById('btnModelExport')?.textContent`);
  const totalExpected = rowsAll.reduce((s, r) => s + (r.triangles ?? 0), 0);
  report.steps.push('全部勾选按钮: ' + btnAll + ' 勾选=' + JSON.stringify(rowsAll.map((r) => r.checked)));
  report.shots.push(await shot('06-model-all-checked.png'));
  const beforeSecond = fs.readdirSync(DOWNLOADS).filter((f) => f.endsWith('.stl'));
  await click('#btnModelExport');
  files = await waitForNewStl(beforeSecond);
  const newFiles = files.filter((f) => !beforeSecond.includes(f));
  for (const f of newFiles) report.downloads.push({ file: f, ...parseStl(path.join(DOWNLOADS, f)) });
  const allExport = report.downloads[report.downloads.length - 1];
  report.steps.push(`导出全部 ${rowsAll.length} 个：期望三角形合计=${totalExpected} 实际=${allExport?.triangles} watertight=${allExport?.watertight} size=${allExport?.size}`);

  // 点击「选」高亮模型 → 预览不报错
  await evaluate(`document.querySelectorAll('#modelList .model-row')[0]?.querySelector('.btn-mini')?.click()`);
  await sleep(500);
  report.steps.push('点击模型「选」后 selected 行数=' + (await evaluate(`document.querySelectorAll('#modelList .model-row.selected').length`)));
  report.shots.push(await shot('07-model-selected.png'));

  // resize 刷新
  await evaluate(`window.dispatchEvent(new Event('resize')); true`);
  await sleep(400);

  // ---------- 5. 回到空间画布：内容仍在 ----------
  await click('#modeNav [data-mode="spatial"]');
  await waitFor(`!document.getElementById('view-spatial').classList.contains('hidden')`, '返回空间画布', 6000);
  await sleep(700);
  const back = await evaluate(`({
    strokes: document.querySelectorAll('#strokeManagerPanel .stroke-row').length,
    badge: document.getElementById('spatialBadge')?.textContent?.slice(0, 60),
    planeState: document.querySelector('.tool-plane-state')?.textContent
  })`);
  report.steps.push('返回空间画布: ' + JSON.stringify(back));
  report.shots.push(await shot('08-back-to-spatial.png'));
} catch (err) {
  report.fatal = err.message;
} finally {
  if (ws) ws.close();
  chrome.kill('SIGKILL');
  // V2.4.5：Chrome 偶发把 Blob 下载延迟到会话结束后才落盘（实测可拖 15s+）。
  // 终态验证：等目录里凑齐两次导出的文件（最多 10s），按时间序解析并核对期望三角形数。
  try {
    const deadline = Date.now() + 10000;
    let finalFiles = fs.readdirSync(DOWNLOADS).filter((f) => f.endsWith('.stl'));
    while (finalFiles.length < 2 && Date.now() < deadline) {
      await new Promise((r2) => setTimeout(r2, 300));
      finalFiles = fs.readdirSync(DOWNLOADS).filter((f) => f.endsWith('.stl'));
    }
    const parsed = finalFiles
      .map((f) => ({ file: f, mtime: fs.statSync(path.join(DOWNLOADS, f)).mtimeMs, ...parseStl(path.join(DOWNLOADS, f)) }))
      .sort((a, b) => a.mtime - b.mtime);
    report.finalExport = {
      files: parsed.map((p) => ({ file: p.file, triangles: p.triangles, watertight: p.watertight })),
      exportSelected2416: parsed.length >= 1 && parsed[0].triangles === 2416 && parsed[0].watertight,
      exportAll3876: parsed.length >= 2 && parsed[parsed.length - 1].triangles === 3876 && parsed[parsed.length - 1].watertight
    };
    report.steps.push(
      '导出终态验证: ' + JSON.stringify(report.finalExport)
    );
  } catch (e2) {
    report.steps.push('导出终态验证失败: ' + e2.message);
  }
  console.log(JSON.stringify(report, null, 2));
}
