import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { createAxisGizmo } from '../spatial/CoordinateFrame';

export type ViewProjection = 'perspective' | 'orthographic';

export class Preview3D {
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  private readonly perspectiveCamera: THREE.PerspectiveCamera;
  private readonly orthoCamera: THREE.OrthographicCamera;
  private controls: OrbitControls;
  private readonly grid: THREE.GridHelper;
  private readonly axes: THREE.AxesHelper;
  private readonly resizeObserver: ResizeObserver;
  private mesh: THREE.Mesh | null = null;
  private displayMeshes: THREE.Mesh[] = [];
  private frameGizmo: THREE.Group | null = null;
  private workspaceBox: THREE.Box3Helper | null = null;
  private cursorMesh: THREE.Mesh | null = null;
  private previewLine: THREE.Line | null = null;
  private material: THREE.MeshStandardMaterial;
  private projection: ViewProjection = 'perspective';
  private wireframe = false;
  private frameId = 0;
  private disposed = false;

  constructor(private readonly container: HTMLElement) {
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: false });
    } catch (err) {
      throw new Error(`WebGL 初始化失败：${(err as Error).message}。请启用浏览器硬件加速或更换浏览器。`);
    }
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(Math.max(1, container.clientWidth), Math.max(1, container.clientHeight));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#e8edf2');

    const aspect = Math.max(1, container.clientWidth) / Math.max(1, container.clientHeight);
    this.perspectiveCamera = new THREE.PerspectiveCamera(45, aspect, 0.1, 5000);
    this.perspectiveCamera.position.set(90, 75, 120);

    const halfHeight = 70;
    this.orthoCamera = new THREE.OrthographicCamera(
      -halfHeight * aspect, halfHeight * aspect, halfHeight, -halfHeight, 0.1, 5000
    );
    this.orthoCamera.position.set(90, 75, 120);

    this.controls = new OrbitControls(this.activeCamera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.target.set(0, 0, 0);

    this.scene.add(new THREE.AmbientLight(0xffffff, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(80, 140, 100);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xb8d4f0, 0.9);
    fill.position.set(-100, -40, -80);
    this.scene.add(fill);

    this.grid = new THREE.GridHelper(240, 24, 0x9aa9b8, 0xc4d0db);
    this.grid.position.y = -0.05;
    this.scene.add(this.grid);

    this.axes = new THREE.AxesHelper(60);
    this.scene.add(this.axes);

    this.material = new THREE.MeshStandardMaterial({
      color: '#4a90d9',
      metalness: 0.12,
      roughness: 0.55,
      side: THREE.DoubleSide,
      wireframe: false
    });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.animate();
  }

  get activeCamera(): THREE.Camera {
    return this.projection === 'perspective' ? this.perspectiveCamera : this.orthoCamera;
  }

  get currentMesh(): THREE.Mesh | null {
    return this.mesh;
  }

  setMesh(geometry: THREE.BufferGeometry): void {
    this.clearMesh();
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.updateMatrixWorld(true);
    this.scene.add(this.mesh);
    this.autoFrame();
  }

  clearMesh(): void {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    for (const mesh of this.displayMeshes) this.scene.remove(mesh);
    this.displayMeshes = [];
  }

  /**
   * Displays multiple genuine model meshes (geometry ownership stays with caller).
   * refit=true 时自动调整相机；refit=false 时保持用户当前环绕视角（只更新模型集合）。
   */
  setMeshes(meshes: readonly THREE.Mesh[], refit = true): void {
    this.clearMesh();
    this.displayMeshes = meshes.slice();
    for (const mesh of this.displayMeshes) this.scene.add(mesh);
    if (refit) this.autoFrame();
  }

  /** Sets the left-hand controlled XYZ axis gizmo orientation. */
  setCoordinateFrame(quaternion: THREE.Quaternion | null): void {
    if (!quaternion) {
      if (this.frameGizmo) this.frameGizmo.visible = false;
      return;
    }
    if (!this.frameGizmo) {
      this.frameGizmo = createAxisGizmo(55);
      this.scene.add(this.frameGizmo);
    }
    this.frameGizmo.visible = true;
    this.frameGizmo.quaternion.copy(quaternion);
  }

  /** Visualizes the calibrated 3D workspace bounds (helper, never exported). */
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
    this.workspaceBox = new THREE.Box3Helper(box, 0x8fa8c0);
    this.workspaceBox.name = 'workspaceBoundsHelper';
    this.scene.add(this.workspaceBox);
  }

  /** Shows the right-hand fingertip position in world coordinates. */
  setCursor(point: THREE.Vector3 | null): void {
    if (!this.cursorMesh) {
      this.cursorMesh = new THREE.Mesh(
        new THREE.SphereGeometry(2.6, 12, 10),
        new THREE.MeshBasicMaterial({ color: 0xf6ad55 })
      );
      this.cursorMesh.name = 'handCursorHelper';
      this.scene.add(this.cursorMesh);
    }
    if (!point) {
      this.cursorMesh.visible = false;
      return;
    }
    this.cursorMesh.visible = true;
    this.cursorMesh.position.copy(point);
  }

  /** Lightweight live preview line (never used for STL export). */
  setPreviewLine(points: readonly THREE.Vector3[] | null): void {
    if (this.previewLine) {
      this.scene.remove(this.previewLine);
      this.previewLine.geometry.dispose();
      (this.previewLine.material as THREE.Material).dispose();
      this.previewLine = null;
    }
    if (!points || points.length < 2) return;
    this.previewLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(points.map((p) => p.clone())),
      new THREE.LineBasicMaterial({ color: 0x2b7cd3 })
    );
    this.previewLine.name = 'spatialStrokePreview';
    this.scene.add(this.previewLine);
  }

  setWireframe(enabled: boolean): void {
    this.wireframe = enabled;
    this.material.wireframe = enabled;
    this.material.needsUpdate = true;
  }

  get isWireframe(): boolean {
    return this.wireframe;
  }

  setShowGrid(visible: boolean): void {
    this.grid.visible = visible;
  }

  setShowAxes(visible: boolean): void {
    this.axes.visible = visible;
  }

  setProjection(projection: ViewProjection): void {
    if (this.projection === projection) return;
    const prev = this.activeCamera;
    this.projection = projection;
    const next = this.activeCamera;
    next.position.copy(prev.position);
    next.up.copy(prev.up);
    this.controls.dispose();
    this.controls = new OrbitControls(next, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.autoFrame();
  }

  get currentProjection(): ViewProjection {
    return this.projection;
  }

  autoFrame(): void {
    const box = new THREE.Box3();
    if (this.mesh) box.expandByObject(this.mesh);
    for (const m of this.displayMeshes) box.expandByObject(m);
    if (box.isEmpty()) box.set(new THREE.Vector3(-40, -30, 0), new THREE.Vector3(40, 30, 5));
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 10);
    const groundY = box.min.y - maxDim * 0.02;
    this.grid.position.y = groundY;
    this.grid.scale.setScalar(maxDim / 240);
    this.axes.position.set(0, groundY, 0);
    this.axes.scale.setScalar(maxDim / 60);
    const distance = maxDim * 1.8;
    this.controls.target.set(0, 0, size.z / 2);
    this.perspectiveCamera.position.set(distance * 0.65, distance * 0.55, distance * 0.85);
    this.orthoCamera.position.copy(this.perspectiveCamera.position);
    const halfHeight = maxDim * 0.85;
    const aspect = Math.max(1, this.container.clientWidth) / Math.max(1, this.container.clientHeight);
    this.orthoCamera.left = -halfHeight * aspect;
    this.orthoCamera.right = halfHeight * aspect;
    this.orthoCamera.top = halfHeight;
    this.orthoCamera.bottom = -halfHeight;
    this.orthoCamera.updateProjectionMatrix();
    this.controls.update();
  }

  resetView(): void {
    this.autoFrame();
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h);
    const aspect = w / h;
    this.perspectiveCamera.aspect = aspect;
    this.perspectiveCamera.updateProjectionMatrix();
    const halfHeight = this.orthoCamera.top;
    this.orthoCamera.left = -halfHeight * aspect;
    this.orthoCamera.right = halfHeight * aspect;
    this.orthoCamera.updateProjectionMatrix();
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.frameId = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.activeCamera);
  };

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frameId);
    this.resizeObserver.disconnect();
    this.clearMesh();
    this.material.dispose();
    this.grid.geometry.dispose();
    (this.grid.material as THREE.Material).dispose();
    this.axes.geometry.dispose();
    (this.axes.material as THREE.Material).dispose();
    this.setWorkspaceBounds(null);
    this.setPreviewLine(null);
    if (this.frameGizmo) {
      this.frameGizmo.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.Line) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
    }
    if (this.cursorMesh) {
      this.cursorMesh.geometry.dispose();
      (this.cursorMesh.material as THREE.Material).dispose();
    }
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
