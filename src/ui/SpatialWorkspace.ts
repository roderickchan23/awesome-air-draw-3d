import { HandStatusPanel } from './HandStatusPanel';

export type SpatialToolAction =
  | 'startCapture'
  | 'stopCapture'
  | 'spatialDrawing'
  | 'eraser'
  | 'undo'
  | 'redo'
  | 'clearSelected'
  | 'clearAll'
  | 'closeCurve';

export interface SpatialWorkspaceCallbacks {
  onAction: (action: SpatialToolAction) => void;
}

export class SpatialWorkspace {
  readonly handStatus: HandStatusPanel;
  private readonly hud: HTMLElement;
  private readonly captureBadge: HTMLElement;

  constructor(
    toolsRoot: HTMLElement,
    statusRoot: HTMLElement,
    hudEl: HTMLElement,
    private readonly callbacks: SpatialWorkspaceCallbacks
  ) {
    this.hud = hudEl;
    toolsRoot.innerHTML = `
      <button class="btn btn-start btn-block" data-sa="startCapture" id="btnSpatialStart">▶ 开始双手识别</button>
      <button class="btn btn-stop btn-block" data-sa="stopCapture" id="btnSpatialStop" disabled>■ 结束识别</button>
      <div class="prop-divider"></div>
      <h2>Drawing Tools</h2>
      <button class="btn btn-block active" data-sa="spatialDrawing" id="btnSpatialDraw">空间绘画</button>
      <button class="btn btn-block" data-sa="eraser" id="btnSpatialEraser">橡皮擦</button>
      <button class="btn btn-block" data-sa="closeCurve">闭合当前曲线</button>
      <div class="prop-row prop-btn-row">
        <button class="btn" data-sa="undo">撤销</button>
        <button class="btn" data-sa="redo">重做</button>
      </div>
      <button class="btn btn-danger btn-block" data-sa="clearSelected">删除选中笔迹</button>
      <button class="btn btn-danger btn-block" data-sa="clearAll">清空所有笔迹</button>
      <p class="plain-hint">左手捏合旋转坐标系、松开锁定；右手捏合画空间曲线。也可用鼠标在 3D 视口拖动备用绘图。</p>
    `;
    toolsRoot.querySelectorAll<HTMLButtonElement>('[data-sa]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onAction(btn.dataset.sa as SpatialToolAction));
    });
    this.handStatus = new HandStatusPanel(statusRoot);
    this.captureBadge = hudEl.parentElement!.querySelector<HTMLElement>('#spatialBadge')!;
  }

  setCaptureState(active: boolean): void {
    const start = document.getElementById('btnSpatialStart') as HTMLButtonElement | null;
    const stop = document.getElementById('btnSpatialStop') as HTMLButtonElement | null;
    if (start) { start.disabled = active; start.textContent = active ? '识别中…' : '▶ 开始双手识别'; }
    if (stop) stop.disabled = !active;
    this.captureBadge.textContent = active
      ? '双手识别中 · 左手定位 / 右手绘画'
      : '双手识别未开始 · 点左侧「开始双手识别」';
    this.captureBadge.classList.toggle('active', active);
  }

  setToolActive(tool: 'spatialDrawing' | 'eraser'): void {
    document.getElementById('btnSpatialDraw')?.classList.toggle('active', tool === 'spatialDrawing');
    document.getElementById('btnSpatialEraser')?.classList.toggle('active', tool === 'eraser');
  }

  setHud(text: string, warn = false): void {
    this.hud.textContent = text;
    this.hud.classList.toggle('warn', warn);
  }
}
