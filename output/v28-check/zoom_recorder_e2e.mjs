/**
 * V2.8 缩放会话记录器浏览器 E2E（headless Chrome + 假摄像头，真实 dev 构建）。
 * 验证：面板仅在 recordZoom=1 出现、START/STOP 记录、标记、本地 JSON/CSV 下载、
 *       页面内加载 JSON 并沿生产管线回放、比对 MATCH、默认 URL 无面板、无 console 异常。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = os.tmpdir();
const PROFILE = path.join(TMP, `chrome-v28-e2e-${process.pid}`);
const DOWNLOADS = path.join(TMP, `v28-e2e-downloads-${process.pid}`);
const SHOTS = 'E://各种任务//awesome-air-draw-3d//output//v28-check';
const CHROME = 'C://Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9237;
const BASE = 'http://127.0.0.1:5173/';
const URL_WITH = BASE + '?debugHands=1&recordZoom=1';

try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
try { fs.rmSync(DOWNLOADS, { recursive: true, force: true }); } catch {}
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
    try { const res = await fetch(url); if (res.ok) return await res.json(); } catch {}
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
async function waitFor(expr, label, timeout = 15000) {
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
  return name;
}
const waitForDownload = async (prefix, ext, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const files = fs.readdirSync(DOWNLOADS).filter((f) => f.startsWith(prefix) && f.endsWith(ext) && !f.endsWith('.crdownload'));
    if (files.length > 0) return files[0];
    await sleep(200);
  }
  return null;
};

const report = { checks: [], downloads: [], exceptions, consoleErrors };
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

  // ---------- 1. 默认 URL（不带参数）不创建诊断 / 记录面板 ----------
  await send('Page.navigate', { url: BASE });
  await waitFor(`document.querySelectorAll('#spatialViewport canvas').length >= 2`, '默认进入空间画布', 20000);
  const defaultUi = await evaluate(`({
    handDebug: !!document.querySelector('.hand-debug-panel'),
    recorder: !!document.querySelector('.zoom-recorder-panel'),
    badge: document.querySelector('.brand-sub')?.textContent
  })`);
  report.checks.push({ name: '默认 URL 无诊断/记录面板', expect: { handDebug: false, recorder: false }, actual: defaultUi, pass: !defaultUi.handDebug && !defaultUi.recorder });
  report.checks.push({ name: 'UI 版本徽标（单一来源 src/version.ts）', expect: 'v2.10.0', actual: defaultUi.badge, pass: defaultUi.badge === 'v2.10.0' });

  // ---------- 2. ?debugHands=1&recordZoom=1：面板出现，等待自动开始双手识别（假摄像头） ----------
  await send('Page.navigate', { url: URL_WITH });
  await waitFor(`document.querySelectorAll('#spatialViewport canvas').length >= 2 && !!document.querySelector('.zoom-recorder-panel')`, '记录面板创建', 20000);
  const panelText0 = await evaluate(`document.querySelector('.zoom-recorder-panel').innerText.replace(/\\s+/g, ' ').slice(0, 240)`);
  report.checks.push({ name: 'recordZoom=1 创建面板且初始 IDLE / 0 帧', expect: 'Status: IDLE + Captured frames: 0', actual: panelText0, pass: panelText0.includes('ZOOM SESSION RECORDER') && panelText0.includes('Status: IDLE') && panelText0.includes('Captured frames: 0') });
  const handDebugPresent = await evaluate(`!!document.querySelector('.hand-debug-panel')`);
  report.checks.push({ name: '同时启用 debugHands 面板', expect: true, actual: handDebugPresent, pass: handDebugPresent });

  // 等待自动开始双手识别（进入空间画布自动开摄像头 + 加载 MediaPipe）
  let captureActive = false;
  try {
    await waitFor(`document.querySelector('[data-ta="toggleCapture"]').textContent.includes('结束')`, '双手识别自动开始', 20000);
    captureActive = true;
  } catch { /* 继续：某些环境 tracker 较慢 */ }
  report.checks.push({ name: '假摄像头路径自动开始识别', expect: true, actual: captureActive, pass: captureActive });

  // ---------- 3. START → 记录帧 → 标记 → STOP ----------
  await click('[data-zr-btn="start"]');
  await waitFor(`document.querySelector('[data-zr="status"]').textContent.includes('RECORDING')`, '状态变 RECORDING', 5000);
  await waitFor(`(() => { const m = document.querySelector('[data-zr="frames"]').textContent.match(/(\\d+)/); return m && Number(m[1]) > 5; })()`, '采集到 >5 帧', 25000);
  await click('[data-zr-btn="mark-false"]');
  const during = await evaluate(`({
    status: document.querySelector('[data-zr="status"]').textContent,
    elapsed: document.querySelector('[data-zr="elapsed"]').textContent,
    frames: document.querySelector('[data-zr="frames"]').textContent,
    marks: document.querySelector('[data-zr="marks"]').textContent
  })`);
  report.checks.push({ name: '录音中状态 / 帧数增长 / 标记 +1', expect: 'RECORDING & frames>5 & Marks: 1', actual: during, pass: during.status.includes('RECORDING') && during.marks.includes('Marks: 1') });
  await click('[data-zr-btn="stop"]');
  await waitFor(`document.querySelector('[data-zr="status"]').textContent.includes('STOPPED')`, '状态变 STOPPED', 5000);
  const frozen1 = await evaluate(`document.querySelector('[data-zr="frames"]').textContent`);
  await sleep(500);
  const frozen2 = await evaluate(`document.querySelector('[data-zr="frames"]').textContent`);
  report.checks.push({ name: 'STOP 后不再采集', expect: '帧数不变', actual: `${frozen1} -> ${frozen2}`, pass: frozen1 === frozen2 });

  // ---------- 4. 导出 JSON / CSV（本地下载）----------
  const exportJson = await evaluate(`(() => { const c = window.__airDrawDebug.controller; return c.exportZoomRecording('json', true); })()`);
  const parsed = JSON.parse(exportJson);
  const jsonFile = await waitForDownload('zoom-session-', '.json');
  report.checks.push({ name: '导出 JSON 下载落盘', expect: 'zoom-session-*.json', actual: jsonFile, pass: Boolean(jsonFile) });
  report.checks.push({ name: 'JSON schema / schemaVersion / 帧数', expect: 'schemaVersion=2 且 frames>5', actual: { schemaVersion: parsed.schemaVersion, frames: parsed.frames.length, metaSchema: parsed.meta.schemaVersion, fps: parsed.meta.measuredInferenceFps }, pass: parsed.schemaVersion === 2 && parsed.frames.length > 5 && parsed.meta.videoWidth > 0 && parsed.meta.videoAspect > 0 && parsed.frames.some((f) => f.videoAspect > 0) });
  const frame0 = parsed.frames[0];
  report.checks.push({ name: '帧记录字段完备（时间戳 / dt / 双手 / 姿态 / 相位 / 相机）', expect: '必需字段存在', actual: { ts: frame0.timestampMs, dt: frame0.deltaTimeMs, hands: frame0.hands.length, pose: frame0.currentPose, phase: frame0.currentPhase, rejected: frame0.rejectedReason }, pass: typeof frame0.timestampMs === 'number' && frame0.hands.length === 2 && typeof frame0.currentPose === 'string' && typeof frame0.currentPhase === 'string' && 'cameraZoomPercent' in frame0 });
  report.checks.push({ name: '导出元数据 source / scenario / 分辨率', expect: 'DESKTOP_WEBCAM / unspecified / videoWidth>0', actual: { source: parsed.meta.source, scenario: parsed.meta.scenarioTag, vw: parsed.meta.videoWidth, vh: parsed.meta.videoHeight, aspect: parsed.meta.videoAspect }, pass: parsed.meta.source === 'DESKTOP_WEBCAM' && parsed.meta.scenarioTag === 'unspecified' && parsed.meta.videoWidth > 0 && parsed.meta.videoAspect > 0 });

  await click('[data-zr-btn="export-csv"]');
  const csvFile = await waitForDownload('zoom-session-', '.csv');
  let csvOk = false;
  let csvInfo = null;
  if (csvFile) {
    const csv = fs.readFileSync(path.join(DOWNLOADS, csvFile), 'utf8');
    const lines = csv.split('\r\n');
    csvOk = lines.length === parsed.frames.length + 1 && lines[0].startsWith('frameIndex,timestampMs,deltaTimeMs');
    csvInfo = { lines: lines.length, header: lines[0].slice(0, 60) };
  }
  report.checks.push({ name: '导出 CSV 下载落盘且一帧一行', expect: `${parsed.frames.length + 1} 行`, actual: csvInfo, pass: csvOk });

  // ---------- 5. 页面内加载 JSON → 回放（生产管线）→ 比对 ----------
  const replayLoad = await evaluate(`(() => {
    const c = window.__airDrawDebug.controller;
    const r = c.loadZoomReplay(${JSON.stringify(exportJson)}, 'e2e.json');
    if (!r) return { loaded: false };
    return { loaded: true, total: r.totalFrames, finished: r.finished };
  })()`);
  report.checks.push({ name: '加载 JSON 创建回放引擎', expect: `loaded & total=${parsed.frames.length}`, actual: replayLoad, pass: replayLoad.loaded && replayLoad.total === parsed.frames.length });
  await click('[data-zr-btn="replay-step"]');
  const afterStep = await evaluate(`({ idx: window.__airDrawDebug.controller.zoomSessionReplayer.frameIndex, info: document.querySelector('[data-zr="replay-info"]').textContent.slice(0, 80) })`);
  report.checks.push({ name: '单帧步进', expect: 'frameIndex=1', actual: afterStep.idx, pass: afterStep.idx === 1 });
  await click('[data-zr-btn="replay-toggle"]');
  await waitFor(`window.__airDrawDebug.controller.zoomSessionReplayer.finished === true`, '回放完成', 25000);
  const replayReport = await evaluate(`(() => { const r = window.__airDrawDebug.controller.zoomSessionReplayer.report(); return { finished: r.finished, match: r.match, processed: r.processedFrames, total: r.totalFrames, mismatches: r.mismatches, events: r.events.length, recEvents: r.recordedEvents.length, finalDistance: r.finalDistancePct, stats: r.stats }; })()`);
  report.checks.push({ name: '回放完成且逐帧比对一致（MATCH）', expect: 'finished & match & mismatches=0', actual: replayReport, pass: replayReport.finished && replayReport.match && replayReport.mismatches.length === 0 && replayReport.processed === replayReport.total });
  const uiAfter = await evaluate(`document.querySelector('[data-zr="replay-report"]').textContent.slice(0, 120)`);
  report.checks.push({ name: '面板显示回放比对结果', expect: 'MATCH', actual: uiAfter, pass: uiAfter.includes('MATCH') });
  report.shots = [await shot('zoom-recorder-e2e.png')];

  // 无异常
  report.checks.push({ name: '0 JS 异常 / 0 console error', expect: 0, actual: { exceptions: exceptions.length, consoleErrors: consoleErrors.length }, pass: exceptions.length === 0 && consoleErrors.length === 0 });
} catch (err) {
  report.error = String(err?.stack ?? err);
} finally {
  try { ws?.close(); } catch {}
  chrome.kill('SIGKILL');
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  report.downloads = fs.existsSync(DOWNLOADS) ? fs.readdirSync(DOWNLOADS) : [];
  const allPass = !report.error && report.checks.every((c) => c.pass);
  report.allPass = allPass;
  fs.writeFileSync(path.join(SHOTS, 'zoom_recorder_e2e_result.json'), JSON.stringify(report, null, 2));
  for (const c of report.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.pass ? '' : '  -> ' + JSON.stringify(c.actual)}`);
  if (report.error) console.log('ERROR', report.error);
  console.log('downloads:', report.downloads.join(', '));
  console.log(allPass ? 'E2E ALL PASS' : 'E2E FAILED');
  process.exit(0);
}
