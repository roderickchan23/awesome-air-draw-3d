export type SpatialToolbarTool = 'draw' | 'select' | 'erase';
export type DrawConstraint = 'free' | 'plane';

export type SpatialToolbarAction =
  | { type: 'tool'; tool: SpatialToolbarTool }
  | { type: 'constraint'; constraint: DrawConstraint }
  | { type: 'toggleCapture' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'clearAll' };

export interface SpatialToolbarCallbacks {
  onAction: (action: SpatialToolbarAction) => void;
}

/**
 * V2.2 统一空间画布工具栏：
 * Draw（含 Free Space / Plane Lock 约束）、Select、Erase、Undo、Redo、清空全部笔画（V2.4.3）。
 * Plane Lock 是 Draw 的几何约束开关，不是独立工作模式。
 */
export class SpatialToolbar {
  private currentTool: SpatialToolbarTool = 'draw';
  private currentConstraint: DrawConstraint = 'free';
  private captureActive = false;
  private canUndo = false;
  private canRedo = false;
  private canClear = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: SpatialToolbarCallbacks
  ) {
    this.render();
  }

  private render(): void {
    this.root.innerHTML = `
      <button class="btn btn-start btn-block" data-ta="toggleCapture">▶ 开始双手识别</button>
      <div class="tool-group-label">工具</div>
      <div class="tool-grid">
        <button class="btn tool-btn" data-tool="draw" title="绘制（捏合落笔）">✏️ 绘制</button>
        <button class="btn tool-btn" data-tool="select" title="选择笔画（捏合选中）">▣ 选择</button>
        <button class="btn tool-btn" data-tool="erase" title="擦除笔画（捏合删除）">⌫ 擦除</button>
      </div>
      <div class="tool-group-label">画什么</div>
      <div class="tool-grid">
        <button class="btn tool-btn" data-constraint="free" title="画 3D 立体：自由三维空间绘画（含 Z 深度）">3D 立体</button>
        <button class="btn tool-btn" data-constraint="plane" title="画 2D 平面图形：锁定当前坐标系的 XY 平面">2D 平面</button>
      </div>
      <div class="plane-state tool-plane-state">3D 自由空间</div>
      <div class="tool-group-label">历史</div>
      <div class="prop-row prop-btn-row">
        <button class="btn" data-ta="undo">撤销</button>
        <button class="btn" data-ta="redo">重做</button>
        <button class="btn btn-danger" data-ta="clearAll" title="清空全部笔画与 2D 轮廓（可撤销；不影响模型页已生成模型）">清空全部笔画</button>
      </div>
      <p class="plain-hint">左手：拇指+食指捏住 X / Y / Z 轴（碰到即高亮）拖动可旋转坐标系；右手：捏合按当前工具执行（绘制 / 选择 / 擦除）。</p>
    `;

    this.root.querySelectorAll<HTMLButtonElement>('[data-ta]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const type = btn.dataset.ta as 'toggleCapture' | 'undo' | 'redo' | 'clearAll';
        this.callbacks.onAction({ type } as SpatialToolbarAction);
      });
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.callbacks.onAction({ type: 'tool', tool: btn.dataset.tool as SpatialToolbarTool });
      });
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-constraint]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.callbacks.onAction({ type: 'constraint', constraint: btn.dataset.constraint as DrawConstraint });
      });
    });
    this.sync();
  }

  /** 反映状态到按钮样式与文案。 */
  sync(): void {
    this.root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tool === this.currentTool);
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-constraint]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.constraint === this.currentConstraint);
      btn.disabled = this.currentTool !== 'draw';
    });
    const toggle = this.root.querySelector<HTMLButtonElement>('[data-ta="toggleCapture"]');
    if (toggle) {
      toggle.textContent = this.captureActive ? '■ 结束双手识别' : '▶ 开始双手识别';
      toggle.classList.toggle('btn-stop', this.captureActive);
      toggle.classList.toggle('btn-start', !this.captureActive);
    }
    const undo = this.root.querySelector<HTMLButtonElement>('[data-ta="undo"]');
    const redo = this.root.querySelector<HTMLButtonElement>('[data-ta="redo"]');
    if (undo) undo.disabled = !this.canUndo;
    if (redo) redo.disabled = !this.canRedo;
    const clearAll = this.root.querySelector<HTMLButtonElement>('[data-ta="clearAll"]');
    if (clearAll) clearAll.disabled = !this.canClear;
    const planeState = this.root.querySelector<HTMLElement>('.tool-plane-state');
    if (planeState) {
      if (this.currentTool !== 'draw') {
        planeState.textContent = '—';
        planeState.classList.remove('locked', 'adjusting');
      } else if (this.currentConstraint === 'plane') {
        planeState.textContent = '2D · 锁定 XY 平面（随坐标轴旋转）';
        planeState.classList.add('locked');
        planeState.classList.remove('adjusting');
      } else {
        planeState.textContent = '3D 自由空间 · 含 Z 深度';
        planeState.classList.remove('locked', 'adjusting');
      }
    }
  }

  setTool(tool: SpatialToolbarTool): void {
    this.currentTool = tool;
    this.sync();
  }

  get tool(): SpatialToolbarTool {
    return this.currentTool;
  }

  setConstraint(constraint: DrawConstraint): void {
    this.currentConstraint = constraint;
    this.sync();
  }

  get constraint(): DrawConstraint {
    return this.currentConstraint;
  }

  setCaptureState(active: boolean): void {
    this.captureActive = active;
    this.sync();
  }

  setHistory(canUndo: boolean, canRedo: boolean): void {
    this.canUndo = canUndo;
    this.canRedo = canRedo;
    this.sync();
  }

  /** V2.4.3：「清空全部笔画」按钮可用性（无任何笔画 / 轮廓 / 活动笔画时禁用）。 */
  setClearEnabled(enabled: boolean): void {
    this.canClear = enabled;
    this.sync();
  }

  get clearEnabled(): boolean {
    return this.canClear;
  }

  /** 平面锁定状态在 2D 约束下恒为锁定（跟随坐标系），保留接口以兼容调用方。 */
  setPlaneLocked(_locked: boolean): void {
    this.sync();
  }
}
