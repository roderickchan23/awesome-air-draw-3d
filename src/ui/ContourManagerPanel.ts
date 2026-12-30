import type { ContourRole, ContourSet } from '../geometry/ContourSet';

export type ContourPanelAction =
  | 'autoClassify'
  | 'importCanvas'
  | 'addToModel'
  | 'demoRing'
  | 'demoThreeHoles'
  | 'demoTwoSolids'
  | 'demoNested';

export interface ContourPanelCallbacks {
  onAction: (action: ContourPanelAction) => void;
  onSelect: (id: string) => void;
  onToggleHidden: (id: string) => void;
  onDelete: (id: string) => void;
  onSetRole: (id: string, role: ContourRole | null) => void;
}

const ROLE_LABEL: Record<ContourRole, string> = {
  outer: '外轮廓 Outer',
  hole: '内部孔洞 Hole',
  island: '独立实体 Island'
};

const TEMPLATE = `
<h2>轮廓管理器</h2>
<p class="plain-hint">多个闭合轮廓自动按包含关系识别外轮廓、孔洞与独立实体。</p>
<div class="prop-row prop-btn-row">
  <button class="btn" data-ca="autoClassify">自动识别层级</button>
  <button class="btn" data-ca="importCanvas">从画布导入轮廓</button>
</div>
<button class="btn btn-primary btn-block" data-ca="addToModel">生成多孔洞实体</button>
<div class="contour-list" id="contourList"></div>
<div class="report-box" id="contourReport">等待轮廓…</div>
<div class="prop-divider"></div>
<h3>无摄像头演示（多轮廓）</h3>
<div class="prop-row prop-btn-row">
  <button class="btn" data-ca="demoRing">圆环</button>
  <button class="btn" data-ca="demoThreeHoles">三孔板</button>
</div>
<div class="prop-row prop-btn-row">
  <button class="btn" data-ca="demoTwoSolids">双独立实体</button>
  <button class="btn" data-ca="demoNested">嵌套岛</button>
</div>
`;

export class ContourManagerPanel {
  private readonly list: HTMLElement;
  private readonly report: HTMLElement;

  constructor(root: HTMLElement, private readonly callbacks: ContourPanelCallbacks) {
    root.innerHTML = TEMPLATE;
    this.list = root.querySelector<HTMLElement>('#contourList')!;
    this.report = root.querySelector<HTMLElement>('#contourReport')!;
    root.querySelectorAll<HTMLButtonElement>('[data-ca]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onAction(btn.dataset.ca as ContourPanelAction));
    });
  }

  render(set: ContourSet, selectedId: string | null): void {
    this.list.innerHTML = '';
    if (set.contours.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'plain-hint';
      empty.textContent = '暂无轮廓。画多个闭合图形或加载演示。';
      this.list.appendChild(empty);
    }
    for (const c of set.contours) {
      const row = document.createElement('div');
      row.className = `contour-row role-${c.role}${c.valid ? '' : ' invalid'}${c.id === selectedId ? ' selected' : ''}`;
      const label = document.createElement('div');
      label.className = 'contour-label';
      label.innerHTML = `<b>${c.id}</b> <span>${ROLE_LABEL[c.role]}</span> <small>深度 ${c.depth} · ${c.points.length} 点</small>`;
      row.appendChild(label);
      const actions = document.createElement('div');
      actions.className = 'contour-actions';
      const mkBtn = (text: string, title: string, fn: () => void) => {
        const b = document.createElement('button');
        b.className = 'btn btn-mini';
        b.textContent = text;
        b.title = title;
        b.addEventListener('click', fn);
        actions.appendChild(b);
      };
      mkBtn('选', '选择轮廓', () => this.callbacks.onSelect(c.id));
      mkBtn(c.hidden ? '显' : '隐', '隐藏 / 显示', () => this.callbacks.onToggleHidden(c.id));
      mkBtn('角色', '切换手动角色（外轮廓 / 孔洞 / 独立实体）', () => {
        const next: ContourRole | null = c.role === 'outer' ? 'hole' : c.role === 'hole' ? 'island' : null;
        this.callbacks.onSetRole(c.id, next);
      });
      mkBtn('删', '删除轮廓', () => this.callbacks.onDelete(c.id));
      row.appendChild(actions);
      this.list.appendChild(row);
    }
    const lines = [
      `轮廓数：${set.contours.length} | 有效实体：${set.shapes.length}`,
      `面积（归一化²）：${set.area.toFixed(4)}`
    ];
    for (const err of set.errors) lines.push(`错误：${err}`);
    this.report.className = `report-box ${set.valid ? 'report-ok' : 'report-error'}`;
    this.report.textContent = lines.join('\n');
  }
}
