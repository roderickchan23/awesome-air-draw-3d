import {
  ZOOM_SESSION_SCHEMA_VERSION,
  analyzeZoomFrames,
  extractEventsAndCommands,
  formatSessionStamp,
  serializeZoomSession,
  sessionToCsv,
  type ZoomCommandRecord,
  type ZoomFrameRecord,
  type ZoomGestureEventRecord,
  type ZoomSessionConfigSnapshot,
  type ZoomSessionFile,
  type ZoomSessionMark,
  type ZoomSessionMetadata,
  type ZoomSessionSource
} from './ZoomSession';

/** 记录上限（可配置）：默认 5 分钟 / 20000 帧（≈60fps 5.5 分钟）。 */
export const ZOOM_RECORDER_DEFAULT_MAX_FRAMES = 20000;
export const ZOOM_RECORDER_DEFAULT_MAX_DURATION_MS = 300000;
/** 接近上限时的提示比例（80%）。 */
export const ZOOM_RECORDER_WARN_RATIO = 0.8;

export type ZoomRecorderStatus = 'IDLE' | 'RECORDING' | 'STOPPED' | 'LIMIT_REACHED';

export interface ZoomRecorderLimits {
  maxFrames: number;
  maxDurationMs: number;
}

export interface ZoomRecorderStartInput {
  source: ZoomSessionSource;
  scenarioTag: string;
  videoWidth: number;
  videoHeight: number;
  videoAspect: number;
  nominalFrameRate: number | null;
  config: ZoomSessionConfigSnapshot;
}

export interface ZoomRecorderInfo {
  status: ZoomRecorderStatus;
  sessionId: string | null;
  startedAt: string | null;
  elapsedMs: number;
  frameCount: number;
  maxFrames: number;
  maxDurationMs: number;
  /** 达到 80% 上限（或已到上限）→ UI 提示。 */
  limitWarning: boolean;
  eventCount: number;
  commandCount: number;
  markCount: number;
}

/**
 * V2.8 实时诊断记录器（纯逻辑）：只记录元数据（归一化 landmark / 状态 / 诊断数值），
 * 不记录任何图像、音频，也不做任何网络请求。只在 START 之后才写入。
 */
export class ZoomSessionRecorder {
  readonly frames: ZoomFrameRecord[] = [];
  readonly marks: ZoomSessionMark[] = [];
  private statusValue: ZoomRecorderStatus = 'IDLE';
  private startInput: ZoomRecorderStartInput | null = null;
  private sessionIdValue: string | null = null;
  private startedAtValue: string | null = null;
  private readonly limits: ZoomRecorderLimits;

  constructor(limits: Partial<ZoomRecorderLimits> = {}) {
    this.limits = {
      maxFrames: Math.max(1, Math.floor(limits.maxFrames ?? ZOOM_RECORDER_DEFAULT_MAX_FRAMES)),
      maxDurationMs: Math.max(1000, limits.maxDurationMs ?? ZOOM_RECORDER_DEFAULT_MAX_DURATION_MS)
    };
  }

  get status(): ZoomRecorderStatus { return this.statusValue; }
  get isRecording(): boolean { return this.statusValue === 'RECORDING'; }
  get sessionId(): string | null { return this.sessionIdValue; }
  get startedAt(): string | null { return this.startedAtValue; }
  get startConfig(): ZoomRecorderStartInput | null { return this.startInput; }
  get maxFrames(): number { return this.limits.maxFrames; }
  get maxDurationMs(): number { return this.limits.maxDurationMs; }

  /** 显式开始（用户点 START）：清空上一次数据并开始采集。 */
  start(input: ZoomRecorderStartInput): void {
    this.frames.length = 0;
    this.marks.length = 0;
    const now = new Date();
    this.startedAtValue = now.toISOString();
    const rand = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
    this.sessionIdValue = `zoom-${formatSessionStamp(this.startedAtValue)}-${rand}`;
    this.startInput = {
      ...input,
      config: {
        ...input.config,
        pinch: { ...input.config.pinch },
        handZoom: { ...input.config.handZoom }
      }
    };
    this.statusValue = 'RECORDING';
  }

  /**
   * 视频源信息在 START 时可能尚不可用（<video> 元数据未就绪 → videoWidth=0）。
   * 记录过程中若拿到真实测量值，则补全缺失的元数据字段（只补空缺，不覆盖已有实测）。
   */
  noteVideoSource(info: {
    videoWidth: number;
    videoHeight: number;
    videoAspect: number;
    nominalFrameRate?: number | null;
  }): void {
    const cfg = this.startInput;
    if (!cfg) return;
    if (cfg.videoWidth <= 0 && Number.isFinite(info.videoWidth) && info.videoWidth > 0 &&
        Number.isFinite(info.videoHeight) && info.videoHeight > 0) {
      cfg.videoWidth = info.videoWidth;
      cfg.videoHeight = info.videoHeight;
      cfg.videoAspect = info.videoAspect > 0 ? info.videoAspect : info.videoWidth / info.videoHeight;
    }
    if (cfg.nominalFrameRate === null && typeof info.nominalFrameRate === 'number' &&
        Number.isFinite(info.nominalFrameRate) && info.nominalFrameRate > 0) {
      cfg.nominalFrameRate = info.nominalFrameRate;
    }
  }

  /** 停止采集（保留已采集数据以便导出 / 回放）。 */
  stop(): void {
    if (this.statusValue === 'RECORDING') this.statusValue = 'STOPPED';
  }

  /** 清空并回到 IDLE。 */
  reset(): void {
    this.frames.length = 0;
    this.marks.length = 0;
    this.startInput = null;
    this.sessionIdValue = null;
    this.startedAtValue = null;
    this.statusValue = 'IDLE';
  }

  /** 追加一帧；达到上限自动停止并返回 'limit'。 */
  recordFrame(frame: ZoomFrameRecord): 'recorded' | 'limit' | 'idle' {
    if (this.statusValue !== 'RECORDING') return 'idle';
    if (this.frames.length >= this.limits.maxFrames) {
      this.statusValue = 'LIMIT_REACHED';
      return 'limit';
    }
    if (this.frames.length > 0 && frame.timestampMs - this.frames[0].timestampMs > this.limits.maxDurationMs) {
      this.statusValue = 'LIMIT_REACHED';
      return 'limit';
    }
    this.frames.push(frame);
    if (this.frames.length >= this.limits.maxFrames) this.statusValue = 'LIMIT_REACHED';
    return 'recorded';
  }

  /** 记录期间由用户标注的期望（用于统计 false positive / missed）。 */
  mark(kind: ZoomSessionMark['kind'], note?: string): void {
    const last = this.frames[this.frames.length - 1];
    this.marks.push({
      frameIndex: this.frames.length - 1,
      timestampMs: last ? last.timestampMs : 0,
      kind,
      ...(note ? { note } : {})
    });
  }

  /** 已采集时长（ms）：首末帧推理时间戳之差；不足两帧为 0。 */
  elapsedMs(): number {
    if (this.frames.length < 2) return 0;
    return this.frames[this.frames.length - 1].timestampMs - this.frames[0].timestampMs;
  }

  /** 提取当前帧中的事件 / 命令日志（供 UI 与导出共用）。 */
  private extractLogs(): { events: ZoomGestureEventRecord[]; commands: ZoomCommandRecord[] } {
    return extractEventsAndCommands(this.frames);
  }

  getInfo(): ZoomRecorderInfo {
    const logs = this.extractLogs();
    const elapsed = this.elapsedMs();
    const framesRatio = this.frames.length / this.limits.maxFrames;
    const timeRatio = elapsed / this.limits.maxDurationMs;
    const limitReached = this.statusValue === 'LIMIT_REACHED';
    return {
      status: this.statusValue,
      sessionId: this.sessionIdValue,
      startedAt: this.startedAtValue,
      elapsedMs: elapsed,
      frameCount: this.frames.length,
      maxFrames: this.limits.maxFrames,
      maxDurationMs: this.limits.maxDurationMs,
      limitWarning: limitReached || framesRatio >= ZOOM_RECORDER_WARN_RATIO || timeRatio >= ZOOM_RECORDER_WARN_RATIO,
      eventCount: logs.events.length,
      commandCount: logs.commands.length,
      markCount: this.marks.length
    };
  }

  /** 组装可导出的会话对象（含元数据、事件、命令、摘要与全部帧）。 */
  buildSession(): ZoomSessionFile {
    if (!this.startInput || !this.sessionIdValue || !this.startedAtValue) {
      throw new Error('尚未开始记录：没有会话元数据。');
    }
    const frames = this.frames.map((f) => ({ ...f }));
    const marks = this.marks.map((m) => ({ ...m }));
    const logs = extractEventsAndCommands(frames);
    const summary = analyzeZoomFrames(frames, marks);
    const meta: ZoomSessionMetadata = {
      schemaVersion: ZOOM_SESSION_SCHEMA_VERSION,
      sessionId: this.sessionIdValue,
      startedAt: this.startedAtValue,
      source: this.startInput.source,
      scenarioTag: this.startInput.scenarioTag,
      videoWidth: this.startInput.videoWidth,
      videoHeight: this.startInput.videoHeight,
      videoAspect: this.startInput.videoAspect,
      // 本应用对同一个 <video> 元素直接推理（无降采样），推理分辨率 = 视频分辨率
      inferenceWidth: this.startInput.videoWidth,
      inferenceHeight: this.startInput.videoHeight,
      nominalFrameRate: this.startInput.nominalFrameRate,
      measuredInferenceFps: summary.measuredInferenceFps,
      config: {
        ...this.startInput.config,
        pinch: { ...this.startInput.config.pinch },
        handZoom: { ...this.startInput.config.handZoom }
      }
    };
    return {
      schemaVersion: ZOOM_SESSION_SCHEMA_VERSION,
      sessionId: this.sessionIdValue,
      startedAt: this.startedAtValue,
      meta,
      summary,
      events: logs.events,
      commands: logs.commands,
      marks,
      frames
    };
  }

  /** 导出文件名：zoom-session-YYYYMMDD-HHMMSS.(json|csv) */
  suggestFileName(ext: 'json' | 'csv'): string {
    const stamp = this.startedAtValue ? formatSessionStamp(this.startedAtValue) : formatSessionStamp(new Date().toISOString());
    return `zoom-session-${stamp}.${ext}`;
  }

  exportJson(): string {
    return serializeZoomSession(this.buildSession());
  }

  exportCsv(): string {
    return sessionToCsv(this.buildSession());
  }
}
