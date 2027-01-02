// 双手 landmark 导出页面入口（供双手缩放灵敏度分析：生产口径 MediaPipe，逐帧原始关键点）。
const BASE = '/awesome-air-draw-3d';
const qs = new URLSearchParams(location.hash.replace(/^#/, ''));
const VIDEO_FILE = qs.get('video') ?? 'screen_195431.mp4';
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
  video.src = BASE + '/output/v24_5-check/' + VIDEO_FILE;
  await new Promise((res) => video.addEventListener('loadeddata', res, { once: true }));
  audit.meta = { w: video.videoWidth, h: video.videoHeight, duration: video.duration };
  say(`meta ${video.videoWidth}x${video.videoHeight} ${video.duration.toFixed(2)}s`);
  const seekTo = (t) => new Promise((resolve) => {
    const on = () => { video.removeEventListener('seeked', on); resolve(); };
    video.addEventListener('seeked', on);
    video.currentTime = t;
  });
  const step = 1 / 30;
  let idx = 0;
  for (let t = 0; t <= video.duration + 1e-6 && !audit.error; t += step) {
    await seekTo(Math.min(t, Math.max(0, video.duration - 1e-4)));
    const res = landmarker.detectForVideo(video, Math.round(t * 1000) + idx);
    idx++;
    const rec = { t: +t.toFixed(3), hands: [] };
    const landmarks = res.landmarks ?? [];
    const handed = res.handedness ?? [];
    for (let i = 0; i < landmarks.length; i++) {
      const lmm = landmarks[i];
      if (!lmm || lmm.length < 21) continue;
      rec.hands.push({
        label: handed[i]?.[0]?.categoryName ?? '?',
        score: +(handed[i]?.[0]?.score ?? 0).toFixed(3),
        lm: lmm.map((p) => [+p.x.toFixed(4), +p.y.toFixed(4), +(p.z ?? 0).toFixed(3)])
      });
    }
    if (rec.hands.length) audit.records.push(rec);
    if (idx % 150 === 0) say(`t=${t.toFixed(1)}s hands=${rec.hands.length}`);
  }
  audit.done = true; audit.ready = true;
  say('DONE ' + audit.records.length + ' frames with hands');
}
main().catch((err) => {
  audit.error = String(err?.stack ?? err);
  audit.ready = true; audit.done = true;
  say('ERROR ' + audit.error);
});
