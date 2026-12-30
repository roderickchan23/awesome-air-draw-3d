export type ToolId =
  | 'draw'
  | 'extrude'
  | 'close'
  | 'undo'
  | 'redo'
  | 'clear';

/** Only 'draw' and 'extrude' are modes; the rest are one-shot commands. */
const MODE_TOOLS: ReadonlySet<ToolId> = new Set(['draw', 'extrude']);

const TOOLS: Array<{ id: ToolId; label: string; hint: string; glyph: string }> = [
  { id: 'draw', label: '画平面', hint: '回到平面绘图区（打开摄像头与手势识别在右侧）', glyph: '绘' },
  { id: 'extrude', label: '拉伸', hint: '把画好的平面图形拉伸成 3D 实体', glyph: '立' },
  { id: 'close', label: '闭合', hint: '一次性把当前轮廓首尾连起来', glyph: '闭' },
  { id: 'undo', label: '撤销', hint: '撤销上一笔画', glyph: '撤' },
  { id: 'redo', label: '重做', hint: '重做已撤销笔画', glyph: '重' },
  { id: 'clear', label: '清空', hint: '清空所有笔画', glyph: '清' }
];

export class Toolbar {
  private activeTool: ToolId = 'draw';
  private buttons = new Map<ToolId, HTMLButtonElement>();

  constructor(root: HTMLElement, onAction: (tool: ToolId) => void) {
    for (const tool of TOOLS) {
      const btn = document.createElement('button');
      btn.className = 'tool-btn';
      btn.dataset.tool = tool.id;
      btn.title = tool.hint;
      btn.innerHTML = `<span class="tool-glyph">${tool.glyph}</span><span class="tool-label">${tool.label}</span>`;
      btn.addEventListener('click', () => onAction(tool.id));
      root.appendChild(btn);
      this.buttons.set(tool.id, btn);
    }
    this.setActive('draw');
  }

  setActive(tool: ToolId): void {
    this.activeTool = tool;
    for (const [id, btn] of this.buttons) {
      btn.classList.toggle('active', id === tool);
    }
  }

  getActive(): ToolId {
    return this.activeTool;
  }

  isMode(tool: ToolId): boolean {
    return MODE_TOOLS.has(tool);
  }

  setEnabled(tool: ToolId, enabled: boolean): void {
    const btn = this.buttons.get(tool);
    if (btn) btn.disabled = !enabled;
  }
}
