/**
 * V2.8 桌面摄像头可靠性工具链测试：
 *  - ZoomSessionRecorder：显式 START 才记录、元数据/帧记录、上限与警告、JSON/CSV 导出、schemaVersion 校验；
 *  - 统计与校准只读读数（不自动改阈值）；
 *  - 真实 V2Controller.tick() 管线：记录 → 导出 JSON → 生产管线回放（BimanualGestureManager + HandZoomController）
 *    → 与录制事件/命令/相机状态逐帧比对；丢失帧保留；回放速度/暂停/单帧控制。
 *  V2.10：手势改为双手张开「慢拉/慢压」——测试夹具用张开手掌 + 双手水平移动，驱动真实手势事件。
 */
import { describe, it, before, after } from 'node:test';
import * as THREE from 'three';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { expect } from './assertHelpers';
import { V2Controller, type V2Host } from '../src/v2/V2Controller';
import { DEFAULT_SETTINGS } from '../src/utils/Constants';
import type { BimanualFrame, DetectedHand } from '../src/camera/BimanualTypes';
import type { CameraManager } from '../src/camera/CameraManager';
import type { HandTracker } from '../src/camera/HandTracker';
import type { CameraOverlayWorkspace } from '../src/ui/CameraOverlayWorkspace';
import { FRAME_GIZMO_SIZE } from '../src/spatial/CoordinateFrame';
import {
  ZoomSessionRecorder,
  ZOOM_RECORDER_DEFAULT_MAX_FRAMES
} from '../src/diagnostics/ZoomSessionRecorder';
import { ZoomSessionReplayer } from '../src/diagnostics/ZoomSessionReplay';
import {
  ZOOM_SESSION_SCHEMA_VERSION,
  analyzeZoomFrames,
  computeStats,
  parseZoomSession,
  serializeZoomSession,
  type ZoomFrameRecord,
  type ZoomSessionConfigSnapshot,
  type ZoomSessionFile
} from '../src/diagnostics/ZoomSession';

const F = 16.67;
const VW = 800;
const VH = 600;
const VIDEO_W = 640;
const VIDEO_H = 480;
const CAM_DIST = 500;
const PALM_HALF = 0.09;
const SPREAD_D = 1.1;

function lm(x: number, y: number): NormalizedLandmark {
  return { x, y, z: 0, visibility: 0.99 };
}

/** aspect = 4/3 时归一化捏合距离恰好 = dNorm（掌宽 0.18 水平、指尖横距 dNorm×0.18）。 */
function makeZoomHand(role: 'Left' | 'Right', mid: { x: number; y: number }, dNorm: number): DetectedHand {
  const cx = mid.x / VW;
  const cy = mid.y / VH;
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, (_, i) => lm(cx + (i % 5) * 0.002, cy + Math.floor(i / 5) * 0.002));
  l[0] = lm(cx, cy + 0.12);
  l[5] = lm(cx - PALM_HALF, cy + 0.06);
  l[9] = lm(cx, cy + 0.04);
  l[17] = lm(cx + PALM_HALF, cy + 0.06);
  const gap = dNorm * 0.18;
  l[4] = lm(cx - gap / 2, cy - 0.02);
  l[8] = lm(cx + gap / 2, cy - 0.02);
  return { landmarks: l, worldLandmarks: null, handedness: role, handednessConfidence: 0.99, timestamp: 0 };
}

function makeIdleRight(): DetectedHand {
  return makeZoomHand('Right', { x: 460, y: 250 }, 0.9);
}

// ---------------------------------------------------------------------------
// 最小 DOM 垫片（与既有集成测试一致）
// ---------------------------------------------------------------------------
class FakeElement {
  id = '';
  className = '';
  textContent = '';
  innerHTML = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  classList = { add: () => {}, remove: () => {}, toggle: () => false, contains: () => false };
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelector(): FakeElement { return new FakeElement(); }
  querySelectorAll(): FakeElement[] { return []; }
  appendChild(el: FakeElement): FakeElement { return el; }
  remove(): void {}
  setAttribute(): void {}
  getAttribute(): string | null { return null; }
  getBoundingClientRect() { return { x: 0, y: 0, width: VW, height: VH, left: 0, top: 0, right: VW, bottom: VH }; }
  click(): void {}
  contains(): boolean { return false; }
}
const elements = new Map<string, FakeElement>();
function fakeDoc(): unknown {
  return {
    getElementById(id: string): FakeElement {
      let el = elements.get(id);
      if (!el) { el = new FakeElement(); el.id = id; elements.set(id, el); }
      return el;
    },
    querySelector(): FakeElement { return new FakeElement(); },
    querySelectorAll(): FakeElement[] { return []; },
    createElement(): FakeElement { return new FakeElement(); },
    addEventListener(): void {},
    body: new FakeElement(),
    documentElement: new FakeElement()
  };
}
let savedDocument: unknown;
let savedWindow: unknown;
before(() => {
  savedDocument = (globalThis as Record<string, unknown>).document;
  savedWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).document = fakeDoc();
  (globalThis as Record<string, unknown>).window = {
    devicePixelRatio: 1,
    addEventListener(): void {},
    removeEventListener(): void {},
    setTimeout: (fn: () => void) => { fn(); return 0; }
  };
});
after(() => {
  (globalThis as Record<string, unknown>).document = savedDocument;
  (globalThis as Record<string, unknown>).window = savedWindow;
});

const camera = new THREE.PerspectiveCamera(50, VW / VH, 1, 4000);
camera.position.set(0, 0, CAM_DIST);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

function screenOf(p: THREE.Vector3): { x: number; y: number } {
  const v = p.clone().project(camera);
  return { x: ((v.x + 1) / 2) * VW, y: ((1 - v.y) / 2) * VH };
}

class FakeTracker {
  frame: BimanualFrame = { hands: [], stale: false, heldMs: 0, error: false, timestamp: 0 };
  detectBimanual(_video: HTMLVideoElement, timestampMs: number): BimanualFrame {
    return { ...this.frame, timestamp: timestampMs };
  }
}

class FakeOverlay {
  readonly scene = new THREE.Scene();
  readonly camera = camera;
  videoElement = { readyState: 4, videoWidth: VIDEO_W, videoHeight: VIDEO_H } as unknown as HTMLVideoElement;
  zoomCalls: number[] = [];
  simCameraDistance = CAM_DIST;
  lastFrameQuaternion: THREE.Quaternion | null = null;
  viewportW(): number { return VW; }
  viewportH(): number { return VH; }
  visibleWidthAtZ0(): number {
    return 2 * this.simCameraDistance * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH);
  }
  referenceVisibleWidthAtZ0(): number {
    return 2 * CAM_DIST * Math.tan(THREE.MathUtils.degToRad(25)) * (VW / VH);
  }
  get cameraDistance(): number { return this.simCameraDistance; }
  get cameraZoomPercent(): number { return (CAM_DIST / this.simCameraDistance) * 100; }
  workspaceBoxDimensions(): [number, number, number] | null { return null; }
  worldToScreen(p: THREE.Vector3): { x: number; y: number } { return screenOf(p); }
  landmarkToScreen(nx: number, ny: number): { x: number; y: number } { return { x: nx * VW, y: ny * VH }; }
  rayFromScreen(px: number, py: number): THREE.Raycaster {
    const rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2((px / VW) * 2 - 1, 1 - (py / VH) * 2), camera);
    return rc;
  }
  unprojectScreenAtZ(px: number, py: number, z: number): THREE.Vector3 | null {
    const ray = this.rayFromScreen(px, py).ray;
    const t = (z - ray.origin.z) / ray.direction.z;
    return t > 1e-3 ? ray.origin.clone().addScaledVector(ray.direction, t) : null;
  }
  updateMapping(): void {}
  setMirrored(): void {}
  setVideoSource(): void {}
  setCoordinateFrame(q: THREE.Quaternion): void { this.lastFrameQuaternion = q.clone(); }
  setHandStates(): void {}
  setWorkspaceBounds(): void {}
  setPlaneHelper(): void {}
  setAxisHighlight(): void {}
  setCursor(): void {}
  setBrushTip(): void {}
  setCursorState(): void {}
  setPreviewLine(): void {}
  zoomByFactor(f: number): void {
    this.zoomCalls.push(f);
    this.simCameraDistance = Math.min(CAM_DIST * 2.2, Math.max(CAM_DIST * 0.35, this.simCameraDistance * f));
  }
  setZoomIndicator(): void {}
  dispose(): void {}
}

class FakeController {
  constructor(readonly tracker: FakeTracker) {}
  getVideo(): HTMLVideoElement {
    return { videoWidth: VIDEO_W, videoHeight: VIDEO_H, srcObject: null } as unknown as HTMLVideoElement;
  }
  getCameraManager(): CameraManager {
    return { isRunning: true, aspectRatio: VIDEO_W / VIDEO_H, start: async () => {} } as unknown as CameraManager;
  }
  getTracker(): HandTracker { return this.tracker as unknown as HandTracker; }
  async ensureTracker(): Promise<HandTracker> { return this.tracker as unknown as HandTracker; }
  getSettings(): typeof DEFAULT_SETTINGS { return { ...DEFAULT_SETTINGS }; }
  notify(): void {}
  stopV1Capture(): void {}
  setExportEnabled(): void {}
  getPreview3D(): null { return null; }
  ensurePreview3D(): null { return null; }
  getSkeletonOverlay(): null { return null; }
}

interface Rig {
  controller: V2Controller;
  tracker: FakeTracker;
  overlay: FakeOverlay;
  tick: (now: number, left: DetectedHand | null, right: DetectedHand | null) => void;
}

async function makeReadyRig(): Promise<Rig> {
  const tracker = new FakeTracker();
  const overlay = new FakeOverlay();
  const controller = new V2Controller(new FakeController(tracker) as unknown as V2Host, {
    overlayFactory: () => overlay as unknown as CameraOverlayWorkspace
  });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const tick = (now: number, left: DetectedHand | null, right: DetectedHand | null): void => {
    tracker.frame = {
      hands: [left, right].filter((h): h is DetectedHand => h !== null),
      stale: false,
      heldMs: 0,
      error: false,
      timestamp: now
    };
    controller.tick(now);
  };
  return { controller, tracker, overlay, tick };
}

/** V2.10 合成张开手掌（四指伸展比 ≥1.15、拇指分开 d≥0.55，满足双手张开手势判定）。 */
function makeOpenHandAt(role: 'Left' | 'Right', cx: number, cy: number): DetectedHand {
  const l: NormalizedLandmark[] = Array.from({ length: 21 }, () => lm(cx, cy));
  l[0] = lm(cx, cy + 0.16);
  l[1] = lm(cx - 0.11, cy + 0.05);
  l[2] = lm(cx - 0.15, cy + 0.01);
  l[3] = lm(cx - 0.18, cy - 0.02);
  l[4] = lm(cx - 0.20, cy - 0.04);
  l[5] = lm(cx - 0.09, cy + 0.04);
  l[9] = lm(cx - 0.03, cy + 0.02);
  l[13] = lm(cx + 0.03, cy + 0.02);
  l[17] = lm(cx + 0.09, cy + 0.04);
  const fx = [-0.09, -0.03, 0.03, 0.09];
  const pips = [6, 10, 14, 18];
  const dips = [7, 11, 15, 19];
  const tips = [8, 12, 16, 20];
  for (let f = 0; f < 4; f++) {
    l[pips[f]] = lm(cx + fx[f], cy - 0.06);
    l[dips[f]] = lm(cx + fx[f], cy - 0.11);
    l[tips[f]] = lm(cx + fx[f], cy - 0.16);
  }
  return { landmarks: l, worldLandmarks: null, handedness: role, handednessConfidence: 0.99, timestamp: 0 };
}

interface Step {
  /** 左手掌心归一化 x（null = 左手离开画面）。 */
  lx: number | null;
  /** 右手掌心归一化 x（null = 右手离开画面）。 */
  rx: number | null;
}

const CY = 0.55;
/** 双手初始（中间）位置：间距 0.20 ≡ 1.11 掌宽（掌宽 0.18 → 0.18 归一化 x = 1 掌宽）... */
const CENTER_L = 0.40;
const CENTER_R = 0.60;
/** 拉开后位置（每手外移 0.10 ≡ 0.556 掌宽，≥ 每手最小行程 0.4 掌宽）。 */
const PULLED_L = 0.30;
const PULLED_R = 0.70;

const holdBoth = (lx: number | null, rx: number | null, ms: number): Step[] =>
  Array.from({ length: Math.max(1, Math.round(ms / F)) }, () => ({ lx, rx }));
const moveBoth = (lx0: number, rx0: number, lx1: number, rx1: number, ms: number): Step[] => {
  const n = Math.max(1, Math.round(ms / F));
  return Array.from({ length: n }, (_, i) => {
    const k = (i + 1) / n;
    return { lx: lx0 + (lx1 - lx0) * k, rx: rx0 + (rx1 - rx0) * k };
  });
};

let clock = 5000;
function driveSteps(rig: Rig, steps: Step[]): void {
  for (const st of steps) {
    clock += F;
    const left = st.lx === null ? null : makeOpenHandAt('Left', st.lx, CY);
    const right = st.rx === null ? null : makeOpenHandAt('Right', st.rx, CY);
    rig.tick(clock, left, right);
  }
}

/** V2.10 完整场景：双手张开慢拉（1.2s → 放大）→ 停顿解锁 → 慢压（1.0s → 缩小）→ 回到原位（100%）。 */
const FULL_SCENARIO: Step[] = [
  ...holdBoth(CENTER_L, CENTER_R, 150),
  ...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200), // 向外慢拉 ≥1.0s → ZOOM_IN
  ...holdBoth(PULLED_L, PULLED_R, 500),                      // 停手解锁（≥0.3s）
  ...moveBoth(PULLED_L, PULLED_R, CENTER_L, CENTER_R, 1000), // 向内慢压 ≥0.8s → ZOOM_OUT
  ...holdBoth(CENTER_L, CENTER_R, 400)                       // 等 250ms 动画走完
];

// =====================================================================
// 记录器（纯逻辑）
// =====================================================================
function makeTestConfig(): ZoomSessionConfigSnapshot {
  return {
    pinch: { startThreshold: 0.28, releaseThreshold: 0.42, aspectRatio: 4 / 3, smoothing: 0.45, stabilizeFrames: 2, graceMs: 350 },
    handLossGraceMs: 350,
    mirrorCamera: true,
    filter: { minCutoff: 1.2, beta: 0.04, dCutoff: 1.0 },
    captureActive: true,
    handZoom: {
      openFingerRatio: 1.12,
      openMinExtended: 4,
      minConfidence: 0.5,
      sensitivity: 1.0,
      smoothingAlpha: 0.30,
      deadZoneRatio: 0.02,
      confirmSec: 0.08,
      lostExitSec: 0.18,
      minSeparationPw: 0.6,
      minActiveSeparationPw: 0.5,
      perGestureMaxDelta: 0.30,
      rearmSec: 0.35,
      minFactor: 0.35,
      maxFactor: 2.2
    }
  };
}

function makeFrame(ts: number, d: number | null, overrides: Partial<ZoomFrameRecord> = {}): ZoomFrameRecord {
  const leftDetected = d !== null;
  return {
    timestampMs: ts,
    inferenceTimestampMs: ts,
    deltaTimeMs: 16.67,
    videoAspect: 4 / 3,
    frameStale: false,
    frameHeldMs: 0,
    frameError: false,
    inferenceHands: leftDetected
      ? [{ handedness: 'LEFT', confidence: 0.99, landmarks: makeZoomHand('Left', { x: 150, y: 400 }, d!).landmarks.map((p) => ({ x: p.x, y: p.y, z: p.z })) }]
      : [],
    hands: [
      {
        role: 'LEFT',
        handedness: 'LEFT',
        landmarks: leftDetected ? makeZoomHand('Left', { x: 150, y: 400 }, d!).landmarks.map((p) => ({ x: p.x, y: p.y, z: p.z })) : null,
        confidence: leftDetected ? 0.99 : null,
        detected: leftDetected,
        tracking: leftDetected ? 'detected' : 'lost',
        heldMs: leftDetected ? 0 : null,
        pinching: leftDetected && d! <= 0.28,
        pinchNormalizedDistance: leftDetected ? d : null,
        boundingBox: leftDetected ? { width: 0.2, height: 0.3 } : null,
        palmScale: leftDetected ? 0.24 : null
      },
      {
        role: 'RIGHT',
        handedness: 'RIGHT',
        landmarks: null,
        confidence: null,
        detected: false,
        tracking: 'lost',
        heldMs: null,
        pinching: false,
        pinchNormalizedDistance: null,
        boundingBox: null,
        palmScale: null
      }
    ],
    rawPinchDistance: d,
    filteredPinchDistance: null,
    separationPalmWidths: null,
    bothHandsOpen: false,
    currentPose: 'INACTIVE',
    currentPhase: 'IDLE',
    phaseDurationMs: 0,
    endpointDwellMs: 0,
    lastCompletedPhaseMs: null,
    validFrame: leftDetected,
    rejectedReason: leftDetected ? null : 'hand-lost',
    axisHover: false,
    axisDragActive: false,
    gestureEventCount: 0,
    acceptedZoomCommandCount: 0,
    animationActive: false,
    gestureEvent: null,
    eventSequenceId: 0,
    cameraZoomFactor: 1,
    cameraZoomPercent: 100,
    ...overrides
  };
}

describe('V2.8 ZoomSessionRecorder（纯逻辑）', () => {
  it('1. 未 START 时不记录；显式 start 后写入；stop 保留数据', () => {
    const rec = new ZoomSessionRecorder();
    expect(rec.status).toBe('IDLE');
    expect(rec.recordFrame(makeFrame(1000, 0.5))).toBe('idle');
    expect(rec.frames.length).toBe(0);
    rec.start({
      source: 'DESKTOP_WEBCAM',
      scenarioTag: 'B-Normal',
      videoWidth: 640,
      videoHeight: 480,
      videoAspect: 4 / 3,
      nominalFrameRate: 30,
      config: makeTestConfig()
    });
    expect(rec.status).toBe('RECORDING');
    expect(rec.recordFrame(makeFrame(1000, 0.5))).toBe('recorded');
    expect(rec.recordFrame(makeFrame(1016.67, 0.6))).toBe('recorded');
    rec.stop();
    expect(rec.status).toBe('STOPPED');
    expect(rec.frames.length).toBe(2);
    // 状态为 STOPPED 后不再写入
    expect(rec.recordFrame(makeFrame(1033.34, 0.7))).toBe('idle');
    expect(rec.frames.length).toBe(2);
  });

  it('2. 元数据 / 帧导出：JSON 含 schemaVersion、元数据、帧、事件、命令、摘要；CSV 一帧一行', () => {
    const rec = new ZoomSessionRecorder();
    rec.start({
      source: 'DESKTOP_WEBCAM',
      scenarioTag: 'C-Far',
      videoWidth: 640,
      videoHeight: 480,
      videoAspect: 4 / 3,
      nominalFrameRate: 30,
      config: makeTestConfig()
    });
    rec.recordFrame(makeFrame(1000, 0.5));
    rec.recordFrame(makeFrame(1016, 0.5, {
      gestureEvent: 'ZOOM_IN', eventSequenceId: 1, gestureEventCount: 1, acceptedZoomCommandCount: 1,
      animationActive: true, cameraZoomFactor: 0.98, cameraZoomPercent: 102
    }));
    rec.recordFrame(makeFrame(1032, 0.5, { gestureEventCount: 1, acceptedZoomCommandCount: 1, lastCompletedPhaseMs: 480 }));
    rec.stop();
    const json = rec.exportJson();
    const parsed = parseZoomSession(json);
    expect(parsed.schemaVersion).toBe(ZOOM_SESSION_SCHEMA_VERSION);
    expect(parsed.meta.source).toBe('DESKTOP_WEBCAM');
    expect(parsed.meta.scenarioTag).toBe('C-Far');
    expect(parsed.meta.videoWidth).toBe(640);
    expect(parsed.meta.videoHeight).toBe(480);
    expect(Math.abs(parsed.meta.videoAspect - 4 / 3)).toBeLessThan(1e-9);
    expect(parsed.meta.inferenceWidth).toBe(640);
    expect(parsed.meta.inferenceHeight).toBe(480);
    expect(parsed.meta.nominalFrameRate).toBe(30);
    expect(parsed.meta.measuredInferenceFps !== null).toBe(true);
    expect(Math.abs(parsed.meta.measuredInferenceFps! - (2 * 1000) / 32)).toBeLessThan(1e-6); // 3 帧跨 32ms
    expect(parsed.frames.length).toBe(3);
    expect(parsed.events.length).toBe(1);
    expect(parsed.events[0].direction).toBe('IN');
    expect(parsed.events[0].sequenceId).toBe(1);
    expect(parsed.commands.length).toBe(1);
    expect(parsed.summary.totalFrames).toBe(3);
    expect(parsed.summary.acceptedZoomIn).toBe(1);
    expect(parsed.summary.acceptedZoomOut).toBe(0);
    expect(rec.suggestFileName('json')).toMatch(/^zoom-session-\d{8}-\d{6}\.json$/);
    expect(rec.suggestFileName('csv')).toMatch(/^zoom-session-\d{8}-\d{6}\.csv$/);
    const csv = rec.exportCsv();
    const lines = csv.split('\r\n');
    expect(lines.length).toBe(4); // 表头 + 3 帧
    expect(lines[0]).toContain('frameIndex,timestampMs,deltaTimeMs');
    const cols = lines[0].split(',').length;
    for (let i = 1; i < lines.length; i++) expect(lines[i].split(',').length).toBe(cols);
    expect(rec.suggestFileName('json')).toBe(rec.suggestFileName('json'));
  });

  it('3. 记录上限：达到 maxFrames / maxDurationMs 自动停止并提示', () => {
    const rec = new ZoomSessionRecorder({ maxFrames: 5, maxDurationMs: 1000 });
    rec.start({ source: 'SYNTHETIC', scenarioTag: 'test', videoWidth: 1, videoHeight: 1, videoAspect: 1, nominalFrameRate: null, config: makeTestConfig() });
    for (let i = 0; i < 4; i++) rec.recordFrame(makeFrame(i * 100, 0.5));
    expect(rec.getInfo().limitWarning).toBe(true); // 4/5 = 80% 阈值
    expect(rec.status).toBe('RECORDING');
    rec.recordFrame(makeFrame(400, 0.5));
    expect(rec.status).toBe('LIMIT_REACHED');
    expect(rec.frames.length).toBe(5);
    expect(rec.recordFrame(makeFrame(500, 0.5))).toBe('idle');
    expect(rec.frames.length).toBe(5);

    // 时长上限：超过 maxDurationMs 的那一帧不写入，自动停止并返回 'limit'
    const rec2 = new ZoomSessionRecorder({ maxFrames: 100, maxDurationMs: 1000 });
    rec2.start({ source: 'SYNTHETIC', scenarioTag: 'test', videoWidth: 1, videoHeight: 1, videoAspect: 1, nominalFrameRate: null, config: makeTestConfig() });
    expect(rec2.recordFrame(makeFrame(0, 0.5))).toBe('recorded');
    expect(rec2.recordFrame(makeFrame(500, 0.5))).toBe('recorded');
    expect(rec2.recordFrame(makeFrame(1600, 0.5))).toBe('limit');
    expect(rec2.status).toBe('LIMIT_REACHED');
    expect(rec2.frames.length).toBe(2);
  });

  it('4. 默认上限公开常量', () => {
    expect(ZOOM_RECORDER_DEFAULT_MAX_FRAMES).toBe(20000);
  });

  it('4b. noteVideoSource：START 时视频未就绪（0×0）→ 记录中补全缺失元数据；已有实测值不被覆盖', () => {
    const rec = new ZoomSessionRecorder();
    rec.start({ source: 'DESKTOP_WEBCAM', scenarioTag: 'x', videoWidth: 0, videoHeight: 0, videoAspect: 0, nominalFrameRate: null, config: makeTestConfig() });
    expect(rec.buildSession().meta.videoWidth).toBe(0); // 未测量到时不伪造
    rec.noteVideoSource({ videoWidth: 1280, videoHeight: 720, videoAspect: 1280 / 720, nominalFrameRate: 30 });
    const meta = rec.buildSession().meta;
    expect(meta.videoWidth).toBe(1280);
    expect(meta.videoHeight).toBe(720);
    expect(meta.videoAspect).toBeCloseTo(1280 / 720, 9);
    expect(meta.inferenceWidth).toBe(1280);
    expect(meta.nominalFrameRate).toBe(30);
    // 已有实测值不被后续调用覆盖
    rec.noteVideoSource({ videoWidth: 640, videoHeight: 480, videoAspect: 4 / 3, nominalFrameRate: 15 });
    const meta2 = rec.buildSession().meta;
    expect(meta2.videoWidth).toBe(1280);
    expect(meta2.nominalFrameRate).toBe(30);
  });
});

// =====================================================================
// 统计 / 分析 / 校准只读读数
// =====================================================================
describe('V2.8 会话统计与摘要', () => {
  it('5. computeStats：均值 / 中位 / 标准差 / P10 / P90 / 最小 / 最大；空集返回 null', () => {
    const s = computeStats([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])!;
    expect(s.count).toBe(10);
    expect(s.mean).toBeCloseTo(5.5, 9);
    expect(s.median).toBeCloseTo(5.5, 9);
    expect(s.p10).toBe(1);
    expect(s.p90).toBe(9);
    expect(s.min).toBe(1);
    expect(s.max).toBe(10);
    expect(s.stdDev).toBeCloseTo(Math.sqrt(8.25), 9);
    expect(computeStats([])).toBeNull();
    expect(computeStats([NaN, Infinity])).toBeNull();
    expect(computeStats([5])!.median).toBe(5);
  });

  it('6. analyzeZoomFrames：计数 / 丢失 / 拒绝原因分组 / 标记 / 校准样本不足判定', () => {
    const frames: ZoomFrameRecord[] = [];
    // 10 帧左手张开 SPREAD 基线
    for (let i = 0; i < 10; i++) frames.push(makeFrame(i * 16.67, SPREAD_D));
    // 5 帧左手丢失
    for (let i = 0; i < 5; i++) frames.push(makeFrame((10 + i) * 16.67, null));
    // 5 帧左手捏合
    for (let i = 0; i < 5; i++) frames.push(makeFrame((15 + i) * 16.67, 0.2, { rejectedReason: 'axis-zone', validFrame: true }));
    frames[0] = { ...frames[0], gestureEvent: 'ZOOM_IN', eventSequenceId: 1, gestureEventCount: 1, acceptedZoomCommandCount: 1 };
    const marks = [
      { frameIndex: 2, timestampMs: frames[2].timestampMs, kind: 'false-trigger' as const },
      { frameIndex: 4, timestampMs: frames[4].timestampMs, kind: 'missed-gesture' as const }
    ];
    const sum = analyzeZoomFrames(frames, marks);
    expect(sum.totalFrames).toBe(20);
    expect(sum.validLeftHandFrames).toBe(15);
    expect(sum.leftTrackingLossFrames).toBe(5);
    expect(sum.trackingDropouts).toBe(1);
    expect(sum.validGestureFrames).toBe(15);
    expect(sum.gestureCandidates).toBe(1);
    expect(sum.acceptedZoomIn).toBe(1);
    expect(sum.acceptedZoomOut).toBe(0);
    expect(sum.rejectedGestures.length).toBe(2);
    const byReason = new Map(sum.rejectedGestures.map((r) => [r.reason, r.count]));
    expect(byReason.get('hand-lost')).toBe(5);
    expect(byReason.get('axis-zone')).toBe(5);
    expect(sum.falseTriggersMarked).toBe(1);
    expect(sum.missedGesturesMarked).toBe(1);
    expect(sum.palmScale!.count).toBe(15);
    expect(sum.rawPinchDistance!.count).toBe(15); // 丢失帧 rawPinchDistance=null，不参与统计（不伪造 0）
    expect(sum.calibration.applied).toBe(false);
    expect(sum.calibration.verdict).toBe('NOT_EVALUATED'); // V2.10 捏合阈值退役
  });

  it('7. 校准读数（V2.10 退役）：calibration 恒 NOT_EVALUATED；双手间距统计来自记录帧 separationPalmWidths', () => {
    const frames: ZoomFrameRecord[] = [];
    for (let i = 0; i < 30; i++) {
      frames.push(makeFrame(i * 16.67, 0.5, {
        separationPalmWidths: 1.1 + (i % 5) * 0.05,
        bothHandsOpen: true,
        currentPose: 'ACTIVE'
      }));
    }
    const sum = analyzeZoomFrames(frames);
    expect(sum.calibration.verdict).toBe('NOT_EVALUATED');
    expect(sum.calibration.applied).toBe(false);
    expect(sum.calibration.pinched).toBeNull();
    expect(sum.calibration.spread).toBeNull();
    expect(sum.separationPalmWidths!.count).toBe(30);
    expect(sum.separationPalmWidths!.min).toBeCloseTo(1.1, 9);
    expect(sum.separationPalmWidths!.max).toBeCloseTo(1.3, 9);
  });

  it('8. 解析校验：坏 JSON / 不支持的 schemaVersion / 缺失 config 明确抛错；v1 旧会话仍可读', () => {
    const good = serializeZoomSession({
      schemaVersion: ZOOM_SESSION_SCHEMA_VERSION,
      sessionId: 'zoom-x',
      startedAt: new Date().toISOString(),
      meta: {
        schemaVersion: ZOOM_SESSION_SCHEMA_VERSION, sessionId: 'zoom-x', startedAt: new Date().toISOString(), source: 'SYNTHETIC', scenarioTag: 'x',
        videoWidth: 640, videoHeight: 480, videoAspect: 4 / 3, inferenceWidth: 640, inferenceHeight: 480,
        nominalFrameRate: null, measuredInferenceFps: null, config: makeTestConfig()
      },
      summary: analyzeZoomFrames([]),
      events: [], commands: [], marks: [], frames: []
    });
    expect(parseZoomSession(good).sessionId).toBe('zoom-x');
    // 向后兼容：v1（V2.8/V2.9 捏合模型）会话仍可解析
    const legacy = JSON.parse(good) as Record<string, unknown>;
    legacy.schemaVersion = 1;
    (legacy.meta as Record<string, unknown>).schemaVersion = 1;
    expect(parseZoomSession(JSON.stringify(legacy)).sessionId).toBe('zoom-x');
    expect(() => parseZoomSession('{ not json')).toThrow();
    expect(() => parseZoomSession(JSON.stringify({ schemaVersion: 99, meta: {}, frames: [] }))).toThrow();
    expect(() => parseZoomSession(JSON.stringify({ schemaVersion: 1, meta: {}, frames: [] }))).toThrow();
    expect(() => parseZoomSession(JSON.stringify({ meta: {}, frames: [] }))).toThrow();
  });
});

// =====================================================================
// 真实 V2Controller 管线：记录 → 导出 → 回放
// =====================================================================
describe('V2.8 真实控制器：记录 → 导出 → 生产管线回放', () => {
  it('9. 默认不记录（未 START）：正常 tick 后记录器保持 IDLE、0 帧', async () => {
    const rig = await makeReadyRig();
    clock = 5000;
    driveSteps(rig, holdBoth(CENTER_L, CENTER_R, 200));
    expect(rig.controller.zoomSessionRecorder.status).toBe('IDLE');
    expect(rig.controller.zoomSessionRecorder.frames.length).toBe(0);
    expect(rig.controller.zoomSessionReplayer).toBeNull();
  });

  it('10. 完整场景：双手张开拉开→连续放大、压回→连续缩小 → JSON/CSV 导出 → 生产管线回放逐帧一致（MATCH）', async () => {
    const rig = await makeReadyRig();
    clock = 5000;
    rig.controller.startZoomRecording({ source: 'DESKTOP_WEBCAM', scenarioTag: 'B-Normal' });
    expect(rig.controller.zoomSessionRecorder.status).toBe('RECORDING');
    driveSteps(rig, FULL_SCENARIO);
    const expectedFrames = FULL_SCENARIO.length;
    expect(rig.overlay.zoomCalls.length > 10).toBe(true); // 生产相机确实缩放
    expect(rig.controller.zoomSessionRecorder.frames.length).toBe(expectedFrames);
    rig.controller.stopZoomRecording();
    expect(rig.controller.zoomSessionRecorder.status).toBe('STOPPED');

    const json = rig.controller.exportZoomRecording('json', false);
    const session = parseZoomSession(json);
    expect(session.frames.length).toBe(expectedFrames);
    // 元数据全部来自真实测量
    expect(session.meta.source).toBe('DESKTOP_WEBCAM');
    expect(session.meta.scenarioTag).toBe('B-Normal');
    expect(session.meta.videoWidth).toBe(640);
    expect(session.meta.videoHeight).toBe(480);
    expect(Math.abs(session.meta.videoAspect - VIDEO_W / VIDEO_H)).toBeLessThan(1e-9);
    expect(session.meta.inferenceWidth).toBe(640);
    expect(session.meta.nominalFrameRate).toBeNull(); // 无视频轨 → 不伪造
    expect(session.meta.measuredInferenceFps! > 55 && session.meta.measuredInferenceFps! < 65).toBe(true);
    // 帧内容：生产时间戳 / 原始 dt / 归一化 landmark / 掌宽 / 缩放字段
    const f0 = session.frames[0];
    expect(typeof f0.timestampMs).toBe('number');
    expect(Math.abs(f0.deltaTimeMs - 1000 / 60)).toBeLessThan(1e-6); // 首帧 dtSec = 1/60
    expect(f0.inferenceTimestampMs).toBe(f0.timestampMs);
    expect(f0.inferenceHands.length).toBe(2); // 左右手都记录（右手待机手同样保留）
    expect(f0.inferenceHands.map((h) => h.handedness)).toEqual(['LEFT', 'RIGHT']);
    expect(f0.inferenceHands[0].confidence).toBeCloseTo(0.99, 6);
    expect(f0.inferenceHands[0].landmarks.length).toBe(21);
    const left0 = f0.hands.find((h) => h.role === 'LEFT')!;
    expect(left0.detected).toBe(true);
    expect(left0.landmarks!.length).toBe(21);
    expect(left0.confidence).toBeCloseTo(0.99, 6);
    expect(left0.palmScale!).toBeCloseTo(0.24, 6); // 0.18 × 4/3（画幅修正掌宽）
    expect(left0.boundingBox!.width > 0).toBe(true);
    expect(f0.rawPinchDistance! > 0.55 && f0.rawPinchDistance! < 1.0).toBe(true); // 张开手拇指-食指分离（诊断值）
    expect(f0.filteredPinchDistance).toBeNull(); // V2.7 起无 EMA，如实为 null
    expect(session.frames.some((f) => f.currentPhase === 'ZOOMING')).toBe(true); // 双手张开连续缩放
    expect(session.frames.some((f) => f.separationPalmWidths !== null && f.separationPalmWidths !== undefined)).toBe(true);
    expect(session.frames.some((f) => f.bothHandsOpen === true)).toBe(true);

    // 连续模型：无离散事件；缩放模式激活 + 相机百分比轨迹是核心证据
    expect(session.events.length).toBe(0);
    expect(session.commands.length).toBe(0);
    expect(session.summary.acceptedZoomIn).toBe(0);
    expect(session.summary.acceptedZoomOut).toBe(0);
    expect(session.summary.zoomActivations >= 1).toBe(true);
    expect(session.summary.zoomActiveFrames > 10).toBe(true);
    expect(session.summary.trackingDropouts).toBe(0);
    const pcts = session.frames.map((f) => f.cameraZoomPercent).filter((v): v is number => v !== null);
    // V2.10.1：单次手势限幅 → 拉开封顶在 entry+30% ≈ 130%
    const peak = Math.max(...pcts);
    expect(peak).toBeGreaterThan(128);
    expect(peak).toBeLessThan(131);
    // 压回原位 → 回撤一档（≈ entry×0.7 = 91%）：缩小方向生效；停顿后重整基线可继续
    expect(peak - pcts[pcts.length - 1]).toBeGreaterThan(30);
    expect(pcts[pcts.length - 1]).toBeGreaterThan(88);
    expect(pcts[pcts.length - 1]).toBeLessThan(93);

    // CSV：一帧一行
    const csv = rig.controller.exportZoomRecording('csv', false);
    const csvLines = csv.split('\r\n');
    expect(csvLines.length).toBe(expectedFrames + 1);
    const colCount = csvLines[0].split(',').length;
    expect(csvLines[1].split(',').length).toBe(colCount);
    expect(csvLines[expectedFrames].split(',').length).toBe(colCount);

    // 回放：经生产 BimanualGestureManager + HandZoomController
    const replayer = rig.controller.loadZoomReplay(json, 'session.json');
    expect(replayer !== null).toBe(true);
    const rep = replayer!;
    let steps = 0;
    while (rep.step()) steps++;
    expect(steps).toBe(expectedFrames);
    const report = rep.report();
    expect(report.finished).toBe(true);
    expect(report.mismatches.length).toBe(0);
    expect(report.match).toBe(true);
    expect(report.events.length).toBe(0);
    expect(report.commands.length).toBe(0);
    // 相机轨迹逐帧重现（连续缩放的核心比对项；限幅语义下终点 = 回撤一档 ≈91%）
    expect(Math.abs(10000 / report.finalDistancePct - pcts[pcts.length - 1])).toBeLessThan(0.5);
    expect(report.finalCameraZoomPercent!).toBeCloseTo(pcts[pcts.length - 1], 1);
    expect(report.stats.handStateMismatchFrames).toBe(0);
    expect(report.stats.measurementMismatchFrames).toBe(0);
    expect(report.stats.poseMismatchFrames).toBe(0);
    expect(report.stats.cameraMismatchFrames).toBe(0);
  });

  it('11. 左手丢失帧保留：丢失帧字段为 null（不伪造 0）、summary 统计丢失与重获；回放仍一致', async () => {
    const rig = await makeReadyRig();
    clock = 6000;
    rig.controller.startZoomRecording({ source: 'DESKTOP_WEBCAM', scenarioTag: 'E-NormalActivity' });
    const steps: Step[] = [
      ...holdBoth(CENTER_L, CENTER_R, 150),
      ...holdBoth(null, null, 400), // 双手离开画面（> 350ms 宽限期）
      ...holdBoth(CENTER_L, CENTER_R, 300),
      ...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...holdBoth(PULLED_L, PULLED_R, 500)
    ];
    driveSteps(rig, steps);
    rig.controller.stopZoomRecording();
    const session = parseZoomSession(rig.controller.exportZoomRecording('json', false));
    expect(session.frames.length).toBe(steps.length);
    const lostFrames = session.frames.filter((f) => {
      const l = f.hands.find((h) => h.role === 'LEFT');
      return !l!.detected;
    });
    expect(lostFrames.length > 5).toBe(true);
    for (const f of lostFrames) {
      const l = f.hands.find((h) => h.role === 'LEFT')!;
      expect(l.landmarks).toBeNull();
      expect(l.confidence).toBeNull();
      expect(l.palmScale).toBeNull();
      expect(l.boundingBox).toBeNull();
      expect(f.rawPinchDistance).toBeNull();
      expect(f.validFrame).toBe(false);
      expect(f.rejectedReason !== null).toBe(true);
    }
    expect(session.summary.leftTrackingLossFrames).toBe(lostFrames.length);
    expect(session.summary.trackingDropouts >= 1).toBe(true);
    expect(session.summary.validLeftHandFrames).toBe(steps.length - lostFrames.length);
    // 该场景仍进入缩放模式并连续放大（双手张开拉开）
    expect(session.summary.zoomActivations >= 1).toBe(true);
    expect(session.summary.zoomActiveFrames > 0).toBe(true);
    // 回放一致
    const rep = new ZoomSessionReplayer(session);
    while (rep.step()) { /* process */ }
    const report = rep.report();
    expect(report.mismatches).toEqual([]);
    expect(report.match).toBe(true);
  });

  it('12. 回放速度 / 暂停 / 单帧：速度只改节奏不改结果；结束状态与 1x 一致', async () => {
    const rig = await makeReadyRig();
    clock = 7000;
    rig.controller.startZoomRecording({ source: 'DESKTOP_WEBCAM', scenarioTag: 'B-Normal' });
    driveSteps(rig, FULL_SCENARIO);
    rig.controller.stopZoomRecording();
    const session = parseZoomSession(rig.controller.exportZoomRecording('json', false));

    // 1x 参考
    const rep1 = new ZoomSessionReplayer(session);
    while (rep1.step()) { /* full */ }
    const r1 = rep1.report();

    // 2x 壁钟回放
    const rep2 = new ZoomSessionReplayer(session);
    rep2.setSpeed(2);
    rep2.play();
    rep2.advance(0);
    expect(rep2.frameIndex).toBeGreaterThanOrEqual(1);
    expect(rep2.frameIndex).toBeLessThan(session.frames.length);
    rep2.pause();
    const pausedAt = rep2.frameIndex;
    rep2.advance(100000); // 暂停后推进壁钟不处理任何帧
    expect(rep2.frameIndex).toBe(pausedAt);
    rep2.step();
    expect(rep2.frameIndex).toBe(pausedAt + 1);
    expect(rep2.step()).toBe(true);
    // 继续播放直至结束（按 16.67ms 壁钟步进，2x 速度）
    rep2.play();
    let wall = 100000;
    for (let i = 0; i < 20000 && !rep2.finished; i++) {
      wall += 16.67;
      rep2.advance(wall);
    }
    expect(rep2.finished).toBe(true);
    const r2 = rep2.report();
    expect(r2.match).toBe(true);
    expect(r2.events.length).toBe(r1.events.length);
    expect(Math.abs(r2.finalDistancePct - r1.finalDistancePct)).toBeLessThan(1e-9);
    expect(r2.stats).toEqual(r1.stats);

    // 0.5x：相同壁钟时间只处理约一半帧
    const rep3 = new ZoomSessionReplayer(session);
    rep3.setSpeed(0.5);
    rep3.play();
    rep3.advance(0);
    const idxAt0 = rep3.frameIndex;
    rep3.advance(100); // 0.5x × 100ms = 50ms 虚拟时间 → 约 3 帧
    expect(rep3.frameIndex - idxAt0).toBeGreaterThan(0);
    expect(rep3.frameIndex - idxAt0).toBeLessThan(8);
  });

  it('13. 回放比对能检出篡改：事件缺失 → event-count；篡改 landmark → measurement/hand-state 不一致', async () => {
    const rig = await makeReadyRig();
    clock = 8000;
    rig.controller.startZoomRecording({ source: 'DESKTOP_WEBCAM', scenarioTag: 'B-Normal' });
    const steps: Step[] = [
      ...holdBoth(CENTER_L, CENTER_R, 150),
      ...moveBoth(CENTER_L, CENTER_R, PULLED_L, PULLED_R, 1200),
      ...holdBoth(PULLED_L, PULLED_R, 500)
    ];
    driveSteps(rig, steps);
    rig.controller.stopZoomRecording();
    const base = parseZoomSession(rig.controller.exportZoomRecording('json', false));
    expect(base.events.length).toBe(0); // 连续模型无离散事件
    expect(base.summary.zoomActivations >= 1).toBe(true);

    // 基线：回放一致
    const okReplay = new ZoomSessionReplayer(base);
    while (okReplay.step()) { /* all */ }
    expect(okReplay.report().match).toBe(true);

    // 篡改 1：注入不存在的录制事件 → 回放事件数不匹配
    const noEvent: ZoomSessionFile = {
      ...base,
      events: [{ frameIndex: 0, sequenceId: 1, direction: 'IN' as const, timestampMs: base.frames[0].timestampMs, phaseDurationMs: 100 }],
      commands: [{ frameIndex: 0, sequenceId: 1, direction: 'IN' as const, timestampMs: base.frames[0].timestampMs, cameraZoomFactor: 0.9 }]
    };
    const repNoEvent = new ZoomSessionReplayer(noEvent);
    while (repNoEvent.step()) { /* all */ }
    const rNoEvent = repNoEvent.report();
    expect(rNoEvent.match).toBe(false);
    expect(rNoEvent.mismatches.some((m) => m.kind === 'event-count')).toBe(true);

    // 篡改 2：改一个 landmark 坐标 → 录制值 vs 回放测量不一致
    const tampered = JSON.parse(JSON.stringify(base)) as ZoomSessionFile;
    let changed = false;
    for (let i = 30; i < tampered.frames.length && !changed; i++) {
      const f = tampered.frames[i];
      const hand = f.inferenceHands.find((h) => h.handedness === 'LEFT');
      if (hand) {
        hand.landmarks[4].x += 0.08;
        changed = true;
      }
    }
    expect(changed).toBe(true);
    const repTampered = new ZoomSessionReplayer(tampered);
    while (repTampered.step()) { /* all */ }
    const rTampered = repTampered.report();
    expect(rTampered.match).toBe(false);
    expect(rTampered.mismatches.some((m) => m.kind === 'measurement' || m.kind === 'hand-state' || m.kind === 'pose')).toBe(true);
  });

  it('14. 记录与回放不干扰正常应用：记录中右手绘制与撤销仍正常；面板仅 recordZoom=1 才创建', async () => {
    const rig = await makeReadyRig();
    clock = 9000;
    rig.controller.startZoomRecording({ source: 'DESKTOP_WEBCAM', scenarioTag: 'E-NormalActivity' });
    // 右手捏合绘制（指尖移动以产生采样点）
    for (let i = 0; i < 16; i++) {
      clock += F;
      rig.tick(
        clock,
        makeOpenHandAt('Left', CENTER_L, CY),
        makeZoomHand('Right', { x: 420 + i * 5, y: 260 }, 0.05)
      );
    }
    const pts = rig.controller.spatialDrawing.strokes.current?.points ?? [];
    expect(pts.length > 3).toBe(true);
    // 松开右手捏合（张开手指）以提交笔画
    for (let i = 0; i < 12; i++) {
      clock += F;
      rig.tick(
        clock,
        makeOpenHandAt('Left', CENTER_L, CY),
        makeZoomHand('Right', { x: 495 + i * 2, y: 260 }, 0.9)
      );
    }
    rig.controller.stopZoomRecording();
    const doc = (rig.controller as unknown as { strokeDoc: { count: number; undo(): boolean; redo(): boolean } }).strokeDoc;
    expect(doc.count >= 1).toBe(true);
    expect(doc.undo()).toBe(true);
    expect(doc.redo()).toBe(true);
    // 未启用 recordZoom 时不创建面板（测试环境无 location → 关闭）
    expect((rig.controller as unknown as { zoomRecorderPanel: unknown }).zoomRecorderPanel).toBeNull();
  });

  it('15. 轴交互帧标注回归（V2.8.1）：拖轴期间 rejectedReason 为 axis-drag，不再误标 hand-lost；左手 detected 保持 true', async () => {
    const rig = await makeReadyRig();
    clock = 10000;
    const origin = screenOf(new THREE.Vector3(0, 0, 0));
    const endX = screenOf(new THREE.Vector3(FRAME_GIZMO_SIZE, 0, 0));
    const grabMid = { x: (origin.x + endX.x) / 2, y: origin.y };
    rig.controller.startZoomRecording({ source: 'DESKTOP_WEBCAM', scenarioTag: 'E-NormalActivity' });
    // 在 X 轴中点捏合 → 触发抓轴拖动
    for (let i = 0; i < 16; i++) {
      clock += F;
      rig.tick(clock, makeZoomHand('Left', grabMid, 0.05), makeIdleRight());
    }
    const dragState = (rig.controller as unknown as { axisGrab: { dragState: string } }).axisGrab.dragState;
    expect(dragState).toBe('DRAGGING');
    rig.controller.stopZoomRecording();
    const session = parseZoomSession(rig.controller.exportZoomRecording('json', false));
    const dragFrames = session.frames.filter((f) => f.axisDragActive);
    expect(dragFrames.length > 3).toBe(true);
    for (const f of dragFrames) {
      expect(f.hands.find((h) => h.role === 'LEFT')!.detected).toBe(true);
      expect(f.rejectedReason).toBe('axis-drag');
      expect(f.rawPinchDistance).toBeNull(); // 轴优先期间缩放不测量
    }
    const reasons = new Set(session.frames.map((f) => f.rejectedReason));
    expect(reasons.has('hand-lost')).toBe(false); // 全程左手在场 → 不应出现 hand-lost
  });

  it('16. 回放报告不丢失汇总类差异（V2.9）：逐帧差异已满 8 条时 event-count / command-count 仍在 mismatches 中', async () => {
    const rig = await makeReadyRig();
    clock = 12000;
    rig.controller.startZoomRecording({ source: 'DESKTOP_WEBCAM', scenarioTag: 'B-Normal' });
    driveSteps(rig, FULL_SCENARIO);
    rig.controller.stopZoomRecording();
    const base = parseZoomSession(rig.controller.exportZoomRecording('json', false));
    expect(base.summary.zoomActivations >= 1).toBe(true);
    // 篡改：注入不存在的汇总记录（事件/命令）+ 改动 12 帧关键点 → 逐帧差异先占满细节上限
    const tampered = JSON.parse(JSON.stringify(base)) as ZoomSessionFile;
    tampered.events = [{ frameIndex: 0, sequenceId: 1, direction: 'IN' as const, timestampMs: base.frames[0].timestampMs, phaseDurationMs: 100 }];
    tampered.commands = [{ frameIndex: 0, sequenceId: 1, direction: 'IN' as const, timestampMs: base.frames[0].timestampMs, cameraZoomFactor: 0.9 }];
    let changed = 0;
    for (let i = 20; i < tampered.frames.length && changed < 12; i++) {
      const hand = tampered.frames[i].inferenceHands.find((h) => h.handedness === 'LEFT');
      if (!hand) continue;
      hand.landmarks[4].x += 0.05;
      changed++;
    }
    expect(changed).toBe(12);
    const rep = new ZoomSessionReplayer(tampered);
    while (rep.step()) { /* all */ }
    const report = rep.report();
    expect(report.match).toBe(false);
    expect(report.mismatches.some((m) => m.kind === 'event-count')).toBe(true);
    expect(report.mismatches.some((m) => m.kind === 'command-count')).toBe(true);
    const frameKinds = report.mismatches.filter((m) => m.kind === 'hand-state' || m.kind === 'measurement' || m.kind === 'pose');
    expect(frameKinds.length).toBeLessThanOrEqual(8); // 逐帧细节仍按上限截断
  });
});
