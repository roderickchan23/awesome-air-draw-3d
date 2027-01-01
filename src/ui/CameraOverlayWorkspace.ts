import * as THREE from 'three';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { CameraOverlayMapper } from '../spatial/CameraOverlayMapper';
import { CameraProjection } from '../spatial/CameraProjection';
import { CAMERA_MIN_FACTOR, CAMERA_MAX_FACTOR } from '../spatial/HandZoomController';
import { createAxisGizmo, FRAME_GIZMO_SIZE, AXIS_BASE_COLORS, AXIS_HIGHLIGHT_COLORS, type FrameAxis } from '../spatial/CoordinateFrame';
import type { HandRuntimeState } from '../camera/HandStateManager';

/**
 * Camera Overlay Workspace — V2.2 核心渲染层。
 *
 * DOM 层级（自下而上）：
 *   z0  overlay-video     摄像头实时画面（object-fit: cover）
 *   z1  overlay-white-mask 白色半透明遮罩（背景淡化，V2.4.3；纯视觉层，不参与推理）
 *   z2  three canvas      透明 WebGL 画布（alpha: true, clearColor 0）
 *   z3  overlay-canvas    2D 手部骨架 / 指尖光标 / 左手坐标轴指示
 *   z6  hand-debug-panel  手部追踪诊断面板（?debugHands=1，V2.4.3）
 *   z10 状态徽标等交互 UI（由 V2Controller 管理）
 *
 * 统一坐标映射：视频层、2D 叠加层、Three 相机（NDC）全部经
 * CameraOverlayMapper 计算，杜绝 object-fit cover 裁剪导致的指针错位。
 */
export class CameraOverlayWorkspace {
  readonly mapper = new CameraOverlayMapper();
  readonly projection: CameraProjection;
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;

  private readonly container: HTMLElement;
  private readonly video: HTMLVideoElement;
  private readonly overlay2d: HTMLCanvasElement;
  private readonly overlayCtx: CanvasRenderingContext2D;
  private readonly resizeObserver: ResizeObserver;
  private frameId = 0;
  private disposed = false;

  private mirrored = false;
  private showSkeleton = true;
  private overlayOpacity = 0.9;
  /** V2.4.3：白色相机遮罩元素与当前不透明度（默认 55%，上限 80%）。 */
  private maskEl: HTMLElement | null = null;
  private _maskOpacity = 0.55;

  private previewLine: Line2 | null = null;
  private previewMaterial: LineMaterial | null = null;
  /** 预览线上次提交的点数与首尾点，相同则跳过重建（tick 每帧都会调用 setPreviewLine）。 */
  private previewCount = 0;
  private previewFirst = new THREE.Vector3();
  private previewLast = new THREE.Vector3();
  private cursorMesh: THREE.Mesh | null = null;
  private frameGizmo: THREE.Group | null = null;
  private planeHelper: THREE.Group | null = null;
  private workspaceBox: THREE.Box3Helper | null = null;
  private strokesGroup: THREE.Group;

  /** 当前逐帧手部状态（由 V2Controller 每帧喂入，2D 层负责绘制）。 */
  private leftHand: HandRuntimeState | null = null;
  private rightHand: HandRuntimeState | null = null;
  /** 左手抓轴高亮状态：悬停候选 or 已抓住。 */
  private axisHighlight: { axis: FrameAxis | null; grabbed: boolean } = { axis: null, grabbed: false };
  /** 指尖光标状态色：idle / hover / drawing / selected / lost。 */
  private cursorState: 'idle' | 'hover' | 'drawing' | 'selected' | 'lost' = 'idle';
  /** 右手笔尖的屏幕落点（平滑后的捏合中点，CSS px）；优先于原始 landmark 中点绘制。 */
  private brushTip: { x: number; y: number } | null = null;
  readonly workspaceWidthMm: number;
  readonly workspaceHeightMm: number;
  readonly workspaceDepthMm: number;
  /** 构造时的相机基准距离（= 工作区深度）；五指缩放的 100% 参考点（V2.4.5）。 */
  readonly baseCameraDistance: number;
  private zoomBadge: HTMLDivElement | null = null;
  private zoomBadgeActive = false;

  constructor(
    container: HTMLElement,
    options: {
      workspaceWidthMm: number;
      workspaceHeightMm: number;
      workspaceDepthMm: number;
      fovDeg?: number;
    }
  ) {
    this.container = container;
    this.workspaceWidthMm = options.workspaceWidthMm;
    this.workspaceHeightMm = options.workspaceHeightMm;
    this.workspaceDepthMm = options.workspaceDepthMm;
    container.classList.add('overlay-workspace');
    container.innerHTML = `
      <video class="overlay-video" autoplay playsinline muted></video>
      <div class="overlay-white-mask"></div>
      <div class="overlay-three-host"></div>
      <canvas class="overlay-hand-canvas"></canvas>
    `;
    this.video = container.querySelector('.overlay-video')!;
    this.overlay2d = container.querySelector('.overlay-hand-canvas')!;
    this.overlayCtx = this.overlay2d.getContext('2d')!;
    const threeHost = container.querySelector('.overlay-three-host')!;
    this.maskEl = container.querySelector('.overlay-white-mask');
    this.maskEl?.style.setProperty('opacity', String(this._maskOpacity));

    // --- 透明 WebGL 渲染器（绝不遮住摄像头画面） ---
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    threeHost.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = null; // 关键：透明背景

    this.scene.add(new THREE.AmbientLight(0xffffff, 1.7));
    const key = new THREE.DirectionalLight(0xffffff, 2.0);
    key.position.set(0, 120, 200);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xb8d4f0, 0.8);
    fill.position.set(-140, -60, 120);
    this.scene.add(fill);

    // --- 三维相机：针孔近似，摄像头位于工作区前方 ---
    // dist = 深度边界 → fovY = 2·atan((H/2)/dist)，使虚拟相机透视与
    // 摄像头画面粗略匹配（真实内参未知，属文档化的近似投影）。
    const dist = Math.max(options.workspaceDepthMm, 60);
    this.baseCameraDistance = dist;
    const fovYRad = 2 * Math.atan(options.workspaceHeightMm / 2 / dist);
    const fovDeg = THREE.MathUtils.radToDeg(fovYRad);
    this.camera = new THREE.PerspectiveCamera(
      Math.min(fovDeg, 100),
      this.aspect(),
      1,
      4000
    );
    this.camera.position.set(0, 0, dist);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateProjectionMatrix();
    this.projection = new CameraProjection(this.aspect(), { fovDeg: Math.min(fovDeg, 100) });

    this.strokesGroup = new THREE.Group();
    this.strokesGroup.name = 'strokeMeshes';
    this.scene.add(this.strokesGroup);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.syncOverlaySize();
    this.resize();
    this.animate();
  }

  /** 场景中承载笔画 Mesh 的分组（SpatialStrokeEditor 直接往里加）。 */
  get strokesRoot(): THREE.Group {
    return this.strokesGroup;
  }

  /** 视口 CSS 宽高比。 */
  private aspect(): number {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    return w / h;
  }

  /** 视口 CSS 宽度（hitTest 屏幕投影距离检测用）。 */
  viewportW(): number {
    return Math.max(1, this.container.clientWidth);
  }

  /** 视口 CSS 高度。 */
  viewportH(): number {
    return Math.max(1, this.container.clientHeight);
  }

  /** 绑定/解绑摄像头流（共享 V1 CameraManager 的 MediaStream，不重复开摄像头）。 */
  setVideoSource(stream: MediaStream | null): void {
    // tick() 每帧都会以同一个 stream 调用：源未变化时直接返回，
    // 避免每帧重复赋值 srcObject（打断解码）与反复触发 play()。
    if (this.video.srcObject === stream) return;
    this.video.srcObject = stream;
    if (stream) {
      // iOS Safari：srcObject 赋值后 autoplay 偶发不触发，主动踢一次播放（muted+playsinline 免手势）。
      void this.video.play().catch(() => {
        // 忽略启动瞬间的 AbortError；'playing' 事件到达前由 hasVideo 守卫兜底
      });
    }
  }

  /**
   * 空间画布页当前可见的视频元素。
   * V2.4.4：iOS Safari 对 display:none 的视频不解码（readyState 停留在 HAVE_METADATA、
   * videoWidth=0），因此 MediaPipe 推理与坐标映射必须使用本可见视频，而不是
   * 位于隐藏的 view-camera-draw 里的 #cameraVideo（桌面 Chrome 不受此限制）。
   */
  get videoElement(): HTMLVideoElement {
    return this.video;
  }

  get hasVideo(): boolean {
    return this.video.srcObject !== null && this.video.videoWidth > 0;
  }

  setMirrored(v: boolean): void {
    this.mirrored = v;
    this.video.classList.toggle('mirrored', v);
  }

  setShowSkeleton(v: boolean): void {
    this.showSkeleton = v;
  }

  setOverlayOpacity(v: number): void {
    this.overlayOpacity = Math.max(0.2, Math.min(1, v));
  }

  /**
   * V2.4.3：白色半透明相机遮罩（「背景淡化」）。
   * 纯 CSS 视觉层，位于视频之上、WebGL 笔画 / 坐标轴与 2D 手部骨架之下；
   * `pointer-events: none`，不拦截任何交互，也不修改 MediaPipe 的推理输入
   * （HandTracker 始终直接消费 `<video>` 元素的原始解码帧）。
   * @param v 不透明度 0~0.8（0 = 关闭；不允许全不透明以免遮住手部）。
   */
  setMaskOpacity(v: number): void {
    this._maskOpacity = Math.max(0, Math.min(0.8, Number.isFinite(v) ? v : 0.55));
    if (this.maskEl) this.maskEl.style.opacity = String(this._maskOpacity);
  }

  get maskElement(): HTMLElement | null {
    return this.maskEl;
  }

  get maskOpacity(): number {
    return this._maskOpacity;
  }

  /**
   * 每帧（或 resize / 视频尺寸变化时）刷新统一映射。
   * 使用视频原始分辨率 + 视口 CSS 尺寸 + object-fit: cover 计算。
   */
  /** 叠加层 2D canvas 的像素比（封顶 2，与 WebGL 渲染器一致）。 */
  private overlayDpr(): number {
    return Math.min(window.devicePixelRatio || 1, 2);
  }

  /**
   * 同步 2D 叠加层 canvas 的像素尺寸（仅当尺寸变化时才赋值）。
   * 关键：给 canvas.width/height 赋值（即使数值不变）会清空画布并重置上下文状态；
   * 若每帧无条件赋值，tick 里的 updateMapping 会在 animate 画完骨架之后把画布清掉 → 手部线条消失。
   */
  private syncOverlaySize(): void {
    const cssW = Math.max(1, this.container.clientWidth);
    const cssH = Math.max(1, this.container.clientHeight);
    const dpr = this.overlayDpr();
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);
    if (this.overlay2d.width !== w) this.overlay2d.width = w;
    if (this.overlay2d.height !== h) this.overlay2d.height = h;
    const styleW = `${cssW}px`;
    const styleH = `${cssH}px`;
    if (this.overlay2d.style.width !== styleW) this.overlay2d.style.width = styleW;
    if (this.overlay2d.style.height !== styleH) this.overlay2d.style.height = styleH;
    if (this.previewMaterial) this.previewMaterial.resolution.set(cssW, cssH);
  }

  updateMapping(videoW: number, videoH: number): void {
    this.mapper.update(
      Math.max(1, this.container.clientWidth),
      Math.max(1, this.container.clientHeight),
      Math.max(1, videoW),
      Math.max(1, videoH),
      'cover',
      this.mirrored
    );
    this.syncOverlaySize();
  }

  /** 归一化 landmark → 视口 CSS 像素（统一出口）。 */
  landmarkToScreen(nx: number, ny: number): { x: number; y: number } {
    return this.mapper.landmarkToScreen(nx, ny);
  }

  /** 视口 CSS 像素 → NDC。 */
  screenToNdc(px: number, py: number): { x: number; y: number } {
    return this.mapper.screenToNdc(px, py);
  }

  /** 世界坐标 → 视口 CSS 像素（供 hitTest 的屏幕投影距离检测）。 */
  worldToScreen(p: THREE.Vector3): { x: number; y: number } | null {
    const v = p.clone().project(this.camera);
    if (v.z < -1 || v.z > 1) return null;
    return {
      x: ((v.x + 1) / 2) * this.container.clientWidth,
      y: ((1 - v.y) / 2) * this.container.clientHeight
    };
  }

  /** 从屏幕像素发射拾取射线（Raycaster 用）。 */
  rayFromScreen(px: number, py: number): THREE.Raycaster {
    const ndc = this.screenToNdc(px, py);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), this.camera);
    return ray;
  }

  /**
   * 屏幕 CSS 像素 + 世界 z 深度 → 相机空间（= 世界）坐标。
   * 该点经当前相机投影后严格回到 (px, py)，用于让笔迹 / 光标在屏幕上贴住指尖。
   */
  unprojectScreenAtZ(px: number, py: number, worldZ: number): THREE.Vector3 | null {
    const ray = this.rayFromScreen(px, py).ray;
    if (Math.abs(ray.direction.z) < 1e-6) return null;
    const t = (worldZ - ray.origin.z) / ray.direction.z;
    if (!(t > 1e-3) || !Number.isFinite(t)) return null;
    return ray.origin.clone().addScaledVector(ray.direction, t);
  }

  /** z=0 平面上视口可见的世界宽度（mm）；随容器宽高比变化。 */
  visibleWidthAtZ0(): number {
    const viewH = 2 * Math.abs(this.camera.position.z) * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    return viewH * this.aspect();
  }

  /**
   * V2.5.1：基准相机距离（100% 缩放）下 z=0 平面的可见世界宽度。
   * 工作区边界盒 X 尺寸必须用该值（缩放无关）——相机 dolly 只是视口变化，
   * 绝不能反馈到坐标系几何：此前边界盒用 visibleWidthAtZ0()（当前相机 z），
   * 缩放改变相机距离 → 边界盒 X 单独伸缩、Y/Z 不变 → 非均匀变形。
   */
  referenceVisibleWidthAtZ0(): number {
    const viewH = 2 * this.baseCameraDistance * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    return viewH * this.aspect();
  }

  // ------------------------------------------------------------------
  // V2.5.1 诊断（?debugHands=1）：坐标系几何与相机只读快照
  // ------------------------------------------------------------------

  /** 工作区边界盒世界尺寸 [x,y,z]（无盒时 null）。 */
  workspaceBoxDimensions(): [number, number, number] | null {
    if (!this.workspaceBox) return null;
    const s = this.workspaceBox.box.getSize(new THREE.Vector3());
    return [s.x, s.y, s.z];
  }

  /** 坐标系 gizmo 的局部缩放 [x,y,z]（正常恒为 1,1,1）与边界盒 quaternion。 */
  coordinateFrameDebug(): {
    gizmoScale: [number, number, number];
    boxQuaternion: [number, number, number, number] | null;
  } {
    const gs = this.frameGizmo ? this.frameGizmo.scale : null;
    const bq = this.workspaceBox ? this.workspaceBox.quaternion : null;
    return {
      gizmoScale: gs ? [gs.x, gs.y, gs.z] : [1, 1, 1],
      boxQuaternion: bq ? [bq.x, bq.y, bq.z, bq.w] : null
    };
  }

  // ------------------------------------------------------------------
  // V2.4.5 五指缩放：相机 dolly（视口操作，不改世界坐标 / 笔画 / 导出）
  // ------------------------------------------------------------------

  /** 当前相机距离（mm）。 */
  get cameraDistance(): number {
    return this.camera.position.z;
  }

  /** 当前缩放百分比（基准距离 ÷ 当前距离；>100% = 放大）。 */
  get cameraZoomPercent(): number {
    const pct = (this.baseCameraDistance / Math.max(1e-6, this.camera.position.z)) * 100;
    return Math.max(1, Math.min(999, pct));
  }

  /**
   * 相机距离乘以 factor（<1 放大 / >1 缩小），夹紧在
   * [base×CAMERA_MIN_FACTOR, base×CAMERA_MAX_FACTOR]。每帧由五指缩放调用。
   */
  zoomByFactor(factor: number): void {
    if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
    const min = this.baseCameraDistance * CAMERA_MIN_FACTOR;
    const max = this.baseCameraDistance * CAMERA_MAX_FACTOR;
    const z = THREE.MathUtils.clamp(this.camera.position.z * factor, min, max);
    if (Math.abs(z - this.camera.position.z) <= 1e-9) return;
    this.camera.position.z = z;
    this.camera.updateMatrixWorld();
  }

  /** 缩放复位到基准（100%）。 */
  resetCameraZoom(): void {
    this.camera.position.z = this.baseCameraDistance;
    this.camera.updateMatrixWorld();
  }

  /**
   * 五指缩放指示徽标（左上角，样式与 capture-badge 一致；不拦截任何事件）。
   * active=false 时隐藏。
   */
  setZoomIndicator(active: boolean, zoomPercent: number): void {
    if (!this.zoomBadge) {
      this.zoomBadge = document.createElement('div');
      this.zoomBadge.className = 'zoom-badge';
      this.container.appendChild(this.zoomBadge);
    }
    const show = active && Number.isFinite(zoomPercent);
    this.zoomBadge.textContent = show ? `左手五指缩放 · ${Math.round(zoomPercent)}%` : '';
    this.zoomBadge.classList.toggle('active', show);
    this.zoomBadge.style.display = show ? 'block' : 'none';
    this.zoomBadgeActive = show;
  }

  get zoomIndicatorActive(): boolean {
    return this.zoomBadgeActive;
  }

  // ------------------------------------------------------------------
  // 场景内容
  // ------------------------------------------------------------------

  /**
   * 绘制中的实时预览线（3D 笔画 / 2D 平面轮廓）。
   * 用 Line2 屏幕空间粗线（5px），而不是 THREE.Line（WebGL 恒为 1px 细线，看不清）。
   */
  setPreviewLine(points: readonly THREE.Vector3[] | null): void {
    if (!points || points.length < 2) {
      if (this.previewLine) this.previewLine.visible = false;
      this.previewCount = 0;
      return;
    }
    if (!this.previewLine) {
      this.previewMaterial = new LineMaterial({
        color: 0x2fd37a,
        linewidth: 5,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false
      });
      this.previewLine = new Line2(new LineGeometry(), this.previewMaterial);
      this.previewLine.name = 'spatialStrokePreview';
      this.previewLine.frustumCulled = false;
      this.previewLine.renderOrder = 50;
      this.scene.add(this.previewLine);
      this.syncOverlaySize();
    }
    const n = points.length;
    const first = points[0];
    const last = points[n - 1];
    if (
      this.previewLine.visible &&
      n === this.previewCount &&
      first.distanceToSquared(this.previewFirst) < 1e-12 &&
      last.distanceToSquared(this.previewLast) < 1e-12
    ) {
      return;
    }
    // 注意：不能复用同一个 LineGeometry 反复 setPositions —— three r188 的
    // LineSegmentsGeometry 在已渲染过的 geometry 上更新 positions 不会重新上传实例缓冲
    // （画出来只有第一段）。改为每次换一个新的 LineGeometry（新 geometry id → 重建 VAO/缓冲），
    // 旧的立即 dispose；点数通常只有几十到几百，开销可忽略。
    const geo = new LineGeometry();
    geo.setFromPoints(points as THREE.Vector3[]);
    const old = this.previewLine.geometry;
    this.previewLine.geometry = geo;
    old.dispose();
    this.previewLine.visible = true;
    this.previewCount = n;
    this.previewFirst.copy(first);
    this.previewLast.copy(last);
  }

  /**
   * V2.4.1 虚拟绘制光标（世界空间 P_draw，已包含坐标系刚体变换）。
   * 与 setBrushTip 显示的「物理指尖位置」区分：当左手转动坐标系时，虚拟光标可能
   * 不再落在物理指尖的屏幕像素上，此时 2D 叠加层会画出两者之间的虚线连接。
   * 始终绘制在最上层，不被笔画遮挡。
   */
  setCursor(point: THREE.Vector3 | null): void {
    if (!this.cursorMesh) {
      this.cursorMesh = new THREE.Mesh(
        new THREE.SphereGeometry(2.4, 12, 10),
        new THREE.MeshBasicMaterial({ color: 0x34d17b, transparent: true, opacity: 0.9, depthTest: false })
      );
      this.cursorMesh.name = 'handCursorHelper';
      this.cursorMesh.renderOrder = 999;
      this.scene.add(this.cursorMesh);
    }
    if (!point) {
      this.cursorMesh.visible = false;
      return;
    }
    this.cursorMesh.visible = true;
    this.cursorMesh.position.copy(point);
    const mat = this.cursorMesh.material as THREE.MeshBasicMaterial;
    mat.color.set(this.cursorState === 'drawing' ? 0x34d17b : 0x4a9df6);
  }

  /** 右手笔尖在屏幕上的绘制位置（平滑后的捏合中点）。 */
  setBrushTip(point: { x: number; y: number } | null): void {
    this.brushTip = point ? { x: point.x, y: point.y } : null;
  }

  setCursorState(state: CameraOverlayWorkspace['cursorState']): void {
    this.cursorState = state;
  }

  setCoordinateFrame(quaternion: THREE.Quaternion | null): void {
    if (!quaternion) {
      if (this.frameGizmo) this.frameGizmo.visible = false;
      return;
    }
    if (!this.frameGizmo) {
      this.frameGizmo = createAxisGizmo(FRAME_GIZMO_SIZE);
      this.scene.add(this.frameGizmo);
      this.applyAxisHighlight();
    }
    this.frameGizmo.visible = true;
    this.frameGizmo.quaternion.copy(quaternion);
    // 工作区边界盒随坐标系一起转向（保持“笔画在坐标系里”的视觉一致性）
    if (this.workspaceBox) this.workspaceBox.quaternion.copy(quaternion);
  }

  /**
   * 左手抓轴高亮：axis 为命中的轴（悬停或已抓住），null 取消高亮。
   * grabbed=true 表示已捏住该轴（更亮 + 略放大）。
   */
  setAxisHighlight(axis: FrameAxis | null, grabbed = false): void {
    if (this.axisHighlight.axis === axis && this.axisHighlight.grabbed === grabbed) return;
    this.axisHighlight = { axis, grabbed };
    this.applyAxisHighlight();
  }

  private applyAxisHighlight(): void {
    if (!this.frameGizmo) return;
    const { axis, grabbed } = this.axisHighlight;
    for (const child of this.frameGizmo.children) {
      const name = child.userData.axis as FrameAxis | undefined;
      if (!name) continue;
      const on = name === axis;
      const color = !on ? AXIS_BASE_COLORS[name] : grabbed ? 0xffffff : AXIS_HIGHLIGHT_COLORS[name];
      child.traverse((o) => {
        const matLike = (o as { material?: THREE.Material | THREE.Material[] }).material;
        if (!matLike) return;
        const list = Array.isArray(matLike) ? matLike : [matLike];
        for (const m of list) {
          const c = (m as { color?: THREE.Color }).color;
          if (c) c.setHex(color);
        }
      });
      child.scale.setScalar(on ? (grabbed ? 1.18 : 1.08) : 1);
    }
  }

  /** 当前活动草图平面辅助框（Plane Lock 可视化）。 */
  setPlaneHelper(quaternion: THREE.Quaternion | null, locked = false): void {
    if (this.planeHelper) {
      this.scene.remove(this.planeHelper);
      this.planeHelper.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        if (m.material) (m.material as THREE.Material).dispose();
      });
      this.planeHelper = null;
    }
    if (!quaternion) return;
    const group = new THREE.Group();
    const W = 180, H = 120;
    const quad = new THREE.Mesh(
      new THREE.PlaneGeometry(W, H),
      new THREE.MeshBasicMaterial({
        color: locked ? 0x4a9df6 : 0x8fa8c0,
        transparent: true,
        opacity: 0.12,
        side: THREE.DoubleSide,
        depthWrite: false
      })
    );
    const border = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-W / 2, -H / 2, 0),
        new THREE.Vector3(W / 2, -H / 2, 0),
        new THREE.Vector3(W / 2, H / 2, 0),
        new THREE.Vector3(-W / 2, H / 2, 0)
      ]),
      new THREE.LineBasicMaterial({ color: locked ? 0x4a9df6 : 0x8fa8c0, transparent: true, opacity: 0.7 })
    );
    group.add(quad);
    group.add(border);
    group.quaternion.copy(quaternion);
    group.name = 'sketchPlaneHelper';
    this.planeHelper = group;
    this.scene.add(group);
  }

  setWorkspaceBounds(size: THREE.Vector3 | null): void {
    if (this.workspaceBox) {
      this.scene.remove(this.workspaceBox);
      this.workspaceBox.geometry.dispose();
      (this.workspaceBox.material as THREE.Material).dispose();
      this.workspaceBox = null;
    }
    if (!size) return;
    const half = size.clone().multiplyScalar(0.5);
    const box = new THREE.Box3(half.clone().negate(), half);
    this.workspaceBox = new THREE.Box3Helper(box, 0x5a7ba0);
    this.workspaceBox.name = 'workspaceBoundsHelper';
    this.scene.add(this.workspaceBox);
  }

  // ------------------------------------------------------------------
  // 2D 手部叠加层
  // ------------------------------------------------------------------

  setHandStates(left: HandRuntimeState | null, right: HandRuntimeState | null): void {
    this.leftHand = left;
    this.rightHand = right;
  }

  private static readonly CONNECTIONS: Array<[number, number]> = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17]
  ];

  /**
   * 画一只手的 2D 叠加：手部骨架（深色描边打底 + 彩色线条 + 关节点 + L/R 标签）
   * 与笔尖光标。骨架用高对比配色（左青 / 右橙），在明亮摄像头画面上也清晰可见，
   * 方便用户在落笔前用整只手定位笔尖位置。
   */
  private drawHand(
    hand: HandRuntimeState | null,
    skeletonColor: string,
    tipColor: string,
    label: string
  ): void {
    if (!hand || !hand.landmarks || !hand.detected || hand.landmarks.length < 21) return;
    const ctx = this.overlayCtx;
    const dpr = this.overlayDpr();
    const casing = 'rgba(0, 0, 0, 0.55)';
    const pts = hand.landmarks.map((lm) => this.mapper.landmarkToScreen(lm.x, lm.y));
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = Math.max(0.55, this.overlayOpacity);

    if (this.showSkeleton) {
      // 骨架路径只构建一次，先粗线深色打底再细线彩色描一遍（白线在亮背景上几乎不可见）
      ctx.beginPath();
      for (const [a, b] of CameraOverlayWorkspace.CONNECTIONS) {
        ctx.moveTo(pts[a].x, pts[a].y);
        ctx.lineTo(pts[b].x, pts[b].y);
      }
      ctx.strokeStyle = casing;
      ctx.lineWidth = 6;
      ctx.stroke();
      ctx.strokeStyle = skeletonColor;
      ctx.lineWidth = 2.8;
      ctx.stroke();

      // 关节点：深色外圈 + 彩色芯
      ctx.fillStyle = casing;
      for (const p of pts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4.4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = skeletonColor;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const r = i === 0 ? 3.4 : i === 4 || i === 8 ? 3.1 : 2.4;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // 手腕旁的角色标签
      const wrist = pts[0];
      ctx.font = '600 12px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = casing;
      ctx.strokeText(label, wrist.x + 12, wrist.y + 12);
      ctx.fillStyle = skeletonColor;
      ctx.fillText(label, wrist.x + 12, wrist.y + 12);
    }

    // 笔尖光标：拇指尖(4) 与食指尖(8) 的中点 = 双指交汇处（不是单独的食指尖）。
    // 右手在绘制时使用 V2Controller 传入的平滑后落点，让白点始终与笔迹前端重合。
    const thumb = pts[4];
    const index = pts[8];
    const pinch = hand.pinch.pinching;
    const tip = hand.role === 'Right' && this.brushTip
      ? this.brushTip
      : { x: (thumb.x + index.x) / 2, y: (thumb.y + index.y) / 2 };

    // 两指尖之间的细连线，便于看清捏合点（深色打底保证可见）
    ctx.beginPath();
    ctx.moveTo(thumb.x, thumb.y);
    ctx.lineTo(index.x, index.y);
    ctx.strokeStyle = casing;
    ctx.lineWidth = 3.4;
    ctx.stroke();
    ctx.strokeStyle = tipColor;
    ctx.lineWidth = 1.7;
    ctx.stroke();

    // 外圈：深色粗描边打底 + 彩色环（亮背景上也能一眼看到落笔点）
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, pinch ? 12.5 : 9, 0, Math.PI * 2);
    ctx.strokeStyle = casing;
    ctx.lineWidth = pinch ? 6.2 : 5;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, pinch ? 12.5 : 9, 0, Math.PI * 2);
    ctx.strokeStyle = tipColor;
    ctx.lineWidth = pinch ? 3.4 : 2.6;
    ctx.stroke();

    // 十字准星
    const arm = pinch ? 6.5 : 4.5;
    ctx.beginPath();
    ctx.moveTo(tip.x - arm, tip.y);
    ctx.lineTo(tip.x + arm, tip.y);
    ctx.moveTo(tip.x, tip.y - arm);
    ctx.lineTo(tip.x, tip.y + arm);
    ctx.strokeStyle = casing;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = tipColor;
    ctx.lineWidth = 2;
    ctx.stroke();

    // 中心白点（笔尖）
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, pinch ? 5.4 : 4.4, 0, Math.PI * 2);
    ctx.fillStyle = casing;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, pinch ? 4.6 : 3.6, 0, Math.PI * 2);
    ctx.fillStyle = tipColor;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, pinch ? 2.4 : 1.9, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    ctx.restore();
  }

  // ------------------------------------------------------------------
  // 渲染循环
  // ------------------------------------------------------------------

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.projection.setVideoAspect(w / h);
    this.syncOverlaySize();
    const vid = this.video.videoWidth;
    if (vid > 0) this.updateMapping(vid, this.video.videoHeight);
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.frameId = requestAnimationFrame(this.animate);
    // 视频尺寸可能延迟到达，持续刷新映射缓存
    if (this.video.videoWidth > 0) {
      this.mapper.update(
        Math.max(1, this.container.clientWidth),
        Math.max(1, this.container.clientHeight),
        this.video.videoWidth,
        this.video.videoHeight,
        'cover',
        this.mirrored
      );
    }
    // 2D 层：仅在尺寸变化时重设 canvas 大小（避免每帧清空骨架）
    this.syncOverlaySize();
    const ctx = this.overlayCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.overlay2d.width, this.overlay2d.height);
    if (this.video.videoWidth > 0) {
      this.drawHand(this.leftHand, 'rgba(79, 209, 197, 0.95)', '#4a9df6', '左手 L');
      const rightColor =
        this.cursorState === 'drawing' ? '#34d17b'
          : this.cursorState === 'hover' ? '#4a9df6'
            : this.cursorState === 'selected' ? '#f6a54a'
              : '#ffffff';
      this.drawHand(this.rightHand, 'rgba(246, 173, 85, 0.95)', rightColor, '右手 R');
    }
    // V2.4.1：物理指尖（brushTip）与虚拟绘制光标（P_draw）之间的细微虚线连接
    if (this.cursorMesh?.visible && this.brushTip) {
      const virtual = this.worldToScreen(this.cursorMesh.position);
      if (virtual && Math.hypot(virtual.x - this.brushTip.x, virtual.y - this.brushTip.y) > 6) {
        ctx.save();
        ctx.scale(this.overlayDpr(), this.overlayDpr());
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(52, 209, 123, 0.7)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(this.brushTip.x, this.brushTip.y);
        ctx.lineTo(virtual.x, virtual.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(virtual.x, virtual.y, 7, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
        ctx.lineWidth = 3.4;
        ctx.stroke();
        ctx.strokeStyle = '#34d17b';
        ctx.lineWidth = 1.8;
        ctx.stroke();
        ctx.restore();
      }
    }
    this.renderer.render(this.scene, this.camera);
  };

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frameId);
    this.resizeObserver.disconnect();
    this.setPreviewLine(null);
    if (this.previewLine) {
      this.scene.remove(this.previewLine);
      this.previewLine.geometry.dispose();
      this.previewMaterial?.dispose();
      this.previewLine = null;
      this.previewMaterial = null;
    }
    this.setPlaneHelper(null);
    this.setWorkspaceBounds(null);
    this.setCursor(null);
    if (this.frameGizmo) {
      this.frameGizmo.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        if (m.material) (m.material as THREE.Material).dispose();
      });
      this.scene.remove(this.frameGizmo);
    }
    this.strokesGroup.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      if (m.material) (m.material as THREE.Material).dispose();
    });
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.overlay2d.remove();
    this.video.srcObject = null;
    this.container.innerHTML = '';
  }
}
