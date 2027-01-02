import * as THREE from 'three';
import type { CameraManager } from '../camera/CameraManager';
import type { HandTracker } from '../camera/HandTracker';
import type { SkeletonRenderer } from '../camera/SkeletonRenderer';
import { BimanualGestureManager, type BimanualState } from '../camera/BimanualGestureManager';
import { NO_HAND_STATE, pinchTip } from '../camera/GestureDetector';
import { formatHandTrackingDebug, type HandTrackingDebug } from '../camera/HandTrackingDebug';
import { IsotropicOneEuroFilter2D } from '../geometry/OneEuroFilter';
import { measurePalmWidthPixels } from '../spatial/PalmOrientation';
import { SpatialController, type SpatialControllerStatus } from '../spatial/SpatialController';
import { SpatialDrawingManager } from '../spatial/SpatialDrawingManager';
import { CoordinateFrame, FRAME_GIZMO_SIZE, type FrameAxis } from '../spatial/CoordinateFrame';
import { AxisGrabController } from '../spatial/AxisGrabController';
import { HandZoomController, type HandZoomUpdateResult } from '../spatial/HandZoomController';
import { ContourManager } from '../geometry/ContourManager';
import { repairOverlappingContours, type RepairedPolygon } from '../geometry/ContourRepair';
import { ContourManagerPanel, type ContourPanelAction } from '../ui/ContourManagerPanel';
import { ModelManager } from '../modeling/ModelManager';
import { ModelManagerPanel, type ModelPanelAction } from '../ui/ModelManagerPanel';
import { SketchPlane } from '../modeling/OrientedSketchBuilder';
import { Preview3D } from '../modeling/Preview3D';
import { buildSpatialTube } from '../modeling/SpatialTubeBuilder';
import { SpatialSettingsPanel, DEFAULT_SPATIAL_SETTINGS, type SpatialSettings, type SpatialSettingsAction } from '../ui/SpatialSettingsPanel';
import { HandStatusPanel } from '../ui/HandStatusPanel';
import { CameraOverlayWorkspace } from '../ui/CameraOverlayWorkspace';
import { SpatialToolbar, type SpatialToolbarAction, type SpatialToolbarTool } from '../ui/SpatialToolbar';
import { StrokeManagerPanel } from '../ui/StrokeManagerPanel';
import { ObjectPropertiesPanel, type ObjectPropertyAction } from '../ui/ObjectPropertiesPanel';
import { SpatialStrokeDocument, type StrokeRecord } from '../spatial/SpatialStrokeDocument';
import { SpatialStrokeSelection } from '../spatial/SpatialStrokeSelection';
import { SpatialStrokeEditor } from '../spatial/SpatialStrokeEditor';
import { smoothSpatialStroke } from '../spatial/SpatialSmoothing';
import { downloadStl, generateStlFilename, type StlGroupExportResult } from '../export/STLExporterManager';
import type { AppSettings, Point2D } from '../utils/Constants';
import type { BimanualFrame } from '../camera/BimanualTypes';
import { ZoomSessionRecorder } from '../diagnostics/ZoomSessionRecorder';
import { ZoomSessionReplayer } from '../diagnostics/ZoomSessionReplay';
import {
  parseZoomSession,
  type RecordedHandFrame,
  type RecordedHandedness,
  type RecordedInferenceHand,
  type RecordedRole,
  type ZoomFrameRecord,
  type ZoomSessionConfigSnapshot,
  type ZoomSessionSource
} from '../diagnostics/ZoomSession';
import { ZoomSessionPanel, downloadTextFile } from '../ui/ZoomSessionPanel';

export type AppMode = 'sketch' | 'spatial' | 'model';

export interface V2Host {
  getVideo(): HTMLVideoElement;
  getCameraManager(): CameraManager;
  getTracker(): HandTracker | null;
  /** Lazily creates the MediaPipe tracker so spatial capture works even when the V1 flow never started it. */
  ensureTracker(): Promise<HandTracker | null>;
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

/** Flattens union-repaired polygons back into raw contours (outers + holes). */
function flatRepairContours(polys: readonly RepairedPolygon[]): Array<{ id: string; points: Point2D[] }> {
  const out: Array<{ id: string; points: Point2D[] }> = [];
  polys.forEach((p, i) => {
    out.push({ id: `R${i + 1}O`, points: p.outer });
    p.holes.forEach((h, j) => out.push({ id: `R${i + 1}H${j + 1}`, points: h }));
  });
  return out;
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

  /** 初始为 'sketch'（setMode 会把它归一为 spatial，并强制执行一次视图同步）。 */
  private mode: AppMode = 'sketch';
  private bimanual: BimanualGestureManager;
  private spatialSettings: SpatialSettings = { ...DEFAULT_SPATIAL_SETTINGS };
  private spatialPreview: Preview3D | null = null;
  private overlay: CameraOverlayWorkspace | null = null;
  private handStatus: HandStatusPanel;
  private toolbar: SpatialToolbar;
  private strokeDoc = new SpatialStrokeDocument();
  private selection = new SpatialStrokeSelection();
  private strokeEditor: SpatialStrokeEditor | null = null;
  private strokePanel: StrokeManagerPanel;
  private propsPanel: ObjectPropertiesPanel;
  private strokeModels = new Map<string, string>();
  /** 用户在三维模型面板中勾选的「导出集合」（新增模型默认勾选）。 */
  private readonly exportSelection = new Set<string>();
  /** 已登记过的模型 id（用于识别新出现 / 已删除的模型）。 */
  private readonly knownModelIds = new Set<string>();
  private readonly axisGrab = new AxisGrabController();
  /** V2.6：本帧捏合点是否压在坐标轴上（hover 或已抓住）——缩放手势的轴优先闸门。 */
  private lastAxisHover = false;
  /** 一次抓轴拖动期间累计的世界空间旋转（松手时一次性烘焙进笔画文档）。 */
  private readonly frameDragDelta = new THREE.Quaternion();
  /** 自由 3D 绘图使用的“屏幕对齐”恒等坐标系（世界 = 相机平面坐标，保证笔画对齐指尖）。 */
  private readonly screenAlignedFrame = new CoordinateFrame();
  /**
   * V2.4.1 活动笔画刚体变换：当前坐标系矩阵 M_current（原点 + 姿态，世界空间）。
   * 在 tick() 中于 updateAxisGrab 之后读取，保证与同一帧的手部状态同步。
   */
  private readonly currentAxisMatrix = new THREE.Matrix4();
  /** 可选依赖注入：仅供集成测试注入无 WebGL 的叠加层替身，生产环境为 undefined。 */
  private readonly overlayFactory?: () => CameraOverlayWorkspace;
  /**
   * V2.4：一次抓轴拖动期间才完成的笔画，记录「完成时刻已累计的旋转」。
   * 提交（松手）时这些笔画只接受「完成之后」的那部分旋转，避免重复变换。
   */
  private readonly dragCreatedRotations = new Map<string, THREE.Quaternion>();
  private activeTool: SpatialToolbarTool = 'draw';
  private drawConstraint: 'free' | 'plane' = 'free';
  private planeLocked = false;
  private hoverStrokeId: string | null = null;
  private hudEl: HTMLElement;
  private spatialWorkspaceBadge: HTMLElement;
  private spatialSettingsPanel: SpatialSettingsPanel;
  private contourPanel: ContourManagerPanel;
  private modelPanel: ModelManagerPanel;
  private contourPanelVisible = false;
  private captureActive = false;
  private orientedSketchActive = false;
  private orientedPlane = new SketchPlane();
  private orientedContours: Array<{ id: string; points: Point2D[] }> = [];
  private orientedCurrent: Point2D[] = [];
  private rightPinchActive = false;
  private mouseDrawing = false;
  private mousePlaneDrawing = false;
  /** 2D 平面模式的笔尖屏幕平滑（拇指+食指中点，CSS px）。 */
  private readonly planeTipFilter = new IsotropicOneEuroFilter2D(0.5, 0.12, 0.8);
  private planeTipScreen: { x: number; y: number } | null = null;
  /** 上次同步工作区边界盒的尺寸指纹（避免每帧重建 Box3Helper）。 */
  private lastWorkspaceBoxKey = '';
  private lastPalmWidth = 0;
  /** V2.4.5 五指缩放控制器（纯逻辑；抓轴优先，缩放为视口操作）。 */
  private readonly handZoom = new HandZoomController();
  /** 上一帧 tick 时间戳（毫秒），用于按时间缩放。 */
  private lastTickNowMs = 0;
  /** 最近一帧的双手状态（供归中事件重建抓轴基准；不替代每帧状态更新）。 */
  private lastBimanualState: BimanualState | null = null;
  private lastUiUpdate = 0;
  // ---------------- V2.4.3 手部追踪诊断（?debugHands=1） ----------------
  /** 仅当 URL 带 ?debugHands=1 时启用；默认关闭，生产 UI 保持干净。 */
  private readonly handDebugEnabled: boolean;
  private handDebugEl: HTMLElement | null = null;
  private handDebugLastSignature = '';
  private lastRawHands: Array<{ handedness: string; score: number; wrist: { x: number; y: number } }> = [];
  private lastRawTimestamp = 0;
  private disposed = false;
  // ---------------- V2.8 缩放会话记录 / 导出 / 回放（?recordZoom=1） ----------------
  /** 纯逻辑记录器：始终存在但只在用户显式 START 后写入（正常应用不受影响）。 */
  private readonly zoomRecorder = new ZoomSessionRecorder();
  /** 仅当 URL 带 ?recordZoom=1 时才创建记录 / 回放面板。 */
  private readonly zoomRecorderEnabled: boolean;
  private zoomRecorderPanel: ZoomSessionPanel | null = null;
  private zoomReplayer: ZoomSessionReplayer | null = null;
  private zoomReplayFileName = '';
  private zoomReplayError: string | null = null;
  private lastZoomUiTs = 0;

  constructor(private readonly host: V2Host, options: { overlayFactory?: () => CameraOverlayWorkspace } = {}) {
    this.overlayFactory = options.overlayFactory;
    // V2.4.3 诊断面板：?debugHands=1 时启用（默认关闭，不影响生产 UI）。
    this.handDebugEnabled =
      typeof location !== 'undefined' &&
      new URLSearchParams(location.search).get('debugHands') === '1';
    this.zoomRecorderEnabled =
      typeof location !== 'undefined' &&
      new URLSearchParams(location.search).get('recordZoom') === '1';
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

    this.hudEl = byId('spatialHud');
    this.spatialWorkspaceBadge = byId('spatialBadge');
    this.handStatus = new HandStatusPanel(byId('handStatusPanel'));
    this.toolbar = new SpatialToolbar(byId('spatialTools'), {
      onAction: (action) => this.onToolbarAction(action)
    });
    this.strokePanel = new StrokeManagerPanel(byId('strokeManagerPanel'), {
      onSelect: (id, mode) => this.selection.click(id, mode, this.strokeDoc.all.map((r) => r.id)),
      onToggleHidden: (id) => this.setStrokeVisible(id, undefined),
      onToggleLocked: (id) => this.setStrokeLocked(id, undefined),
      onRename: (id, name) => { this.strokeDoc.update(id, { name }, 'rename stroke'); this.afterDocChange(id); },
      onDelete: (id) => this.deleteStroke(id),
      onAction: (action) => this.onStrokeListAction(action)
    });
    this.propsPanel = new ObjectPropertiesPanel(byId('objectPropsPanel'), {
      onParamChange: (id, key, value, commit) => this.onStrokeParam(id, key, value, commit),
      onAction: (action) => this.onPropsAction(action)
    });
    this.selection.onChange = (ids) => this.onSelectionChange(ids);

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
      onSelect: (id) => {
        this.modelManager.select(id);
        this.refreshModelPreview(false);
        this.renderModelPanel();
      },
      onToggleVisible: (id) => {
        const doc = this.modelManager.all.find((d) => d.id === id);
        if (doc) this.modelManager.setVisible(id, !doc.visible);
        this.refreshModelPreview(false);
        this.renderModelPanel();
      },
      onToggleExportCheck: (id, checked) => this.onToggleModelExport(id, checked),
      onDelete: (id) => {
        this.modelManager.delete(id);
        this.refreshModelPreview(false);
        this.renderModelPanel();
      },
      onRename: (id, name) => { this.modelManager.rename(id, name); this.renderModelPanel(); },
      onParamChange: (id, key, value) => {
        this.modelManager.updateParams(id, { [key]: value });
        this.refreshModelPreview(false);
        this.renderModelPanel();
      }
    });

    this.spatialSettingsPanel.sync(this.spatialSettings);
    this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state);
    this.bimanual.configure(this.buildBimanualConfig());
    this.bindModeNav();
    this.bindSpatialMouse();
    // V2.2 默认进入统一空间画布（摄像头叠加主工作区）。
    this.setMode('spatial');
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
    this.axisGrab.reset();
    this.handZoom.reset();
    this.overlay?.setZoomIndicator(false, 100);
    this.frameDragDelta.identity();
    this.dragCreatedRotations.clear();
    this.planeTipScreen = null;
    this.planeTipFilter.reset();
    this.overlay?.setAxisHighlight(null, false);
    this.overlay?.setBrushTip(null);
    this.overlay?.setCursor(null);
    this.overlay?.setHandStates(null, null);
    this.overlay?.setCoordinateFrame(this.spatialController.frame.quaternion);
    this.toolbar.setCaptureState(false);
  }

  private bindModeNav(): void {
    const nav = document.getElementById('modeNav');
    nav?.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => this.setMode(btn.dataset.mode as AppMode));
    });
  }

  setMode(next: AppMode): void {
    if (next === this.mode && next !== 'model') {
      // sketch 模式已从顶级导航移除；把它归一为 spatial。
      if (next === 'sketch') { this.mode = 'spatial'; next = 'spatial'; }
      else return;
    }
    if (next === 'sketch') next = 'spatial';
    if (this.mode === 'spatial' && next !== 'spatial') {
      this.stopCapture();
      this.spatialDrawing.finishStroke();
      this.overlay?.setPreviewLine(null);
      this.overlay?.setCursor(null);
      this.overlay?.setVideoSource(null);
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
      this.ensureOverlay();
      this.spatialSettingsPanel.sync(this.spatialSettings);
      this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state);
      this.renderStrokePanel();
      this.axisGrab.reset();
      this.handZoom.reset();
      this.overlay?.setZoomIndicator(false, 100);
      this.overlay?.setAxisHighlight(null, false);
      this.toolbar.setHistory(this.strokeDoc.canUndo, this.strokeDoc.canRedo);
      // Vision Pro-style immediacy: entering Spatial starts tracking right away.
      if (!this.captureActive) void this.startCapture();
    } else if (next === 'model') {
      spatialView.classList.add('hidden');
      // 第二步「三维模型」只保留 3D 预览 + 模型列表面板（V1 工具栏/属性面板属于旧平面流程，隐藏）
      toolbar.classList.add('hidden');
      properties.classList.add('hidden');
      contourPanel.classList.add('hidden');
      modelPanel.classList.remove('hidden');
      for (const id of v1Views) byId(id).classList.toggle('hidden', id !== 'view-build');
      this.renderModelPanel();
      this.refreshModelPreview(true);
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

  /** Creates (once) the camera-overlay workspace and the stroke editor bound to its scene. */
  private ensureOverlay(): CameraOverlayWorkspace {
    if (this.overlay) return this.overlay;
    const container = byId('spatialViewport');
    this.overlay = this.overlayFactory
      ? this.overlayFactory()
      : new CameraOverlayWorkspace(container, {
          workspaceWidthMm: this.spatialSettings.workspaceWidthMm,
          workspaceHeightMm: this.spatialSettings.workspaceHeightMm,
          workspaceDepthMm: this.spatialSettings.workspaceDepthMm
        });
    this.lastWorkspaceBoxKey = '';
    // V2.5.1：工作区边界盒用「基准距离下的参考宽度」（缩放无关）——相机 dolly 只改视口，
    // 绝不能让缩放反馈到坐标系几何（此前用当前可见宽度 → 缩放时盒子 X 单独伸缩变形）。
    this.overlay.setWorkspaceBounds(new THREE.Vector3(
      this.overlayReferenceWidth(this.overlay),
      this.spatialSettings.workspaceHeightMm,
      this.spatialSettings.workspaceDepthMm
    ));
    this.overlay.setCoordinateFrame(this.spatialController.frame.quaternion);
    this.overlay.setMirrored(this.host.getSettings().mirrorCamera);
    // V2.4.3：应用「背景淡化」白色遮罩（设置面板 → backgroundMaskOpacity%）。
    // 测试注入的 overlay 替身可能未实现该方法 → 做能力探测。
    if (typeof (this.overlay as Partial<CameraOverlayWorkspace>).setMaskOpacity === 'function') {
      this.overlay.setMaskOpacity(this.spatialSettings.backgroundMaskOpacity / 100);
    }
    // V2.4.3：诊断面板（?debugHands=1）。
    if (this.handDebugEnabled && !this.handDebugEl) {
      this.handDebugEl = document.createElement('div');
      this.handDebugEl.className = 'hand-debug-panel';
      this.handDebugEl.textContent = '[HAND DEBUG] 等待手部数据…';
      byId('spatialViewport').appendChild(this.handDebugEl);
    }
    // V2.8：缩放会话记录 / 回放面板（?debugHands=1&recordZoom=1）。
    if (this.zoomRecorderEnabled && !this.zoomRecorderPanel) {
      this.zoomRecorderPanel = new ZoomSessionPanel(byId('spatialViewport'), {
        onStart: (opts) => this.startZoomRecording(opts),
        onStop: () => this.stopZoomRecording(),
        onExportJson: () => { this.exportZoomRecording('json'); },
        onExportCsv: () => { this.exportZoomRecording('csv'); },
        onMark: (kind) => { this.zoomRecorder.mark(kind); this.refreshZoomRecorderPanel(); },
        onLoadJson: (text, name) => { this.loadZoomReplay(text, name); },
        onToggleReplay: () => {
          const r = this.zoomReplayer;
          if (!r) return;
          if (!r.isPlaying && r.finished) r.reset();
          r.togglePlay();
          this.refreshZoomRecorderPanel();
        },
        onStepReplay: () => { this.zoomReplayer?.step(); this.refreshZoomRecorderPanel(); },
        onResetReplay: () => { this.zoomReplayer?.reset(); this.refreshZoomRecorderPanel(); },
        onSpeedChange: (speed) => { this.zoomReplayer?.setSpeed(speed); }
      });
      this.refreshZoomRecorderPanel();
    }
    this.strokeEditor = new SpatialStrokeEditor(this.overlay.scene, this.strokeDoc);
    if (import.meta.env?.DEV) {
      // 仅开发模式：给端到端脚本提供叠加层/控制器句柄（生产构建会被摇掉）
      (window as unknown as { __airDrawDebug?: unknown }).__airDrawDebug = {
        overlay: this.overlay,
        controller: this
      };
    }
    this.strokeEditor.setMeshFactory((record) => {
      try {
        const { geometry } = buildSpatialTube(record.originalPoints, {
          diameterMm: record.radius * 2,
          radialSegments: this.spatialSettings.radialSegments,
          smoothingLevel: record.smoothingLevel,
          closed: record.closed,
          maxTubularSegments: 220
        });
        const mesh = new THREE.Mesh(
          geometry,
          new THREE.MeshStandardMaterial({ color: record.color, metalness: 0.1, roughness: 0.55 })
        );
        return mesh;
      } catch {
        return null;
      }
    });
    // 已有笔画的 Mesh 重建（如 undo/redo 恢复后）。
    for (const rec of this.strokeDoc.all) this.strokeEditor.rebuild(rec.id);
    this.applySelectionVisuals();
    if (this.captureActive && this.host.getCameraManager().isRunning) {
      const stream = this.host.getVideo().srcObject as MediaStream | null;
      this.overlay.setVideoSource(stream);
    }
    return this.overlay;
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
    this.updateExportEnabled();
  }

  private renderModelPanel(): void {
    this.syncExportSelection();
    this.modelPanel.render(this.modelManager, this.exportSelection);
    this.updateExportEnabled();
    if (this.mode === 'model') this.updateModelHud();
  }

  /** 三维模型视图左上角 HUD：按当前模型与勾选状态显示统计（替代 V1 旧文案）。 */
  private updateModelHud(): void {
    const dims = document.getElementById('hudDimensions');
    const status = document.getElementById('hudStatus');
    const total = this.modelManager.all.length;
    const totalTri = this.modelManager.all.reduce((sum, d) => sum + (d.validation?.triangleCount ?? 0), 0);
    const selected = this.getSelectedExportMeshes().length;
    if (dims) dims.textContent = total > 0 ? `${total} 个模型 · 共 ${totalTri} 个三角形` : '—';
    if (status) {
      status.textContent = total === 0
        ? '还没有模型 — 回到「空间画布」画几笔，这里会自动出现预览'
        : `已勾选 ${selected} / ${total} 个模型可导出 STL · 鼠标拖动旋转视角`;
    }
  }

  // ------------------------------------------------------------------
  // 导出勾选集合与模型预览（V2.3）
  // ------------------------------------------------------------------

  /** 新增模型默认勾选；已删除的模型从勾选集合移除；保留用户已做的取消勾选。 */
  private syncExportSelection(): void {
    const all = new Set(this.modelManager.all.map((d) => d.id));
    for (const id of Array.from(this.knownModelIds)) {
      if (!all.has(id)) {
        this.knownModelIds.delete(id);
        this.exportSelection.delete(id);
      }
    }
    for (const id of all) {
      if (!this.knownModelIds.has(id)) {
        this.knownModelIds.add(id);
        this.exportSelection.add(id);
      }
    }
  }

  private getSelectedExportIds(): string[] {
    const all = new Set(this.modelManager.all.map((d) => d.id));
    return Array.from(this.exportSelection).filter((id) => all.has(id));
  }

  private getSelectedExportMeshes(): THREE.Mesh[] {
    return this.modelManager.getExportMeshes(this.getSelectedExportIds());
  }

  private updateExportEnabled(): void {
    this.host.setExportEnabled(this.getSelectedExportMeshes().length > 0);
  }

  private onToggleModelExport(id: string, checked: boolean): void {
    if (checked) this.exportSelection.add(id);
    else this.exportSelection.delete(id);
    this.renderModelPanel();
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
    // Overlapping contours (e.g. strokes drawn on top of each other) are
    // merged automatically via boolean union instead of blocking the build.
    if (!set.valid && set.errors.some((e) => e.includes('相交或重叠'))) {
      const rings = set.contours
        .filter((c) => !c.hidden && c.points.length >= 3)
        .map((c) => c.points);
      const repair = repairOverlappingContours(rings);
      if (repair) {
        this.contourManager.load(flatRepairContours(repair.polygons));
        if (this.contourManager.contourSet.valid) {
          this.notify(
            '已自动合并重叠轮廓',
            'success',
            '检测到轮廓互相重叠，已按「画了即实体」的规则合并为有效区域。',
            5000
          );
        }
      }
    }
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

  /** Repairs self-intersecting strokes that split into several regions; returns true on success. */
  repairFromPolygons(polys: readonly RepairedPolygon[]): boolean {
    const contours = flatRepairContours(polys);
    if (contours.length === 0) return false;
    const before = this.modelManager.count;
    this.contourManager.load(contours);
    this.addContoursToModel();
    return this.modelManager.count > before;
  }

  private onToolbarAction(action: SpatialToolbarAction): void {
    switch (action.type) {
      case 'toggleCapture':
        if (this.captureActive) this.stopCapture();
        else void this.startCapture();
        break;
      case 'tool': {
        this.activeTool = action.tool;
        this.toolbar.setTool(action.tool);
        if (action.tool !== 'select') this.overlay?.setCursorState(action.tool === 'draw' ? 'idle' : 'idle');
        this.notify(
          action.tool === 'draw' ? '绘制工具' : action.tool === 'select' ? '选择工具' : '擦除工具',
          'info',
          action.tool === 'draw'
            ? '右手捏合落笔；平面锁定模式下沿草图平面画轮廓（支持孔洞）。'
            : action.tool === 'select'
              ? '指尖靠近笔画显示高亮，捏合或鼠标点击选中；Ctrl 多选。'
              : '指尖捏合或鼠标点击删除命中的笔画。',
          3500
        );
        break;
      }
      case 'constraint': {
        this.drawConstraint = action.constraint;
        this.toolbar.setConstraint(action.constraint);
        this.planeLocked = action.constraint === 'plane';
        this.orientedPlane.setQuaternion(this.spatialController.frame.quaternion);
        this.overlay?.setPlaneHelper(
          action.constraint === 'plane' ? this.orientedPlane.quaternion : null,
          this.planeLocked
        );
        this.toolbar.setPlaneLocked(this.planeLocked);
        this.notify(
          action.constraint === 'plane' ? '2D 平面绘图（锁定 XY 平面）' : '3D 立体绘图（自由空间）',
          'success',
          action.constraint === 'plane'
            ? '右手捏合在当前坐标系的 XY 平面上画轮廓（可画孔洞）；左手抓轴旋转坐标轴可改变平面朝向，已画内容随坐标系一起转。'
            : '右手捏合在三维空间画曲线（深度由掌宽估算）；左手抓轴旋转坐标轴，已画笔画随坐标系一起转。',
          4500
        );
        break;
      }
      case 'undo': {
        if (this.drawConstraint === 'plane' && this.orientedContours.length > 0) {
          this.orientedContours.pop();
          this.notify('已撤销上一个平面轮廓', 'info');
          break;
        }
        if (this.strokeDoc.undo()) this.afterDocChange();
        break;
      }
      case 'redo': {
        if (this.strokeDoc.redo()) this.afterDocChange();
        break;
      }
      case 'clearAll': {
        this.clearAllStrokes();
        break;
      }
    }
  }

  /**
   * V2.4.3：构建手部追踪诊断快照（检测 → 身份 → 捏合 → 抓轴 四阶段）。
   * 仅供 `?debugHands=1` 的面板与测试使用；不含图像数据。
   */
  private buildHandTrackingDebug(state: BimanualState): HandTrackingDebug {
    const identity = this.bimanual.lastIdentityDebug;
    const hand = (h: BimanualState['left']) => ({
      detected: h.detected,
      assigned: h.detected || (h.tracking === 'held' && h.pinch.trackingLost === true),
      tracked: h.tracking === 'detected',
      pinchActive: h.pinch.pinching,
      trackingLossDurationMs: Number.isFinite(h.heldMs) ? h.heldMs : -1,
      pinchNormalizedDistance: Number.isFinite(h.pinch.normalizedDistance) ? h.pinch.normalizedDistance : undefined,
      pinchHandScale: h.pinch.handScale
    });
    return {
      timestamp: this.lastRawTimestamp || state.timestamp,
      detectedHandCount: this.lastRawHands.length,
      rawHands: this.lastRawHands.map((h) => ({
        handedness: h.handedness,
        handednessScore: h.score,
        wrist: h.wrist
      })),
      leftHand: hand(state.left),
      rightHand: hand(state.right),
      identity: {
        reportedRole: identity?.reportedRole,
        reportedConfidence: identity?.reportedConfidence,
        assignedRole: identity?.assignedRole,
        overrideReason: identity?.overrideReason ?? null
      },
      axisDrag: {
        state: this.axisGrab.dragState,
        grabbedAxis: this.axisGrab.grabbedAxis ?? undefined,
        lastReleaseReason: this.axisGrab.releaseReason
      },
      inferenceVideo: (() => {
        const v = this.overlay?.videoElement ?? this.host.getVideo();
        return { readyState: v.readyState, videoWidth: v.videoWidth, videoHeight: v.videoHeight };
      })(),
      zoom: (() => {
        const z = this.handZoom.debugSnapshot();
        const v = this.overlay?.videoElement ?? this.host.getVideo();
        const aspect = v.videoWidth > 0 && v.videoHeight > 0 ? v.videoWidth / v.videoHeight : 4 / 3;
        const ov = this.overlay as Partial<CameraOverlayWorkspace> | null;
        const box = ov && typeof ov.workspaceBoxDimensions === 'function' ? ov.workspaceBoxDimensions() : null;
        const frameDbg = ov && typeof ov.coordinateFrameDebug === 'function' ? ov.coordinateFrameDebug() : null;
        const camDist = ov && typeof ov.cameraDistance === 'number' ? ov.cameraDistance : null;
        const camPct = ov && typeof ov.cameraZoomPercent === 'number' ? ov.cameraZoomPercent : null;
        return {
          ...z,
          videoAspect: aspect,
          cameraDistance: camDist,
          cameraZoomPercent: camPct,
          boxDimensions: box,
          gizmoScale: frameDbg?.gizmoScale ?? null,
          boxQuaternion: frameDbg?.boxQuaternion ?? null
        };
      })()
    };
  }

  /** V2.5.1：工作区参考宽度（基准相机距离，缩放无关）；替身未实现时回退旧接口。 */
  private overlayReferenceWidth(overlay: CameraOverlayWorkspace): number {
    const ov = overlay as Partial<CameraOverlayWorkspace>;
    return typeof ov.referenceVisibleWidthAtZ0 === 'function'
      ? overlay.referenceVisibleWidthAtZ0()
      : overlay.visibleWidthAtZ0();
  }

  /** V2.4.3：刷新诊断面板（150ms 节流）；仅在签名变化时输出 console，避免刷屏。 */
  private updateHandDebugPanel(state: BimanualState): void {
    if (!this.handDebugEl) return;
    const snapshot = this.buildHandTrackingDebug(state);
    const text = formatHandTrackingDebug(snapshot);
    this.handDebugEl.textContent = text;
    const signature = [
      snapshot.detectedHandCount,
      snapshot.identity.reportedRole,
      snapshot.identity.overrideReason,
      snapshot.axisDrag.state,
      snapshot.axisDrag.grabbedAxis,
      snapshot.leftHand.tracked,
      snapshot.rightHand.tracked
    ].join('|');
    if (signature !== this.handDebugLastSignature) {
      this.handDebugLastSignature = signature;
      console.info(`%c${text}`, 'color:#7fb0ff');
    }
  }

  // ------------------------------------------------------------------
  // V2.4.3 清空全部笔画
  // ------------------------------------------------------------------

  /** 是否存在可清空的 3D 笔画 / 2D 轮廓 / 进行中的笔画。 */
  private get canClearAll(): boolean {
    return (
      this.strokeDoc.count > 0 ||
      this.orientedContours.length > 0 ||
      this.orientedCurrent.length > 0 ||
      this.spatialDrawing.strokes.current !== null
    );
  }

  /**
   * 「清空全部笔画」（一个可撤销操作）：
   *  - 移除全部已完成 3D 笔画、2D 平面轮廓、进行中的笔画与预览；
   *  - 撤销恢复清空前的笔画与轮廓，重做再次清空；
   *  - **不停止相机 / 不重置追踪 / 不动坐标系 / 不删除「三维模型」页已生成模型**
   *    （笔画→模型映射被断开，模型对象保留，可继续导出；撤销时映射一并恢复）。
   */
  private clearAllStrokes(): void {
    if (!this.canClearAll) {
      this.notify('没有可清空的笔画', 'info', '画布上没有 3D 笔画或 2D 轮廓。');
      return;
    }
    const docSnapshot = this.strokeDoc.removeAllRaw();
    const contoursSnapshot = this.orientedContours.map((c) => ({ id: c.id, points: c.points.map((p) => ({ ...p })) }));
    const currentSnapshot = this.orientedCurrent.map((p) => ({ ...p }));
    // 断开「笔画 → 生成模型」映射：模型对象保留（区别于单笔删除的跟随删除语义）。
    const mappingSnapshot = new Map(this.strokeModels);
    this.strokeModels.clear();
    // 取消进行中的笔画、2D 轮廓与预览（不动相机 / 追踪 / 坐标系）。
    this.spatialDrawing.reset();
    this.orientedContours = [];
    this.orientedCurrent = [];
    this.planeTipScreen = null;
    this.planeTipFilter.reset();
    this.overlay?.setPreviewLine(null);
    this.overlay?.setCursor(null);
    this.overlay?.setBrushTip(null);
    this.selection.select(null);
    if (docSnapshot.length > 0 || contoursSnapshot.length > 0 || currentSnapshot.length > 0) {
      this.strokeDoc.pushCommand({
        label: 'clear all strokes',
        undo: () => {
          this.strokeDoc.restoreAll(docSnapshot);
          for (const [sid, mid] of mappingSnapshot) this.strokeModels.set(sid, mid);
          this.orientedContours = contoursSnapshot.map((c) => ({ id: c.id, points: c.points.map((p) => ({ ...p })) }));
          this.orientedCurrent = currentSnapshot.map((p) => ({ ...p }));
          this.afterDocChange();
          this.toolbar.setClearEnabled(this.canClearAll);
        },
        redo: () => {
          this.strokeDoc.removeAllRaw();
          this.strokeModels.clear();
          this.orientedContours = [];
          this.orientedCurrent = [];
          this.afterDocChange();
          this.toolbar.setClearEnabled(this.canClearAll);
        }
      });
    }
    this.afterDocChange();
    this.toolbar.setClearEnabled(this.canClearAll);
    this.notify(
      '已清空全部笔画',
      'success',
      '已移除全部 3D 笔画与 2D 轮廓（撤销可恢复）；已生成的模型保留在「三维模型」页。'
    );
  }

  // ------------------------------------------------------------------
  // V2.2 笔画数据 ↔ Mesh ↔ 模型 同步
  // ------------------------------------------------------------------

  /** 每次 strokeDoc 变更后：重建 Mesh、同步模型、刷新面板与历史按钮。 */
  private afterDocChange(changedId?: string): void {
    const editor = this.strokeEditor;
    if (editor) {
      if (changedId) editor.rebuild(changedId);
      else editor.rebuildAll();
    }
    this.reconcileStrokeModels(changedId ? [changedId] : null);
    this.pruneSelection();
    this.applySelectionVisuals();
    this.renderStrokePanel();
    this.toolbar.setHistory(this.strokeDoc.canUndo, this.strokeDoc.canRedo);
    this.toolbar.setClearEnabled(this.canClearAll);
    this.updateExportEnabled();
  }

  /** 保证每条笔画都有对应模型文档；孤儿模型（笔画已删 / 文档已清）被移除，并同步导出勾选集合。 */
  private reconcileStrokeModels(onlyIds?: readonly string[] | null): void {
    const modelIds = new Set(this.modelManager.all.map((d) => d.id));
    // 1. 清除孤儿：笔画不存在，或其后端模型文档已不存在（如「清空模型」/模型被删除）
    for (const [strokeId, modelId] of Array.from(this.strokeModels)) {
      if (strokeId.startsWith('plane-')) {
        // 2D 平面轮廓实体由 rebuildOrientedModel 单独管理，不跟笔画记录走
        if (!modelIds.has(modelId)) this.strokeModels.delete(strokeId);
        continue;
      }
      const strokeExists = Boolean(this.strokeDoc.get(strokeId));
      const modelExists = modelIds.has(modelId);
      if (!strokeExists || !modelExists) {
        if (modelExists) this.modelManager.delete(modelId);
        this.strokeModels.delete(strokeId);
      }
    }
    // 2. 为缺失模型的笔画重建（全量重建用于 undo/redo 恢复、坐标系旋转后烘焙）
    for (const rec of this.strokeDoc.all) {
      if (onlyIds && !onlyIds.includes(rec.id) && this.strokeModels.has(rec.id)) continue;
      this.createModelForStroke(rec);
    }
    this.syncExportSelection();
    if (this.mode === 'model') this.refreshModelPreview(false);
    this.renderModelPanel();
  }

  /** 以笔画当前数据（含 transform 烘焙）生成/替换导出模型。 */
  private createModelForStroke(rec: StrokeRecord): void {
    const oldModelId = this.strokeModels.get(rec.id);
    if (oldModelId) {
      this.modelManager.delete(oldModelId);
      this.strokeModels.delete(rec.id);
    }
    try {
      const m = new THREE.Matrix4().compose(rec.transform.position, rec.transform.quaternion, rec.transform.scale);
      const baked = rec.originalPoints.map((p) => p.clone().applyMatrix4(m));
      const doc = this.modelManager.addSpatialTube(baked, {
        diameterMm: rec.radius * 2,
        radialSegments: this.spatialSettings.radialSegments,
        smoothingLevel: 0,
        closed: rec.closed
      });
      if (!doc.valid) {
        this.modelManager.delete(doc.id);
        return;
      }
      this.strokeModels.set(rec.id, doc.id);
    } catch { /* 无效笔画跳过建模 */ }
  }

  /** 同步生成实时预览 Mesh 与导出模型（笔画完成时调用）。 */
  private addStrokeFromPoints(points: readonly THREE.Vector3[], closed: boolean, frameMatrix?: THREE.Matrix4): StrokeRecord | null {
    if (points.length < 2) return null;
    const smoothed = smoothSpatialStroke(points, {
      level: this.spatialSettings.smoothingLevel,
      closed
    }).smoothed;
    const record: StrokeRecord = {
      id: this.strokeDoc.nextId,
      name: `Stroke ${this.strokeDoc.count + 1}`,
      originalPoints: smoothed.map((p) => p.clone()),
      radius: this.spatialSettings.tubeDiameterMm / 2,
      color: '#4a90d9',
      smoothingLevel: 0,
      closed,
      // V2.4.5：points 为坐标系局部空间采样 → transform = 提交时刻的坐标系姿态。
      // 渲染几何 = M_commit · P_local（笔尖在手指位置、旋转产生的弧线已含在局部点中）。
      transform: (() => {
        const position = new THREE.Vector3();
        const quaternion = new THREE.Quaternion();
        const scale = new THREE.Vector3(1, 1, 1);
        if (frameMatrix) frameMatrix.decompose(position, quaternion, scale);
        return { position, quaternion, scale };
      })(),
      visible: true,
      locked: false,
      groupId: null,
      creationTimestamp: Date.now()
    };
    this.strokeDoc.add(record);
    // V2.4：若这条笔画是在一次抓轴拖动过程中完成的，记录此刻已累计的旋转；
    // 提交（松手）时它只接受「完成之后」的那部分旋转，避免与采样时已烘焙的坐标系运动重复。
    if (this.axisGrab.grabbedAxis !== null || 1 - Math.abs(this.frameDragDelta.w) > 1e-9) {
      this.dragCreatedRotations.set(record.id, this.frameDragDelta.clone());
    }
    this.afterDocChange(record.id);
    return record;
  }

  private deleteStroke(id: string): void {
    const rec = this.strokeDoc.get(id);
    if (!rec || rec.locked) {
      if (rec?.locked) this.notify('笔画已锁定', 'warning', '先在属性面板解锁再删除。');
      return;
    }
    const modelId = this.strokeModels.get(id);
    this.strokeDoc.remove(id);
    if (modelId) this.strokeModels.delete(id);
    this.strokeEditor?.removeMesh(id);
    if (modelId) { this.modelManager.delete(modelId); }
    this.afterDocChange();
  }

  private setStrokeVisible(id: string, visible?: boolean): void {
    const rec = this.strokeDoc.get(id);
    if (!rec) return;
    const next = visible ?? !rec.visible;
    this.strokeDoc.update(id, { visible: next }, 'toggle visibility');
    this.afterDocChange(id);
  }

  private setStrokeLocked(id: string, locked?: boolean): void {
    const rec = this.strokeDoc.get(id);
    if (!rec) return;
    this.strokeDoc.update(id, { locked: locked ?? !rec.locked }, 'toggle lock');
    this.afterDocChange(id);
  }

  private onStrokeListAction(action: 'groupSelected' | 'ungroupSelected' | 'deleteSelected'): void {
    const ids = this.selection.ids;
    if (ids.length === 0) {
      this.notify('没有选中的笔画', 'warning');
      return;
    }
    if (action === 'groupSelected') {
      const gid = this.strokeDoc.group(ids);
      if (gid) this.notify(`已成组 ${gid}`, 'success', `${ids.length} 条笔画可整体移动/旋转/缩放。`);
    } else if (action === 'ungroupSelected') {
      if (this.strokeDoc.ungroup(ids)) this.notify('已解除分组', 'info');
    } else {
      for (const id of Array.from(ids)) this.deleteStroke(id);
    }
    this.afterDocChange();
  }

  /** 面板参数修改：即时预览（commit=false）→ Mesh 层；提交 → 入撤销栈并重建模型。 */
  private onStrokeParam(
    id: string,
    key: 'radius' | 'smoothingLevel' | 'px' | 'py' | 'pz' | 'rx' | 'ry' | 'rz' | 'sx' | 'sy' | 'sz',
    value: number,
    commit: boolean
  ): void {
    const rec = this.strokeDoc.get(id);
    const mesh = this.strokeEditor?.meshOf(id);
    if (!rec || !mesh || rec.locked) return;
    if (key === 'radius' || key === 'smoothingLevel') {
      if (!commit) return; // 管径/平滑度只在 change 时提交
      if (key === 'radius') {
        this.strokeDoc.update(id, { radius: Math.max(0.2, value / 2) }, 'tube diameter');
      } else {
        this.strokeDoc.update(id, { smoothingLevel: Math.max(0, Math.min(100, Math.round(value))) }, 'smoothing');
      }
      this.afterDocChange(id);
      return;
    }
    // Transform 即时预览（Mesh 层），change 提交时入撤销栈并重建模型
    this.applyTransformPreview(rec, mesh, key, value);
    if (commit) {
      this.strokeDoc.applyTransform(id, rec.transform, 'transform');
      mesh.userData.draftEuler = undefined;
      this.afterDocChange(id);
    }
  }

  /** 把某个轴的值应用到笔画 Transform 并同步 Mesh（不入撤销栈）。 */
  private applyTransformPreview(
    rec: StrokeRecord,
    mesh: THREE.Mesh,
    key: 'px' | 'py' | 'pz' | 'rx' | 'ry' | 'rz' | 'sx' | 'sy' | 'sz',
    value: number
  ): void {
    const t = rec.transform;
    switch (key) {
      case 'px': t.position.x = value; break;
      case 'py': t.position.y = value; break;
      case 'pz': t.position.z = value; break;
      case 'rx': case 'ry': case 'rz': {
        const e = (mesh.userData.draftEuler as THREE.Euler | undefined) ??
          new THREE.Euler().setFromQuaternion(t.quaternion);
        if (key === 'rx') e.x = THREE.MathUtils.degToRad(value);
        if (key === 'ry') e.y = THREE.MathUtils.degToRad(value);
        if (key === 'rz') e.z = THREE.MathUtils.degToRad(value);
        mesh.userData.draftEuler = e;
        t.quaternion.setFromEuler(e);
        break;
      }
      case 'sx': t.scale.x = Math.max(0.05, value); break;
      case 'sy': t.scale.y = Math.max(0.05, value); break;
      case 'sz': t.scale.z = Math.max(0.05, value); break;
    }
    mesh.position.copy(t.position);
    mesh.quaternion.copy(t.quaternion);
    mesh.scale.copy(t.scale);
  }

  private onPropsAction(action: ObjectPropertyAction): void {
    if (action.type === 'param') return;
    const id = this.selection.ids[this.selection.ids.length - 1];
    if (!id) return;
    const rec = this.strokeDoc.get(id);
    if (!rec) return;
    if (action.type === 'delete') { this.deleteStroke(id); return; }
    if (action.type === 'hide') { this.setStrokeVisible(id, undefined); return; }
    if (action.type === 'toggleLock') { this.setStrokeLocked(id, undefined); return; }
    if (action.type === 'duplicate') {
      const copy: StrokeRecord = {
        ...rec,
        id: this.strokeDoc.nextId,
        name: `${rec.name} 副本`,
        originalPoints: rec.originalPoints.map((p) => p.clone()),
        transform: {
          position: rec.transform.position.clone().add(new THREE.Vector3(8, 0, 0)),
          quaternion: rec.transform.quaternion.clone(),
          scale: rec.transform.scale.clone()
        },
        locked: false,
        creationTimestamp: Date.now()
      };
      this.strokeDoc.add(copy);
      this.afterDocChange(copy.id);
      this.selection.select(copy.id);
    }
  }

  private onSelectionChange(ids: readonly string[]): void {
    this.applySelectionVisuals();
    this.renderStrokePanel();
    const last = ids[ids.length - 1];
    if (last) {
      const rec = this.strokeDoc.get(last);
      const mesh = this.strokeEditor?.meshOf(last);
      if (rec && mesh) {
        this.propsPanel.show({
          record: rec,
          position: mesh.position,
          rotationDeg: new THREE.Vector3(
            THREE.MathUtils.radToDeg(mesh.rotation.x),
            THREE.MathUtils.radToDeg(mesh.rotation.y),
            THREE.MathUtils.radToDeg(mesh.rotation.z)
          ),
          scale: mesh.scale
        }, last);
      }
    } else {
      this.propsPanel.clear();
    }
  }

  private pruneSelection(): void {
    const valid = this.selection.ids.filter((id) => this.strokeDoc.get(id));
    if (valid.length !== this.selection.ids.length) this.selection.setIds(valid);
  }

  /** 选中笔画橙色高亮；未选中恢复记录色。 */
  private applySelectionVisuals(): void {
    const editor = this.strokeEditor;
    if (!editor) return;
    for (const rec of this.strokeDoc.all) {
      const mesh = editor.meshOf(rec.id);
      if (!mesh) continue;
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (!mat) continue;
      const selected = this.selection.isSelected(rec.id);
      mat.color.set(selected ? '#f6a54a' : rec.color);
      mat.emissive.set(selected ? 0x33220e : 0x000000);
    }
  }

  private renderStrokePanel(): void {
    this.strokePanel.render(this.strokeDoc);
    this.strokePanel.setSelected(this.selection.ids);
    this.strokePanel.setHover(this.hoverStrokeId);
  }

  private onSpatialSettingChange<K extends keyof SpatialSettings>(key: K, value: SpatialSettings[K]): void {
    this.spatialSettings[key] = value;
    if (key === 'smoothingLevel') {
      const label = document.getElementById('spSmoothLabel');
      if (label) label.textContent = `${this.spatialSettings.smoothingLevel}%`;
    }
    if (key === 'backgroundMaskOpacity') {
      // V2.4.3：背景淡化 0~80% → 遮罩不透明度 0~0.8（纯视觉层，不影响推理输入）。
      this.overlay?.setMaskOpacity(this.spatialSettings.backgroundMaskOpacity / 100);
    }
    if (key === 'handZoomSensitivity' || key === 'handZoomSmoothing' || key === 'handZoomDeadZonePct' ||
        key === 'handZoomMaxGesturePct') {
      // V2.10/10.1：双手距离缩放参数（范围由输入框 min/max 与本处夹紧双保险）。
      const s = this.spatialSettings;
      const sensitivity = Number.isFinite(s.handZoomSensitivity)
        ? Math.min(3, Math.max(0.2, s.handZoomSensitivity)) : 0.6;
      s.handZoomSensitivity = sensitivity;
      const smoothing = Number.isFinite(s.handZoomSmoothing)
        ? Math.min(0.8, Math.max(0.05, s.handZoomSmoothing)) : 0.30;
      s.handZoomSmoothing = smoothing;
      const deadZonePct = Number.isFinite(s.handZoomDeadZonePct)
        ? Math.min(10, Math.max(0, s.handZoomDeadZonePct)) : 2;
      s.handZoomDeadZonePct = deadZonePct;
      const maxGesturePct = Number.isFinite(s.handZoomMaxGesturePct)
        ? Math.min(100, Math.max(10, s.handZoomMaxGesturePct)) : 30;
      s.handZoomMaxGesturePct = maxGesturePct;
      this.handZoom.configure({
        sensitivity,
        smoothingAlpha: smoothing,
        deadZoneRatio: deadZonePct / 100,
        perGestureMaxDelta: maxGesturePct / 100
      });
    }
    if (key === 'handZoomEnabled') {
      // 关闭时复位手势状态机与动画并隐藏指示徽标；已应用的相机缩放保留（视口状态）。
      if (!this.spatialSettings.handZoomEnabled) {
        this.handZoom.reset();
        this.overlay?.setZoomIndicator(false, 100);
      }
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

  /**
   * V2.4.2：右手跟踪丢失时清空瞬态掌宽测量，并要求重新捕获后提供新的有效观测。
   * 只清瞬态状态，不动已完成的深度标定（calibration 是持久状态）。
   */
  private onRightTrackingLost(): void {
    if (this.lastPalmWidth <= 0) return;
    this.lastPalmWidth = 0;
    this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state, 0);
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
      case 'recenter': {
        const q = this.spatialController.frame.quaternion.clone();
        const inv = q.clone().invert();
        this.spatialController.recenter();
        if (1 - Math.abs(q.w) > 1e-9) {
          // 笔画属于坐标系：坐标系归中时，已画内容一起转回初始方位
          this.strokeDoc.rotateAll(inv, 'recenter coordinate frame');
          this.afterDocChange();
          if (this.orientedContours.length > 0 || this.strokeModels.has('plane-auto')) {
            this.rebuildOrientedModel();
          }
        }
        // V2.4.2：归中与抓轴拖动同步（见 syncAxisGrabAfterRecenter）
        this.syncAxisGrabAfterRecenter();
        this.overlay?.setCoordinateFrame(this.spatialController.frame.quaternion);
        this.spatialPreview?.setCoordinateFrame(this.spatialController.frame.quaternion);
        this.notify('坐标系已归中', 'info', '恢复初始 XYZ 方向，已画内容随坐标系一起回到初始方位。');
        break;
      }
    }
  }

  /**
   * V2.4.2：坐标系归中时同步抓轴拖动状态。
   *
   * 归中已把视觉坐标系转回初始姿态，并把已完成笔画一次性逆向旋转 `inv`；
   * 但 `frameDragDelta` 仍保存着归中前累计的拖动旋转，若不清空，松手时
   * `commitFrameRotation()` 会把这段旋转再烘焙一次（二次旋转跳变）。
   * 同时把 AxisGrabController 的虚拟球参考方向按当前捏合点重新锚定，
   * 保证下一帧继续拖动或重新起抓都不会跳变。
   */
  private syncAxisGrabAfterRecenter(): void {
    const dragging = this.axisGrab.grabbedAxis !== null || 1 - Math.abs(this.frameDragDelta.w) > 1e-9;
    if (!dragging) return;
    this.frameDragDelta.identity();
    this.dragCreatedRotations.clear();
    const overlay = this.overlay;
    const origin = overlay?.worldToScreen(new THREE.Vector3(0, 0, 0)) ?? null;
    const left = this.lastBimanualState?.left ?? null;
    let mid: { x: number; y: number } | null = null;
    if (origin && left && left.detected && left.landmarks && left.landmarks.length > 8) {
      const thumb = overlay!.landmarkToScreen(left.landmarks[4].x, left.landmarks[4].y);
      const index = overlay!.landmarkToScreen(left.landmarks[8].x, left.landmarks[8].y);
      mid = { x: (thumb.x + index.x) / 2, y: (thumb.y + index.y) / 2 };
    }
    this.axisGrab.rebaseDragReference(origin, mid, (this.lastBimanualState?.timestamp ?? 0) / 1000);
  }

  private onModelPanelAction(action: ModelPanelAction): void {
    switch (action) {
      case 'undoModel':
        if (this.modelManager.undo()) { this.refreshModelPreview(false); this.renderModelPanel(); }
        break;
      case 'redoModel':
        if (this.modelManager.redo()) { this.refreshModelPreview(false); this.renderModelPanel(); }
        break;
      case 'clearModels':
        this.modelManager.clear();
        this.strokeModels.clear();
        this.refreshModelPreview(false);
        this.renderModelPanel();
        break;
      case 'printCheck': {
        const ids = this.getSelectedExportIds();
        const meshes = this.modelManager.getExportMeshes(ids);
        if (meshes.length === 0) {
          this.modelPanel.setReport('没有勾选可导出的有效模型（在模型列表中勾选要导出的模型）。', false);
          return;
        }
        try {
          const result = this.modelManager.exportStl(undefined, ids);
          const t = result.topology;
          this.modelPanel.setReport(
            `打印检查 PASS · ${result.meshCount} 个模型 · ${t.triangleCount} 三角形\n` +
            `包围盒 ${t.bounds.width.toFixed(2)} × ${t.bounds.height.toFixed(2)} × ${t.bounds.depth.toFixed(2)} mm\n` +
            `封闭 Watertight：${t.watertight ? '是' : '否'} · 边界边 ${t.boundaryEdges} · 非流形边 ${t.nonManifoldEdges} · 退化法线 ${t.degenerateNormals}`,
            t.valid
          );
          this.notify('打印检查通过', 'success', '所有勾选导出的模型均为封闭流形实体。');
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
    const tracker = await this.host.ensureTracker();
    if (!tracker) {
      this.captureActive = false;
      this.toolbar.setCaptureState(false);
      return;
    }
    this.host.stopV1Capture();
    this.captureActive = true;
    this.toolbar.setCaptureState(true);
    this.spatialController.configure({ aspectRatio: cm.aspectRatio });
    const stream = this.host.getVideo().srcObject as MediaStream | null;
    this.overlay?.setVideoSource(stream);
    this.notify('双手识别已开始', 'success', '左手捏住 X / Y / Z 轴拖动旋转坐标系；右手捏合按当前工具执行。');
  }

  stopCapture(): void {
    if (!this.captureActive) return;
    this.captureActive = false;
    this.bimanual.reset();
    this.lastBimanualState = null;
    this.spatialDrawing.finishStroke();
    // 若正抓到一半轴：先把这一段的旋转烘焙进笔画与模型，避免视觉位置与文档不一致
    if (1 - Math.abs(this.frameDragDelta.w) > 1e-9) this.commitFrameRotation();
    this.axisGrab.reset();
    this.handZoom.reset();
    this.overlay?.setZoomIndicator(false, 100);
    this.frameDragDelta.identity();
    this.dragCreatedRotations.clear();
    this.toolbar.setCaptureState(false);
    this.overlay?.setPreviewLine(null);
    this.overlay?.setCursor(null);
    this.overlay?.setBrushTip(null);
    this.overlay?.setHandStates(null, null);
    this.overlay?.setAxisHighlight(null, false);
    this.onRightTrackingLost();
    this.notify('双手识别已结束', 'info', '已保留坐标系方位与已绘制内容。');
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
        // Overlapping strokes on the sketch plane: merge via union and retry once.
        const repair = repairOverlappingContours(this.orientedContours.map((c) => c.points));
        if (repair) {
          const repaired = this.modelManager.addOrientedSketch(
            this.orientedPlane,
            flatRepairContours(repair.polygons).map((c) => ({ id: c.id, points: c.points, closed: true })),
            { thicknessMm: this.host.getSettings().thicknessMm, name: '定向草图实体' }
          );
          if (repaired.valid) {
            this.orientedContours = [];
            this.renderModelPanel();
            this.setMode('model');
            this.notify('定向草图已拉伸成立体', 'success', `重叠线条已自动合并；${repaired.validation!.triangleCount} 个三角形。`);
            return;
          }
          this.modelManager.delete(repaired.id);
        }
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

  /** Unified STL export（按三维模型面板勾选的子集导出）；返回 true 表示由 V2 处理。 */
  exportStl(): boolean {
    this.syncExportSelection();
    const ids = this.getSelectedExportIds();
    const meshes = this.modelManager.getExportMeshes(ids);
    if (meshes.length === 0) {
      if (this.modelManager.count === 0 && this.mode !== 'model') return false;
      this.notify(
        '没有可导出的模型',
        'warning',
        this.modelManager.count === 0
          ? '请先在「空间画布」画一些内容，再到「三维模型」中预览并导出。'
          : '请在「三维模型」的模型列表中勾选至少一个有效模型。'
      );
      return true;
    }
    try {
      const result: StlGroupExportResult = this.modelManager.exportStl(undefined, ids);
      downloadStl(result.bytes, generateStlFilename());
      const t = result.topology;
      this.notify(
        '已导出所选 STL',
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

  // ------------------------------------------------------------------
  // V2.3 左手抓轴：选择 / 旋转坐标系 / 已画笔画与模型联动
  // ------------------------------------------------------------------

  /** 每帧根据左手两指尖位置更新抓轴状态，并在抓取拖动时旋转坐标系。 */
  private updateAxisGrab(left: BimanualState['left'], overlay: CameraOverlayWorkspace | null, nowMs: number): SpatialControllerStatus {
    const frame = this.spatialController.frame;
    const baseStatus: SpatialControllerStatus = { ...frame.status, detected: left.detected, controlActive: false };
    this.lastAxisHover = false;
    if (!overlay) return baseStatus;
    const origin = overlay.worldToScreen(new THREE.Vector3(0, 0, 0));
    if (!origin) return baseStatus;
    // 三轴端点用于命中判定（捏合点靠近哪根轴就抓哪根）
    const endpoints = {} as Record<FrameAxis, { x: number; y: number } | null>;
    const axes: FrameAxis[] = ['x', 'y', 'z'];
    for (const axis of axes) {
      const base = axis === 'x'
        ? new THREE.Vector3(1, 0, 0)
        : axis === 'y'
          ? new THREE.Vector3(0, 1, 0)
          : new THREE.Vector3(0, 0, 1);
      endpoints[axis] = overlay.worldToScreen(base.applyQuaternion(frame.quaternion).normalize().multiplyScalar(FRAME_GIZMO_SIZE));
    }
    let thumb: { x: number; y: number } | null = null;
    let index: { x: number; y: number } | null = null;
    if (left.detected && left.landmarks && left.landmarks.length > 8) {
      thumb = overlay.landmarkToScreen(left.landmarks[4].x, left.landmarks[4].y);
      index = overlay.landmarkToScreen(left.landmarks[8].x, left.landmarks[8].y);
    }
    const res = this.axisGrab.update({
      pinch: left.pinch.pinching,
      thumb,
      index,
      origin,
      endpoints,
      // 左手关键点暂时丢失（仍在 350ms 宽限期内）时：保留已抓住的轴并冻结旋转，
      // 而不是像以前那样一丢帧就释放（V2.3.4）。
      trackingAvailable: left.detected,
      trackingLostForMs: left.detected ? 0 : left.heldMs,
      // V2.5 手势式缩放：不再抑制抓取——捏合在轴附近即真实抓轴（随时可用）；
      // 拖轴期间手势状态机自行复位（axisDragActive），互不干扰。
      grabSuppressed: false,
      timeSec: nowMs / 1000
    });
    if (res.delta) this.applyFrameRotationDelta(res.delta);
    if (res.justReleased) this.commitFrameRotation();
    // V2.6：捏合点是否压在轴上（hover 或已抓住）——捏合缩放遇到轴交互时让位（轴优先）。
    this.lastAxisHover = res.grabbedAxis !== null || res.hoverAxis !== null;
    overlay.setAxisHighlight(res.grabbedAxis ?? res.hoverAxis, res.grabbedAxis !== null);
    return {
      ...this.spatialController.frame.status,
      detected: left.detected,
      controlActive: res.grabbedAxis !== null
    };
  }

  /** 抓轴拖动中的即时旋转：坐标系 + 已画笔画 Mesh + 平面辅助一起转（尚未写入文档）。 */
  private applyFrameRotationDelta(delta: THREE.Quaternion): void {
    const q = delta.clone().normalize();
    this.frameDragDelta.premultiply(q).normalize();
    const next = q.clone().multiply(this.spatialController.frame.quaternion).normalize();
    this.spatialController.frame.setQuaternion(next);
    this.overlay?.setCoordinateFrame(next);
    const editor = this.strokeEditor;
    if (editor) {
      for (const rec of this.strokeDoc.all) {
        const mesh = editor.meshOf(rec.id);
        if (!mesh) continue;
        mesh.position.applyQuaternion(q);
        mesh.quaternion.premultiply(q).normalize();
      }
    }
    this.orientedPlane.setQuaternion(next);
    if (this.drawConstraint === 'plane') this.overlay?.setPlaneHelper(next, true);
  }

  /** 抓轴结束（松开）：把这一段累计旋转一次性烘焙进笔画文档，并重建网格与模型。 */
  private commitFrameRotation(): void {
    const R = this.frameDragDelta.clone();
    this.frameDragDelta.identity();
    const created = new Map(this.dragCreatedRotations);
    this.dragCreatedRotations.clear();
    const angle = 2 * Math.acos(Math.min(1, Math.abs(R.w)));
    if (angle < 1e-5) return;
    // V2.4：拖动期间才完成的笔画只接受「完成之后」的旋转 = R_total · R_atCreation⁻¹
    const perId = new Map<string, THREE.Quaternion>();
    for (const [id, atCreation] of created) {
      perId.set(id, R.clone().multiply(atCreation.clone().invert()).normalize());
    }
    this.strokeDoc.rotateAll(R, 'rotate coordinate frame', perId);
    this.afterDocChange();
    // 2D 平面轮廓实体也跟着坐标系转：按新平面朝向重建实体
    if (this.orientedContours.length > 0 || this.strokeModels.has('plane-auto')) {
      this.rebuildOrientedModel();
    }
  }

  /** Per-frame update; called from the main render loop. */
  tick(now: number): void {
    if (this.disposed) return;
    // V2.4.5：帧间隔用于按时间缩放（帧率无关）；首帧/异常间隔被夹紧。
    const dtSec = this.lastTickNowMs > 0
      ? Math.min(0.1, Math.max(0.0005, (now - this.lastTickNowMs) / 1000))
      : 1 / 60;
    this.lastTickNowMs = now;
    if (this.mode !== 'spatial' && !this.orientedSketchActive) return;
    const tracker = this.host.getTracker();
    const cm = this.host.getCameraManager();
    if (!tracker || !cm.isRunning) return;

    try {
      const settings = this.host.getSettings();
      // V2.4.4：推理与映射使用「当前可见」的视频。iOS Safari 对 display:none 的
      // #cameraVideo（位于隐藏的 V1 视图）不解码 → videoWidth 恒为 0 → 检测永远
      // 返回空帧。空间页里 overlay 的视频可见且播放同一路 MediaStream，用它做
      // 推理输入；overlay 未创建（2D 草图路径）时回退到 host 视频（该视图可见）。
      const inferenceVideo = this.overlay?.videoElement ?? this.host.getVideo();
      const frame = tracker.detectBimanual(inferenceVideo, now, settings.handLossGraceMs);
      const state = this.bimanual.update(frame);
      this.lastBimanualState = state;
      // V2.4.3 诊断：记录 MediaPipe 原始检测（数量 / 标签 / 置信度 / 手腕位置）。
      this.lastRawHands = frame.hands.map((h) => ({
        handedness: h.handedness,
        score: h.handednessConfidence,
        wrist: { x: h.landmarks[0]?.x ?? 0, y: h.landmarks[0]?.y ?? 0 }
      }));
      this.lastRawTimestamp = frame.timestamp;
      if (frame.error) {
        this.notify('手部识别帧异常', 'warning', '已保持当前模型与坐标系；可切换 CPU 后端或降低分辨率。', 4000);
      }
      this.host.getSkeletonOverlay()?.renderHands(frame.hands, settings.mirrorCamera, settings.showSkeleton);

      const active = this.captureActive;
      const left = active ? state.left : { ...state.left, pinch: { ...NO_HAND_STATE, handDetected: state.left.detected } };
      const right = active ? state.right : { ...state.right, pinch: { ...NO_HAND_STATE, handDetected: state.right.detected } };

      // 旧版「左手掌旋转控制」只保留给遗留的定向草图；空间画布改用抓轴交互。
      let controllerStatus: SpatialControllerStatus = this.mode === 'spatial'
        ? { ...this.spatialController.frame.status, detected: left.detected, controlActive: false }
        : this.spatialController.update(left, now);
      // V2.4.1：标定时用与运行时完全相同的函数（归一化图像 landmark + 原始视频像素尺寸）
      // V2.4.2：仅接受来自当前有效右手帧的新测量；右手跟踪丢失时清空瞬态掌宽，
      // 避免「记录参考 / 记录近距」误用上一只手的陈旧数值（已完成的标定不受影响）。
      const video = inferenceVideo;
      const measured = measurePalmWidthPixels(right.landmarks, video.videoWidth, video.videoHeight);
      if (measured !== null && right.detected) {
        this.lastPalmWidth = measured;
      } else if (this.lastPalmWidth > 0) {
        this.onRightTrackingLost();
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
        const overlay = this.overlay;
        if (overlay) {
          // 统一映射随视频分辨率 / 视口尺寸持续刷新
          overlay.updateMapping(inferenceVideo.videoWidth, inferenceVideo.videoHeight);
          overlay.setMirrored(settings.mirrorCamera);
          overlay.setCoordinateFrame(this.spatialController.frame.quaternion);
          // 2D 叠加层：骨架 + 双手捏合点光标（这是唯一把左右手状态喂给叠加层的地方）
          overlay.setHandStates(active ? state.left : null, active ? state.right : null);
          // 工作区边界盒与 z=0 参考可见区域一致（宽度随窗口宽高比自适应，V2.5.1 起
          // 与相机缩放无关），这样屏幕任意位置反投影出的笔画都落在盒子内。
          const visW = this.overlayReferenceWidth(overlay);
          const boxKey = `${visW.toFixed(1)}:${this.spatialSettings.workspaceHeightMm}:${this.spatialSettings.workspaceDepthMm}:${overlay.viewportW().toFixed(0)}x${overlay.viewportH().toFixed(0)}`;
          if (boxKey !== this.lastWorkspaceBoxKey) {
            this.lastWorkspaceBoxKey = boxKey;
            overlay.setWorkspaceBounds(new THREE.Vector3(
              visW,
              this.spatialSettings.workspaceHeightMm,
              this.spatialSettings.workspaceDepthMm
            ));
            overlay.setCoordinateFrame(this.spatialController.frame.quaternion);
          }
        }
        // 左手：拇指+食指捏住 X / Y / Z 轴拖动 → 相对旋转坐标系（原点锁定，三轴整体联动）
        controllerStatus = this.updateAxisGrab(left, overlay, now);
        // V2.10 双手距离缩放（Two-Hand Open-Palm Distance Zoom，连续控制；仅视口操作）：
        //  · 摄像头同时检测到两只手且都张开（Open Palm，不捏合）→ 持续 0.08s 进入缩放模式，
        //    记录 initialSeparation（掌心距离）与 entryZoomPercent（当前缩放百分比）；
        //  · 期间连续控制：双手向外拉开 → 放大；向内压 → 缩小；
        //    targetPercent = entry × (distance/initial)^sensitivity（平滑 + 2% 死区 + 夹紧）；
        //  · 任一手捏合/握拳/离开 → 退出（0.18s 容差防闪烁），重新张开时重新校准基线。
        //  · 右手捏合绘画、左手捏合抓轴时不是张开手 → 天然不参与；缩放激活期间抑制右手绘画。
        //  手保持不动（死区内）→ zoomFactor 恒为 1，相机绝不移动。
        let zoomResult: HandZoomUpdateResult | null = null;
        if (this.spatialSettings.handZoomEnabled && overlay) {
          zoomResult = this.handZoom.update({
            left: left.detected
              ? { detected: true, heldMs: left.heldMs, landmarks: left.landmarks, handednessConfidence: left.handednessConfidence }
              : null,
            right: right.detected
              ? { detected: true, heldMs: right.heldMs, landmarks: right.landmarks, handednessConfidence: right.handednessConfidence }
              : null,
            leftPinching: left.pinch.pinching,
            rightPinching: right.pinch.pinching,
            axisDragActive: this.axisGrab.dragState !== 'IDLE',
            dtSec,
            timeSec: now / 1000,
            // V2.5 画幅修正：张开判定按真实视频宽高比还原各向同性几何，
            // 4:3 / 16:9 摄像头下同一姿势结果一致。
            videoAspect:
              inferenceVideo.videoWidth > 0 && inferenceVideo.videoHeight > 0
                ? inferenceVideo.videoWidth / inferenceVideo.videoHeight
                : undefined,
            // 连续模型：目标缩放百分比相对「激活时刻」的实际缩放（initialScale）。
            cameraZoomPercent: overlay.cameraZoomPercent
          });
          if (zoomResult.zoomFactor !== 1) overlay.zoomByFactor(zoomResult.zoomFactor);
          overlay.setZoomIndicator(zoomResult.pose === 'ACTIVE', overlay.cameraZoomPercent);
        } else {
          this.handZoom.reset();
          overlay?.setZoomIndicator(false, 100);
        }
        // V2.10：双手缩放激活期间抑制右手绘画（规格：进入双手缩放时暂时关闭 Draw Mode，
        // 防止退出容差窗口内右手误起笔）。抑制表现为「右手未捏合」→ 进行中的笔画自然收笔。
        const drawSuppressed = zoomResult !== null && zoomResult.pose === 'ACTIVE';
        // V2.8：会话记录（仅在用户 START 后）按生产推理帧写入；回放沿主循环按壁钟推进。
        if (this.zoomRecorder.isRecording) {
          this.recordZoomFrame(now, dtSec, frame, left, right, zoomResult, inferenceVideo, overlay);
        }
        if (this.zoomReplayer && this.zoomReplayer.isPlaying) {
          this.zoomReplayer.advance(now);
        }
        if (this.zoomRecorderPanel && now - this.lastZoomUiTs > 150) {
          this.lastZoomUiTs = now;
          this.refreshZoomRecorderPanel();
        }
        // V2.4.3 诊断面板刷新（150ms 节流；仅在 ?debugHands=1 时有内容）。
        if (this.handDebugEnabled && now - this.lastUiUpdate > 150) {
          this.updateHandDebugPanel(state);
        }

        // 2D 模式：当前坐标系的 XY 平面即绘图平面，随坐标轴旋转实时跟随
        if (this.drawConstraint === 'plane' && this.activeTool === 'draw') {
          this.planeLocked = true;
          this.orientedPlane.setQuaternion(this.spatialController.frame.quaternion);
          overlay?.setPlaneHelper(this.orientedPlane.quaternion, true);
          this.toolbar.setPlaneLocked(true);
        } else {
          overlay?.setPlaneHelper(null, false);
        }

        const wasPinching = this.rightPinchActive;
        this.rightPinchActive = drawSuppressed ? false : right.pinch.pinching;

        if (this.activeTool === 'draw') {
          if (this.drawConstraint === 'free') {
            // 自由 3D 笔画（V2.4.5 坐标系局部空间记录）：
            //  1) 上一步 updateAxisGrab 已更新当前坐标系 → 先读取 M_current；
            //  2) 右手屏幕笔尖 + 深度 → 指尖世界点 P_hand（相机射线 ∩ 全局深度平面）；
            //  3) 采样点 = M_current⁻¹ · P_hand（局部空间）；渲染 = M_current · 局部点；
            //  → 当前笔尖恒等于手指位置（M·M⁻¹·P = P，满足「画笔末端在我右手」），
            //    已画部分随坐标系旋转，提交后的笔画是由旋转产生的真实 3D 弧线。
            const tipNorm = right.detected ? pinchTip(right.landmarks) : null;
            const tipScreen = tipNorm && overlay ? overlay.landmarkToScreen(tipNorm.x, tipNorm.y) : null;
            const frame = this.spatialController.frame;
            this.currentAxisMatrix.compose(frame.origin, frame.quaternion, new THREE.Vector3(1, 1, 1));
            const video = inferenceVideo;
            // 双手缩放激活期间以「未捏合」的右手进入绘图管线 → 进行中笔画自然收笔、不会新起笔
            const rightForDraw = drawSuppressed
              ? { ...right, pinch: { ...right.pinch, pinching: false } }
              : right;
            const drawStatus = this.spatialDrawing.update(rightForDraw, this.screenAlignedFrame, now, {
              screenTip: tipScreen,
              unprojectAtDepth: overlay
                ? (s, z) => overlay.unprojectScreenAtZ(s.x, s.y, z)
                : undefined,
              axisMatrix: this.currentAxisMatrix,
              videoWidth: video.videoWidth,
              videoHeight: video.videoHeight,
              // 坐标系带动笔尖，采样的世界跳变上限放宽到 120mm 避免快速转动误判断笔
              maxJumpMm: 120
            });
            // 物理指尖标记（2D 屏幕白点）与 3D 笔尖光标（= 指尖世界点，V2.4.5 起两者重合）
            overlay?.setBrushTip(drawStatus.tipScreen);
            overlay?.setCursor(drawStatus.tipWorld);
            // V2.4.5：预览线渲染「局部采样 × 当前坐标系」——旋转时已画部分跟随转动，笔尖钉在手指
            overlay?.setPreviewLine(this.spatialDrawing.previewPointsWorld());
            overlay?.setCursorState(drawStatus.drawing ? 'drawing' : 'idle');
            if (drawStatus.strokeFinished) {
              this.finalizeSpatialStroke(drawStatus.strokeFinished);
            }
            if (now - this.lastUiUpdate > 150) {
              this.lastUiUpdate = now;
              this.handStatus.update(left, right, controllerStatus, drawStatus.depthMm, drawStatus.outOfBounds);
              this.setSpatialHud(
                left, right, controllerStatus,
                drawStatus.drawing ? '右手：绘制中' : '右手：捏合画线',
                drawStatus.tipWorld
                  ? `指尖 (${drawStatus.tipWorld.x.toFixed(1)}, ${drawStatus.tipWorld.y.toFixed(1)}, ${drawStatus.tipWorld.z.toFixed(1)}) mm · 深度 ≈ ${drawStatus.depthMm?.toFixed(1)} mm（估算）`
                  : '指尖 —',
                drawStatus.outOfBounds
              );
              this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state, this.lastPalmWidth);
            }
          } else {
            // 平面约束：右手经「屏幕坐标（拇指+食指中点，平滑后）→ 射线 → 平面求交」在锁定平面上绘图
            let tipScreen: { x: number; y: number } | null = null;
            if (right.detected && right.landmarks && overlay) {
              const tipNorm = pinchTip(right.landmarks);
              if (tipNorm) tipScreen = overlay.landmarkToScreen(tipNorm.x, tipNorm.y);
            }
            // 捏合状态（丢帧宽限期内仍为 true）决定轮廓的开合；短暂丢帧只暂停采点，不提前收笔；
            // 双手缩放激活期间抑制绘画（视为未捏合）。
            const pinching = right.pinch.pinching && !drawSuppressed;
            const drawing = pinching && (tipScreen !== null || this.orientedCurrent.length > 0);
            let brushTipScreen: { x: number; y: number } | null = null;
            if (pinching && !wasPinching) {
              this.orientedCurrent = [];
              this.planeTipFilter.reset(); // 新轮廓：首点用原始位置，不继承上一笔的滤波状态
            }
            if (pinching && tipScreen) {
              const smooth = this.planeTipFilter.filter(tipScreen.x, tipScreen.y, now / 1000);
              this.planeTipScreen = { x: smooth.x, y: smooth.y };
              brushTipScreen = this.planeTipScreen;
              const local = this.planePointFromScreen(this.planeTipScreen.x, this.planeTipScreen.y);
              if (local) {
                const prev = this.orientedCurrent[this.orientedCurrent.length - 1];
                if (!prev || Math.hypot(local.x - prev.x, local.y - prev.y) > 1.2) {
                  this.orientedCurrent.push(local);
                }
              }
            } else if (!pinching) {
              this.planeTipScreen = null;
              this.planeTipFilter.reset();
              if (wasPinching && this.orientedCurrent.length >= 3) {
                this.finishPlaneContour();
              } else if (wasPinching) {
                this.orientedCurrent = [];
              }
            }
            // 平面轮廓实时预览（把局部 2D 点转回世界坐标）
            overlay?.setPreviewLine(
              this.orientedCurrent.length >= 2
                ? this.orientedCurrent.map((p) => this.orientedPlane.toWorld(new THREE.Vector3(p.x, p.y, 0)))
                : null
            );
            overlay?.setCursor(null);
            overlay?.setBrushTip(brushTipScreen);
            overlay?.setCursorState(drawing ? 'drawing' : 'idle');
            if (now - this.lastUiUpdate > 150) {
              this.lastUiUpdate = now;
              this.handStatus.update(left, right, controllerStatus, null, false);
              this.setSpatialHud(
                left, right, controllerStatus,
                drawing ? '右手：平面绘制中' : '右手：就绪',
                `平面轮廓点 ${this.orientedCurrent.length} · 已记录轮廓 ${this.orientedContours.length}`,
                false
              );
              this.spatialSettingsPanel.setCalibration(this.spatialDrawing.depthEstimator.state, this.lastPalmWidth);
            }
          }
        } else if (this.activeTool === 'select' || this.activeTool === 'erase') {
          // 选择 / 擦除：捏合点（拇指+食指中点）屏幕坐标 → hitTest
          let tipScreen: { x: number; y: number } | null = null;
          if (right.detected && right.landmarks && overlay) {
            const tipNorm = pinchTip(right.landmarks);
            if (tipNorm) tipScreen = overlay.landmarkToScreen(tipNorm.x, tipNorm.y);
          }
          overlay?.setCursor(null);
          overlay?.setBrushTip(null);
          let hitId: string | null = null;
          if (tipScreen) {
            hitId = this.hitTestAtScreen(tipScreen.x, tipScreen.y)?.strokeId ?? null;
          }
          this.setHoverStroke(hitId);
          overlay?.setCursorState(hitId ? (this.activeTool === 'select' ? 'hover' : 'lost') : 'idle');
          if (this.activeTool === 'select') {
            if (right.pinch.pinching && !wasPinching && hitId) {
              this.selection.click(hitId, 'replace', this.strokeDoc.all.map((r) => r.id));
            }
          } else if (right.pinch.pinching && !wasPinching && hitId) {
            this.deleteStroke(hitId);
          }
          if (now - this.lastUiUpdate > 150) {
            this.lastUiUpdate = now;
            this.handStatus.update(left, right, controllerStatus, null, false);
            const statusText = hitId
              ? `${this.activeTool === 'select' ? 'Hover' : 'Erase'}: ${this.strokeDoc.get(hitId)?.name ?? hitId}`
              : this.activeTool === 'select' ? '指尖靠近笔画以高亮 · 捏合选中' : '捏合删除命中的笔画';
            this.setSpatialHud(left, right, controllerStatus,
              this.activeTool === 'select' ? '右手：选择' : '右手：擦除', statusText, false);
          }
        }

        if (now - this.lastUiUpdate > 150) {
          const grabbedAxis = this.axisGrab.grabbedAxis;
          const hoverAxis = this.axisGrab.hoverAxis;
          this.spatialWorkspaceBadge.textContent = !this.captureActive
            ? '双手识别未开始 · 点左侧「开始双手识别」'
            : !left.detected
              ? '未检测到左手 — 拇指与食指捏住 X / Y / Z 轴即可抓取并拖动旋转'
              : grabbedAxis
                ? `已抓住 ${grabbedAxis.toUpperCase()} 轴 · 任意方向拖动（上下左右/推拉都可立体旋转）· 原点锁定 · 松开结束`
                : hoverAxis
                  ? `${hoverAxis.toUpperCase()} 轴已高亮 · 保持捏合即可抓住拖动`
                  : this.drawConstraint === 'plane'
                    ? '2D · 锁定 XY 平面（随坐标轴旋转）· 右手捏合画轮廓，左手抓轴改平面朝向'
                    : '3D 自由空间 · 右手捏合画曲线；左手捏住 X / Y / Z 轴拖动旋转坐标系';
          this.spatialWorkspaceBadge.classList.toggle('active', Boolean(grabbedAxis));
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

  // ------------------------------------------------------------------
  // V2.2 空间画布辅助
  // ------------------------------------------------------------------

  private setSpatialHud(
    left: BimanualState['left'],
    right: BimanualState['right'],
    controllerStatus: { controlActive: boolean },
    rightPart: string,
    tipText: string,
    warn: boolean
  ): void {
    const leftPart = !left.detected ? '左手：未检测到' : controllerStatus.controlActive ? '左手：旋转中' : '左手：就绪';
    this.hudEl.textContent = `${leftPart} · ${rightPart}\n${tipText}`;
    this.hudEl.classList.toggle('warn', warn);
    void right;
  }

  /** 屏幕 CSS 像素 → 当前草图平面上一点（射线求交 → 平面局部 2D）。 */
  private planePointFromScreen(px: number, py: number): Point2D | null {
    const overlay = this.overlay;
    if (!overlay) return null;
    const ray = overlay.rayFromScreen(px, py);
    const plane = new THREE.Plane(this.orientedPlane.normal.clone(), 0);
    const hit = new THREE.Vector3();
    if (!ray.ray.intersectPlane(plane, hit)) return null;
    return this.orientedPlane.projectToLocal2D(hit);
  }

  /** 结束当前平面轮廓；有 1 个以上轮廓时自动拉伸为实体（支持孔洞）。 */
  private finishPlaneContour(): void {
    this.orientedContours.push({
      id: `P${this.orientedContours.length + 1}`,
      points: this.orientedCurrent.slice()
    });
    this.orientedCurrent = [];
    this.notify(`已记录第 ${this.orientedContours.length} 个平面轮廓`, 'success', '继续画孔洞或其他轮廓；每完成一笔自动重建成实体。');
    this.rebuildOrientedModel();
  }

  /** 用已记录的全部平面轮廓（外轮廓 + 孔洞）重建定向实体。 */
  private rebuildOrientedModel(): void {
    // 先移除上一次的平面实体
    for (const [strokeId, modelId] of Array.from(this.strokeModels)) {
      if (strokeId.startsWith('plane-')) {
        this.modelManager.delete(modelId);
        this.strokeModels.delete(strokeId);
      }
    }
    if (this.orientedContours.length === 0) return;
    try {
      const doc = this.modelManager.addOrientedSketch(
        this.orientedPlane,
        this.orientedContours.map((c) => ({ id: c.id, points: c.points, closed: true })),
        { thicknessMm: this.host.getSettings().thicknessMm, name: '平面锁定实体' }
      );
      if (!doc.valid) {
        // 重叠轮廓：union 修复后重试一次（保留孔洞语义）
        const repair = repairOverlappingContours(this.orientedContours.map((c) => c.points));
        this.modelManager.delete(doc.id);
        if (repair) {
          const repaired = this.modelManager.addOrientedSketch(
            this.orientedPlane,
            flatRepairContours(repair.polygons).map((c) => ({ id: c.id, points: c.points, closed: true })),
            { thicknessMm: this.host.getSettings().thicknessMm, name: '平面锁定实体' }
          );
          if (repaired.valid) {
            this.strokeModels.set('plane-auto', repaired.id);
            this.refreshModelPreview();
            this.renderModelPanel();
            this.updateExportEnabled();
            this.notify('平面轮廓已拉伸成实体', 'success', `重叠线条已自动合并；${repaired.validation!.triangleCount} 个三角形。`);
            return;
          }
          this.modelManager.delete(repaired.id);
        }
        this.notify('平面轮廓建模失败', 'error', doc.error ?? '几何无效', 6000);
        return;
      }
      this.strokeModels.set('plane-auto', doc.id);
      this.refreshModelPreview();
      this.renderModelPanel();
      this.updateExportEnabled();
      this.notify('平面轮廓已拉伸成实体', 'success', `沿草图平面法线拉伸，${doc.validation!.triangleCount} 个三角形 · Watertight。`);
    } catch (err) {
      this.notify('平面轮廓建模失败', 'error', (err as Error).message, 6000);
    }
  }

  /** 屏幕像素处的笔画命中（Raycaster 优先 + 屏幕投影距离容差）。 */
  private hitTestAtScreen(px: number, py: number, tolerancePx = 15): { strokeId: string; distancePx: number } | null {
    const overlay = this.overlay;
    const editor = this.strokeEditor;
    if (!overlay || !editor) return null;
    const ndc = overlay.screenToNdc(px, py);
    return editor.hitTest(ndc, overlay.camera, tolerancePx, overlay.viewportW(), overlay.viewportH(), (p) => overlay.worldToScreen(p));
  }

  private setHoverStroke(id: string | null): void {
    if (this.hoverStrokeId === id) return;
    this.hoverStrokeId = id;
    this.strokeEditor?.setHover(id);
    this.strokePanel.setHover(id);
  }

  private finalizeSpatialStroke(stroke: { points: THREE.Vector3[]; closed: boolean; radius: number }): void {
    const rec = this.addStrokeFromPoints(stroke.points, stroke.closed, this.currentAxisMatrix);
    if (!rec) {
      this.notify('空间笔迹过短', 'warning', '笔画至少需要 2 个有效点。');
      return;
    }
    const modelId = this.strokeModels.get(rec.id);
    const tri = modelId ? this.modelManager.all.find((d) => d.id === modelId)?.validation?.triangleCount : null;
    this.notify(
      `已记录 ${rec.name}`,
      'success',
      tri ? `实体 ${tri} 个三角形 · Watertight 封闭端盖。可在笔画列表中选择编辑。` : '笔画已加入列表（几何无效时暂不建模）。',
      4000
    );
  }


  /**
   * 刷新「三维模型」tab 的 3D 预览（显示全部有效模型，选中模型高亮）。
   * @param refit 是否自动重新框选视角（进入模型 tab 时 true；列表内切换时 false 保留用户视角）
   */
  private refreshModelPreview(refit = false): void {
    if (this.mode !== 'model') return;
    const preview = this.host.getPreview3D() ?? this.host.ensurePreview3D();
    if (!preview) return;
    const meshes = this.modelManager.getExportMeshes(undefined, this.modelManager.selected?.id ?? null);
    if (meshes.length > 0) {
      preview.setMeshes(meshes, refit);
    } else {
      preview.clearMesh();
    }
  }

  /** 外部（main.ts）订阅的刷新入口：宿主尺寸/布局变化后重绘模型预览。 */
  refreshPreview(): void {
    if (this.mode === 'model') this.refreshModelPreview(false);
  }

  private bindSpatialMouse(): void {
    const container = byId('spatialViewport');
    const toScreen = (event: PointerEvent): { x: number; y: number } | null => {
      const overlay = this.overlay;
      if (!overlay) return null;
      const rect = container.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const toWorld = (event: PointerEvent): THREE.Vector3 | null => {
      const overlay = this.overlay;
      if (!overlay) return null;
      const s = toScreen(event);
      if (!s) return null;
      const ray = overlay.rayFromScreen(s.x, s.y);
      const planeNormal = this.drawConstraint === 'plane'
        ? this.orientedPlane.normal.clone()
        : new THREE.Vector3(0, 0, 1);
      const plane = new THREE.Plane(planeNormal, 0);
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
      const s = toScreen(e);
      if (!s) return;
      if (this.activeTool === 'select') {
        const hit = this.hitTestAtScreen(s.x, s.y);
        const mode = e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : 'replace';
        if (hit) this.selection.click(hit.strokeId, mode, this.strokeDoc.all.map((r) => r.id));
        else if (mode === 'replace') this.selection.select(null);
        return;
      }
      if (this.activeTool === 'erase') {
        const hit = this.hitTestAtScreen(s.x, s.y);
        if (hit) this.deleteStroke(hit.strokeId);
        return;
      }
      // Draw：鼠标备用绘图仅在「双手识别未开始」时可用；识别中画笔只由右手手指执行
      if (this.captureActive) return;
      const p = toWorld(e);
      if (!p) return;
      if (this.drawConstraint === 'plane') {
        this.mousePlaneDrawing = true;
        const local = this.orientedPlane.projectToLocal2D(p);
        this.orientedCurrent = this.orientedCurrent.length === 0 ? [] : this.orientedCurrent;
        const prev = this.orientedCurrent[this.orientedCurrent.length - 1];
        if (!prev || Math.hypot(local.x - prev.x, local.y - prev.y) > 1.5) this.orientedCurrent.push(local);
        this.overlay?.setPreviewLine(
          this.orientedCurrent.map((q) => this.orientedPlane.toWorld(new THREE.Vector3(q.x, q.y, 0)))
        );
      } else {
        this.mouseDrawing = true;
        this.spatialDrawing.strokes.appendPoint(p, e.timeStamp);
        this.overlay?.setPreviewLine(this.spatialDrawing.strokes.current?.points ?? null);
      }
      try { (e.target as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    container.addEventListener('pointermove', (e) => {
      const s = toScreen(e);
      if (!s) return;
      if (this.activeTool === 'select') {
        const hit = this.hitTestAtScreen(s.x, s.y);
        this.setHoverStroke(hit?.strokeId ?? null);
        return;
      }
      if (this.mousePlaneDrawing) {
        const p = toWorld(e);
        if (!p) return;
        const local = this.orientedPlane.projectToLocal2D(p);
        const prev = this.orientedCurrent[this.orientedCurrent.length - 1];
        if (prev && Math.hypot(local.x - prev.x, local.y - prev.y) <= 1.5) return;
        this.orientedCurrent.push(local);
        this.overlay?.setPreviewLine(
          this.orientedCurrent.map((q) => this.orientedPlane.toWorld(new THREE.Vector3(q.x, q.y, 0)))
        );
        return;
      }
      if (!this.mouseDrawing) return;
      const p = toWorld(e);
      if (!p) return;
      const prev = this.spatialDrawing.strokes.current?.points;
      if (prev && prev.length > 0 && prev[prev.length - 1].distanceTo(p) < 1.2) return;
      this.spatialDrawing.strokes.appendPoint(p, e.timeStamp);
      this.overlay?.setPreviewLine(this.spatialDrawing.strokes.current?.points ?? null);
    });
    const end = () => {
      if (this.mousePlaneDrawing) {
        this.mousePlaneDrawing = false;
        this.overlay?.setPreviewLine(null);
        if (this.orientedCurrent.length >= 3) this.finishPlaneContour();
        else this.orientedCurrent = [];
        return;
      }
      if (!this.mouseDrawing) return;
      this.mouseDrawing = false;
      const finished = this.spatialDrawing.finishStroke();
      this.overlay?.setPreviewLine(null);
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

  // ------------------------------------------------------------------
  // V2.8 缩放会话记录 / 导出 / 回放
  // ------------------------------------------------------------------

  /** 供诊断 / 测试访问记录器（不暴露到正常 UI）。 */
  get zoomSessionRecorder(): ZoomSessionRecorder {
    return this.zoomRecorder;
  }

  /** 当前回放引擎（未加载会话为 null）。 */
  get zoomSessionReplayer(): ZoomSessionReplayer | null {
    return this.zoomReplayer;
  }

  /** 显式开始记录（用户点 START / 测试调用）：只记录元数据，不采集图像。 */
  startZoomRecording(opts: { source?: ZoomSessionSource; scenarioTag?: string } = {}): void {
    const video = this.overlay?.videoElement ?? this.host.getVideo();
    const settings = this.host.getSettings();
    const cm = this.host.getCameraManager();
    const w = video && Number.isFinite(video.videoWidth) ? video.videoWidth : 0;
    const h = video && Number.isFinite(video.videoHeight) ? video.videoHeight : 0;
    const config: ZoomSessionConfigSnapshot = {
      pinch: {
        startThreshold: settings.pinchStartThreshold,
        releaseThreshold: settings.pinchReleaseThreshold,
        aspectRatio: cm.aspectRatio,
        smoothing: settings.pinchSmoothing,
        stabilizeFrames: settings.pinchStabilizeFrames,
        graceMs: settings.handLossGraceMs
      },
      handLossGraceMs: settings.handLossGraceMs,
      mirrorCamera: settings.mirrorCamera,
      filter: { minCutoff: settings.minCutoff, beta: settings.beta, dCutoff: settings.dCutoff },
      captureActive: this.captureActive,
      handZoom: this.handZoom.getConfig()
    };
    this.zoomRecorder.start({
      source: opts.source ?? 'DESKTOP_WEBCAM',
      scenarioTag: opts.scenarioTag ?? 'unspecified',
      videoWidth: w,
      videoHeight: h,
      videoAspect: w > 0 && h > 0 ? w / h : 0,
      nominalFrameRate: this.readNominalFrameRate(video),
      config
    });
    this.lastZoomUiTs = 0;
    this.refreshZoomRecorderPanel();
  }

  stopZoomRecording(): void {
    this.zoomRecorder.stop();
    this.refreshZoomRecorderPanel();
  }

  /** 组装并导出当前记录（返回导出文本；无记录时抛错）。 */
  exportZoomRecording(ext: 'json' | 'csv', download = true): string {
    if (this.zoomRecorder.frames.length === 0) {
      if (download) this.notify('没有可导出的记录', 'info', '请先点 START 采集会话。', 3000);
      return '';
    }
    const text = ext === 'json' ? this.zoomRecorder.exportJson() : this.zoomRecorder.exportCsv();
    if (download) {
      const file = this.zoomRecorder.suggestFileName(ext);
      const mime = ext === 'json' ? 'application/json' : 'text/csv;charset=utf-8';
      const ok = downloadTextFile(file, text, mime);
      if (ok) this.notify(`已导出 ${file}`, 'success', '文件仅保存在本机（不含图像）。', 3000);
      else this.notify('导出失败', 'warning', '当前环境不支持本地下载。', 3000);
    }
    return text;
  }

  /** 加载 JSON 会话并创建回放引擎（经生产管线重放）。返回 replayer 或 null（格式错误）。 */
  loadZoomReplay(text: string, fileName = 'session.json'): ZoomSessionReplayer | null {
    this.zoomReplayFileName = fileName;
    try {
      const session = parseZoomSession(text);
      this.zoomReplayer = new ZoomSessionReplayer(session);
      this.zoomReplayError = null;
    } catch (err) {
      this.zoomReplayer = null;
      this.zoomReplayError = String((err as Error)?.message ?? err);
    }
    this.refreshZoomRecorderPanel();
    return this.zoomReplayer;
  }

  private refreshZoomRecorderPanel(): void {
    const panel = this.zoomRecorderPanel;
    if (!panel) return;
    panel.updateRecorder(this.zoomRecorder.getInfo());
    const r = this.zoomReplayer;
    if (!r) {
      panel.updateReplay({ loaded: false, error: this.zoomReplayError });
      return;
    }
    panel.updateReplay({
      loaded: true,
      fileName: this.zoomReplayFileName,
      playing: r.isPlaying,
      frame: r.lastFrameInfo(),
      report: r.report(),
      error: this.zoomReplayError
    });
  }

  private readNominalFrameRate(video: HTMLVideoElement | null | undefined): number | null {
    try {
      const stream = (video?.srcObject ?? null) as MediaStream | null;
      const track = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks()[0] : undefined;
      const fps = track && typeof track.getSettings === 'function' ? track.getSettings().frameRate : undefined;
      return typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? fps : null;
    } catch {
      return null;
    }
  }

  private toRecordedHand(
    role: RecordedRole,
    handedness: RecordedHandedness,
    h: BimanualState['left'] | BimanualState['right'],
    aspect: number
  ): RecordedHandFrame {
    const lm = h.detected && h.landmarks && h.landmarks.length >= 21 ? h.landmarks : null;
    let bbox: { width: number; height: number } | null = null;
    let palmScale: number | null = null;
    if (lm) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of lm) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      if (Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY)) {
        bbox = { width: maxX - minX, height: maxY - minY };
      }
      palmScale = Math.hypot((lm[5].x - lm[17].x) * aspect, lm[5].y - lm[17].y);
    }
    const pinchDist = h.pinch && Number.isFinite(h.pinch.normalizedDistance) ? h.pinch.normalizedDistance : null;
    return {
      role,
      handedness,
      landmarks: lm ? lm.map((p) => ({ x: p.x, y: p.y, z: p.z })) : null,
      confidence: h.detected && Number.isFinite(h.handednessConfidence) ? h.handednessConfidence : null,
      detected: h.detected,
      tracking: h.tracking,
      heldMs: Number.isFinite(h.heldMs) ? h.heldMs : null,
      pinching: Boolean(h.pinch?.pinching),
      pinchNormalizedDistance: pinchDist,
      boundingBox: bbox,
      palmScale
    };
  }

  /** 记录一帧：完全来自生产帧处理结果（不新增测量、不修改数值）。 */
  private recordZoomFrame(
    now: number,
    dtSec: number,
    bimanualFrame: BimanualFrame,
    left: BimanualState['left'],
    right: BimanualState['right'],
    zoomResult: HandZoomUpdateResult | null,
    video: HTMLVideoElement,
    overlay: CameraOverlayWorkspace | null
  ): void {
    const w = video && Number.isFinite(video.videoWidth) ? video.videoWidth : 0;
    const h = video && Number.isFinite(video.videoHeight) ? video.videoHeight : 0;
    const aspect = w > 0 && h > 0 ? w / h : 0;
    const aspectForPalm = aspect > 0 ? aspect : 4 / 3;
    // V2.8：<video> 元数据可能在 START 之后才就绪 → 补全记录元数据中的缺失测量
    if (w > 0 && h > 0) {
      const cfg = this.zoomRecorder.startConfig;
      const needFps = Boolean(cfg && cfg.nominalFrameRate === null);
      this.zoomRecorder.noteVideoSource({
        videoWidth: w,
        videoHeight: h,
        videoAspect: aspect,
        nominalFrameRate: needFps ? this.readNominalFrameRate(video) : null
      });
    }
    const snap = this.handZoom.debugSnapshot();
    const inferenceHands: RecordedInferenceHand[] = bimanualFrame.hands.map((hand) => ({
      handedness: hand.handedness === 'Left' ? 'LEFT' : hand.handedness === 'Right' ? 'RIGHT' : 'UNKNOWN',
      confidence: Number.isFinite(hand.handednessConfidence) ? hand.handednessConfidence : null,
      landmarks: hand.landmarks.map((p) => ({ x: p.x, y: p.y, z: p.z }))
    }));
    let validFrame = false;
    let rejectedReason: string | null = null;
    if (zoomResult) {
      // V2.10：有效手势帧 = 双手都张开且几何可信（separation 有值）。
      validFrame = zoomResult.separation !== null;
      if (!validFrame) {
        const dragging = this.axisGrab.dragState !== 'IDLE';
        if (dragging) {
          rejectedReason = 'axis-drag';
        } else if (snap.rejected) {
          rejectedReason = snap.rejected;
        } else if (!left.detected || !right.detected) {
          const held = (left.detected && left.tracking === 'held') || (right.detected && right.tracking === 'held');
          rejectedReason = held ? 'hand-stale-held' : 'hand-lost';
        } else if (left.pinch.pinching || right.pinch.pinching) {
          rejectedReason = 'hand-pinching';
        } else {
          rejectedReason = zoomResult.pose === 'INACTIVE' ? 'not-open-both' : (snap.rejected ?? zoomResult.resetReason ?? null);
        }
      } else {
        rejectedReason = snap.rejected;
      }
    } else {
      rejectedReason = 'zoom-disabled';
    }
    const rec: ZoomFrameRecord = {
      timestampMs: now,
      inferenceTimestampMs: bimanualFrame.timestamp,
      deltaTimeMs: dtSec * 1000,
      videoAspect: aspect,
      frameStale: bimanualFrame.stale,
      frameHeldMs: bimanualFrame.heldMs,
      frameError: bimanualFrame.error,
      inferenceHands,
      hands: [
        this.toRecordedHand('LEFT', 'LEFT', left, aspectForPalm),
        this.toRecordedHand('RIGHT', 'RIGHT', right, aspectForPalm)
      ],
      rawPinchDistance: zoomResult ? zoomResult.pinchDistance : null,
      filteredPinchDistance: null,
      separationPalmWidths: zoomResult ? zoomResult.separation : null,
      bothHandsOpen: zoomResult ? zoomResult.separation !== null : false,
      currentPose: zoomResult ? zoomResult.pose : 'INACTIVE',
      currentPhase: zoomResult ? zoomResult.phase : 'IDLE',
      phaseDurationMs: zoomResult ? zoomResult.motionMs : 0,
      endpointDwellMs: zoomResult ? zoomResult.dwellMs : 0,
      lastCompletedPhaseMs: snap.lastPhaseMs,
      validFrame,
      rejectedReason,
      axisHover: this.lastAxisHover,
      axisDragActive: this.axisGrab.dragState !== 'IDLE',
      gestureEventCount: zoomResult ? zoomResult.gestureEventCount : 0,
      acceptedZoomCommandCount: zoomResult ? zoomResult.zoomCommandCount : 0,
      animationActive: zoomResult ? zoomResult.animating : false,
      gestureEvent: zoomResult ? zoomResult.event : null,
      eventSequenceId: zoomResult ? zoomResult.sequenceId : 0,
      cameraZoomFactor: zoomResult ? zoomResult.zoomFactor : 1,
      cameraZoomPercent: overlay ? overlay.cameraZoomPercent : null
    };
    this.zoomRecorder.recordFrame(rec);
  }

  private notify(title: string, type: 'info' | 'success' | 'warning' | 'error', detail?: string, ms = 4000): void {
    this.host.notify(title, type, detail, ms);
  }

  dispose(): void {
    this.disposed = true;
    this.zoomRecorderPanel?.dispose();
    this.zoomRecorderPanel = null;
    if (this.zoomRecorder.isRecording) this.zoomRecorder.stop();
    this.spatialPreview?.dispose();
    this.modelManager.dispose();
  }
}
