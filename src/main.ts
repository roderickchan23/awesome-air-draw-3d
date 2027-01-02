import { CameraManager } from './camera/CameraManager';
import { CoordinateMapper } from './camera/CoordinateMapper';
import { GestureDetector, NO_HAND_STATE } from './camera/GestureDetector';
import { HandTracker } from './camera/HandTracker';
import { SkeletonRenderer } from './camera/SkeletonRenderer';
import { CanvasRenderer } from './drawing/CanvasRenderer';
import { DrawingManager } from './drawing/DrawingManager';
import { downloadStl, exportBinaryStl, generateStlFilename } from './export/STLExporterManager';
import { processContour, type ProcessedContour } from './geometry/ContourProcessor';
import { repairOverlappingContours } from './geometry/ContourRepair';
import { validatePolygon } from './geometry/PolygonValidator';
import { scaleContourToMm, type ScaledContour } from './geometry/GeometryScaler';
import { buildExtrusion, type ExtrusionResult } from './modeling/ExtrusionBuilder';
import { validateBufferGeometry, type GeometryValidation } from './modeling/ModelValidator';
import { Preview3D } from './modeling/Preview3D';
import { GeometryView } from './ui/GeometryView';
import { Notifications } from './ui/Notifications';
import { PropertiesPanel, type PanelAction } from './ui/PropertiesPanel';
import { StatusBar } from './ui/StatusBar';
import { Toolbar, type ToolId } from './ui/Toolbar';
import { Workspace } from './ui/Workspace';
import { DEFAULT_SETTINGS, type AppSettings, type WorkspaceStage } from './utils/Constants';
import { distance } from './utils/MathUtils';
import { V2Controller } from './v2/V2Controller';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少必需的页面元素：#${id}`);
  return el as T;
}

import { APP_VERSION } from './version';

class AirDrawApp {
  private settings: AppSettings = { ...DEFAULT_SETTINGS };
  private readonly video = byId<HTMLVideoElement>('cameraVideo');
  private readonly cameraPane = byId<HTMLElement>('cameraPane');
  private readonly cameraOverlay = byId<HTMLCanvasElement>('cameraOverlay');
  private readonly drawingCanvas = byId<HTMLCanvasElement>('drawingCanvas');
  private readonly geometryCanvas = byId<HTMLCanvasElement>('geometryCanvas');
  private readonly previewContainer = byId<HTMLElement>('preview3d');

  private readonly cameraManager = new CameraManager(this.video);
  private readonly coordinateMapper = new CoordinateMapper(this.settings.mirrorCamera);
  private readonly gestureDetector = new GestureDetector({
    startThreshold: this.settings.pinchStartThreshold,
    releaseThreshold: this.settings.pinchReleaseThreshold
  });
  private readonly skeletonRenderer = new SkeletonRenderer(this.cameraOverlay);
  private readonly drawingRenderer = new CanvasRenderer(this.drawingCanvas);
  private readonly drawingManager: DrawingManager;
  private readonly geometryView = new GeometryView(this.geometryCanvas);
  private preview3D: Preview3D | null = null;
  private readonly notifications = new Notifications(byId('toasts'));
  private readonly statusBar = new StatusBar(byId('statusBar'));
  private readonly toolbar: Toolbar;
  private readonly properties: PropertiesPanel;
  private readonly workspace: Workspace;
  private readonly v2: V2Controller;

  private tracker: HandTracker | null = null;
  private scaled: ScaledContour | null = null;
  private extrusion: ExtrusionResult | null = null;
  private modelValidation: GeometryValidation | null = null;
  private modelError: string | null = null;
  private confirmLongGap = false;
  private repairNotified = false;
  private confirmGapVisible = false;
  private captureActive = false;
  private lastProcessed: ProcessedContour | null = null;
  private centerObject = true;
  private lastOriginalAspect = 1;
  private recomputeTimer = 0;
  private lastUiUpdate = 0;
  private lastExportStatus = '就绪';
  private detectErrorStreak = 0;
  private lastDetectErrorToast = 0;

  constructor() {
    // V2.8：品牌版本号来自单一权威来源 src/version.ts（index.html 静态文本为无脚本回退）。
    const brandSub = document.querySelector('.brand-sub');
    if (brandSub) brandSub.textContent = `v${APP_VERSION}`;
    this.drawingManager = new DrawingManager(
      this.drawingRenderer,
      this.coordinateMapper,
      () => this.onDrawingChanged()
    );

    this.toolbar = new Toolbar(byId('toolbar'), (tool) => this.onToolbarAction(tool));
    this.properties = new PropertiesPanel(byId('properties'), {
      onSettingChange: (key, value) => this.onSettingChange(key, value),
      onAction: (action) => this.onPanelAction(action),
      onStrokeSelect: (index) => {
        this.drawingManager.strokes.selectStroke(index);
        this.confirmLongGap = false;
        this.recomputeGeometry();
      },
      onProjectionChange: (mode) => this.preview3D?.setProjection(mode),
      onWireframeChange: (enabled) => this.preview3D?.setWireframe(enabled),
      onGrid3dChange: (enabled) => this.preview3D?.setShowGrid(enabled),
      onAxes3dChange: (enabled) => this.preview3D?.setShowAxes(enabled),
      onDimensionsChange: (enabled) => byId('previewHud').classList.toggle('hidden', !enabled)
    });

    this.workspace = new Workspace(
      byId('stepNav'),
      {
        capture: byId('view-camera-draw'),
        draw: byId('view-camera-draw'),
        design: byId('view-design'),
        build: byId('view-build')
      },
      byId('cameraStage'),
      this.cameraPane,
      byId('drawingPane'),
      (stage) => this.onStageChange(stage)
    );

    this.properties.sync(this.settings);
    this.properties.setStage('draw');
    this.properties.setCaptureState(false);
    this.workspace.setSplitView(this.settings.splitView);
    this.drawingManager.setOverlayMode(!this.settings.splitView);
    this.workspace.setStageAspect(4 / 3);
    this.drawingManager.render();
    this.recomputeGeometry();

    this.v2 = new V2Controller({
      getVideo: () => this.video,
      getCameraManager: () => this.cameraManager,
      getTracker: () => this.tracker,
      ensureTracker: () => this.ensureTracker(),
      getSettings: () => this.settings,
      getPreview3D: () => this.preview3D,
      ensurePreview3D: () => {
        this.ensurePreview3D();
        return this.preview3D;
      },
      getSkeletonOverlay: () => this.skeletonRenderer,
      notify: (title, type, detail, ms) => this.notifications.show(title, type, detail, ms),
      stopV1Capture: () => { if (this.captureActive) void this.setCaptureActive(false, false); },
      setExportEnabled: (enabled) => this.setExportButtonsEnabled(enabled)
    });
    this.v2.setV1StrokesProvider(() => this.getClosedStrokesForV2());

    // Bind action buttons outside the properties panel (view headers, advanced design view).
    document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
      if (btn.closest('#properties')) return;
      btn.addEventListener('click', () => this.onPanelAction(btn.dataset.action as PanelAction));
    });

    byId('topExport').addEventListener('click', () => this.exportStl());
    this.updateLiveUi(performance.now(), true);
    window.addEventListener('resize', () => {
      this.drawingRenderer.resize();
      this.skeletonRenderer.resize();
      this.geometryView.resize();
      this.drawingManager.render();
      this.recomputeGeometry();
      this.v2.refreshPreview();
    });
    window.addEventListener('beforeunload', () => this.dispose());

    this.startRenderLoop();
  }

  /** Feeds all closed V1 canvas strokes into the V2 multi-contour system. */
  private getClosedStrokesForV2(): import('./utils/Constants').Point2D[][] {
    const out: import('./utils/Constants').Point2D[][] = [];
    const candidates: Array<readonly import('./utils/Constants').Point2D[]> = [...this.drawingManager.strokes.committedStrokes];
    if (this.drawingManager.strokes.currentStroke) candidates.push(this.drawingManager.strokes.currentStroke);
    for (const stroke of candidates) {
      if (stroke.length < 3) continue;
      const alreadyClosed = distance(stroke[0], stroke[stroke.length - 1]) < 1e-6;
      const processed = processContour(stroke, {
        minPointDistance: this.settings.minPointDistance,
        maxPointJump: this.settings.maxPointJump,
        rdpEpsilon: this.settings.rdpEpsilon,
        smoothingIntensity: this.settings.smoothingIntensity,
        smoothingMode: this.settings.smoothingMode,
        closure: alreadyClosed ? 'manual' : 'auto',
        autoCloseThreshold: Math.max(0.12, this.settings.autoCloseThreshold),
        confirmLongGap: true
      });
      if (processed.closed && processed.validation.valid) out.push(processed.points);
    }
    return out;
  }

  private onStageChange(stage: WorkspaceStage): void {
    // V2（空间画布 / 三维模型）接管视图时，V1 舞台切换不得改动视图显隐或重算旧几何
    if (this.v2 && this.v2.currentMode !== 'sketch') return;
    const viewTitle = byId('cameraViewTitle');
    const kicker = byId('cameraViewKicker');
    if (stage === 'capture' || stage === 'draw') {
      kicker.textContent = '步骤 1 / 2 — 平面绘制';
      viewTitle.textContent = '画一个平面图形';
      this.toolbar.setActive('draw');
    } else if (stage === 'design') {
      this.toolbar.setActive('draw');
    } else {
      this.toolbar.setActive('extrude');
    }
    this.properties.setStage(stage);
    this.recomputeGeometry();
    if (stage === 'build') this.ensurePreview3D();
  }

  private ensurePreview3D(): Preview3D | null {
    if (this.preview3D) return this.preview3D;
    try {
      this.preview3D = new Preview3D(this.previewContainer);
      if (this.extrusion) {
        this.preview3D.setMesh(this.extrusion.geometry);
        this.preview3D.autoFrame();
      }
    } catch (err) {
      this.notifications.show('3D 预览不可用', 'error', (err as Error).message, 0);
    }
    return this.preview3D;
  }

  private onToolbarAction(tool: ToolId): void {
    // V1 工具栏在空间画布 / 三维模型下不可见；即便被程序化触发也不得切回 V1 视图
    if (this.v2 && this.v2.currentMode !== 'sketch') return;
    // Only mode buttons (draw / extrude) retain an active state; commands do not.
    if (this.toolbar.isMode(tool)) this.toolbar.setActive(tool);
    switch (tool) {
      case 'draw':
        this.workspace.setStage('draw');
        this.onStageChange('draw');
        break;
      case 'extrude':
        this.extrudeNow();
        break;
      case 'undo':
        this.onPanelAction('undo');
        break;
      case 'redo':
        this.onPanelAction('redo');
        break;
      case 'clear':
        this.onPanelAction('clear');
        break;
    }
  }

  /** Explicit start/stop of hand-driven drawing so the user can prepare their hand first. */
  private async setCaptureActive(active: boolean, announce = true): Promise<void> {
    if (active === this.captureActive) return;
    if (active && !this.cameraManager.isRunning) {
      await this.startCamera();
      if (!this.cameraManager.isRunning) return;
    }
    this.captureActive = active;
    if (active) {
      this.drawingManager.setPaused(false);
      this.properties.setPauseLabel(false);
      this.gestureDetector.reset();
      this.drawingManager.resetFilters();
    } else {
      this.drawingManager.finishStroke();
      this.gestureDetector.reset();
    }
    this.properties.setCaptureState(active);
    this.updateLiveUi(performance.now(), true);
    if (announce) {
      if (active) {
        this.notifications.show(
          '手势识别已开始',
          'success',
          '捏合拇指与食指开始画，松开结束笔画；画出闭合图形后会自动停止识别。',
          4000
        );
      } else {
        this.notifications.show(
          '手势识别已结束',
          'info',
          '点「画好了 → 拉伸成立体」生成 3D 实体，或再次点「开始识别」继续画。',
          4000
        );
      }
    }
  }

  private configureGesture(): void {
    this.gestureDetector.configure({
      startThreshold: this.settings.pinchStartThreshold,
      releaseThreshold: this.settings.pinchReleaseThreshold,
      aspectRatio: this.cameraManager.aspectRatio,
      smoothing: this.settings.pinchSmoothing,
      stabilizeFrames: this.settings.pinchStabilizeFrames,
      graceMs: this.settings.handLossGraceMs
    });
    this.v2?.configure();
  }

  private onSettingChange(key: keyof AppSettings, value: number | string | boolean): void {
    if (key === 'pinchStartThreshold' || key === 'pinchReleaseThreshold') {
      const num = Number(value);
      if (!Number.isFinite(num) || num <= 0) return;
      (this.settings as unknown as Record<string, unknown>)[key] = num;
      if (this.settings.pinchReleaseThreshold <= this.settings.pinchStartThreshold) {
        this.settings.pinchReleaseThreshold = this.settings.pinchStartThreshold + 0.05;
      }
      this.configureGesture();
      this.properties.sync(this.settings);
      return;
    }

    if (key === 'handLossGraceMs' || key === 'pinchStabilizeFrames' || key === 'pinchSmoothing') {
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0) return;
      (this.settings as unknown as Record<string, unknown>)[key] = num;
      this.configureGesture();
      return;
    }

    if (key === 'targetWidthMm' || key === 'targetHeightMm') {
      const num = Number(value);
      if (!Number.isFinite(num) || num <= 0) return;
      const originalAspect = this.lastOriginalAspect;
      if (this.settings.aspectRatioLock) {
        if (key === 'targetWidthMm') {
          this.settings.targetWidthMm = num;
          this.settings.targetHeightMm = Math.max(0.5, Math.round((num / originalAspect) * 10) / 10);
        } else {
          this.settings.targetHeightMm = num;
          this.settings.targetWidthMm = Math.max(0.5, Math.round(num * originalAspect * 10) / 10);
        }
        this.properties.sync(this.settings);
      } else {
        (this.settings as unknown as Record<string, unknown>)[key] = num;
      }
      this.scheduleRecompute();
      return;
    }

    if (key === 'thicknessMm') {
      const num = Number(value);
      if (!Number.isFinite(num) || num <= 0) {
        this.notifications.show('厚度必须大于 0 mm', 'warning', '已忽略无效厚度值。', 3000);
        this.properties.sync(this.settings);
        return;
      }
      this.settings.thicknessMm = Math.min(100, Math.max(0.5, num));
      this.scheduleRecompute();
      return;
    }

    (this.settings as unknown as Record<string, unknown>)[key] = value;

    if (key === 'mirrorCamera') {
      this.coordinateMapper.setMirror(this.settings.mirrorCamera);
      this.cameraManager.setMirror(this.settings.mirrorCamera);
    } else if (key === 'splitView') {
      this.workspace.setSplitView(this.settings.splitView);
      this.drawingManager.setOverlayMode(!this.settings.splitView);
    } else if (key === 'minCutoff' || key === 'beta' || key === 'dCutoff' || key === 'minPointDistance') {
      this.drawingManager.configure({
        minCutoff: this.settings.minCutoff,
        beta: this.settings.beta,
        dCutoff: this.settings.dCutoff,
        minPointDistance: this.settings.minPointDistance,
        showGrid: this.settings.showGrid,
        showCenterLines: this.settings.showCenterLines,
        showRawOverlay: this.settings.showRawOverlay,
        showMarkers: true
      });
    } else if (key === 'showGrid' || key === 'showCenterLines' || key === 'showRawOverlay') {
      this.drawingManager.configure({
        showGrid: this.settings.showGrid,
        showCenterLines: this.settings.showCenterLines,
        showRawOverlay: this.settings.showRawOverlay
      });
    } else if (key === 'cameraResolution' || key === 'delegate' || key === 'minTrackingConfidence') {
      if (key === 'delegate' || key === 'minTrackingConfidence') {
        this.tracker?.close();
        this.tracker = null;
      }
      if (this.cameraManager.isRunning) {
        this.notifications.show('识别设置已更新', 'info', '正在重新加载手部识别模型以应用新设置…', 3000);
        void this.startCamera();
      }
    }

    if (key === 'smoothingIntensity') {
      const label = document.getElementById('valSmoothing');
      if (label) label.textContent = `${this.settings.smoothingIntensity}%`;
    }
    if (['smoothingIntensity', 'smoothingMode', 'rdpEpsilon', 'maxPointJump', 'autoCloseThreshold', 'showRawOverlay'].includes(key)) {
      this.scheduleRecompute();
    }
  }

  private onPanelAction(action: PanelAction): void {
    if (this.v2.handlePanelAction(action)) return;
    switch (action) {
      case 'toggleCamera':
        if (this.cameraManager.isRunning) this.stopCamera();
        else void this.startCamera();
        break;
      case 'switchCamera':
        void this.switchCamera();
        break;
      case 'startCapture':
        void this.setCaptureActive(true);
        break;
      case 'stopCapture':
        void this.setCaptureActive(false);
        break;
      case 'pauseDrawing':
        this.drawingManager.setPaused(!this.drawingManager.isPaused);
        this.properties.setPauseLabel(this.drawingManager.isPaused);
        break;
      case 'finishStroke':
        this.drawingManager.finishStroke();
        break;
      case 'undo':
        this.drawingManager.undo();
        break;
      case 'redo':
        this.drawingManager.redo();
        break;
      case 'clear':
        this.drawingManager.clear();
        this.modelError = null;
        this.recomputeGeometry();
        this.notifications.show('画布已清空', 'info', undefined, 2000);
        break;
      case 'demoCircle':
        this.drawingManager.loadDemo('circle');
        this.notifications.show('演示图形：圆形有机轮廓', 'success', '点击「画好了 → 拉伸成立体」即可直接生成 3D 实体。', 4000);
        break;
      case 'demoLeaf':
        this.drawingManager.loadDemo('leaf');
        this.notifications.show('演示图形：叶形轮廓', 'success', '点击「画好了 → 拉伸成立体」即可直接生成 3D 实体。', 4000);
        break;
      case 'demoPolygon':
        this.drawingManager.loadDemo('polygon');
        this.notifications.show('演示图形：不规则多边形', 'success', '点击「画好了 → 拉伸成立体」即可直接生成 3D 实体。', 4000);
        break;
      case 'resetDemo':
        this.drawingManager.resetDemo();
        this.modelError = null;
        this.recomputeGeometry();
        this.notifications.show('演示已清空', 'info', undefined, 2000);
        break;
      case 'extrudeNow':
        this.extrudeNow();
        break;
      case 'confirmAndExtrude':
        this.confirmAndExtrude();
        break;
      case 'backToDraw':
        this.workspace.setStage('draw');
        this.onStageChange('draw');
        break;
      case 'backToBuild':
        this.workspace.setStage('build');
        this.onStageChange('build');
        break;
      case 'openDesign':
        this.workspace.setStage('design');
        this.onStageChange('design');
        break;
      case 'closeContour':
        if (this.drawingManager.closeSelectedStroke()) {
          this.confirmLongGap = false;
          this.recomputeGeometry();
          this.notifications.show('轮廓已手动闭合', 'success', undefined, 2500);
        } else {
          this.notifications.show('无法闭合轮廓', 'warning', '请先绘制至少 3 个有效点。', 3500);
        }
        break;
      case 'confirmLongGap':
        this.confirmLongGap = true;
        this.recomputeGeometry();
        this.notifications.show('已确认用直线连接首尾', 'info', '如产生自交或无效几何，导出仍会被阻止。', 3500);
        break;
      case 'simplify': {
        const next = Math.min(0.02, Math.round((this.settings.rdpEpsilon * 1.5 + 0.0005) * 10000) / 10000);
        this.settings.rdpEpsilon = next;
        this.properties.sync(this.settings);
        this.recomputeGeometry();
        this.notifications.show(`RDP Epsilon = ${next.toFixed(4)}`, 'info', undefined, 2000);
        break;
      }
      case 'resetScale':
        if (this.scaled) {
          this.settings.targetWidthMm = Math.max(0.5, Math.round(this.scaled.originalWidthMm * 10) / 10);
          this.settings.targetHeightMm = Math.max(0.5, Math.round(this.scaled.originalHeightMm * 10) / 10);
          this.properties.sync(this.settings);
          this.recomputeGeometry();
        }
        break;
      case 'centerObject':
        this.centerObject = !this.centerObject;
        this.recomputeGeometry();
        this.notifications.show(this.centerObject ? '对象已居中于原点' : '对象锚定于 (0, 0)', 'info', undefined, 2000);
        break;
      case 'resetView':
        this.preview3D?.resetView();
        break;
      case 'exportStl':
        this.exportStl();
        break;
    }
  }

  private setConfirmGapUi(visible: boolean): void {
    this.confirmGapVisible = visible;
    this.properties.setConfirmGapVisible(visible);
    byId('btnConfirmExtrudeHeader').classList.toggle('hidden', !visible);
  }

  private setExportButtonsEnabled(enabled: boolean): void {
    this.properties.setExportEnabled(enabled);
    byId<HTMLButtonElement>('topExport').disabled = !enabled;
  }

  /** One-click transition from the 2D sketch to the extruded 3D solid. */
  private extrudeNow(): void {
    if (this.drawingManager.strokes.currentStroke) {
      this.drawingManager.finishStroke();
    }
    const stroke = this.drawingManager.strokes.selectedStroke;
    if (!stroke || stroke.length < 3) {
      this.workspace.setStage('draw');
      this.onStageChange('draw');
      this.notifications.show(
        '还没有可拉伸的平面图形',
        'warning',
        '请先捏合手指或用鼠标画一个封闭图形，也可以点右侧的演示图形。',
        5000
      );
      return;
    }

    this.recomputeGeometry();
    if (this.confirmGapVisible) {
      const gapMm = this.lastProcessed ? (this.lastProcessed.closureGap * 100).toFixed(1) : '?';
      this.notifications.show(
        '图形首尾还没接上',
        'warning',
        `缺口约 ${gapMm} mm。点击「连接首尾并拉伸」即可用直线封口并生成实体；若想重画，请继续画完闭合图形。`,
        6000
      );
      return;
    }
    if (this.modelError || !this.modelValidation?.valid || !this.extrusion) {
      // Overlapping strokes that split into several regions cannot be a single
      // extrusion — route them through the multi-contour pipeline instead.
      const selfIntersection = this.lastProcessed?.validation.errors.some((e) => e.code === 'SELF_INTERSECTION') ?? false;
      if (selfIntersection && this.lastProcessed) {
        const repair = repairOverlappingContours([this.lastProcessed.points]);
        if (repair && this.v2.repairFromPolygons(repair.polygons)) {
          this.notifications.show(
            '重叠线条已自动拆分',
            'success',
            '自交轮廓被拆分为多个有效区域，已作为多实体模型生成；可到「三维模型」中导出 STL。',
            6000
          );
          return;
        }
      }
      this.notifications.show(
        '暂时不能拉伸',
        'error',
        this.modelError ?? '轮廓几何无效，可在高级设置中打开「编辑二维轮廓细节」检查。',
        6000
      );
      return;
    }

    this.workspace.setStage('build');
    this.onStageChange('build');
    this.notifications.show(
      '已拉伸成立体',
      'success',
      '右侧改 X / Y 调整平面长宽，改 Z 调整厚薄；满意后点「导出 STL」。',
      5000
    );
  }

  /** User explicitly confirms bridging an open contour gap, then extrudes. */
  private confirmAndExtrude(): void {
    this.confirmLongGap = true;
    this.recomputeGeometry();
    if (this.modelError || !this.modelValidation?.valid || !this.extrusion) {
      // Bridged gaps commonly self-intersect — route through union repair.
      const selfIntersection = this.lastProcessed?.validation.errors.some((e) => e.code === 'SELF_INTERSECTION') ?? false;
      if (selfIntersection && this.lastProcessed) {
        const repair = repairOverlappingContours([this.lastProcessed.points]);
        if (repair && this.v2.repairFromPolygons(repair.polygons)) {
          this.notifications.show(
            '重叠线条已自动拆分',
            'success',
            '封口后的自交轮廓被拆分为多个有效区域，已作为多实体模型生成；可到「三维模型」中导出 STL。',
            6000
          );
          return;
        }
      }
      this.notifications.show(
        '连接首尾后仍无法拉伸',
        'error',
        this.modelError ?? '轮廓可能存在自交，请在「编辑二维轮廓细节」中调整。',
        6000
      );
      return;
    }
    this.workspace.setStage('build');
    this.onStageChange('build');
    this.notifications.show(
      '已连接首尾并拉伸成立体',
      'success',
      '如形状不理想，可点「返回修改平面图形」重画或调整平滑强度。',
      5000
    );
  }

  /** Creates/reuses the hand tracker for V2 spatial capture (shared with V1 flow). */
  private async ensureTracker(): Promise<HandTracker | null> {
    if (
      !this.tracker ||
      this.tracker.info.delegate !== this.settings.delegate ||
      Math.abs(this.tracker.info.minConfidence - this.settings.minTrackingConfidence) > 1e-6
    ) {
      this.tracker?.close();
      this.tracker = null;
      try {
        this.tracker = await HandTracker.create(this.settings.delegate, this.settings.minTrackingConfidence);
        this.detectErrorStreak = 0;
      } catch (err) {
        this.notifications.show('手部识别模型加载失败', 'error', (err as Error).message, 0);
        return null;
      }
    }
    return this.tracker;
  }

  private async startCamera(): Promise<void> {
    try {
      await this.cameraManager.start(this.settings.cameraResolution);
      const tracker = await this.ensureTracker();
      if (!tracker) {
        this.stopCamera();
        return;
      }
      this.cameraPane.classList.add('running');
      byId('cameraStage').classList.add('camera-running');
      this.properties.setCameraRunning(true);
      this.workspace.setStageAspect(this.cameraManager.aspectRatio);
      this.configureGesture();
      this.detectErrorStreak = 0;
      this.skeletonRenderer.resize();
      this.drawingRenderer.resize();
      const trackerInfo = tracker.info;
      this.notifications.show(
        `摄像头已启动 · ${trackerInfo.delegate} 后端`,
        'success',
        '将拇指与食指捏合即可开始空中绘图。模型与 WASM 均从本地加载。',
        5000
      );
      this.updateLiveUi(performance.now(), true);
    } catch (err) {
      const info = (err as { info?: { message: string; solution: string } }).info;
      this.notifications.show(
        '摄像头或模型启动失败',
        'error',
        info ? `${info.message}\n解决办法：${info.solution}` : (err as Error).message,
        0
      );
      this.stopCamera();
    }
  }

  private stopCamera(): void {
    this.captureActive = false;
    this.properties.setCaptureState(false);
    this.cameraManager.stop();
    this.gestureDetector.reset();
    this.v2.resetTracking();
    this.drawingManager.handleCameraFrame(null, NO_HAND_STATE, performance.now());
    this.skeletonRenderer.render(null, this.settings.mirrorCamera, this.settings.showSkeleton);
    this.cameraPane.classList.remove('running');
    byId('cameraStage').classList.remove('camera-running');
    this.properties.setCameraRunning(false);
    this.updateLiveUi(performance.now(), true);
  }

  private async switchCamera(): Promise<void> {
    try {
      const label = await this.cameraManager.switchCamera(this.settings.cameraResolution);
      if (!label) {
        this.notifications.show('仅检测到 1 个摄像头', 'info', '没有可切换的其他设备。', 3000);
        return;
      }
      this.workspace.setStageAspect(this.cameraManager.aspectRatio);
      this.configureGesture();
      this.notifications.show(`已切换摄像头：${label}`, 'success', undefined, 3000);
    } catch (err) {
      this.notifications.show('切换摄像头失败', 'error', (err as Error).message, 5000);
    }
  }

  private onDrawingChanged(): void {
    this.properties.updateStrokeSelector(
      this.drawingManager.strokes.strokeCount,
      this.drawingManager.strokes.selectedStrokeIndex
    );
    this.confirmLongGap = false;
    this.recomputeGeometry();
    if (
      this.captureActive &&
      this.settings.autoStopOnClosed &&
      this.lastProcessed?.closed &&
      this.lastProcessed.validation.valid
    ) {
      void this.setCaptureActive(false, false);
      this.notifications.show(
        '已画出闭合图形，自动结束识别',
        'success',
        '现在点「画好了 → 拉伸成立体」即可生成 3D 实体。',
        5000
      );
    }
  }

  private scheduleRecompute(): void {
    window.clearTimeout(this.recomputeTimer);
    this.recomputeTimer = window.setTimeout(() => this.recomputeGeometry(), 90);
  }

  private recomputeGeometry(): void {
    // V2 统一画布（空间画布 / 三维模型）下，3D 预览与导出由 V2Controller 管理。
    // 若继续执行 V1 逻辑（V1 平面笔画为空）会把模型预览清空、把导出按钮禁掉。
    if (this.v2 && this.v2.currentMode !== 'sketch') return;
    const stroke = this.drawingManager.strokes.selectedStroke;
    if (!stroke || stroke.length < 3) {
      this.scaled = null;
      this.modelError = null;
      this.lastProcessed = null;
      this.preview3D?.clearMesh();
      this.extrusion = null;
      this.modelValidation = null;
      this.drawingManager.setProcessedPreview(null, null);
      this.geometryView.render(null, null, null, {
        showGrid: this.settings.showGrid,
        showRawOverlay: this.settings.showRawOverlay
      });
      this.properties.setGeometryReport(null, null);
      this.properties.setModelReport(null);
      this.setConfirmGapUi(false);
      this.setExportButtonsEnabled(false);
      this.statusBar.update({ geometry: '无轮廓', dimensions: '—', export: '就绪' });
      byId('hudDimensions').textContent = '—';
      byId('hudStatus').textContent = '暂无有效模型';
      return;
    }

    const alreadyClosed = distance(stroke[0], stroke[stroke.length - 1]) < 1e-6;
    let processed = processContour(stroke, {
      minPointDistance: this.settings.minPointDistance,
      maxPointJump: this.settings.maxPointJump,
      rdpEpsilon: this.settings.rdpEpsilon,
      smoothingIntensity: this.settings.smoothingIntensity,
      smoothingMode: this.settings.smoothingMode,
      closure: alreadyClosed ? 'manual' : 'auto',
      autoCloseThreshold: this.settings.autoCloseThreshold,
      confirmLongGap: this.confirmLongGap
    });

    // Auto-repair overlapping / self-intersecting strokes: merge them via
    // boolean union so the user can still extrude and export.
    const hasSelfIntersection = processed.closed &&
      !processed.validation.valid &&
      processed.validation.errors.some((e) => e.code === 'SELF_INTERSECTION');
    if (hasSelfIntersection) {
      const repair = repairOverlappingContours([processed.points]);
      const candidate = repair && repair.polygons.length === 1 && repair.polygons[0].holes.length === 0
        ? repair.polygons[0].outer
        : null;
      const revalidated = candidate ? validatePolygon(candidate) : null;
      if (revalidated?.valid && candidate) {
        processed = { ...processed, points: candidate, validation: revalidated };
        if (!this.repairNotified) {
          this.repairNotified = true;
          this.notifications.show(
            '已自动修复重叠线条',
            'success',
            '检测到笔画自相交，已合并重叠区域并保留有效轮廓，可正常拉伸导出。',
            5000
          );
        }
      }
    } else {
      this.repairNotified = false;
    }
    const gapLine = processed.requiresConfirmation || (!processed.closed && processed.points.length > 1)
      ? { from: processed.points[0], to: processed.points[processed.points.length - 1] }
      : null;
    this.lastProcessed = processed;
    this.setConfirmGapUi(processed.requiresConfirmation);
    this.drawingManager.setProcessedPreview(processed.points, gapLine);
    this.geometryView.render(processed, this.scaled, stroke, {
      showGrid: this.settings.showGrid,
      showRawOverlay: this.settings.showRawOverlay
    });
    this.properties.setGeometryReport(processed, this.scaled);

    if (!processed.closed || !processed.validation.valid) {
      this.scaled = null;
      this.extrusion = null;
      this.modelValidation = null;
      this.modelError = processed.closed
        ? `轮廓几何无效，禁止建模：${processed.validation.errors.map((e) => e.message).join(' ')}`
        : this.confirmGapVisible
          ? '图形首尾还没接上，点击「连接首尾并拉伸」即可用直线封口。'
          : '图形首尾还没接上，请继续画完闭合图形，或在高级设置中手动闭合轮廓。';
      this.preview3D?.clearMesh();
      this.properties.setModelReport(null, this.modelError);
      this.setExportButtonsEnabled(false);
      this.statusBar.update({ geometry: processed.closed ? '轮廓无效' : '轮廓未闭合', dimensions: '—', export: '已阻止' });
      byId('hudDimensions').textContent = '—';
      byId('hudStatus').textContent = this.modelError;
      return;
    }

    try {
      const scaled = scaleContourToMm(processed.points, {
        targetWidthMm: this.settings.targetWidthMm,
        targetHeightMm: this.settings.targetHeightMm,
        center: this.centerObject
      });
      this.scaled = scaled;
      this.lastOriginalAspect = scaled.originalAspectRatio;

      const extrusion = buildExtrusion(scaled.points, this.settings.thicknessMm);
      const validation = validateBufferGeometry(extrusion.geometry, {
        widthMm: scaled.targetWidthMm,
        heightMm: scaled.targetHeightMm,
        depthMm: this.settings.thicknessMm
      });
      this.modelValidation = validation;
      this.modelError = validation.valid ? null : validation.errors.join(' ');

      if (validation.valid) {
        this.ensurePreview3D();
        this.extrusion = extrusion;
        this.preview3D?.setMesh(extrusion.geometry);
      } else {
        extrusion.geometry.dispose();
        this.extrusion = null;
        this.preview3D?.clearMesh();
      }

      // Refresh 2D view with computed scale factors and original dimensions.
      this.geometryView.render(processed, scaled, stroke, {
        showGrid: this.settings.showGrid,
        showRawOverlay: this.settings.showRawOverlay
      });
      this.properties.setGeometryReport(processed, scaled);
      this.properties.setModelReport(validation);
      this.setExportButtonsEnabled(validation.valid);

      const dims = `${scaled.targetWidthMm.toFixed(1)} × ${scaled.targetHeightMm.toFixed(1)} × ${this.settings.thicknessMm.toFixed(1)} mm`;
      this.statusBar.update({
        geometry: validation.valid ? '有效 · 已封闭' : '网格无效',
        dimensions: dims,
        export: validation.valid ? '就绪' : '已阻止'
      });
      byId('hudDimensions').textContent = dims;
      byId('hudStatus').textContent = validation.valid
        ? `${validation.triangleCount} 个三角形 · 封闭实体 · Z: 0 → ${this.settings.thicknessMm.toFixed(1)} mm`
        : this.modelError ?? '网格无效';
    } catch (err) {
      this.extrusion = null;
      this.modelValidation = null;
      this.modelError = (err as Error).message;
      this.preview3D?.clearMesh();
      this.properties.setModelReport(null, this.modelError);
      this.setExportButtonsEnabled(false);
      this.statusBar.update({ geometry: '错误', export: '已阻止' });
      byId('hudStatus').textContent = this.modelError;
    }
  }

  private exportStl(): void {
    if (this.v2.exportStl()) return;
    if (!this.preview3D?.currentMesh || !this.scaled || !this.modelValidation?.valid) {
      this.notifications.show('无法导出 STL', 'error', this.modelError ?? '请先生成有效的闭合三维模型。', 6000);
      return;
    }
    try {
      const result = exportBinaryStl(
        this.preview3D.currentMesh,
        {
          widthMm: this.scaled.targetWidthMm,
          heightMm: this.scaled.targetHeightMm,
          depthMm: this.settings.thicknessMm
        },
        generateStlFilename()
      );
      downloadStl(result.bytes, result.filename);
      this.lastExportStatus = `${result.filename}（${result.stlValidation.triangleCount} 个三角形）`;
      this.statusBar.update({ export: '已导出' });
      this.notifications.show(
        `已导出 ${result.filename}`,
        'success',
        `二进制 STL · ${result.stlValidation.triangleCount} 个三角形 · ` +
        `${result.stlValidation.bounds.width.toFixed(2)} × ${result.stlValidation.bounds.height.toFixed(2)} × ${result.stlValidation.bounds.depth.toFixed(2)} mm · ` +
        '在切片软件中按 mm 导入。',
        8000
      );
    } catch (err) {
      this.statusBar.update({ export: '导出失败' });
      this.notifications.show('STL 导出失败', 'error', (err as Error).message, 0);
    }
  }

  private async fallbackToCpu(): Promise<void> {
    if (this.settings.delegate === 'CPU') return;
    this.settings.delegate = 'CPU';
    this.properties.sync(this.settings);
    this.notifications.show(
      '已自动切换至 CPU 推理',
      'warning',
      'GPU 后端连续多帧异常，已改用 CPU 以保持手部跟踪稳定。',
      6000
    );
    if (this.cameraManager.isRunning) {
      const old = this.tracker;
      this.tracker = null;
      old?.close();
      try {
        this.tracker = await HandTracker.create('CPU', this.settings.minTrackingConfidence);
        this.configureGesture();
        this.detectErrorStreak = 0;
      } catch (err) {
        this.notifications.show('CPU 模型加载失败', 'error', (err as Error).message, 0);
      }
    }
  }

  private startRenderLoop(): void {
    const loop = (now: number) => {
      requestAnimationFrame(loop);
      this.cameraManager.tickFps();
      const v2Active = this.v2.currentMode === 'spatial' || this.v2.isOrientedSketchActive;
      if (v2Active) {
        this.v2.tick(now);
      } else if (this.cameraManager.isRunning && this.tracker) {
        try {
          const frame = this.tracker.detect(this.video, now, this.settings.handLossGraceMs);
          if (frame.error) {
            this.detectErrorStreak++;
            if (
              this.detectErrorStreak >= 3 &&
              this.settings.autoCpuFallback &&
              this.settings.delegate === 'GPU'
            ) {
              void this.fallbackToCpu();
            }
            if (now - this.lastDetectErrorToast > 10000) {
              this.lastDetectErrorToast = now;
              this.notifications.show(
                '手部识别帧异常',
                'warning',
                '已保持当前笔画；若持续出现请切换 CPU 后端或降低分辨率。',
                4000
              );
            }
          } else {
            this.detectErrorStreak = 0;
          }
          const landmarks = frame.landmarks;
          const mirroredTip = landmarks
            ? this.coordinateMapper.mapNormalized(landmarks[8].x, landmarks[8].y)
            : null;
          // While capture is off, show live hand preview only — never record strokes.
          const pinch = this.captureActive
            ? this.gestureDetector.update(landmarks, mirroredTip ?? undefined, now)
            : { ...NO_HAND_STATE, handDetected: Boolean(landmarks) };
          this.drawingManager.handleCameraFrame(mirroredTip, pinch, now, frame.stale);
          this.skeletonRenderer.render(landmarks, this.settings.mirrorCamera, this.settings.showSkeleton);
        } catch (err) {
          if (now - this.lastDetectErrorToast > 10000) {
            this.lastDetectErrorToast = now;
            this.notifications.show('手部识别帧处理异常', 'error', (err as Error).message, 3000);
          }
        }
      }
      this.updateLiveUi(now, false);
    };
    requestAnimationFrame(loop);
  }

  private updateLiveUi(now: number, force: boolean): void {
    if (!force && now - this.lastUiUpdate < 180) return;
    this.lastUiUpdate = now;
    const drawing = this.drawingManager.getStatus();
    const cameraOn = this.cameraManager.isRunning;
    const handText = cameraOn
      ? (drawing.trackingLost ? '短暂丢失·保持中' : (drawing.handDetected ? '已检测到' : '未检测到'))
      : '—';
    const pinchText = cameraOn
      ? (drawing.trackingLost ? '保持中' : (drawing.handDetected ? (drawing.pinchDetected ? '捏合中' : '张开') : '—'))
      : '—';

    const badge = byId('captureBadge');
    badge.textContent = this.captureActive
      ? (drawing.pinchDetected ? '识别中 · 正在绘制（松开结束笔画）' : '识别中 · 捏合拇指与食指开始画')
      : cameraOn
        ? '手势识别未开始 · 摆好手后点「开始识别」'
        : '手势识别未开始 · 点「开始识别」自动开启摄像头';
    badge.classList.toggle('active', this.captureActive);

    const chipCam = byId('chipCamera');
    chipCam.textContent = cameraOn ? '摄像头：开启' : '摄像头：关闭';
    chipCam.classList.toggle('on', cameraOn);

    byId('liveCamera').textContent = cameraOn
      ? `${this.settings.cameraResolution} · ${this.cameraManager.fpsValue.toFixed(0)} 帧/秒`
      : '关闭';
    byId('liveHand').textContent = handText;
    byId('livePinch').textContent = pinchText;
    byId('liveDrawing').textContent = drawing.paused
      ? '已暂停'
      : !this.captureActive
        ? (drawing.pinchDetected ? '鼠标绘图中' : '待开始识别')
        : (drawing.trackingLost ? '保持笔画' : (drawing.pinchDetected ? '绘图中' : '识别中'));
    byId('liveTip').textContent = drawing.fingertip
      ? `${drawing.fingertip.x.toFixed(2)}, ${drawing.fingertip.y.toFixed(2)}`
      : '—';
    byId('livePoints').textContent = String(drawing.recordedPoints);
    byId('liveLength').textContent = `${(drawing.currentStrokeLength * 100).toFixed(1)} mm`;
    byId('liveDelegate').textContent = this.tracker?.info.delegate ?? '—';
    byId('liveRecoveries').textContent = `${drawing.lossRecoveryCount} 次`;

    this.statusBar.update({
      tool: this.workspace.getStage() === 'build' ? '拉伸成立体' : '画平面图形',
      camera: cameraOn ? '开启' : '关闭',
      hand: handText,
      fps: this.cameraManager.fpsValue,
      points: drawing.recordedPoints,
      strokes: drawing.strokeCount,
      export: this.lastExportStatus.startsWith('AirDraw3D_') ? '已导出' : this.lastExportStatus
    });
  }

  private dispose(): void {
    this.cameraManager.stop();
    this.tracker?.close();
    this.preview3D?.dispose();
    this.v2.dispose();
    window.clearTimeout(this.recomputeTimer);
  }
}

new AirDrawApp();
