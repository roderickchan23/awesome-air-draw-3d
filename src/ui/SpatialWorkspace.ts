import { HandStatusPanel } from './HandStatusPanel';

export type SpatialToolAction =
  | 'toggleCapture'
  | 'undo'
  | 'redo'
  | 'deleteSelected'
  | 'clearAll';

export interface SpatialWorkspaceCallbacks {
  onAction: (action: SpatialToolAction) => void;
}

/** Minimal Vision Pro-style tool rail: one toggle + history + delete + clear. */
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
      <button class="btn btn-start btn-block" data-sa="toggleCapture" id="btnSpatialToggle">▶ 开始双手识别</button>
      <div class="prop-row prop-btn-row">
        <button class="btn" data-sa="undo">撤销</button>
        <button class="btn" data-sa="redo">重做</button>
      </div>
      <button class="btn btn-danger btn-block" data-sa="deleteSelected">删除选中</button>
      <button class="btn btn-danger btn-block" data-sa="clearAll">清空全部</button>
      <p class="plain-hint">左手捏合 = 抓住并旋转坐标系，松开锁定；右手捏合 = 落笔画线。也可用鼠标在 3D 视口按住拖动备用绘图。</p>
    `;
    toolsRoot.querySelectorAll<HTMLButtonElement>('[data-sa]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onAction(btn.dataset.sa as SpatialToolAction));
    });
    this.handStatus = new HandStatusPanel(statusRoot);
    this.captureBadge = hudEl.parentElement!.querySelector<HTMLElement>('#spatialBadge')!;
  }

  setCaptureState(active: boolean): void {
    const toggle = document.getElementById('btnSpatialToggle') as HTMLButtonElement | null;
    if (toggle) {
      toggle.textContent = active ? '■ 结束双手识别' : '▶ 开始双手识别';
      toggle.classList.toggle('btn-stop', active);
      toggle.classList.toggle('btn-start', !active);
    }
  }

  setBadge(text: string, active = false): void {
    this.captureBadge.textContent = text;
    this.captureBadge.classList.toggle('active', active);
  }

  setHud(text: string, warn = false): void {
    this.hud.textContent = text;
    this.hud.classList.toggle('warn', warn);
  }
}
