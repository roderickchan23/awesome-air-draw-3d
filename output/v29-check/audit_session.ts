/**
 * V2.9 真实会话生产管线审计脚本：
 * 用法：npx tsx output/v29-check/audit_session.ts <zoom-session.json>
 * 输出：回放事件（时间/方向）、录制事件数、最终相机百分比、差异分类统计。
 */
import fs from 'node:fs';
import { parseZoomSession } from '../../src/diagnostics/ZoomSession';
import { ZoomSessionReplayer } from '../../src/diagnostics/ZoomSessionReplay';

const file = process.argv[2];
if (!file) {
  console.error('usage: tsx output/v29-check/audit_session.ts <zoom-session.json>');
  process.exit(1);
}
const session = parseZoomSession(fs.readFileSync(file, 'utf8'));
const rep = new ZoomSessionReplayer(session);
while (rep.step()) { /* process */ }
const report = rep.report();
console.log(JSON.stringify({
  frames: session.frames.length,
  meta: {
    videoWidth: session.meta.videoWidth,
    videoHeight: session.meta.videoHeight,
    videoAspect: session.meta.videoAspect,
    measuredFps: session.meta.measuredInferenceFps,
    recordedHandZoomKeys: Object.keys(session.meta.config.handZoom),
    // V2.10 连续模型配置（旧会话的捏合时代键在回放时被忽略，控制器取默认值）
    sensitivity_inConfig: (session.meta.config.handZoom as unknown as Record<string, unknown>).sensitivity ?? null
  },
  replayEvents: report.events.map((e) => ({ dir: e.direction, frame: e.frameIndex, tSec: +(e.timestampMs / 1000).toFixed(2), seq: e.sequenceId })),
  recordedEvents: report.recordedEvents.length,
  finalDistancePct: report.finalDistancePct,
  finalCameraZoomPercent: report.finalCameraZoomPercent,
  mismatchKinds: report.mismatches.reduce<Record<string, number>>((a, m) => { a[m.kind] = (a[m.kind] ?? 0) + 1; return a; }, {})
}, null, 2));
