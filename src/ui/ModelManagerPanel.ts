import type { ModelManager } from '../modeling/ModelManager';
import { ModelDocument } from '../modeling/ModelDocument';

export type ModelPanelAction = 'printCheck' | 'exportStl' | 'undoModel' | 'redoModel' | 'clearModels';

export interface ModelPanelCallbacks {
  onAction: (action: ModelPanelAction) => void;
  onSelect: (id: string) => void;
  onToggleVisible: (id: string) => void;
  onToggleExportCheck: (id: string, checked: boolean) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onParamChange: (id: string, key: 'thicknessMm' | 'diameterMm' | 'smoothingLevel', value: number) => void;
}

const TEMPLATE = `
<h2>模型列表</h2>
<p class="plain-hint">勾选要导出的模型；仅真实模型进入 STL 导出。</p>
<div class="model-list" id="modelList"></div>
<div class="prop-row prop-btn-row">
  <button class="btn" data-ma="undoModel">撤销</button>
  <button class="btn" data-ma="redoModel">重做</button>
</div>
<button class="btn btn-danger btn-block" data-ma="clearModels">清空模型</button>
<div class="prop-divider"></div>
<h3>选中模型参数</h3>
<div id="modelParams" class="plain-hint">未选择模型</div>
<div class="prop-divider"></div>
<h3>打印检查与导出</h3>
<button class="btn btn-primary btn-block" data-ma="printCheck">打印检查（Watertight）</button>
<button class="btn btn-export btn-big btn-block" data-ma="exportStl" id="btnModelExport">导出所选 STL</button>
<div class="report-box" id="modelPanelReport">尚未进行打印检查。</div>
`;

export class ModelManagerPanel {
  private readonly list: HTMLElement;
  private readonly params: HTMLElement;
  private readonly report: HTMLElement;

  constructor(root: HTMLElement, private readonly callbacks: ModelPanelCallbacks) {
    root.innerHTML = TEMPLATE;
    this.list = root.querySelector<HTMLElement>('#modelList')!;
    this.params = root.querySelector<HTMLElement>('#modelParams')!;
    this.report = root.querySelector<HTMLElement>('#modelPanelReport')!;
    root.querySelectorAll<HTMLButtonElement>('[data-ma]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onAction(btn.dataset.ma as ModelPanelAction));
    });
  }

  render(manager: ModelManager, exportSelection?: ReadonlySet<string>): void {
    this.list.innerHTML = '';
    if (manager.count === 0) {
      const empty = document.createElement('div');
      empty.className = 'plain-hint';
      empty.textContent = '暂无模型。在「空间画布」画出的每一笔都会自动生成模型，回到这里即可预览与导出。';
      this.list.appendChild(empty);
    }
    for (const doc of manager.all) {
      const row = document.createElement('div');
      row.className = `model-row${doc.id === manager.selected?.id ? ' selected' : ''}${doc.valid ? '' : ' invalid'}`;
      const head = document.createElement('div');
      head.className = 'model-row-head';
      head.innerHTML = `<b>${doc.name}</b> <small>${ModelDocument.kindLabel(doc.kind)}</small>`;
      const info = document.createElement('div');
      info.className = 'model-row-info';
      const dims = doc.validation
        ? `${doc.validation.bounds.width.toFixed(1)} × ${doc.validation.bounds.height.toFixed(1)} × ${doc.validation.bounds.depth.toFixed(1)} mm · ${doc.validation.triangleCount} 三角形`
        : '无几何';
      info.textContent = `${doc.valid ? '有效 · 封闭' : '无效'} · ${dims}${doc.error ? ` · ${doc.error}` : ''}`;
      row.appendChild(head);
      row.appendChild(info);
      const actions = document.createElement('div');
      actions.className = 'contour-actions';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'model-export-check';
      check.title = '勾选后导出到 STL';
      check.checked = exportSelection ? exportSelection.has(doc.id) : true;
      check.disabled = !doc.valid;
      check.addEventListener('change', () => this.callbacks.onToggleExportCheck(doc.id, check.checked));
      actions.appendChild(check);
      const mk = (text: string, title: string, fn: () => void) => {
        const b = document.createElement('button');
        b.className = 'btn btn-mini';
        b.textContent = text;
        b.title = title;
        b.addEventListener('click', fn);
        actions.appendChild(b);
      };
      mk('选', '选择模型', () => this.callbacks.onSelect(doc.id));
      mk(doc.visible ? '显' : '隐', '显示 / 隐藏', () => this.callbacks.onToggleVisible(doc.id));
      mk('改名', '重命名', () => {
        const name = window.prompt('新名称', doc.name);
        if (name) this.callbacks.onRename(doc.id, name);
      });
      mk('删', '删除模型', () => this.callbacks.onDelete(doc.id));
      row.appendChild(actions);
      this.list.appendChild(row);
    }

    const selected = manager.selected;
    this.params.innerHTML = '';
    if (!selected) {
      this.params.textContent = '未选择模型';
    } else {
      const fields: Array<{ key: 'thicknessMm' | 'diameterMm' | 'smoothingLevel'; label: string; min: number; max: number; step: number }> =
        selected.kind === 'spatial-tube'
          ? [
              { key: 'diameterMm', label: '管状直径 (mm)', min: 0.5, max: 20, step: 0.2 },
              { key: 'smoothingLevel', label: '平滑强度 (%)', min: 0, max: 100, step: 1 }
            ]
          : [{ key: 'thicknessMm', label: '拉伸厚度 Z (mm)', min: 0.5, max: 100, step: 0.5 }];
      for (const f of fields) {
        const label = document.createElement('label');
        label.className = 'field';
        const span = document.createElement('span');
        span.textContent = f.label;
        const input = document.createElement('input');
        input.type = 'number';
        input.min = String(f.min);
        input.max = String(f.max);
        input.step = String(f.step);
        input.value = String(selected.params[f.key] ?? '');
        input.addEventListener('change', () => {
          const v = Number(input.value);
          if (Number.isFinite(v)) this.callbacks.onParamChange(selected.id, f.key, Math.min(f.max, Math.max(f.min, v)));
        });
        label.appendChild(span);
        label.appendChild(input);
        this.params.appendChild(label);
      }
    }
    const exportBtn = this.report.parentElement?.querySelector<HTMLButtonElement>('#btnModelExport');
    if (exportBtn) {
      const selectedIds = exportSelection ? Array.from(exportSelection) : undefined;
      const count = manager.getExportMeshes(selectedIds).length;
      exportBtn.disabled = count === 0;
      exportBtn.textContent = `导出所选 STL（${count} 个模型）`;
    }
  }

  setReport(text: string, ok: boolean): void {
    this.report.className = `report-box ${ok ? 'report-ok' : 'report-error'}`;
    this.report.textContent = text;
  }
}
