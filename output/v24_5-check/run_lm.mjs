/** 双手 landmark 导出 runner：逐帧 seek 跑真实 MediaPipe，导出原始关键点（双手缩放分析用）。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VIDEO_FILE = process.argv[2] ?? 'IMG_4378.mp4';
const OUT = path.join('output/v24_5-check', `lm_${VIDEO_FILE.replace(/\.mp4$/, '')}.json`);
// 用 hash 传参：vite dev 对带 ?query 的 HTML 请求会报
// 「No matching HTML proxy module found」→ inline module 不执行 → harness 永远不就绪。
const PAGE = `http://127.0.0.1:5173/awesome-air-draw-3d/output/v24_5-check/lm.html#video=${VIDEO_FILE}`;
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9247;
// 每次运行独立 profile：残留 Chrome crashpad 句柄会导致 EBUSY（rmSync 崩溃）。
const PROFILE = path.join(os.tmpdir(), `chrome-calib-profile-${process.pid}`);
try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=680,700', '--autoplay-policy=no-user-gesture-required', 'about:blank'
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

const report = { video: VIDEO_FILE, error: null, meta: null, records: [] };
try {
  const targets = await jsonGet(`http://127.0.0.1:${PORT}/json/list`);
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id).resolve(m.result); pending.delete(m.id); }
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: PAGE });

  let ready = false;
  for (let i = 0; i < 240; i++) {
    ready = await evaluate('!!window.__calib').catch(() => false);
    if (ready) break;
    await sleep(500);
  }
  if (!ready) throw new Error('harness 未就绪');
  let done = false;
  for (let i = 0; i < 1200; i++) {
    done = await evaluate('window.__calib && window.__calib.done').catch(() => false);
    if (done) break;
    const err = await evaluate('window.__calib.error').catch(() => null);
    if (err) { report.error = err; break; }
    await sleep(500);
  }
  report.meta = await evaluate('window.__calib.meta');
  report.error = await evaluate('window.__calib.error');
  report.records = JSON.parse(await evaluate('JSON.stringify(window.__calib.records)') ?? '[]');
} catch (err) {
  report.error = String(err?.message ?? err);
} finally {
  try { ws.close(); } catch {}
  chrome.kill('SIGKILL');
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  fs.writeFileSync(OUT, JSON.stringify(report));
  console.log(`written ${OUT}: records=${report.records.length} error=${report.error ?? 'none'}`);
  process.exit(0);
}
