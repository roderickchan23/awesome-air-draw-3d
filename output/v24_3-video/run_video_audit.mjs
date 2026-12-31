import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PAGE = 'http://127.0.0.1:5173/awesome-air-draw-3d/output/v24_3-video/harness.html';
const SHOTS = 'E:\\各种任务\\awesome-air-draw-3d\\output\\v24_3-video';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9235;
const PROFILE = path.join(os.tmpdir(), 'chrome-video-audit-profile');
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=800,700', '--autoplay-policy=no-user-gesture-required', 'about:blank'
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

const report = { meta: null, summary: null, error: null, shots: [] };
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
    }
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: PAGE });
  // 等待 harness 就绪（解码成功或失败）
  ws.onmessage = ws.onmessage; // keep
  let ready = false;
  for (let i = 0; i < 100; i++) {
    ready = await evaluate(`window.__videoAudit && window.__videoAudit.ready`).catch(() => false);
    if (ready) break;
    await sleep(300);
  }
  report.status = await evaluate(`document.getElementById('status').textContent`).catch(() => null);
  if (!ready) throw new Error('harness 未就绪（页面加载失败）');
  report.meta = await evaluate(`window.__videoAudit.meta`);
  report.error = await evaluate(`window.__videoAudit.error`);
  if (report.error) throw new Error('视频解码失败：' + report.error + '（很可能是 HEVC 编码，Chrome 无法解码）');
  await send('Emulation.setVirtualTimePolicy', { policy: 'pause' }).catch(() => {}); // noop，保持真实时间
  // 等待跑完（最长 3 分钟）
  for (let i = 0; i < 360; i++) {
    const done = await evaluate(`window.__videoAudit.done`);
    const n = await evaluate(`window.__videoAudit.frames.length`);
    if (i % 5 === 0) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(SHOTS, `frame-${String(report.shots.length).padStart(2, '0')}-t${(n / 30).toFixed(0)}s.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      report.shots.push(file);
    }
    if (done) break;
    const errNow = await evaluate(`window.__videoAudit.error`).catch(() => null);
    if (errNow) { report.error = errNow; break; }
    await sleep(500);
  }
  report.status = await evaluate(`document.getElementById('status').textContent`).catch(() => null);
  report.summary = await evaluate(`window.__videoAudit.summary`);
  // 取关键帧数据：每秒抽 2 帧的紧凑时间线
  report.timeline = await evaluate(`(() => {
    const fs = window.__videoAudit.frames;
    const out = [];
    let lastSec = -1;
    for (const f of fs) {
      const sec = Math.floor(f.t / 500);
      if (sec !== lastSec) { lastSec = sec; out.push(f); }
    }
    return out;
  })()`);
  fs.writeFileSync(path.join(SHOTS, 'video_audit_result.json'), JSON.stringify(report, null, 2));
  console.log('SUMMARY: ' + JSON.stringify(report.summary));
  console.log('timeline points: ' + (report.timeline?.length ?? 0));
  console.log('shots: ' + report.shots.length);
} catch (err) {
  report.fatal = String(err);
  fs.writeFileSync(path.join(SHOTS, 'video_audit_result.json'), JSON.stringify(report, null, 2));
  console.log('FATAL: ' + report.fatal);
  if (report.meta) console.log('meta: ' + JSON.stringify(report.meta));
} finally {
  if (ws) ws.close();
  chrome.kill('SIGKILL');
}
