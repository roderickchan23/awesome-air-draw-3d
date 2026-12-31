import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const VIDEO_FILE = process.argv[2] || 'IMG_4378.mp4';
const PAGE = `http://127.0.0.1:5173/awesome-air-draw-3d/output/v24_3-video/harness2.html?video=${VIDEO_FILE}`;
const DIAG = 'E:\\各种任务\\awesome-air-draw-3d\\output\\diagnostics';
const SHOTS = path.join(DIAG, 'keyframes');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9237;
const PROFILE = path.join(os.tmpdir(), 'chrome-video-diag-profile');
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=820,640', '--autoplay-policy=no-user-gesture-required', 'about:blank'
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
const consoleErrors = [];
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面异常：${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ''}`);
  return r.result.value;
};

const report = { video: VIDEO_FILE, error: null, statusText: null, summary: null, shots: 0, written: [] };
const writeCsv = (file, rows) => {
  if (rows.length === 0) { fs.writeFileSync(file, ''); return; }
  const keys = Object.keys(rows[0]);
  const esc = (v) => {
    if (v == null) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = [keys.join(','), ...rows.map((r) => keys.map((k) => esc(r[k])).join(','))].join('\n');
  fs.writeFileSync(file, body);
};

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
      consoleErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: PAGE });

  let ready = false;
  for (let i = 0; i < 120; i++) {
    ready = await evaluate(`window.__videoAudit && window.__videoAudit.ready`).catch(() => false);
    if (ready) break;
    await sleep(250);
  }
  report.error = await evaluate(`window.__videoAudit.error`).catch(() => null);
  if (report.error) throw new Error(report.error);

  // 等待播放完成（真实时间；rVFC 逐帧）
  let done = false;
  for (let i = 0; i < 1200; i++) {
    done = await evaluate(`window.__videoAudit.done`);
    const n = await evaluate(`window.__videoAudit.rawFrames.length`);
    if (i % 3 === 0) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      const t = await evaluate(`window.__videoAudit.rawFrames.length ? (window.__videoAudit.rawFrames[window.__videoAudit.rawFrames.length-1].timestampMs/1000).toFixed(1) : '0'`);
      const file = path.join(SHOTS, `${VIDEO_FILE.replace(/\.mp4$/, '')}-t${t}s.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      report.shots++;
    }
    if (done) break;
    await sleep(500);
  }
  report.statusText = await evaluate(`document.getElementById('status').textContent`).catch(() => null);
  report.error = await evaluate(`window.__videoAudit.error`).catch(() => null);
  report.summary = await evaluate(`window.__videoAudit.summary`);
  if (!report.summary) throw new Error('harness 未产生 summary（status: ' + report.statusText + '）');

  // ---- 导出产物 ----
  const rawFrames = await evaluate(`window.__videoAudit.rawFrames`);
  fs.writeFileSync(path.join(DIAG, `raw_frames_${VIDEO_FILE.replace(/\.mp4$/, '')}.jsonl`), rawFrames.map((r) => JSON.stringify(r)).join('\n'));
  const metrics = await evaluate(`window.__videoAudit.frameMetrics`);
  writeCsv(path.join(DIAG, `frame_metrics_${VIDEO_FILE.replace(/\.mp4$/, '')}.csv`), metrics);
  const identityEvents = await evaluate(`window.__videoAudit.identityEvents`);
  writeCsv(path.join(DIAG, `identity_events_${VIDEO_FILE.replace(/\.mp4$/, '')}.csv`), identityEvents);
  const pinchEvents = await evaluate(`window.__videoAudit.pinchEvents`);
  writeCsv(path.join(DIAG, `pinch_metrics_${VIDEO_FILE.replace(/\.mp4$/, '')}.csv`), pinchEvents);
  const axisEvents = await evaluate(`window.__videoAudit.axisEvents`);
  writeCsv(path.join(DIAG, `axis_drag_events_${VIDEO_FILE.replace(/\.mp4$/, '')}.csv`), axisEvents);
  const failures = await evaluate(`window.__videoAudit.failures`);
  writeCsv(path.join(DIAG, `failure_stages_${VIDEO_FILE.replace(/\.mp4$/, '')}.csv`), failures);
  fs.writeFileSync(path.join(DIAG, `tracking_summary_${VIDEO_FILE.replace(/\.mp4$/, '')}.json`), JSON.stringify({ ...report.summary, consoleErrors, exceptions: consoleErrors.length }, null, 2));
  report.written = [`raw_frames_${VIDEO_FILE.replace(/\.mp4$/, '')}.jsonl`, `frame_metrics_${VIDEO_FILE}`, `identity_events_${VIDEO_FILE}`, `pinch_metrics_${VIDEO_FILE}`, `axis_drag_events_${VIDEO_FILE}`, `failure_stages_${VIDEO_FILE}`, `tracking_summary_${VIDEO_FILE}`];
  report.consoleErrors = consoleErrors;
  console.log('SUMMARY: ' + JSON.stringify(report.summary));
} catch (err) {
  report.fatal = String(err);
  console.log('FATAL: ' + report.fatal);
} finally {
  fs.writeFileSync(path.join(DIAG, `run_${VIDEO_FILE.replace(/\.mp4$/, '')}.json`), JSON.stringify(report, null, 2));
  if (ws) ws.close();
  chrome.kill('SIGKILL');
}
