import type { DepthCalibration } from '../spatial/SpatialDepthEstimator';

export interface SpatialSettings {
  workspaceWidthMm: number;
  workspaceHeightMm: number;
  workspaceDepthMm: number;
  nearBoundaryMm: number;
  farBoundaryMm: number;
  depthSensitivity: number;
  tubeDiameterMm: number;
  smoothingLevel: number;
  radialSegments: number;
  showOriginalStroke: boolean;
  showSmoothedStroke: boolean;
  /** V2.4.3：摄像头画面上的白色淡化遮罩不透明度（%，0 = 关闭，最大 80）。 */
  backgroundMaskOpacity: number;
  /** V2.6：左手双指捏合缩放开关（捏合后慢慢张开=放大 / 慢慢捏合=缩小，快速相位是准备动作）。 */
  handZoomEnabled: boolean;
  /** V2.6：每次手势的缩放步长（0.20 = 放大 20% / 缩小 ÷0.8 可还原）。 */
  handZoomStep: number;
  /** V2.6：捏合判定阈值（归一化拇指-食指间距 ≤ 该值判 PINCHED，与抓轴捏合同口径 0.28）。 */
  handZoomPinchedThreshold: number;
  /** V2.6：张开判定阈值（≥ 该值判 SPREAD）。 */
  handZoomSpreadThreshold: number;
  /** V2.6/V2.7：慢速相位阈值（ms）：相位带内穿越时长（按原始间距计时）≥ 该值为有意缩放，
   *  < 该值为快速准备动作。默认 400ms（实拍自然动作带内穿越多为 30–130ms）。 */
  handZoomSlowPhaseMs: number;
  /** V2.7：终点驻留确认（ms）：慢速相位到达对侧姿态后需稳住该时长才触发（先站稳再缩放）。 */
  handZoomDwellMs: number;
  /** V2.6：事件冷却（ms）。 */
  handZoomCooldownMs: number;
  /** V2.6：单次缩放动画时长（ms）。 */
  handZoomAnimMs: number;
}

export const DEFAULT_SPATIAL_SETTINGS: SpatialSettings = {
  workspaceWidthMm: 300,
  workspaceHeightMm: 200,
  workspaceDepthMm: 200,
  nearBoundaryMm: 10,
  farBoundaryMm: 200,
  depthSensitivity: 1,
  tubeDiameterMm: 2.0,
  smoothingLevel: 35,
  radialSegments: 8,
  showOriginalStroke: true,
  showSmoothedStroke: true,
  backgroundMaskOpacity: 30,
  handZoomEnabled: true,
  handZoomStep: 0.20,
  handZoomPinchedThreshold: 0.28,
  handZoomSpreadThreshold: 0.80,
  handZoomSlowPhaseMs: 400,
  handZoomDwellMs: 200,
  handZoomCooldownMs: 350,
  handZoomAnimMs: 250
};

export type SpatialSettingsAction =
  | 'calibrateReference'
  | 'calibrateNear'
  | 'resetCalibration'
  | 'recenter';

export interface SpatialSettingsCallbacks {
  onSettingChange: <K extends keyof SpatialSettings>(key: K, value: SpatialSettings[K]) => void;
  onAction: (action: SpatialSettingsAction) => void;
}

/** Frequently-used controls stay visible; everything else collapses into 高级设置. */
const TEMPLATE = `
<h2>空间设置</h2>
<h3>深度标定（估算，非真实测距）</h3>
<p class="plain-hint">手掌放在参考距离 → 点「记录参考」→ 手向摄像头靠近 → 点「记录近距」。</p>
<div class="prop-row prop-btn-row">
  <button class="btn" data-sa="calibrateReference" id="btnCalRef">记录参考</button>
  <button class="btn" data-sa="calibrateNear" id="btnCalNear">记录近距</button>
</div>
<div class="prop-row prop-btn-row">
  <button class="btn btn-subtle" data-sa="resetCalibration">重置标定</button>
  <button class="btn" data-sa="recenter">坐标系归中</button>
</div>
<div class="report-box" id="calibrationReport">未标定</div>
<label class="field"><span>背景淡化 <b id="bgMaskLabel">30%</b></span><input type="range" min="0" max="80" step="5" data-s="backgroundMaskOpacity" /></label>
<label class="check-row"><input type="checkbox" data-s="handZoomEnabled" /> 左手捏合缩放（捏合后慢慢张开=放大 / 慢慢捏合=缩小；快速捏合=准备；碰到坐标轴=抓轴）</label>
<label class="field"><span>每次缩放步长（0.2 = 20%）</span><input type="number" step="0.05" min="0.05" max="0.5" data-s="handZoomStep" /></label>
<label class="field"><span>管状直径 (mm)</span><input type="number" step="0.2" min="0.5" max="20" data-s="tubeDiameterMm" /></label>
<label class="field"><span>平滑强度 <b id="spSmoothLabel">35%</b></span><input type="range" min="0" max="100" step="1" data-s="smoothingLevel" /></label>
<details class="adv-details">
  <summary>高级设置</summary>
  <h3>3D 工作空间 (mm)</h3>
  <label class="field"><span>宽度 Width</span><input type="number" step="10" min="50" max="1000" data-s="workspaceWidthMm" /></label>
  <label class="field"><span>高度 Height</span><input type="number" step="10" min="50" max="1000" data-s="workspaceHeightMm" /></label>
  <label class="field"><span>深度 Depth</span><input type="number" step="10" min="50" max="1000" data-s="workspaceDepthMm" /></label>
  <label class="field"><span>深度灵敏度</span><input type="number" step="0.1" min="0.25" max="3" data-s="depthSensitivity" /></label>
  <label class="field"><span>近边界 (mm)</span><input type="number" step="5" min="0" max="100" data-s="nearBoundaryMm" /></label>
  <label class="field"><span>远边界 (mm)</span><input type="number" step="10" min="50" max="600" data-s="farBoundaryMm" /></label>
  <h3>空间曲线实体</h3>
  <label class="field"><span>圆周分段</span><input type="number" step="1" min="4" max="24" data-s="radialSegments" /></label>
  <label class="check"><input type="checkbox" data-s="showOriginalStroke" /> <span>显示原始空间轨迹</span></label>
  <label class="check"><input type="checkbox" data-s="showSmoothedStroke" /> <span>显示平滑后轨迹</span></label>
  <h3>捏合缩放（高级）</h3>
  <label class="field"><span>捏合判定阈值（≤）</span><input type="number" step="0.01" min="0.1" max="0.5" data-s="handZoomPinchedThreshold" /></label>
  <label class="field"><span>张开判定阈值（≥）</span><input type="number" step="0.05" min="0.5" max="1.5" data-s="handZoomSpreadThreshold" /></label>
  <label class="field"><span>慢速相位阈值 (ms)</span><input type="number" step="10" min="100" max="2000" data-s="handZoomSlowPhaseMs" /></label>
  <label class="field"><span>终点驻留确认 (ms)</span><input type="number" step="10" min="0" max="1000" data-s="handZoomDwellMs" /></label>
  <label class="field"><span>事件冷却 (ms)</span><input type="number" step="10" min="100" max="2000" data-s="handZoomCooldownMs" /></label>
  <label class="field"><span>缩放动画时长 (ms)</span><input type="number" step="10" min="80" max="1000" data-s="handZoomAnimMs" /></label>
  <p class="plain-hint">输出为「空间曲线实体 Spatial Curve Model」，具有真实管状直径与封闭端盖；不同于二维拉伸实体。</p>
</details>
`;

export class SpatialSettingsPanel {
  private report: HTMLElement;

  constructor(private readonly root: HTMLElement, private readonly callbacks: SpatialSettingsCallbacks) {
    root.innerHTML = TEMPLATE;
    this.report = root.querySelector<HTMLElement>('#calibrationReport')!;
    root.querySelectorAll<HTMLInputElement>('[data-s]').forEach((el) => {
      const key = el.dataset.s as keyof SpatialSettings;
      const handler = () => {
        const value = el.type === 'checkbox'
          ? el.checked
          : Number(el.value);
        if (typeof value === 'number' && !Number.isFinite(value)) return;
        (this.callbacks.onSettingChange as (k: string, v: unknown) => void)(key, value);
      };
      el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', handler);
    });
    root.querySelectorAll<HTMLButtonElement>('[data-sa]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onAction(btn.dataset.sa as SpatialSettingsAction));
    });
  }

  sync(settings: SpatialSettings): void {
    this.root.querySelectorAll<HTMLInputElement>('[data-s]').forEach((el) => {
      const key = el.dataset.s as keyof SpatialSettings;
      const value = settings[key];
      if (el.type === 'checkbox') el.checked = Boolean(value);
      else el.value = String(value);
    });
    const label = this.root.querySelector('#spSmoothLabel');
    if (label) label.textContent = `${settings.smoothingLevel}%`;
    const maskLabel = this.root.querySelector('#bgMaskLabel');
    if (maskLabel) maskLabel.textContent = `${settings.backgroundMaskOpacity}%`;
  }

  setCalibration(state: DepthCalibration, currentWidth?: number): void {
    const lines = [
      `状态：${state.calibrated ? '已标定（两点拟合）' : state.referenceWidth > 0 ? '仅参考距离' : '未标定（使用默认）'}`,
      `参考手掌宽度：${state.referenceWidth > 0 ? state.referenceWidth.toFixed(4) : '—'} @ ${state.referenceDepthMm.toFixed(0)} mm`,
      `近距手掌宽度：${state.nearWidth > 0 ? state.nearWidth.toFixed(4) : '—'} @ ${state.nearDepthMm.toFixed(0)} mm`,
      `当前手掌宽度：${currentWidth !== undefined ? currentWidth.toFixed(4) : '—'}`,
      '注意：Z 为基于手掌投影尺度的相对估算，非传感器绝对距离。'
    ];
    this.report.className = `report-box ${state.calibrated ? 'report-ok' : ''}`;
    this.report.textContent = lines.join('\n');
  }
}
