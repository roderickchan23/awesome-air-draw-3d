import type { SpatialStrokeDocument } from '../spatial/SpatialStrokeDocument';

export type StrokeListAction = 'groupSelected' | 'ungroupSelected' | 'deleteSelected';

export interface StrokeManagerPanelCallbacks {
  onSelect: (id: string, mode: 'replace' | 'toggle' | 'range') => void;
  onToggleHidden: (id: string) => void;
  onToggleLocked: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onAction: (action: StrokeListAction) => void;
}

/**
 * 笔画管理列表（右侧面板上半区）：
 * 列表选中状态与画布 Raycaster 选择共用同一 SpatialStrokeSelection 数据源。
 */
export class StrokeManagerPanel {
  private selectedIds: readonly string[] = [];
  private hoverId: string | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: StrokeManagerPanelCallbacks
  ) {
    this.root.innerHTML = `<div class="panel-empty">暂无笔画</div>`;
  }

  setSelected(ids: readonly string[]): void {
    this.selectedIds = ids;
    this.renderList(this.lastDoc);
  }

  setHover(id: string | null): void {
    this.hoverId = id;
    this.renderList(this.lastDoc);
  }

  private lastDoc: SpatialStrokeDocument | null = null;

  render(doc: SpatialStrokeDocument): void {
    this.lastDoc = doc;
    this.renderList(doc);
  }

  private renderList(doc: SpatialStrokeDocument | null): void {
    if (!doc || doc.count === 0) {
      this.root.innerHTML = `<div class="panel-empty">暂无笔画 · 切到「绘制」工具后捏合落笔</div>`;
      return;
    }
    const rows = doc.all.map((rec, idx) => {
      const selected = this.selectedIds.includes(rec.id) ? ' selected' : '';
      const hover = this.hoverId === rec.id && !selected ? ' hover' : '';
      const lock = rec.locked ? '🔒' : '';
      return `
        <div class="stroke-row${selected}${hover}" data-sid="${rec.id}" data-idx="${idx}">
          <button class="stroke-eye" data-eye="${rec.id}" title="${rec.visible ? '隐藏' : '显示'}">${rec.visible ? '👁' : '🚫'}</button>
          <span class="stroke-name" data-rename="${rec.id}" title="点击重命名">${escapeHtml(rec.name)} ${lock}</span>
          <button class="stroke-lock" data-lock="${rec.id}" title="${rec.locked ? '解锁' : '锁定'}">${rec.locked ? '🔓' : '🔒'}</button>
          <button class="stroke-del" data-del="${rec.id}" title="删除">✕</button>
        </div>`;
    }).join('');
    this.root.innerHTML = `
      <div class="stroke-list">${rows}</div>
      <div class="prop-row prop-btn-row">
        <button class="btn" data-act="groupSelected">成组</button>
        <button class="btn" data-act="ungroupSelected">解组</button>
        <button class="btn btn-danger" data-act="deleteSelected">删除选中</button>
      </div>
    `;

    this.root.querySelectorAll<HTMLElement>('.stroke-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-eye],[data-lock],[data-del],[data-rename]')) return;
        const mode = e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : 'replace';
        this.callbacks.onSelect(row.dataset.sid!, mode);
      });
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-eye]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onToggleHidden(btn.dataset.eye!));
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-lock]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onToggleLocked(btn.dataset.lock!));
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onDelete(btn.dataset.del!));
    });
    this.root.querySelectorAll<HTMLElement>('[data-rename]').forEach((el) => {
      el.addEventListener('dblclick', () => {
        const id = el.dataset.rename!;
        const input = document.createElement('input');
        input.className = 'rename-input';
        input.value = doc.get(id)?.name ?? '';
        el.replaceWith(input);
        input.focus();
        input.select();
        const commit = () => this.callbacks.onRename(id, input.value.trim() || id);
        input.addEventListener('blur', commit);
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') (input as HTMLInputElement).blur();
        });
      });
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((btn) => {
      btn.addEventListener('click', () =>
        this.callbacks.onAction(btn.dataset.act as StrokeListAction));
    });
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c] as string));
}
