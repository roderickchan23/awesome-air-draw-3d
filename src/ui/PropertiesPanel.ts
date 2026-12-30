import type { AppSettings, WorkspaceStage } from '../utils/Constants';
import type { ProcessedContour } from '../geometry/ContourProcessor';
import type { ScaledContour } from '../geometry/GeometryScaler';
import type { GeometryValidation } from '../modeling/ModelValidator';
import type { DrawingStatus } from '../drawing/DrawingState';

export type PanelAction =
  | 'toggleCamera'
  | 'switchCamera'
  | 'startCapture'
  | 'stopCapture'
  | 'pauseDrawing'
  | 'finishStroke'
  | 'undo'
  | 'redo'
  | 'clear'
  | 'demoCircle'
  | 'demoLeaf'
  | 'demoPolygon'
  | 'resetDemo'
  | 'extrudeNow'
  | 'confirmAndExtrude'
  | 'backToDraw'
  | 'backToBuild'
  | 'openDesign'
  | 'closeContour'
  | 'confirmLongGap'
  | 'resetScale'
  | 'centerObject'
  | 'simplify'
  | 'resetView'
  | 'exportStl';

const TEMPLATE = `
<section class="prop-section" data-panel="draw">
  <h2>第 1 步 · 画平面图形</h2>
  <div class="prop-row prop-btn-row">
    <button class="btn" data-action="toggleCamera" id="btnCameraToggle">开启摄像头</button>
    <button class="btn" data-action="switchCamera" id="btnSwitchCamera">切换设备</button>
  </div>
  <div class="prop-row prop-btn-row">
    <button class="btn btn-start" data-action="startCapture" id="btnStartCapture">▶ 开始识别</button>
    <button class="btn btn-stop" data-action="stopCapture" id="btnStopCapture" disabled>■ 结束识别</button>
  </div>
  <label class="check"><input type="checkbox" data-setting="autoStopOnClosed" /> <span>画出闭合图形后自动结束识别</span></label>
  <p class="plain-hint">先摆好手，再点「开始识别」；捏合拇指与食指开始画、松开结束笔画。也可以直接用鼠标在画布上拖动画。</p>
  <button class="btn btn-primary btn-big btn-block" data-action="extrudeNow">画好了 → 拉伸成立体</button>
  <button class="btn btn-warn btn-block hidden" id="btnConfirmGap" data-action="confirmAndExtrude">首尾没接上，连接首尾并拉伸</button>
  <div class="prop-row prop-btn-row top-gap">
    <button class="btn" data-action="finishStroke">结束笔画</button>
    <button class="btn" data-action="undo">撤销</button>
    <button class="btn" data-action="redo">重做</button>
  </div>
  <button class="btn btn-danger btn-block" data-action="clear">清空画布</button>

  <div class="prop-divider"></div>
  <h3>没有摄像头？用演示图形试一试</h3>
  <div class="prop-row prop-btn-row">
    <button class="btn" data-action="demoCircle">圆形有机轮廓</button>
    <button class="btn" data-action="demoLeaf">叶形轮廓</button>
  </div>
  <div class="prop-row prop-btn-row">
    <button class="btn" data-action="demoPolygon">不规则多边形</button>
    <button class="btn btn-subtle" data-action="resetDemo">清空演示</button>
  </div>

  <details class="prop-advanced">
    <summary>高级设置（识别灵敏度 / 防断笔 / 显示）</summary>
    <div class="advanced-body">
      <h3>识别稳定性（防断笔）</h3>
      <label class="field"><span>手部检测置信度</span>
        <input type="number" step="0.05" min="0.1" max="0.9" data-setting="minTrackingConfidence" />
      </label>
      <label class="field"><span>漏检保持时长 (ms)</span>
        <input type="number" step="50" min="0" max="1500" data-setting="handLossGraceMs" />
      </label>
      <label class="field"><span>捏合稳定帧数</span>
        <input type="number" step="1" min="1" max="6" data-setting="pinchStabilizeFrames" />
      </label>
      <label class="field"><span>捏合距离平滑 (0–0.9)</span>
        <input type="number" step="0.05" min="0" max="0.9" data-setting="pinchSmoothing" />
      </label>
      <h3>捏合阈值与滤波</h3>
      <label class="field"><span>捏合开始阈值</span>
        <input type="number" step="0.01" min="0.05" max="0.9" data-setting="pinchStartThreshold" />
      </label>
      <label class="field"><span>捏合释放阈值</span>
        <input type="number" step="0.01" min="0.06" max="1.0" data-setting="pinchReleaseThreshold" />
      </label>
      <label class="field"><span>One Euro 最小截止频率</span>
        <input type="number" step="0.1" min="0.1" max="20" data-setting="minCutoff" />
      </label>
      <label class="field"><span>One Euro Beta（速度响应）</span>
        <input type="number" step="0.01" min="0" max="2" data-setting="beta" />
      </label>
      <label class="field"><span>One Euro 导数截止频率</span>
        <input type="number" step="0.1" min="0.1" max="20" data-setting="dCutoff" />
      </label>
      <label class="field"><span>最小采样间距（归一化）</span>
        <input type="number" step="0.001" min="0.001" max="0.05" data-setting="minPointDistance" />
      </label>
      <h3>摄像头与显示</h3>
      <button class="btn btn-block" data-action="pauseDrawing" id="btnPause">暂停绘图</button>
      <label class="field"><span>分辨率</span>
        <select data-setting="cameraResolution">
          <option value="640x480">640 × 480 (4:3)</option>
          <option value="960x540">960 × 540 (16:9)</option>
        </select>
      </label>
      <label class="field"><span>推理后端</span>
        <select data-setting="delegate">
          <option value="GPU">GPU（失败自动回退 CPU）</option>
          <option value="CPU">CPU</option>
        </select>
      </label>
      <label class="check"><input type="checkbox" data-setting="mirrorCamera" /> <span>镜像摄像头画面</span></label>
      <label class="check"><input type="checkbox" data-setting="showSkeleton" /> <span>显示手部骨架</span></label>
      <label class="check"><input type="checkbox" data-setting="autoCpuFallback" /> <span>GPU 连续异常时自动切换 CPU</span></label>
      <label class="check"><input type="checkbox" data-setting="showGrid" /> <span>显示网格</span></label>
      <label class="check"><input type="checkbox" data-setting="showCenterLines" /> <span>显示中心参考线</span></label>
      <label class="check"><input type="checkbox" data-setting="splitView" /> <span>摄像头 / 绘图分屏显示</span></label>
    </div>
  </details>
</section>

<section class="prop-section" data-panel="design">
  <h2>当前笔画</h2>
  <label class="field"><span>选择要建模的笔画</span>
    <select id="strokeSelector"></select>
  </label>
  <div class="prop-row prop-btn-row">
    <button class="btn" data-action="closeContour">闭合轮廓</button>
    <button class="btn" data-action="simplify">进一步简化</button>
  </div>
  <button class="btn btn-warn btn-block" id="btnConfirmGapDesign" data-action="confirmLongGap">确认用直线连接首尾</button>
  <div class="prop-divider"></div>
  <h2>平滑与轮廓修复</h2>
  <label class="field"><span>平滑模式</span>
    <select data-setting="smoothingMode">
      <option value="low">低 — 尽量保留原始形状</option>
      <option value="medium">中 — 平滑与保形兼顾</option>
      <option value="high">高 — 更圆滑</option>
    </select>
  </label>
  <label class="field"><span>平滑强度 <b id="valSmoothing">45%</b></span>
    <input type="range" min="0" max="100" step="1" data-setting="smoothingIntensity" />
  </label>
  <label class="field"><span>RDP 简化容差（归一化）</span>
    <input type="number" step="0.0005" min="0" max="0.02" data-setting="rdpEpsilon" />
  </label>
  <label class="field"><span>最大允许点位跳变（归一化）</span>
    <input type="number" step="0.01" min="0.02" max="0.5" data-setting="maxPointJump" />
  </label>
  <label class="field"><span>自动闭合最大缺口</span>
    <input type="number" step="0.01" min="0.005" max="0.3" data-setting="autoCloseThreshold" />
  </label>
  <label class="check"><input type="checkbox" data-setting="showRawOverlay" /> <span>叠加显示原始轮廓</span></label>
  <div class="prop-row prop-btn-row">
    <button class="btn" data-action="undo">撤销</button>
    <button class="btn" data-action="redo">重做</button>
  </div>
  <div class="report-box" id="geometryReport">等待轮廓…</div>
  <div class="prop-divider"></div>
  <button class="btn btn-primary btn-block" data-action="backToBuild">完成 → 回到立体预览</button>
</section>

<section class="prop-section" data-panel="build">
  <h2>第 2 步 · 调整尺寸</h2>
  <p class="plain-hint">X / Y 决定平面图形的长和宽，Z 决定挤出后的厚薄。单位都是毫米 (mm)。</p>
  <label class="field"><span>平面宽度 X (mm)</span>
    <input type="number" step="0.1" min="0.5" max="500" data-setting="targetWidthMm" />
  </label>
  <label class="field"><span>平面高度 Y (mm)</span>
    <input type="number" step="0.1" min="0.5" max="500" data-setting="targetHeightMm" />
  </label>
  <label class="field"><span>立体厚度 Z (mm)</span>
    <input type="number" step="0.5" min="0.5" max="100" data-setting="thicknessMm" />
  </label>
  <label class="check"><input type="checkbox" data-setting="aspectRatioLock" /> <span>锁定 X / Y 长宽比</span></label>

  <div class="prop-divider"></div>
  <h2>导出给 3D 打印机</h2>
  <button class="btn btn-export btn-big btn-block" data-action="exportStl" id="btnExport">导出 STL</button>
  <p class="plain-hint">导出二进制 STL，导入切片软件时按毫米 (mm) 即可。</p>
  <button class="btn btn-block top-gap" data-action="backToDraw">← 返回修改平面图形</button>

  <details class="prop-advanced">
    <summary>高级设置（轮廓修复 / 视图 / 详细报告）</summary>
    <div class="advanced-body">
      <button class="btn btn-warn btn-block" id="btnConfirmGap" data-action="confirmAndExtrude">首尾没接上，连接首尾并拉伸</button>
      <button class="btn btn-block" data-action="openDesign">编辑二维轮廓细节…</button>
      <div class="prop-row prop-btn-row top-gap">
        <button class="btn" data-action="resetScale">重置尺寸</button>
        <button class="btn" data-action="centerObject">居中对象</button>
      </div>
      <h3>轮廓处理</h3>
      <label class="field"><span>平滑模式</span>
        <select data-setting="smoothingMode">
          <option value="low">低 — 尽量保留原始形状</option>
          <option value="medium">中 — 平滑与保形兼顾</option>
          <option value="high">高 — 更圆滑</option>
        </select>
      </label>
      <label class="field"><span>平滑强度 <b id="valSmoothing">45%</b></span>
        <input type="range" min="0" max="100" step="1" data-setting="smoothingIntensity" />
      </label>
      <label class="field"><span>RDP 简化容差（归一化）</span>
        <input type="number" step="0.0005" min="0" max="0.02" data-setting="rdpEpsilon" />
      </label>
      <label class="field"><span>自动闭合最大缺口</span>
        <input type="number" step="0.01" min="0.005" max="0.3" data-setting="autoCloseThreshold" />
      </label>
      <label class="check"><input type="checkbox" data-setting="showRawOverlay" /> <span>叠加显示原始轮廓</span></label>
      <h3>三维视图</h3>
      <label class="field"><span>投影方式</span>
        <select id="projectionSelect">
          <option value="perspective">透视投影</option>
          <option value="orthographic">正交投影</option>
        </select>
      </label>
      <label class="check"><input type="checkbox" id="wireframeToggle" /> <span>线框模式</span></label>
      <label class="check"><input type="checkbox" id="grid3dToggle" checked /> <span>显示地面网格</span></label>
      <label class="check"><input type="checkbox" id="axes3dToggle" checked /> <span>显示坐标轴</span></label>
      <label class="check"><input type="checkbox" id="dimensionsToggle" checked /> <span>显示尺寸信息</span></label>
      <button class="btn btn-block" data-action="resetView">重置视角</button>
      <div class="report-box" id="modelReport">尚未生成模型。</div>
    </div>
  </details>
</section>
`;

export interface PropertiesCallbacks {
  onSettingChange: (key: keyof AppSettings, value: number | string | boolean) => void;
  onAction: (action: PanelAction) => void;
  onStrokeSelect: (index: number) => void;
  onProjectionChange: (mode: 'perspective' | 'orthographic') => void;
  onWireframeChange: (enabled: boolean) => void;
  onGrid3dChange: (enabled: boolean) => void;
  onAxes3dChange: (enabled: boolean) => void;
  onDimensionsChange: (enabled: boolean) => void;
}

export class PropertiesPanel {
  private root: HTMLElement;

  constructor(root: HTMLElement, private readonly callbacks: PropertiesCallbacks) {
    this.root = root;
    this.root.innerHTML = TEMPLATE;
    this.bind();
  }

  private bind(): void {
    this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]').forEach((el) => {
      const key = el.dataset.setting as keyof AppSettings;
      const handler = () => {
        let value: number | string | boolean;
        if (el instanceof HTMLInputElement && el.type === 'checkbox') value = el.checked;
        else if (el instanceof HTMLInputElement && (el.type === 'number' || el.type === 'range')) {
          value = Number(el.value);
          if (!Number.isFinite(value)) return;
        } else value = el.value;
        this.callbacks.onSettingChange(key, value);
      };
      el.addEventListener(el.tagName === 'SELECT' || (el instanceof HTMLInputElement && el.type === 'checkbox') ? 'change' : 'input', handler);
    });

    this.root.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => this.callbacks.onAction(btn.dataset.action as PanelAction));
    });

    const selector = this.root.querySelector<HTMLSelectElement>('#strokeSelector');
    selector?.addEventListener('change', () => this.callbacks.onStrokeSelect(Number(selector.value)));

    const projection = this.root.querySelector<HTMLSelectElement>('#projectionSelect');
    projection?.addEventListener('change', () =>
      this.callbacks.onProjectionChange(projection.value as 'perspective' | 'orthographic')
    );
    const bindCheck = (id: string, cb: (v: boolean) => void) => {
      const el = this.root.querySelector<HTMLInputElement>(id);
      el?.addEventListener('change', () => cb(el.checked));
    };
    bindCheck('#wireframeToggle', this.callbacks.onWireframeChange);
    bindCheck('#grid3dToggle', this.callbacks.onGrid3dChange);
    bindCheck('#axes3dToggle', this.callbacks.onAxes3dChange);
    bindCheck('#dimensionsToggle', this.callbacks.onDimensionsChange);
  }

  setStage(stage: WorkspaceStage): void {
    const activePanel = stage === 'build' ? 'build' : stage === 'design' ? 'design' : 'draw';
    this.root.querySelectorAll<HTMLElement>('[data-panel]').forEach((section) => {
      section.classList.toggle('hidden', section.dataset.panel !== activePanel);
    });
  }

  sync(settings: AppSettings): void {
    this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]').forEach((el) => {
      const key = el.dataset.setting as keyof AppSettings;
      const value = settings[key];
      if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = Boolean(value);
      else el.value = String(value);
    });
    this.root.querySelectorAll('#valSmoothing').forEach((label) => {
      label.textContent = `${settings.smoothingIntensity}%`;
    });
  }

  setCameraRunning(running: boolean): void {
    const btn = this.root.querySelector<HTMLButtonElement>('#btnCameraToggle');
    if (btn) btn.textContent = running ? '关闭摄像头' : '开启摄像头';
    const switchBtn = this.root.querySelector<HTMLButtonElement>('#btnSwitchCamera');
    if (switchBtn) switchBtn.disabled = !running;
  }

  setCaptureState(active: boolean): void {
    const start = this.root.querySelector<HTMLButtonElement>('#btnStartCapture');
    const stop = this.root.querySelector<HTMLButtonElement>('#btnStopCapture');
    if (start) {
      start.disabled = active;
      start.textContent = active ? '识别中…' : '▶ 开始识别';
    }
    if (stop) stop.disabled = !active;
  }

  setPauseLabel(paused: boolean): void {
    const btn = this.root.querySelector<HTMLButtonElement>('#btnPause');
    if (btn) btn.textContent = paused ? '继续绘图' : '暂停绘图';
  }

  updateStrokeSelector(count: number, selectedIndex: number): void {
    const sel = this.root.querySelector<HTMLSelectElement>('#strokeSelector');
    if (!sel) return;
    sel.innerHTML = '';
    if (count === 0) {
      const opt = document.createElement('option');
      opt.textContent = '暂无笔画';
      sel.appendChild(opt);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    for (let i = 0; i < count; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = `笔画 ${i + 1}${i === selectedIndex ? '（当前）' : ''}`;
      sel.appendChild(opt);
    }
    sel.value = String(Math.max(0, Math.min(selectedIndex, count - 1)));
  }

  setConfirmGapVisible(visible: boolean): void {
    this.root.querySelectorAll<HTMLButtonElement>('#btnConfirmGap, #btnConfirmGapDesign').forEach((btn) => {
      btn.classList.toggle('hidden', !visible);
    });
  }

  setGeometryReport(processed: ProcessedContour | null, scaled: ScaledContour | null): void {
    const box = this.root.querySelector<HTMLElement>('#geometryReport');
    if (!box) return;
    if (!processed || processed.points.length < 3) {
      box.className = 'report-box';
      box.textContent = '暂无轮廓。请绘制图形或加载演示图形。';
      return;
    }
    const val = processed.validation;
    const lines: string[] = [];
    lines.push(`顶点数：${val.vertexCount} | 已闭合：${processed.closed ? '是' : '否'}`);
    lines.push(`首尾缺口：${(processed.closureGap * 100).toFixed(1)} mm | 自动闭合阈值：${(processed.maxAutoCloseGap * 100).toFixed(1)} mm`);
    if (scaled) {
      lines.push(`原始尺寸：${scaled.originalWidthMm.toFixed(1)} × ${scaled.originalHeightMm.toFixed(1)} mm`);
      lines.push(`缩放系数：X ${scaled.scaleX.toFixed(3)} / Y ${scaled.scaleY.toFixed(3)}`);
    }
    lines.push(`面积（归一化²）：${val.area.toExponential(3)}`);
    for (const err of val.errors) lines.push(`错误：${err.message}`);
    for (const warn of val.warnings) lines.push(`警告：${warn.message}`);
    box.className = `report-box ${val.valid && processed.closed ? 'report-ok' : 'report-error'}`;
    box.textContent = lines.join('\n');
  }

  setModelReport(validation: GeometryValidation | null, message?: string): void {
    const box = this.root.querySelector<HTMLElement>('#modelReport');
    if (!box) return;
    if (message) {
      box.className = 'report-box report-error';
      box.textContent = message;
      return;
    }
    if (!validation) {
      box.className = 'report-box';
      box.textContent = '尚未生成模型。';
      return;
    }
    const lines = [
      `三角形数：${validation.triangleCount}`,
      `封闭实体（Watertight）：${validation.watertight ? '是' : '否'}`,
      `包围盒：${validation.bounds.width.toFixed(2)} × ${validation.bounds.height.toFixed(2)} × ${validation.bounds.depth.toFixed(2)} mm`,
      `Z 范围：${validation.bounds.minZ.toFixed(3)} → ${validation.bounds.maxZ.toFixed(3)} mm`,
      ...validation.errors.map((e) => `错误：${e}`),
      ...validation.warnings.map((w) => `警告：${w}`)
    ];
    box.className = `report-box ${validation.valid ? 'report-ok' : 'report-error'}`;
    box.textContent = lines.join('\n');
  }

  setExportEnabled(enabled: boolean): void {
    const btn = this.root.querySelector<HTMLButtonElement>('#btnExport');
    if (btn) btn.disabled = !enabled;
  }

  updateDrawingStatus(status: DrawingStatus): void {
    void status;
  }
}
