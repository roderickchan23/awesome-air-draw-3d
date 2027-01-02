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
  /** V2.10：双手距离缩放开关（双手张开手掌：向外拉开=放大 / 向内压=缩小，连续控制；捏合绘画/抓轴时不参与）。 */
  handZoomEnabled: boolean;
  /** 缩放灵敏度：targetPercent = entry × (distance/initial)^sensitivity。V2.10.1 默认 0.6（实机调参）。 */
  handZoomSensitivity: number;
  /** V2.10.1：单次手势允许的最大缩放幅度（%，0.30 = entry ±30%）。默认 30。 */
  handZoomMaxGesturePct: number;
  /** 掌心距离平滑系数（时间归一化 60fps 基准 alpha，越大越跟手）。默认 0.30。 */
  handZoomSmoothing: number;
  /** 死区：双手距离变化 < N% 不响应（防手部自然抖动）。默认 2%。 */
  handZoomDeadZonePct: number;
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
  handZoomSensitivity: 0.6,
  handZoomSmoothing: 0.30,
  handZoomDeadZonePct: 2,
  handZoomMaxGesturePct: 30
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
<label class="check-row"><input type="checkbox" data-s="handZoomEnabled" /> 双手距离缩放（双手张开手掌：向外拉开=放大 / 向内压=缩小，连续控制；捏合绘画/抓轴时不参与）</label>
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
  <h3>双手距离缩放（高级）</h3>
  <label class="field"><span>缩放灵敏度（距离比的幂指数）</span><input type="number" step="0.1" min="0.2" max="3" data-s="handZoomSensitivity" /></label>
  <label class="field"><span>单次手势最大缩放 (%)</span><input type="number" step="5" min="10" max="100" data-s="handZoomMaxGesturePct" /></label>
  <label class="field"><span>平滑系数（0.05–0.8，越大越跟手）</span><input type="number" step="0.05" min="0.05" max="0.8" data-s="handZoomSmoothing" /></label>
  <label class="field"><span>死区：距离变化 (%) 低于不响应</span><input type="number" step="0.5" min="0" max="10" data-s="handZoomDeadZonePct" /></label>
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
