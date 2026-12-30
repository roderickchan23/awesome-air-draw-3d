import * as THREE from 'three';
import type { StrokeRecord } from '../spatial/SpatialStrokeDocument';

export type ObjectPropertyAction =
  | { type: 'duplicate' }
  | { type: 'delete' }
  | { type: 'hide' }
  | { type: 'toggleLock' }
  | { type: 'param'; key: 'radius' | 'smoothingLevel'; value: number }
  | { type: 'transformCommit' };

export interface ObjectPropertiesPanelCallbacks {
  onParamChange: (id: string, key: 'radius' | 'smoothingLevel' | 'px' | 'py' | 'pz' | 'rx' | 'ry' | 'rz' | 'sx' | 'sy' | 'sz', value: number, commit: boolean) => void;
  onAction: (action: ObjectPropertyAction) => void;
}

interface DisplayState {
  record: StrokeRecord;
  position: THREE.Vector3;
  rotationDeg: THREE.Vector3;
  scale: THREE.Vector3;
}

/**
 * 选中对象属性面板（右侧面板下半区）。
 * Transform 输入为即时预览（commit=false），change 事件统一提交入撤销栈。
 */
export class ObjectPropertiesPanel {
  private state: DisplayState | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: ObjectPropertiesPanelCallbacks
  ) {
    this.root.innerHTML = `<div class="panel-empty">No Object Selected</div>`;
  }

  /** 显示选中对象的属性。 */
  show(state: DisplayState, strokeId: string): void {
    this.state = state;
    const r = state.record;
    const p = state.position;
    const rot = state.rotationDeg;
    const sc = state.scale;
    this.root.innerHTML = `
      <div class="obj-props">
        <div class="kv"><span>名称</span><span>${escapeHtml(r.name)}</span></div>
        <div class="kv"><span>类型</span><span>${r.closed ? 'Closed Tube' : 'Tube'}</span></div>
        <div class="kv"><span>ID</span><span>${r.id}</span></div>
        <label class="prop-field">管径 mm
          <input type="number" step="0.2" min="0.4" max="12" value="${r.radius * 2}" data-k="radius">
        </label>
        <label class="prop-field">平滑度 %
          <input type="number" step="5" min="0" max="100" value="${r.smoothingLevel}" data-k="smoothingLevel">
        </label>
        <div class="tool-group-label">位置 mm</div>
        <div class="vec3-row">
          ${vecInput('px', p.x)}${vecInput('py', p.y)}${vecInput('pz', p.z)}
        </div>
        <div class="tool-group-label">旋转 °</div>
        <div class="vec3-row">
          ${vecInput('rx', rot.x)}${vecInput('ry', rot.y)}${vecInput('rz', rot.z)}
        </div>
        <div class="tool-group-label">缩放</div>
        <div class="vec3-row">
          ${vecInput('sx', sc.x, 0.05)}${vecInput('sy', sc.y, 0.05)}${vecInput('sz', sc.z, 0.05)}
        </div>
        <div class="prop-row prop-btn-row">
          <button class="btn" data-a="hide">${r.visible ? '隐藏' : '显示'}</button>
          <button class="btn" data-a="toggleLock">${r.locked ? '解锁' : '锁定'}</button>
          <button class="btn" data-a="duplicate">复制</button>
          <button class="btn btn-danger" data-a="delete">删除</button>
        </div>
      </div>
    `;

    this.root.querySelectorAll<HTMLInputElement>('input[data-k]').forEach((input) => {
      const commitKey = () => {
        const key = input.dataset.k as 'radius' | 'smoothingLevel';
        this.callbacks.onParamChange(strokeId, key, Number(input.value), true);
      };
      input.addEventListener('change', commitKey);
      if (input.dataset.k === 'radius' || input.dataset.k === 'smoothingLevel') {
        input.addEventListener('input', () => {
          this.callbacks.onParamChange(strokeId, input.dataset.k as 'radius' | 'smoothingLevel', Number(input.value), false);
        });
      }
    });
    this.root.querySelectorAll<HTMLInputElement>('input[data-vk]').forEach((input) => {
      input.addEventListener('input', () => {
        this.callbacks.onParamChange(strokeId, input.dataset.vk as 'px', Number(input.value), false);
      });
      input.addEventListener('change', () => {
        this.callbacks.onParamChange(strokeId, input.dataset.vk as 'px', Number(input.value), true);
      });
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-a]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = btn.dataset.a;
        if (a === 'duplicate' || a === 'delete' || a === 'hide' || a === 'toggleLock') {
          this.callbacks.onAction({ type: a });
        }
      });
    });
  }

  clear(): void {
    this.state = null;
    this.root.innerHTML = `<div class="panel-empty">No Object Selected</div>`;
  }

  get isEmpty(): boolean {
    return this.state === null;
  }
}

function vecInput(key: string, value: number, step = 1): string {
  return `<input type="number" step="${step}" value="${round(value)}" data-vk="${key}">`;
}

function round(v: number): string {
  return (Math.round(v * 100) / 100).toString();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c] as string));
}
