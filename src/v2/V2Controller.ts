import * as THREE from 'three';
import type { CameraManager } from '../camera/CameraManager';
import type { HandTracker } from '../camera/HandTracker';
import type { SkeletonRenderer } from '../camera/SkeletonRenderer';
import { BimanualGestureManager, type BimanualState } from '../camera/BimanualGestureManager';
import { NO_HAND_STATE } from '../camera/GestureDetector';
import { palmWidth } from '../spatial/PalmOrientation';
import { SpatialController } from '../spatial/SpatialController';
import { SpatialDrawingManager } from '../spatial/SpatialDrawingManager';
import { smoothSpatialStroke } from '../spatial/SpatialSmoothing';
import { ContourManager } from '../geometry/ContourManager';
import { ContourManagerPanel, type ContourPanelAction } from '../ui/ContourManagerPanel';
import { ModelManager } from '../modeling/ModelManager';
import { ModelManagerPanel, type ModelPanelAction } from '../ui/ModelManagerPanel';
import { SketchPlane } from '../modeling/OrientedSketchBuilder';
import { Preview3D } from '../modeling/Preview3D';
import { SpatialSettingsPanel, DEFAULT_SPATIAL_SETTINGS, type SpatialSettings, type SpatialSettingsAction } from '../ui/SpatialSettingsPanel';
import { SpatialWorkspace, type SpatialToolAction } from '../ui/SpatialWorkspace';
import { downloadStl, generateStlFilename, type StlGroupExportResult } from '../export/STLExporterManager';
import type { AppSettings, Point2D } from '../utils/Constants';

export type AppMode = 'sketch' | 'spatial' | 'model';

export interface V2Host {
  getVideo(): HTMLVideoElement;
  getCameraManager(): CameraManager;
  getTracker(): HandTracker | null;
  getSettings(): AppSettings;
  getPreview3D(): Preview3D | null;
  ensurePreview3D(): Preview3D | null;
  getSkeletonOverlay(): SkeletonRenderer | null;
  notify(title: string, type: 'info' | 'success' | 'warning' | 'error', detail?: string, ms?: number): void;
  stopV1Capture(): void;
  setExportEnabled(enabled: boolean): void;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少必需的 V2 页面元素：#${id}`);
  return el as T;
}

function circlePoints(cx: number, cy: number, r: number, n = 36): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return pts;
}

function rectPoints(cx: number, cy: number, w: number, h: number): Point2D[] {
  const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
  return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }, { x: x0, y: y0 }];
}

/**
 * V2.0 orchestration: bimanual tracking, left-hand spatial controller,
 * right-hand spatial drawing, oriented sketch, multi-contour hierarchy and
 * unified model/STL management. Kept separate from V1 main.ts to avoid regressions.
 */
export class V2Controller {
  readonly contourManager = new ContourManager();
  readonly modelManager = new ModelManager();
  readonly spatialController = new SpatialController();
  readonly spatialDrawing = new SpatialDrawingManager();

  private mode: AppMode = 'sketch';
  private bimanual: BimanualGestureManager;
  private spatialSettings: SpatialSettings = { ...DEFAULT_SPATIAL_SETTINGS };
  private spatialPreview: Preview3D | null = null;
  private spatialWorkspace: SpatialWorkspace;
  private spatialSettingsPanel: SpatialSettingsPanel;
  private contourPanel: ContourManagerPanel;
  private modelPanel: ModelManagerPanel;
  private contourPanelVisible = false;
  private captureActive = false;
  private orientedSketchActive = false;
  private orientedPlane = new SketchPlane();
  private orientedContours: Array<{ id: string; points: Point2D[] }> = [];
  private orientedCurrent: Point2D[] = [];
  private spatialTool: 'spatialDrawing' | 'eraser' = 'spatialDrawing';
  private mouseDrawing = false;
  private lastPalmWidth = 0;
  private lastUiUpdate = 0;
  private disposed = false;

  constructor(private readonly host: V2Host) {
    const settings = host.getSettings();
    this.bimanual = new BimanualGestureManager({
      pinch: {
        startThreshold: settings.pinchStartThreshold,
        releaseThreshold: settings.pinchReleaseThreshold,
        aspectRatio: host.getCameraManager().aspectRatio,
        smoothing: settings.pinchSmoothing,
        stabilizeFrames: settings.pinchStabilizeFrames,
        graceMs: settings.handLossGraceMs
      },
      graceMs: settings.handLossGraceMs,
      filter: { minCutoff: settings.minCutoff, beta: settings.beta, dCutoff: settings.dCutoff },
      mirrorDisplay: settings.mirrorCamera
    });

    this.spatialWorkspace = new SpatialWorkspace(
      byId('spatialTools'),
      byId('handStatusPanel'),
      byId('spatialHud'),
      { onAction: (action) => this.onSpatialTool(action) }
    );
    this.spatialSettingsPanel = new SpatialSettingsPanel(byId('spatialSettings'), {
      onSettingChange: (key, value) => this.onSpatialSettingChange(key, value),
      onAction: (action) => this.onSpatialSettingsAction(action)
    });
    this.contourPanel = new ContourManagerPanel(byId('contourPanel'), {
      onAction: (action) => this.onContourAction(action),
      onSelect: (id) => { this.contourManager.select(id); this.renderContourPanel(); },
      onToggleHidden: (id) => {
        const c = this.contourManager.contours.find((x) => x.id === id);
        if (c) this.contourManager.setHidden(id, !c.hidden);
        this.renderContourPanel();
      },
      onDelete: (id) => { this.contourManager.remove(id); this.renderContourPanel(); },
      onSetRole: (id, role) => { this.contourManager.setRole(id, role); this.renderContourPanel(); }
    });
    this.modelPanel = new ModelManagerPanel(byId('modelPanel'), {
      onAction: (action) => this.onModelPanelAction(action),
      onSelect: (id) => { this.modelManager.select(id); this.refreshModelPreview(); this.renderModelPanel(); },
      onToggleVisible: (id) => {
        const doc = this.modelManager.all.find((d) => d.id === id);
        if (doc) this.modelManager.setVisible(id, !doc.visible);
        this.refreshModelPreview(); this.renderModelPanel();
      },
      onDelete: (id) => { this.modelManager.delete(id); this.refreshModelPreview(); this.renderModelPanel(); },
      onRename: (id, name) => { this.modelManager.rename(id, name); this.renderModelPanel(); },
      onParamChange: (id, key, value) => {
        this.modelManager.updateParams(id, { [key]: value });
        this.refreshModelPreview(); this.renderModelPanel();
      }
    });

    this.spatialSettingsPanel.sync(this.spatialSettings);
    this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state);
    this.bimanual.configure(this.buildBimanualConfig());
    this.bindModeNav();
    this.bindSpatialMouse();
  }

  get currentMode(): AppMode { return this.mode; }
  get isCaptureActive(): boolean { return this.captureActive; }
  get isOrientedSketchActive(): boolean { return this.orientedSketchActive; }

  private buildBimanualConfig() {
    const s = this.host.getSettings();
    return {
      pinch: {
        startThreshold: s.pinchStartThreshold,
        releaseThreshold: s.pinchReleaseThreshold,
        aspectRatio: this.host.getCameraManager().aspectRatio,
        smoothing: s.pinchSmoothing,
        stabilizeFrames: s.pinchStabilizeFrames,
        graceMs: s.handLossGraceMs
      },
      graceMs: s.handLossGraceMs,
      filter: { minCutoff: s.minCutoff, beta: s.beta, dCutoff: s.dCutoff },
      mirrorDisplay: s.mirrorCamera
    };
  }

  configure(): void {
    this.bimanual.configure(this.buildBimanualConfig());
    this.spatialController.configure({
      aspectRatio: this.host.getCameraManager().aspectRatio
    });
  }

  resetTracking(): void {
    this.bimanual.reset();
    this.spatialController.reset();
    this.spatialDrawing.finishStroke();
    this.orientedCurrent = [];
    this.captureActive = false;
    this.spatialWorkspace.setCaptureState(false);
  }

  private bindModeNav(): void {
    const nav = document.getElementById('modeNav');
    nav?.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => this.setMode(btn.dataset.mode as AppMode));
    });
  }

  setMode(next: AppMode): void {
    if (next === this.mode && next !== 'model') return;
    if (this.mode === 'spatial' && next !== 'spatial') {
      this.stopCapture();
      this.spatialDrawing.finishStroke();
      this.spatialPreview?.setPreviewLine(null);
      this.spatialPreview?.setCursor(null);
    }
    if (this.orientedSketchActive && next !== 'sketch') {
      this.orientedSketchActive = false;
      byId('orientedControls').classList.add('hidden');
    }
    this.mode = next;
    document.querySelectorAll<HTMLButtonElement>('#modeNav [data-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === next);
    });
    const v1Views = ['view-camera-draw', 'view-design', 'view-build'];
    const spatialView = byId('view-spatial');
    const toolbar = byId('toolbar');
    const properties = byId('properties');
    const contourPanel = byId('contourPanel');
    const modelPanel = byId('modelPanel');

    if (next === 'spatial') {
      spatialView.classList.remove('hidden');
      for (const id of v1Views) byId(id).classList.add('hidden');
      toolbar.classList.add('hidden');
      properties.classList.add('hidden');
      contourPanel.classList.add('hidden');
      modelPanel.classList.add('hidden');
      this.ensureSpatialPreview();
      this.spatialSettingsPanel.sync(this.spatialSettings);
      this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state);
    } else if (next === 'model') {
      spatialView.classList.add('hidden');
      toolbar.classList.remove('hidden');
      properties.classList.remove('hidden');
      contourPanel.classList.add('hidden');
      modelPanel.classList.remove('hidden');
      for (const id of v1Views) byId(id).classList.toggle('hidden', id !== 'view-build');
      this.refreshModelPreview();
      this.renderModelPanel();
    } else {
      spatialView.classList.add('hidden');
      toolbar.classList.remove('hidden');
      properties.classList.remove('hidden');
      contourPanel.classList.toggle('hidden', !this.contourPanelVisible);
      modelPanel.classList.add('hidden');
      for (const id of v1Views) byId(id).classList.toggle('hidden', id !== 'view-camera-draw');
      this.renderContourPanel();
    }
    this.updateTopHandChips(null);
  }

  private ensureSpatialPreview(): Preview3D {
    if (this.spatialPreview) return this.spatialPreview;
    const container = byId('spatialViewport');
    this.spatialPreview = new Preview3D(container);
    this.spatialPreview.setWorkspaceBounds(new THREE.Vector3(
      this.spatialSettings.workspaceWidthMm,
      this.spatialSettings.workspaceHeightMm,
      this.spatialSettings.workspaceDepthMm
    ));
    this.spatialPreview.setCoordinateFrame(this.spatialController.frame.quaternion);
    this.spatialPreview.autoFrame();
    return this.spatialPreview;
  }

  /** Called from V1 main.ts for actions added to the existing panels. */
  handlePanelAction(action: string): boolean {
    switch (action) {
      case 'toggleContours':
        this.toggleContourPanel();
        return true;
      case 'addContoursToModel':
        this.addContoursFromStrokes();
        return true;
      case 'toggleOrientedSketch':
        this.toggleOrientedSketch();
        return true;
      case 'finishOrientedContour':
        this.finishOrientedContour();
        return true;
      case 'buildOrientedModel':
        this.buildOrientedModel();
        return true;
      default:
        return false;
    }
  }

  toggleContourPanel(): void {
    this.contourPanelVisible = !this.contourPanelVisible;
    byId('contourPanel').classList.toggle('hidden', !this.contourPanelVisible || this.mode !== 'sketch');
    this.renderContourPanel();
  }

  private renderContourPanel(): void {
    this.contourPanel.render(this.contourManager.contourSet, this.contourManager.selection);
    this.host.setExportEnabled(this.modelManager.getExportMeshes().length > 0);
  }

  private renderModelPanel(): void {
    this.modelPanel.render(this.modelManager);
    this.host.setExportEnabled(this.modelManager.getExportMeshes().length > 0);
  }

  private onContourAction(action: ContourPanelAction): void {
    switch (action) {
      case 'autoClassify':
        this.contourManager.autoClassify();
        this.renderContourPanel();
        break;
      case 'importCanvas':
        this.addContoursFromStrokes();
        break;
      case 'addToModel':
        this.addContoursToModel();
        break;
      case 'demoRing':
        this.contourManager.load([
          { id: 'O', points: circlePoints(0.5, 0.5, 0.4) },
          { id: 'H', points: circlePoints(0.5, 0.5, 0.16) }
        ]);
        this.renderContourPanel();
        this.notify('已载入圆环演示', 'success', '包含真实贯穿孔洞；点「生成多孔洞实体」可拉伸为 3D 实体。');
        break;
      case 'demoThreeHoles':
        this.contourManager.load([
          { id: 'O', points: rectPoints(0.5, 0.5, 0.9, 0.9) },
          { id: 'H1', points: circlePoints(0.28, 0.28, 0.08) },
          { id: 'H2', points: circlePoints(0.72, 0.28, 0.08) },
          { id: 'H3', points: circlePoints(0.5, 0.72, 0.08) }
        ]);
        this.renderContourPanel();
        this.notify('已载入三孔板演示', 'success', '一个外轮廓 + 三个贯穿孔洞。');
        break;
      case 'demoTwoSolids':
        this.contourManager.load([
          { id: 'A', points: circlePoints(0.27, 0.5, 0.16) },
          { id: 'B', points: rectPoints(0.73, 0.5, 0.28, 0.28) }
        ]);
        this.renderContourPanel();
        this.notify('已载入双独立实体演示', 'success', '两个互不相连的闭合轮廓将生成两个实体。');
        break;
      case 'demoNested':
        this.contourManager.load([
          { id: 'O', points: circlePoints(0.5, 0.5, 0.45, 48) },
          { id: 'H', points: circlePoints(0.5, 0.5, 0.28, 48) },
          { id: 'I', points: circlePoints(0.5, 0.5, 0.12, 36) }
        ]);
        this.renderContourPanel();
        this.notify('已载入嵌套岛演示', 'success', '外轮廓 → 孔洞 → 孔内独立实体岛。');
        break;
    }
  }

  /** Converts all closed 2D strokes from the V1 drawing canvas into a multi-contour set. */
  addContoursFromStrokes(): void {
    const canvas = document.getElementById('drawingCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    void canvas;
    const strokes = this.getV1ClosedStrokes();
    if (strokes.length === 0) {
      this.notify('没有可用的闭合平面轮廓', 'warning', '请先在画布上画多个闭合图形，或加载轮廓演示。');
      return;
    }
    this.contourManager.load(strokes.map((points, i) => ({ id: `C${i + 1}`, points })));
    this.contourPanelVisible = true;
    byId('contourPanel').classList.remove('hidden');
    this.renderContourPanel();
    this.notify(`已识别 ${strokes.length} 个轮廓`, 'success', '可在轮廓管理器中调整角色，再点「生成多孔洞实体」。');
  }

  private v1StrokesProvider: (() => Point2D[][]) | null = null;
  setV1StrokesProvider(fn: () => Point2D[][]): void {
    this.v1StrokesProvider = fn;
  }

  private getV1ClosedStrokes(): Point2D[][] {
    return this.v1StrokesProvider ? this.v1StrokesProvider() : [];
  }

  private addContoursToModel(): void {
    const set = this.contourManager.contourSet;
    if (!set.valid) {
      this.notify('轮廓存在几何错误，已阻止建模', 'error', set.errors.join(' '), 6000);
      return;
    }
    try {
      const scaled = this.contourManager.scaleToMm(
        this.host.getSettings().targetWidthMm,
        this.host.getSettings().targetHeightMm
      );
      const doc = this.modelManager.addPlanarContours(
        scaled.contours.map((c) => ({ id: c.id, points: c.points, closed: true })),
        {
          name: `多轮廓实体 ${this.modelManager.count + 1}`,
          thicknessMm: this.host.getSettings().thicknessMm
        }
      );
      if (!doc.valid) {
        this.modelManager.delete(doc.id);
        this.notify('多轮廓拉伸失败', 'error', doc.error ?? '几何无效', 6000);
        return;
      }
      this.renderModelPanel();
      this.refreshModelPreview();
      this.setMode('model');
      this.notify('已生成多轮廓实体', 'success', `${doc.validation!.triangleCount} 个三角形，封闭 Watertight；可在三维模型中检查并导出 STL。`);
    } catch (err) {
      this.notify('多轮廓拉伸失败', 'error', (err as Error).message, 6000);
    }
  }

  private onSpatialTool(action: SpatialToolAction): void {
    switch (action) {
      case 'startCapture':
        void this.startCapture();
        break;
      case 'stopCapture':
        this.stopCapture();
        break;
      case 'spatialDrawing':
        this.spatialTool = 'spatialDrawing';
        this.spatialWorkspace.setToolActive('spatialDrawing');
        break;
      case 'eraser':
        this.spatialTool = 'eraser';
        this.spatialWorkspace.setToolActive('eraser');
        break;
      case 'undo':
        if (this.spatialDrawing.strokes.undo()) this.syncSpatialMeshes();
        break;
      case 'redo':
        if (this.spatialDrawing.strokes.redo()) this.syncSpatialMeshes();
        break;
      case 'clearSelected': {
        const sel = this.spatialDrawing.strokes.selected;
        if (sel && this.spatialDrawing.strokes.delete(sel.id)) this.syncSpatialMeshes();
        else if (this.modelManager.selected) {
          this.modelManager.delete(this.modelManager.selected.id);
          this.syncSpatialMeshes();
        }
        break;
      }
      case 'clearAll':
        this.spatialDrawing.strokes.clear();
        this.syncSpatialMeshes();
        break;
      case 'closeCurve': {
        const stroke = this.spatialDrawing.strokes.selected;
        if (stroke && this.spatialDrawing.strokes.closeSelected()) {
          this.notify('已闭合当前空间曲线', 'success', '重新生成实体后将首尾相连。');
        } else {
          this.notify('无法闭合曲线', 'warning', '请先完成至少一条空间笔迹。');
        }
        break;
      }
    }
  }

  private onSpatialSettingChange<K extends keyof SpatialSettings>(key: K, value: SpatialSettings[K]): void {
    this.spatialSettings[key] = value;
    if (key === 'smoothingLevel') {
      const label = document.getElementById('spSmoothLabel');
      if (label) label.textContent = `${this.spatialSettings.smoothingLevel}%`;
    }
    this.spatialDrawing.configure(
      {
        widthMm: this.spatialSettings.workspaceWidthMm,
        heightMm: this.spatialSettings.workspaceHeightMm,
        depthMm: this.spatialSettings.workspaceDepthMm,
        nearBoundaryMm: this.spatialSettings.nearBoundaryMm,
        farBoundaryMm: this.spatialSettings.farBoundaryMm,
        depthSensitivity: this.spatialSettings.depthSensitivity,
        mirrorDisplay: this.host.getSettings().mirrorCamera
      },
      { maxJumpMmPerFrame: 25 }
    );
    this.spatialPreview?.setWorkspaceBounds(new THREE.Vector3(
      this.spatialSettings.workspaceWidthMm,
      this.spatialSettings.workspaceHeightMm,
      this.spatialSettings.workspaceDepthMm
    ));
  }

  private onSpatialSettingsAction(action: SpatialSettingsAction): void {
    switch (action) {
      case 'calibrateReference':
        if (this.lastPalmWidth <= 0) {
          this.notify('未检测到手掌', 'warning', '先将手掌放在参考距离并让摄像头看到双手，再点「记录参考」。');
          return;
        }
        this.spatialDrawing.depthEstimator.calibrateReference(this.lastPalmWidth, 120);
        this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state, this.lastPalmWidth);
        this.notify('STEP 2 完成：已记录参考距离', 'success', '现在把手向摄像头靠近，再点「记录近距」。');
        break;
      case 'calibrateNear': {
        const est = this.spatialDrawing.depthEstimator;
        if (!est.state.referenceWidth || this.lastPalmWidth <= est.state.referenceWidth) {
          this.notify('近距手掌宽度必须大于参考值', 'warning', '请先记录参考距离，再将手靠近摄像头并使手掌显得更大。');
          return;
        }
        est.calibrateNear(this.lastPalmWidth, 60);
        this.spatialSettingsPanel.setCalibration(est.state, this.lastPalmWidth);
        this.notify('深度标定完成', 'success', '已建立相对深度映射；Z 为估算值，非传感器绝对测量。');
        break;
      }
      case 'resetCalibration':
        this.spatialDrawing.depthEstimator.resetCalibration();
        this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state, this.lastPalmWidth);
        break;
      case 'recenter':
        this.spatialController.recenter();
        this.spatialPreview?.setCoordinateFrame(this.spatialController.frame.quaternion);
        this.notify('坐标系已归中', 'info', '恢复初始 XYZ 方向，已有笔迹保持不变。');
        break;
    }
  }

  private onModelPanelAction(action: ModelPanelAction): void {
    switch (action) {
      case 'undoModel':
        if (this.modelManager.undo()) { this.refreshModelPreview(); this.renderModelPanel(); }
        break;
      case 'redoModel':
        if (this.modelManager.redo()) { this.refreshModelPreview(); this.renderModelPanel(); }
        break;
      case 'clearModels':
        this.modelManager.clear();
        this.refreshModelPreview();
        this.renderModelPanel();
        break;
      case 'printCheck': {
        const meshes = this.modelManager.getExportMeshes();
        if (meshes.length === 0) {
          this.modelPanel.setReport('没有可检查的有效模型。', false);
          return;
        }
        try {
          const result = this.modelManager.exportStl();
          const t = result.topology;
          this.modelPanel.setReport(
            `打印检查 PASS · ${result.meshCount} 个模型 · ${t.triangleCount} 三角形\n` +
            `包围盒 ${t.bounds.width.toFixed(2)} × ${t.bounds.height.toFixed(2)} × ${t.bounds.depth.toFixed(2)} mm\n` +
            `封闭 Watertight：${t.watertight ? '是' : '否'} · 边界边 ${t.boundaryEdges} · 非流形边 ${t.nonManifoldEdges} · 退化法线 ${t.degenerateNormals}`,
            t.valid
          );
          this.notify('打印检查通过', 'success', '所有待导出模型均为封闭流形实体。');
        } catch (err) {
          this.modelPanel.setReport(`打印检查失败：${(err as Error).message}`, false);
          this.notify('打印检查失败', 'error', (err as Error).message, 6000);
        }
        break;
      }
      case 'exportStl':
        this.exportStl();
        break;
    }
  }

  async startCapture(): Promise<void> {
    const cm = this.host.getCameraManager();
    if (!cm.isRunning) {
      try {
        await cm.start(this.host.getSettings().cameraResolution);
      } catch (err) {
        this.notify('摄像头启动失败', 'error', (err as Error).message, 0);
        return;
      }
    }
    this.host.stopV1Capture();
    this.captureActive = true;
    this.spatialWorkspace.setCaptureState(true);
    this.spatialController.configure({ aspectRatio: cm.aspectRatio });
    this.notify('双手识别已开始', 'success', '左手捏合旋转坐标系，松开锁定；右手捏合绘制空间曲线。');
  }

  stopCapture(): void {
    if (!this.captureActive) return;
    this.captureActive = false;
    this.bimanual.reset();
    this.spatialDrawing.finishStroke();
    this.spatialWorkspace.setCaptureState(false);
    this.spatialPreview?.setPreviewLine(null);
    this.notify('双手识别已结束', 'info', '已保留坐标系方位与已生成模型。');
  }

  /** Toggle oriented sketch mode inside the Sketch workspace. */
  toggleOrientedSketch(): void {
    this.orientedSketchActive = !this.orientedSketchActive;
    if (this.orientedSketchActive) {
      this.orientedPlane = new SketchPlane(new THREE.Vector3(), this.spatialController.frame.quaternion.clone(), false);
      this.orientedContours = [];
      this.orientedCurrent = [];
      byId('orientedControls').classList.remove('hidden');
      void this.startCapture();
      this.notify('定向草图已开启', 'success', '左手捏合旋转草图平面；右手在该平面上画外轮廓与孔洞。点「生成定向实体」完成建模。');
    } else {
      byId('orientedControls').classList.add('hidden');
      this.notify('定向草图已关闭', 'info');
    }
  }

  finishOrientedContour(): void {
    if (this.orientedCurrent.length >= 3) {
      this.orientedContours.push({
        id: `P${this.orientedContours.length + 1}`,
        points: this.orientedCurrent.slice()
      });
      this.orientedCurrent = [];
      this.notify(`已记录第 ${this.orientedContours.length} 个平面轮廓`, 'success', '继续画内部孔洞或另一个独立轮廓。');
    }
  }

  buildOrientedModel(): void {
    this.finishOrientedContour();
    if (this.orientedContours.length === 0) {
      this.notify('定向草图暂无轮廓', 'warning', '请先开启定向草图并用右手绘制轮廓。');
      return;
    }
    try {
      const doc = this.modelManager.addOrientedSketch(
        this.orientedPlane,
        this.orientedContours.map((c) => ({ id: c.id, points: c.points, closed: true })),
        { thicknessMm: this.host.getSettings().thicknessMm, name: '定向草图实体' }
      );
      if (!doc.valid) {
        this.modelManager.delete(doc.id);
        this.notify('定向草图建模失败', 'error', doc.error ?? '几何无效', 6000);
        return;
      }
      this.orientedContours = [];
      this.renderModelPanel();
      this.setMode('model');
      this.notify('定向草图已拉伸成立体', 'success', `沿草图平面法线拉伸，${doc.validation!.triangleCount} 个三角形。`);
    } catch (err) {
      this.notify('定向草图建模失败', 'error', (err as Error).message, 6000);
    }
  }

  /** Unified STL export; returns true when V2 model manager handled it. */
  exportStl(): boolean {
    const meshes = this.modelManager.getExportMeshes();
    if (meshes.length === 0) return false;
    try {
      const result: StlGroupExportResult = this.modelManager.exportStl();
      downloadStl(result.bytes, generateStlFilename());
      const t = result.topology;
      this.notify(
        '已导出统一 STL',
        'success',
        `${result.meshCount} 个模型 · ${t.triangleCount} 个三角形 · ` +
        `${t.bounds.width.toFixed(2)} × ${t.bounds.height.toFixed(2)} × ${t.bounds.depth.toFixed(2)} mm · 封闭 Watertight`,
        8000
      );
      return true;
    } catch (err) {
      this.notify('STL 导出失败', 'error', (err as Error).message, 0);
      return true;
    }
  }

  /** Per-frame update; called from the main render loop. */
  tick(now: number): void {
    if (this.disposed) return;
    if (this.mode !== 'spatial' && !this.orientedSketchActive) return;
    const tracker = this.host.getTracker();
    const cm = this.host.getCameraManager();
    if (!tracker || !cm.isRunning) return;

    try {
      const settings = this.host.getSettings();
      const frame = tracker.detectBimanual(this.host.getVideo(), now, settings.handLossGraceMs);
      const state = this.bimanual.update(frame);
      if (frame.error) {
        this.notify('手部识别帧异常', 'warning', '已保持当前模型与坐标系；可切换 CPU 后端或降低分辨率。', 4000);
      }
      this.host.getSkeletonOverlay()?.renderHands(frame.hands, settings.mirrorCamera, settings.showSkeleton);

      const active = this.captureActive;
      const left = active ? state.left : { ...state.left, pinch: { ...NO_HAND_STATE, handDetected: state.left.detected } };
      const right = active ? state.right : { ...state.right, pinch: { ...NO_HAND_STATE, handDetected: state.right.detected } };

      const controllerStatus = this.spatialController.update(left, now);
      const currentPalm = right.landmarks ?? right.worldLandmarks;
      if (currentPalm) {
        this.lastPalmWidth = palmWidth(currentPalm, cm.aspectRatio);
      }

      if (this.mode === 'spatial') {
        this.spatialDrawing.configure(
          {
            widthMm: this.spatialSettings.workspaceWidthMm,
            heightMm: this.spatialSettings.workspaceHeightMm,
            depthMm: this.spatialSettings.workspaceDepthMm,
            nearBoundaryMm: this.spatialSettings.nearBoundaryMm,
            farBoundaryMm: this.spatialSettings.farBoundaryMm,
            depthSensitivity: this.spatialSettings.depthSensitivity,
            mirrorDisplay: settings.mirrorCamera
          },
          { maxJumpMmPerFrame: 25 }
        );
        const drawStatus = this.spatialDrawing.update(right, this.spatialController.frame, now);
        this.spatialPreview?.setCoordinateFrame(this.spatialController.frame.quaternion);
        this.spatialPreview?.setCursor(drawStatus.tipWorld);
        this.spatialPreview?.setPreviewLine(this.spatialDrawing.strokes.current?.points ?? null);
        if (drawStatus.strokeFinished) {
          this.finalizeSpatialStroke(drawStatus.strokeFinished);
        }
        if (now - this.lastUiUpdate > 150) {
          this.lastUiUpdate = now;
          this.spatialWorkspace.handStatus.update(
            left, right, controllerStatus, drawStatus.depthMm, drawStatus.outOfBounds
          );
          this.spatialWorkspace.setHud(
            drawStatus.tipWorld
              ? `右手食指尖：(${drawStatus.tipWorld.x.toFixed(1)}, ${drawStatus.tipWorld.y.toFixed(1)}, ${drawStatus.tipWorld.z.toFixed(1)}) mm · 深度 ≈ ${drawStatus.depthMm?.toFixed(1)} mm（估算）`
              : '右手食指尖：—',
            drawStatus.outOfBounds
          );
          this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state, this.lastPalmWidth);
        }
      } else if (this.orientedSketchActive) {
        this.updateOrientedSketch(right, now, settings.mirrorCamera);
      }

      if (now - this.lastUiUpdate > 150) this.updateTopHandChips(state);
    } catch (err) {
      this.notify('V2 帧处理异常', 'error', (err as Error).message, 4000);
    }
  }

  private updateOrientedSketch(
    right: BimanualState['right'],
    now: number,
    mirror: boolean
  ): void {
    if (!right.detected || !right.pinch.pinching || !right.landmarks) {
      return;
    }
    // Keep all contours in the oriented sketch group strictly coplanar.
    this.orientedPlane.setQuaternion(this.spatialController.frame.quaternion);
    const tip = right.landmarks[8];
    const displayX = mirror ? 1 - tip.x : tip.x;
    const world = new THREE.Vector3(
      (displayX - 0.5) * 180,
      (0.5 - tip.y) * 120,
      0
    );
    const local2d = this.orientedPlane.projectToLocal2D(world);
    const prev = this.orientedCurrent[this.orientedCurrent.length - 1];
    if (!prev || Math.hypot(local2d.x - prev.x, local2d.y - prev.y) > 1.2) {
      this.orientedCurrent.push(local2d);
    }
    void now;
  }

  private finalizeSpatialStroke(stroke: { points: THREE.Vector3[]; closed: boolean; radius: number }): void {
    try {
      const smoothed = smoothSpatialStroke(stroke.points, {
        level: this.spatialSettings.smoothingLevel,
        closed: stroke.closed
      }).smoothed;
      const doc = this.modelManager.addSpatialTube(smoothed, {
        diameterMm: this.spatialSettings.tubeDiameterMm,
        radialSegments: this.spatialSettings.radialSegments,
        smoothingLevel: 0,
        closed: stroke.closed
      });
      if (!doc.valid) {
        this.modelManager.delete(doc.id);
        this.notify('空间笔迹实体化失败', 'error', doc.error ?? '几何无效', 5000);
        return;
      }
      this.syncSpatialMeshes();
      this.notify('已生成空间曲线实体', 'success', `${doc.validation!.triangleCount} 个三角形 · Watertight 封闭端盖。`);
    } catch (err) {
      this.notify('空间笔迹实体化失败', 'error', (err as Error).message, 5000);
    }
  }

  private syncSpatialMeshes(): void {
    this.spatialPreview?.setMeshes(this.modelManager.getExportMeshes());
  }

  private refreshModelPreview(): void {
    const preview = this.host.getPreview3D();
    if (!preview) return;
    const meshes = this.modelManager.getExportMeshes();
    if (meshes.length > 0) {
      preview.setMeshes(meshes);
    } else {
      preview.clearMesh();
    }
  }

  private bindSpatialMouse(): void {
    const container = byId('spatialViewport');
    const toWorld = (event: PointerEvent): THREE.Vector3 | null => {
      const preview = this.spatialPreview;
      if (!preview) return null;
      const rect = preview.renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -((event.clientY - rect.top) / rect.height) * 2 + 1
      );
      const ray = new THREE.Raycaster();
      ray.setFromCamera(ndc, preview.activeCamera);
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
      const hit = new THREE.Vector3();
      if (!ray.ray.intersectPlane(plane, hit)) return null;
      const halfW = this.spatialSettings.workspaceWidthMm / 2;
      const halfH = this.spatialSettings.workspaceHeightMm / 2;
      const halfD = this.spatialSettings.workspaceDepthMm / 2;
      hit.x = Math.max(-halfW, Math.min(halfW, hit.x));
      hit.y = Math.max(-halfH, Math.min(halfH, hit.y));
      hit.z = Math.max(-halfD, Math.min(halfD, hit.z));
      return hit;
    };
    container.addEventListener('pointerdown', (e) => {
      if (this.spatialTool === 'eraser') {
        const sel = this.modelManager.selected;
        if (sel) {
          this.modelManager.delete(sel.id);
          this.syncSpatialMeshes();
          this.renderModelPanel();
        }
        return;
      }
      const p = toWorld(e);
      if (!p) return;
      this.mouseDrawing = true;
      this.spatialDrawing.strokes.appendPoint(p, e.timeStamp);
      this.spatialPreview?.setPreviewLine(this.spatialDrawing.strokes.current?.points ?? null);
      try { (e.target as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    container.addEventListener('pointermove', (e) => {
      if (!this.mouseDrawing) return;
      const p = toWorld(e);
      if (!p) return;
      const prev = this.spatialDrawing.strokes.current?.points;
      if (prev && prev.length > 0 && prev[prev.length - 1].distanceTo(p) < 1.2) return;
      this.spatialDrawing.strokes.appendPoint(p, e.timeStamp);
      this.spatialPreview?.setPreviewLine(this.spatialDrawing.strokes.current?.points ?? null);
    });
    const end = () => {
      if (!this.mouseDrawing) return;
      this.mouseDrawing = false;
      const finished = this.spatialDrawing.finishStroke();
      this.spatialPreview?.setPreviewLine(null);
      if (finished) this.finalizeSpatialStroke(finished);
    };
    container.addEventListener('pointerup', end);
    container.addEventListener('pointercancel', end);
  }

  private updateTopHandChips(state: BimanualState | null): void {
    const left = byId('chipLeftHand');
    const right = byId('chipRightHand');
    left.textContent = `左手：${state?.left.detected ? '已检测' : state?.left.tracking === 'held' ? '短暂保持' : '—'}`;
    left.classList.toggle('on', Boolean(state?.left.detected || state?.left.tracking === 'held'));
    right.textContent = `右手：${state?.right.detected ? (state.right.pinch.pinching ? '绘图中' : '已检测') : state?.right.tracking === 'held' ? '短暂保持' : '—'}`;
    right.classList.toggle('on', Boolean(state?.right.detected || state?.right.tracking === 'held'));
  }

  private notify(title: string, type: 'info' | 'success' | 'warning' | 'error', detail?: string, ms = 4000): void {
    this.host.notify(title, type, detail, ms);
  }

  dispose(): void {
    this.disposed = true;
    this.spatialPreview?.dispose();
    this.modelManager.dispose();
  }
}
