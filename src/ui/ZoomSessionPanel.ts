import type { ZoomRecorderInfo } from '../diagnostics/ZoomSessionRecorder';
import type { ZoomReplayFrameInfo, ZoomReplayReport } from '../diagnostics/ZoomSessionReplay';
import type { ZoomSessionSource } from '../diagnostics/ZoomSession';

/**
 * V2.8 缩放会话记录 / 回放诊断面板（仅当 URL 带 recordZoom=1 时由 V2Controller 创建）。
 * 不参与正常应用界面；所有导出均为本地 Blob 下载，无任何网络请求。
 */
export interface ZoomSessionPanelCallbacks {
  onStart(opts: { source: ZoomSessionSource; scenarioTag: string }): void;
  onStop(): void;
  onExportJson(): void;
  onExportCsv(): void;
  onMark(kind: 'false-trigger' | 'missed-gesture'): void;
  onLoadJson(text: string, fileName: string): void;
  onToggleReplay(): void;
  onStepReplay(): void;
  onResetReplay(): void;
  onSpeedChange(speed: number): void;
}

export interface ZoomReplayPanelState {
  loaded: boolean;
  fileName?: string;
  playing?: boolean;
  frame?: ZoomReplayFrameInfo | null;
  report?: ZoomReplayReport | null;
  error?: string | null;
}

const TEMPLATE = `
<h4>ZOOM SESSION RECORDER <button class="zr-collapse" data-zr-btn="collapse" title="折叠/展开面板">－</button></h4>
<div class="zr-body">
<div class="zr-line" data-zr="status">Status: IDLE</div>
<div class="zr-line" data-zr="elapsed">Elapsed: 00:00</div>
<div class="zr-line" data-zr="frames">Captured frames: 0</div>
<div class="zr-row">
  <label>Source <select data-zr="source">
    <option value="DESKTOP_WEBCAM">DESKTOP_WEBCAM</option>
    <option value="SMARTPHONE_VIDEO">SMARTPHONE_VIDEO</option>
    <option value="SYNTHETIC">SYNTHETIC</option>
  </select></label>
  <label>Scenario <select data-zr="scenario">
    <option value="unspecified">未标注</option>
    <option value="A-Near">A 近距</option>
    <option value="B-Normal">B 正常距离</option>
    <option value="C-Far">C 远距</option>
    <option value="D-Orientation">D 手掌朝向/遮挡</option>
    <option value="E-NormalActivity">E 非缩放自然交互</option>
    <option value="F-StaticHold">F 静态保持 10s</option>
  </select></label>
</div>
<div class="zr-row">
  <button data-zr-btn="start">START</button>
  <button data-zr-btn="stop">STOP</button>
  <button data-zr-btn="export-json">EXPORT JSON</button>
  <button data-zr-btn="export-csv">EXPORT CSV</button>
</div>
<div class="zr-row">
  <button data-zr-btn="mark-false">标记：误触发</button>
  <button data-zr-btn="mark-missed">标记：漏识别</button>
  <span class="zr-hint" data-zr="marks">Marks: 0</span>
</div>
<div class="zr-warn" data-zr="limit"></div>
<hr class="zr-sep"/>
<h4>REPLAY</h4>
<div class="zr-row">
  <input type="file" accept=".json,application/json" data-zr="file" />
  <button data-zr-btn="replay-toggle">▶ 播放</button>
  <button data-zr-btn="replay-step">⏭ 单帧</button>
  <button data-zr-btn="replay-reset">↺ 重置</button>
  <label>Speed <select data-zr="speed">
    <option value="1">1x</option>
    <option value="0.5">0.5x</option>
    <option value="2">2x</option>
  </select></label>
</div>
<div class="zr-line" data-zr="replay-info">未加载会话</div>
<div class="zr-line" data-zr="replay-report"></div>
</div>
`;

function fmtClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export class ZoomSessionPanel {
  private readonly root: HTMLElement;
  private readonly el = new Map<string, HTMLElement>();
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private cacheFrames = 0;

  constructor(container: HTMLElement, private readonly cb: ZoomSessionPanelCallbacks) {
    const root = document.createElement('div');
    root.className = 'zoom-recorder-panel';
    root.innerHTML = TEMPLATE;
    container.appendChild(root);
    this.root = root;
    root.querySelectorAll<HTMLElement>('[data-zr]').forEach((el) => {
      const key = el.dataset.zr;
      if (key) this.el.set(key, el);
    });
    root.querySelectorAll<HTMLElement>('[data-zr-btn]').forEach((el) => {
      const key = el.dataset.zrBtn;
      if (key) this.buttons.set(key, el as HTMLButtonElement);
    });
    const on = (key: string, fn: () => void): void => {
      this.buttons.get(key)?.addEventListener('click', fn);
    };
    on('start', () => {
      const source = (this.el.get('source') as HTMLSelectElement | undefined)?.value as ZoomSessionSource | undefined;
      const scenario = (this.el.get('scenario') as HTMLSelectElement | undefined)?.value ?? 'unspecified';
      this.cb.onStart({ source: source ?? 'DESKTOP_WEBCAM', scenarioTag: scenario });
    });
    on('stop', () => this.cb.onStop());
    on('export-json', () => this.cb.onExportJson());
    on('export-csv', () => this.cb.onExportCsv());
    on('mark-false', () => this.cb.onMark('false-trigger'));
    on('mark-missed', () => this.cb.onMark('missed-gesture'));
    on('replay-toggle', () => this.cb.onToggleReplay());
    on('replay-step', () => this.cb.onStepReplay());
    on('replay-reset', () => this.cb.onResetReplay());
    on('collapse', () => {
      const collapsed = root.classList.toggle('collapsed');
      const btn = this.buttons.get('collapse');
      if (btn) btn.textContent = collapsed ? '＋' : '－';
    });
    const speedSel = this.el.get('speed') as HTMLSelectElement | undefined;
    speedSel?.addEventListener('change', () => {
      const v = Number(speedSel.value);
      if (Number.isFinite(v) && v > 0) this.cb.onSpeedChange(v);
    });
    const fileInput = this.el.get('file') as HTMLInputElement | undefined;
    fileInput?.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === 'string' ? reader.result : '';
        this.cb.onLoadJson(text, file.name);
      };
      reader.onerror = () => this.cb.onLoadJson('', file.name);
      reader.readAsText(file);
    });
  }

  /** 刷新记录状态显示。 */
  updateRecorder(info: ZoomRecorderInfo): void {
    const setText = (key: string, text: string): void => {
      const el = this.el.get(key);
      if (el) el.textContent = text;
    };
    const statusLabel = info.status === 'RECORDING'
      ? 'RECORDING'
      : info.status === 'LIMIT_REACHED'
        ? 'IDLE (LIMIT REACHED)'
        : info.status === 'STOPPED'
          ? 'IDLE (STOPPED)'
          : 'IDLE';
    setText('status', `Status: ${statusLabel}`);
    setText('elapsed', `Elapsed: ${fmtClock(info.elapsedMs)}`);
    this.cacheFrames = info.frameCount;
    setText('frames', `Captured frames: ${String(info.frameCount).padStart(4, '0')}`);
    setText('marks', `Marks: ${info.markCount}  Events: ${info.eventCount}  Commands: ${info.commandCount}`);
    const warn = info.status === 'LIMIT_REACHED'
      ? `已停止：达到记录上限（${info.maxFrames} 帧 / ${fmtClock(info.maxDurationMs)}）`
      : info.limitWarning
        ? `⚠ 接近记录上限（${info.frameCount}/${info.maxFrames} 帧，${fmtClock(info.elapsedMs)}/${fmtClock(info.maxDurationMs)}）`
        : '';
    setText('limit', warn);
    const startBtn = this.buttons.get('start');
    const stopBtn = this.buttons.get('stop');
    if (startBtn) startBtn.disabled = info.status === 'RECORDING';
    if (stopBtn) stopBtn.disabled = info.status !== 'RECORDING';
  }

  get capturedFrameCount(): number { return this.cacheFrames; }

  /** 刷新回放状态显示。 */
  updateReplay(state: ZoomReplayPanelState): void {
    const setText = (key: string, text: string): void => {
      const el = this.el.get(key);
      if (el) el.textContent = text;
    };
    const toggleBtn = this.buttons.get('replay-toggle');
    if (!state.loaded) {
      setText('replay-info', state.error ? `加载失败：${state.error}` : '未加载会话');
      setText('replay-report', '');
      if (toggleBtn) toggleBtn.textContent = '▶ 播放';
      return;
    }
    const f = state.frame;
    const info = f
      ? `Frame ${f.frameIndex + 1}/${f.totalFrames}  t=${(f.timestampMs / 1000).toFixed(2)}s  pose=${f.pose} phase=${f.phase} ` +
        `d=${f.rawPinchDistance !== null ? f.rawPinchDistance.toFixed(3) : '-'} ` +
        `event=${f.event ?? 'none'} zoom=${(10000 / f.distancePct).toFixed(0)}%` +
        (state.playing ? '  ▶' : '  ⏸')
      : `已加载 ${state.fileName ?? ''}（${state.report?.totalFrames ?? 0} 帧）`;
    setText('replay-info', state.error ? `${info}  — 错误：${state.error}` : info);
    if (toggleBtn) toggleBtn.textContent = state.playing ? '⏸ 暂停' : '▶ 播放';
    const r = state.report;
    if (r) {
      const verdict = r.finished ? (r.match ? 'MATCH ✅' : `MISMATCH ❌ (${r.mismatches.length}${r.mismatches.length >= 8 ? '+' : ''})`) : `回放中 ${r.processedFrames}/${r.totalFrames}`;
      let text =
        `Replay: ${verdict}  events rec=${r.recordedEvents.length}/rep=${r.events.length} ` +
        `commands rec=${r.recordedCommands.length}/rep=${r.commands.length} ` +
        `distance=${r.finalDistancePct.toFixed(1)}%`;
      if (r.mismatches.length > 0) {
        text += '\n' + r.mismatches.map((m) => `  · [${m.kind}] ${m.detail}`).join('\n');
      }
      setText('replay-report', text);
    } else {
      setText('replay-report', '');
    }
  }

  dispose(): void {
    this.root.remove();
  }
}

/** 本地文本文件下载（仅浏览器环境；无任何网络上传）。 */
export function downloadTextFile(fileName: string, text: string, mime: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof Blob === 'undefined'
  ) {
    return false;
  }
  try {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    return true;
  } catch {
    return false;
  }
}
