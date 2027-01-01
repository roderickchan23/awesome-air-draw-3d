// 张合度标定页面入口（由 calib.html 以 <script type="module" src> 加载）。
// 独立成外部文件的原因：vite dev 对 HTML inline module script 的 html-proxy
// 是一次性注册的，同一 HTML 被请求第二次就会报
// 「No matching HTML proxy module found」→ 脚本不执行 → harness 无法就绪；
// 外部 JS 模块走普通转换，可重复加载。
const BASE = '/awesome-air-draw-3d';
const qs = new URLSearchParams(location.hash.replace(/^#/, ''));
const VIDEO_FILE = qs.get('video') ?? 'IMG_4378.mp4';
const say = (t) => { document.getElementById('status').textContent = t; };

const audit = window.__calib = { ready: false, done: false, error: null, records: [], meta: null };

async function main() {
  const vision = await import('@mediapipe/tasks-vision');
  const { HandLandmarker, FilesetResolver } = vision;
  const fileset = await FilesetResolver.forVisionTasks(BASE + '/wasm');
  const landmarker = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: BASE + '/models/hand_landmarker.task', delegate: 'GPU' },
    runningMode: 'VIDEO', numHands: 2,
    minHandDetectionConfidence: 0.35, minHandPresenceConfidence: 0.35, minTrackingConfidence: 0.35
  });
  const video = document.getElementById('v');
  video.src = BASE + '/output/v24_3-video/' + VIDEO_FILE;
  await new Promise((res) => video.addEventListener('loadeddata', res, { once: true }));
  audit.meta = { w: video.videoWidth, h: video.videoHeight, duration: video.duration };
  say(`meta ${video.videoWidth}x${video.videoHeight} ${video.duration.toFixed(2)}s`);

  const dist = (a, b, ar) => Math.hypot((a.x - b.x) * ar, a.y - b.y);
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const FC = 0.85, FO = 1.35, TC = 0.85, TO = 1.2; // 当前 V2.4.5 标定

  const seekTo = (t) => new Promise((resolve) => {
    const on = () => { video.removeEventListener('seeked', on); resolve(); };
    video.addEventListener('seeked', on);
    video.currentTime = t;
  });

  const step = 1 / 30;
  // 画幅各向同性修正：与运行时 HandZoomController 一致，用视频真实宽高比
  // （此前硬编码 4/3，而视频是 16:9 → x 被压缩 0.75 倍，拇指/掌宽几何失真）。
  const ar = video.videoWidth / video.videoHeight;
  let idx = 0;
  for (let t = 0; t <= video.duration + 1e-6 && !audit.error; t += step) {
    await seekTo(Math.min(t, Math.max(0, video.duration - 1e-4)));
    const res = landmarker.detectForVideo(video, Math.round(t * 1000) + idx);
    idx++;
    const rec = { t: +t.toFixed(3), hands: [] };
    const landmarks = res.landmarks ?? [];
    const handed = res.handedness ?? [];
    for (let i = 0; i < landmarks.length; i++) {
      const lm = landmarks[i];
      if (!lm || lm.length < 21) continue;
      const w = lm[0];
      const pairs = [[8, 6], [12, 10], [16, 14], [20, 18]];
      const raw = pairs.map(([tip, pip]) => dist(lm[tip], w, ar) / Math.max(dist(lm[pip], w, ar), 1e-6));
      const palmW = Math.max(dist(lm[5], lm[17], ar), 1e-6);
      const thumbSpan = dist(lm[4], lm[17], ar) / palmW;
      // V2.6 捏合缩放：归一化拇指-食指间距（与运行时 HandZoomController 同口径）。
      const pinch = dist(lm[4], lm[8], ar) / palmW;
      const fingers = raw.map((r) => clamp01((r - FC) / (FO - FC)));
      fingers.push(clamp01((thumbSpan - TC) / (TO - TC)));
      const openness = fingers.reduce((s, v) => s + v, 0) / 5;
      rec.hands.push({
        label: handed[i]?.[0]?.categoryName ?? '?', score: +(handed[i]?.[0]?.score ?? 0).toFixed(3),
        raw4: raw.map((v) => +v.toFixed(3)), thumbSpan: +thumbSpan.toFixed(3),
        pinch: +pinch.toFixed(3),
        openness: +openness.toFixed(3)
      });
    }
    if (rec.hands.length) audit.records.push(rec);
    if (idx % 60 === 0) say(`t=${t.toFixed(1)}s hands=${rec.hands.length} open=${rec.hands.map((h) => h.openness).join(',')}`);
  }
  audit.done = true; audit.ready = true;
  say('DONE ' + audit.records.length + ' frames with hands');
}

main().catch((err) => {
  audit.error = String(err?.stack ?? err);
  audit.ready = true; audit.done = true;
  say('ERROR ' + audit.error);
});
