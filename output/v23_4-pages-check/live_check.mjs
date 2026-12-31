import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const APP = 'https://roderickchan23.github.io/awesome-air-draw-3d/';
const SHOTS = 'E:\\各种任务\\awesome-air-draw-3d\\output\\v23_4-pages-check';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9231;
const PROFILE = path.join(os.tmpdir(), 'chrome-pages-live-profile');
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
const exceptions = [], consoleErrors = [], failedRequests = [];
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value;
};

const report = { url: APP, exceptions, consoleErrors, failedRequests, steps: [] };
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
    } else if (m.method === 'Network.loadingFailed') {
      failedRequests.push(m.params.errorText);
    }
  };
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: APP });
  await sleep(4000);

  const info = await evaluate(`(() => ({
    title: document.title,
    origin: location.origin,
    path: location.pathname,
    navText: (document.querySelector('nav')?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
    bodyLen: document.body.innerText.length,
    canvases: document.querySelectorAll('canvas').length,
    hasVideo: !!document.querySelector('video'),
    buttons: Array.from(document.querySelectorAll('button')).slice(0, 8).map(b => b.innerText.trim()).filter(Boolean)
  }))()`);
  report.steps.push('首页 DOM: ' + JSON.stringify(info));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(SHOTS, 'live-home.png'), Buffer.from(shot.data, 'base64'));
  report.ok = exceptions.length === 0 && consoleErrors.length === 0 && failedRequests.length === 0 && info.canvases >= 1;
} catch (err) {
  report.ok = false;
  report.fatal = String(err);
} finally {
  if (ws) ws.close();
  chrome.kill('SIGKILL');
  fs.writeFileSync(path.join(SHOTS, 'live_check_result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
