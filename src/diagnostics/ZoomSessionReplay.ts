import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { BimanualGestureManager } from '../camera/BimanualGestureManager';
import { NO_HAND_STATE } from '../camera/GestureDetector';
import type { BimanualFrame, DetectedHand, HandRole } from '../camera/BimanualTypes';
import { HandZoomController, type HandZoomUpdateResult } from '../spatial/HandZoomController';
import type {
  ZoomCommandRecord,
  ZoomFrameRecord,
  ZoomGestureEventRecord,
  ZoomSessionFile
} from './ZoomSession';

/**
 * V2.8 会话回放：把录制的推理帧按**原始时间戳**重新喂给**生产**手部处理与缩放管线：
 *
 *   Recorded inferenceHands（原始 landmark / 置信度 / 手性）
 *     → 生产 BimanualGestureManager（身份解析 + GestureDetector 捏合）
 *     → 生产 HandZoomController（与 V2Controller 完全相同的输入装配）
 *     → 相机命令日志（距离百分比累乘 + 夹紧，与 overlay.zoomByFactor 相同）
 *     → 与录制时的事件 / 命令 / 相机状态逐帧比对，差异写入 mismatches。
 *
 * 不删除难帧、不插值、不二次平滑、不改写数值；回放速度只影响喂帧节奏，不影响传入生产逻辑的时间。
 */
export interface ZoomReplayEventLog {
  frameIndex: number;
  sequenceId: number;
  direction: 'IN' | 'OUT';
  timestampMs: number;
  phaseDurationMs: number | null;
}

export interface ZoomReplayCommandLog {
  frameIndex: number;
  sequenceId: number;
  direction: 'IN' | 'OUT';
  timestampMs: number;
  /** 动作前相机距离（基准 100%）。 */
  startDistancePct: number;
  /** 应用整段动画后的目标距离（基准 100%）。 */
  endDistancePct: number;
}

export interface ZoomReplayMismatch {
  kind:
    | 'event-count'
    | 'event-sequence'
    | 'event-detail'
    | 'command-count'
    | 'command-sequence'
    | 'hand-state'
    | 'measurement'
    | 'pose'
    | 'camera-state';
  frameIndex: number | null;
  detail: string;
}

export interface ZoomReplayReport {
  sessionId: string;
  totalFrames: number;
  processedFrames: number;
  finished: boolean;
  recordedEvents: ZoomGestureEventRecord[];
  events: ZoomReplayEventLog[];
  recordedCommands: ZoomCommandRecord[];
  commands: ZoomReplayCommandLog[];
  /** 回放结束时的相机距离（基准 100%）与缩放百分比。 */
  finalDistancePct: number;
  finalCameraZoomPercent: number | null;
  mismatches: ZoomReplayMismatch[];
  match: boolean;
  stats: {
    handStateMismatchFrames: number;
    measurementMismatchFrames: number;
    poseMismatchFrames: number;
    cameraMismatchFrames: number;
    droppedTransitions: number;
  };
}

/** UI 展示用的最近一帧回放状态。 */
export interface ZoomReplayFrameInfo {
  frameIndex: number;
  totalFrames: number;
  timestampMs: number;
  pose: string;
  phase: string;
  rawPinchDistance: number | null;
  event: 'ZOOM_IN' | 'ZOOM_OUT' | null;
  distancePct: number;
}

const MAX_DETAIL_MISMATCHES = 8;

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export class ZoomSessionReplayer {
  readonly frames: readonly ZoomFrameRecord[];
  private readonly session: ZoomSessionFile;
  private mgr: BimanualGestureManager;
  private zoom: HandZoomController;
  private indexValue = 0;
  private playingValue = false;
  private speedValue = 1;
  private playAnchorSessionMs = 0;
  private playAnchorWallMs: number | null = null;

  private distancePct = 100;
  private eventsLog: ZoomReplayEventLog[] = [];
  private commandsLog: ZoomReplayCommandLog[] = [];
  private mismatches: ZoomReplayMismatch[] = [];
  private lastResult: HandZoomUpdateResult | null = null;
  private stats = {
    handStateMismatchFrames: 0,
    measurementMismatchFrames: 0,
    poseMismatchFrames: 0,
    cameraMismatchFrames: 0,
    droppedTransitions: 0
  };
  private prevGestureEventCount = 0;

  constructor(session: ZoomSessionFile) {
    this.session = session;
    this.frames = session.frames;
    const built = this.buildPipeline();
    this.mgr = built.mgr;
    this.zoom = built.zoom;
  }

  /** 依据录制时的生产配置快照重建生产管线（与 V2Controller 构造/配置一致）。 */
  private buildPipeline(): { mgr: BimanualGestureManager; zoom: HandZoomController } {
    const cfg = this.session.meta.config;
    const mgr = new BimanualGestureManager({
      pinch: {
        startThreshold: cfg.pinch.startThreshold,
        releaseThreshold: cfg.pinch.releaseThreshold,
        aspectRatio: cfg.pinch.aspectRatio,
        smoothing: cfg.pinch.smoothing,
        stabilizeFrames: cfg.pinch.stabilizeFrames,
        graceMs: cfg.pinch.graceMs
      },
      graceMs: cfg.handLossGraceMs,
      filter: { ...cfg.filter },
      mirrorDisplay: cfg.mirrorCamera
    });
    const zoom = new HandZoomController({ ...cfg.handZoom });
    return { mgr, zoom };
  }

  get totalFrames(): number { return this.frames.length; }
  get frameIndex(): number { return this.indexValue; }
  get finished(): boolean { return this.indexValue >= this.frames.length; }
  get isPlaying(): boolean { return this.playingValue; }
  get speed(): number { return this.speedValue; }

  setSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed <= 0) return;
    const clamped = Math.min(4, Math.max(0.1, speed));
    if (clamped !== this.speedValue && this.playingValue) {
      // 速度切换时重锚，保证时间线连续无跳变
      this.playAnchorSessionMs = this.currentSessionMs();
      this.playAnchorWallMs = null;
    }
    this.speedValue = clamped;
  }

  play(): void {
    if (this.frames.length === 0) return;
    if (this.finished) this.reset();
    this.playingValue = true;
    this.playAnchorWallMs = null;
    this.playAnchorSessionMs = this.currentSessionMs();
  }

  pause(): void {
    this.playingValue = false;
    this.playAnchorWallMs = null;
  }

  togglePlay(): void {
    if (this.playingValue) this.pause();
    else this.play();
  }

  /** 单帧步进（先暂停）。返回是否处理了一帧。 */
  step(): boolean {
    this.pause();
    if (this.indexValue >= this.frames.length) return false;
    this.processFrame(this.indexValue);
    this.indexValue++;
    return true;
  }

  reset(): void {
    const built = this.buildPipeline();
    this.mgr = built.mgr;
    this.zoom = built.zoom;
    this.indexValue = 0;
    this.playingValue = false;
    this.playAnchorSessionMs = 0;
    this.playAnchorWallMs = null;
    this.distancePct = 100;
    this.eventsLog = [];
    this.commandsLog = [];
    this.mismatches = [];
    this.lastResult = null;
    this.stats = { handStateMismatchFrames: 0, measurementMismatchFrames: 0, poseMismatchFrames: 0, cameraMismatchFrames: 0, droppedTransitions: 0 };
    this.prevGestureEventCount = 0;
  }

  /** 当前会话虚拟时间（相对首帧时间戳，ms）。 */
  private currentSessionMs(): number {
    if (this.frames.length === 0) return 0;
    const base = this.frames[0].timestampMs;
    if (this.indexValue >= this.frames.length) return this.frames[this.frames.length - 1].timestampMs - base;
    return this.frames[this.indexValue].timestampMs - base;
  }

  /**
   * 主循环驱动的按壁钟回放：以 speed 倍速消耗虚拟时间，按原始帧顺序逐帧处理。
   * 返回本次调用处理了多少帧。原始帧时间戳原样传入生产逻辑（速度只影响节奏）。
   */
  advance(nowMs: number): number {
    if (!this.playingValue || this.frames.length === 0) return 0;
    if (this.playAnchorWallMs === null) {
      this.playAnchorWallMs = nowMs;
      this.playAnchorSessionMs = this.currentSessionMs();
    }
    const target = this.playAnchorSessionMs + (nowMs - this.playAnchorWallMs) * this.speedValue;
    const base = this.frames[0].timestampMs;
    let processed = 0;
    while (this.indexValue < this.frames.length) {
      const rel = this.frames[this.indexValue].timestampMs - base;
      if (rel > target) break;
      this.processFrame(this.indexValue);
      this.indexValue++;
      processed++;
    }
    if (this.indexValue >= this.frames.length) {
      this.playingValue = false;
      this.playAnchorWallMs = null;
    }
    return processed;
  }

  private pushMismatch(m: ZoomReplayMismatch): void {
    if (this.mismatches.length < MAX_DETAIL_MISMATCHES) this.mismatches.push(m);
  }

  /** 处理单帧：录制输入 → 生产手部处理 → 生产缩放控制器 → 与录制结果比对。 */
  private processFrame(i: number): void {
    const rec = this.frames[i];
    const cfg = this.session.meta.config;

    // 1) 重建生产 BimanualFrame：录制到的推理手（HandTracker 宽限合并后的结果）原样还原
    const hands: DetectedHand[] = rec.inferenceHands.map((h) => ({
      landmarks: h.landmarks.map((p) => ({ x: p.x, y: p.y, z: p.z })) as unknown as NormalizedLandmark[],
      worldLandmarks: null,
      handedness: (h.handedness === 'LEFT' ? 'Left' : 'Right') as HandRole,
      handednessConfidence: h.confidence ?? 0,
      timestamp: rec.inferenceTimestampMs
    }));
    const bimanualFrame: BimanualFrame = {
      hands,
      stale: rec.frameStale,
      heldMs: rec.frameHeldMs,
      error: rec.frameError,
      timestamp: rec.inferenceTimestampMs
    };
    const st = this.mgr.update(bimanualFrame);
    // 与 V2Controller.tick 相同的输入装配（captureActive 关闭时生产会屏蔽 pinch）
    const left = cfg.captureActive
      ? st.left
      : { ...st.left, pinch: { ...NO_HAND_STATE, handDetected: st.left.detected } };
    const right = cfg.captureActive
      ? st.right
      : { ...st.right, pinch: { ...NO_HAND_STATE, handDetected: st.right.detected } };

    // 2) 生产 HandZoomController（V2.10 双手距离缩放）：原始时间戳 / 原始 dt / 原始画幅 /
    //    录制到的轴交互标志 / 回放侧当前缩放百分比（连续模型的目标基准）
    const toZoomHand = (h: typeof left) =>
      h.detected
        ? {
            detected: true,
            heldMs: h.heldMs,
            landmarks: h.landmarks,
            handednessConfidence: h.handednessConfidence
          }
        : null;
    const res = this.zoom.update({
      left: toZoomHand(left),
      right: toZoomHand(right),
      leftPinching: left.pinch.pinching,
      rightPinching: right.pinch.pinching,
      axisDragActive: rec.axisDragActive,
      dtSec: rec.deltaTimeMs / 1000,
      timeSec: rec.timestampMs / 1000,
      videoAspect: rec.videoAspect > 0 ? rec.videoAspect : undefined,
      cameraZoomPercent: 10000 / this.distancePct
    });
    this.lastResult = res;

    // 3) 相机命令：与 overlay.zoomByFactor 相同的逐帧乘子 + 夹紧
    const minPct = 100 * cfg.handZoom.minFactor;
    const maxPct = 100 * cfg.handZoom.maxFactor;
    const beforePct = this.distancePct;
    if (res.zoomFactor !== 1) {
      this.distancePct = clamp(this.distancePct * res.zoomFactor, minPct, maxPct);
    }

    // 4) 记录回放产生的事件 / 命令（连续模型 res.event 恒为 null；保留兼容 v1 会话回放）
    if (res.event) {
      const direction = res.event === 'ZOOM_IN' ? 'IN' : 'OUT';
      const lastPhaseMs = this.zoom.debugSnapshot().lastPhaseMs;
      this.eventsLog.push({
        frameIndex: i,
        sequenceId: res.sequenceId,
        direction,
        timestampMs: rec.timestampMs,
        phaseDurationMs: lastPhaseMs ?? null
      });
      this.commandsLog.push({
        frameIndex: i,
        sequenceId: res.sequenceId,
        direction,
        timestampMs: rec.timestampMs,
        startDistancePct: beforePct,
        endDistancePct: this.distancePct
      });
    }
    if (res.gestureEventCount > this.prevGestureEventCount && !res.event) {
      this.stats.droppedTransitions++;
    }
    this.prevGestureEventCount = res.gestureEventCount;

    // 5) 逐帧比对：手部状态 / 测量值 / 姿态 / 相机状态
    const recLeft = rec.hands.find((h) => h.role === 'LEFT');
    if (recLeft) {
      const replayNorm = Number.isFinite(left.pinch.normalizedDistance) ? left.pinch.normalizedDistance : null;
      const detOk = recLeft.detected === left.detected;
      const pinchOk = recLeft.pinching === left.pinch.pinching;
      const distOk = recLeft.pinchNormalizedDistance === null && replayNorm === null
        ? true
        : recLeft.pinchNormalizedDistance !== null && replayNorm !== null &&
          Math.abs(recLeft.pinchNormalizedDistance - replayNorm) <= 1e-6;
      if (!detOk || !pinchOk || !distOk) {
        this.stats.handStateMismatchFrames++;
        this.pushMismatch({
          kind: 'hand-state',
          frameIndex: i,
          detail: `frame ${i}: left detected rec=${recLeft.detected} replay=${left.detected}; ` +
            `pinching rec=${recLeft.pinching} replay=${left.pinch.pinching}; ` +
            `pinchDist rec=${recLeft.pinchNormalizedDistance} replay=${replayNorm}`
        });
      }
    }
    // 原始间距测量比对（只有帧有效时两边才应有数值）
    const recD = rec.rawPinchDistance;
    const repD = res.pinchDistance;
    const measurementOk = recD === null && repD === null
      ? true
      : recD !== null && repD !== null && Math.abs(recD - repD) <= 1e-6;
    if (!measurementOk) {
      this.stats.measurementMismatchFrames++;
      this.pushMismatch({
        kind: 'measurement',
        frameIndex: i,
        detail: `frame ${i}: rawPinchDistance rec=${recD} replay=${repD}`
      });
    }
    // 姿态比对
    if (res.pose !== rec.currentPose) {
      this.stats.poseMismatchFrames++;
      this.pushMismatch({
        kind: 'pose',
        frameIndex: i,
        detail: `frame ${i}: pose rec=${rec.currentPose} replay=${res.pose}`
      });
    }
    // 相机状态比对（录制时的 overlay 缩放百分比 vs 回放累乘结果）
    if (rec.cameraZoomPercent !== null && rec.cameraZoomPercent !== undefined) {
      const replayPct = 10000 / this.distancePct;
      if (Math.abs(replayPct - rec.cameraZoomPercent) > 0.05) {
        this.stats.cameraMismatchFrames++;
        this.pushMismatch({
          kind: 'camera-state',
          frameIndex: i,
          detail: `frame ${i}: cameraZoomPercent rec=${rec.cameraZoomPercent.toFixed(3)} replay=${replayPct.toFixed(3)}`
        });
      }
    }
  }

  /** 最近处理的一帧的回放状态（UI 展示用）。 */
  lastFrameInfo(): ZoomReplayFrameInfo | null {
    if (this.indexValue === 0) return null;
    const rec = this.frames[this.indexValue - 1];
    const res = this.lastResult;
    return {
      frameIndex: this.indexValue - 1,
      totalFrames: this.frames.length,
      timestampMs: rec.timestampMs,
      pose: res?.pose ?? '-',
      phase: res?.phase ?? '-',
      rawPinchDistance: res?.pinchDistance ?? null,
      event: res?.event ?? null,
      distancePct: this.distancePct
    };
  }

  /** 生成回放比对报告（可在任意进度调用；finished=false 时与完整录制事件比对必然可能不完整）。 */
  report(): ZoomReplayReport {
    // 逐帧细节本身在 pushMismatch 内已按 MAX_DETAIL_MISMATCHES 截断；
    // 汇总类差异（事件 / 命令计数与序列）必须始终保留，不能被逐帧细节挤出报告
    // （V2.9 修复：此前 slice(0, cap) 会把事件/命令不匹配藏在逐帧差异之后）。
    const mismatches: ZoomReplayMismatch[] = [...this.mismatches];

    const recEvents = this.session.events;
    if (this.eventsLog.length !== recEvents.length) {
      mismatches.push({
        kind: 'event-count',
        frameIndex: null,
        detail: `events: recorded=${recEvents.length} replay=${this.eventsLog.length}`
      });
    }
    const nEv = Math.min(recEvents.length, this.eventsLog.length);
    for (let k = 0; k < nEv; k++) {
      const a = recEvents[k];
      const b = this.eventsLog[k];
      const same =
        a.direction === b.direction &&
        a.sequenceId === b.sequenceId &&
        Math.abs(a.timestampMs - b.timestampMs) <= 1e-6;
      if (!same) {
        mismatches.push({
          kind: 'event-sequence',
          frameIndex: b.frameIndex,
          detail: `event#${k}: recorded ${a.direction}#${a.sequenceId}@${a.timestampMs} replay ${b.direction}#${b.sequenceId}@${b.timestampMs}`
        });
      } else if (a.phaseDurationMs !== null && b.phaseDurationMs !== null && a.phaseDurationMs !== b.phaseDurationMs) {
        mismatches.push({
          kind: 'event-detail',
          frameIndex: b.frameIndex,
          detail: `event#${k}: phaseDurationMs recorded=${a.phaseDurationMs} replay=${b.phaseDurationMs}`
        });
      }
    }
    const recCmds = this.session.commands;
    if (this.commandsLog.length !== recCmds.length) {
      mismatches.push({
        kind: 'command-count',
        frameIndex: null,
        detail: `commands: recorded=${recCmds.length} replay=${this.commandsLog.length}`
      });
    }
    const nCmd = Math.min(recCmds.length, this.commandsLog.length);
    for (let k = 0; k < nCmd; k++) {
      const a = recCmds[k];
      const b = this.commandsLog[k];
      if (a.direction !== b.direction || a.sequenceId !== b.sequenceId || Math.abs(a.timestampMs - b.timestampMs) > 1e-6) {
        mismatches.push({
          kind: 'command-sequence',
          frameIndex: b.frameIndex,
          detail: `command#${k}: recorded ${a.direction}#${a.sequenceId}@${a.timestampMs} replay ${b.direction}#${b.sequenceId}@${b.timestampMs}`
        });
      }
    }

    const finished = this.finished;
    return {
      sessionId: this.session.sessionId,
      totalFrames: this.frames.length,
      processedFrames: this.indexValue,
      finished,
      recordedEvents: recEvents,
      events: [...this.eventsLog],
      recordedCommands: recCmds,
      commands: [...this.commandsLog],
      finalDistancePct: this.distancePct,
      finalCameraZoomPercent: 10000 / this.distancePct,
      mismatches,
      match: finished && mismatches.length === 0,
      stats: { ...this.stats }
    };
  }
}
