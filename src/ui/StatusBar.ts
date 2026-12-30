export interface StatusBarData {
  tool?: string;
  fps?: number;
  points?: number;
  strokes?: number;
  dimensions?: string;
  geometry?: string;
  export?: string;
  camera?: string;
  hand?: string;
}

export class StatusBar {
  private fields: Record<string, HTMLElement> = {};

  constructor(root: HTMLElement) {
    for (const key of ['tool', 'camera', 'hand', 'fps', 'points', 'dimensions', 'geometry', 'export']) {
      const el = root.querySelector<HTMLElement>(`[data-status="${key}"]`);
      if (el) this.fields[key] = el;
    }
  }

  update(data: StatusBarData): void {
    const set = (key: string, value: string | undefined) => {
      const el = this.fields[key];
      if (el && value !== undefined) el.textContent = value;
    };
    if (data.tool !== undefined) set('tool', data.tool);
    if (data.camera !== undefined) set('camera', data.camera);
    if (data.hand !== undefined) set('hand', data.hand);
    if (data.fps !== undefined) set('fps', `${data.fps.toFixed(0)} 帧/秒`);
    if (data.points !== undefined) {
      set('points', `${data.points} 点${data.strokes !== undefined ? ` · ${data.strokes} 条笔画` : ''}`);
    }
    set('dimensions', data.dimensions);
    if (data.geometry !== undefined) set('geometry', data.geometry);
    if (data.export !== undefined) set('export', data.export);
  }
}
