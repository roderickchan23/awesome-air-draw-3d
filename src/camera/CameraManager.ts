export type CameraResolution = '640x480' | '960x540';

export interface CameraError {
  code: string;
  message: string;
  solution: string;
}

export class CameraUnavailableError extends Error {
  constructor(public readonly info: CameraError) {
    super(info.message);
    this.name = 'CameraUnavailableError';
  }
}

export function describeCameraError(error: unknown): CameraError {
  const name = error instanceof DOMException ? error.name : (error as Error)?.name ?? 'UnknownError';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return {
        code: name,
        message: '摄像头权限被拒绝（NotAllowedError）。',
        solution: '点击浏览器地址栏左侧的相机图标，将本站点设为“允许”，然后重新点击「开启摄像头」。'
      };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return {
        code: name,
        message: '未检测到可用的摄像头设备（NotFoundError）。',
        solution: '确认摄像头已连接且未被其他程序占用；也可直接使用 Demo Mode 测试建模与导出流程。'
      };
    case 'NotReadableError':
    case 'TrackStartError':
      return {
        code: name,
        message: '摄像头正被其他程序占用或无法读取（NotReadableError）。',
        solution: '关闭 Zoom / OBS / 其他浏览器标签页中的摄像头后重试。'
      };
    case 'OverconstrainedError':
      return {
        code: name,
        message: '摄像头不支持请求的分辨率（OverconstrainedError）。',
        solution: '在设置中切换为 640×480 或点击 Switch Camera。'
      };
    case 'SecurityError':
      return {
        code: name,
        message: '当前页面不是安全上下文，浏览器禁止访问摄像头。',
        solution: '通过 http://127.0.0.1:5173（localhost）访问，或使用 HTTPS；不要直接双击 index.html。'
      };
    default:
      return {
        code: name,
        message: `摄像头启动失败：${(error as Error)?.message ?? String(error)}`,
        solution: '检查浏览器权限与设备状态；或使用 Demo Mode 测试后续流程。'
      };
  }
}

export class CameraManager {
  private stream: MediaStream | null = null;
  private currentDeviceId: string | undefined;
  private mirror = true;
  private fps = 0;
  private frameCounter = 0;
  private lastFpsUpdate = performance.now();

  constructor(private readonly video: HTMLVideoElement) {}

  get isRunning(): boolean {
    return this.stream !== null && this.stream.getVideoTracks().some((t) => t.readyState === 'live');
  }

  get fpsValue(): number {
    return this.fps;
  }

  get aspectRatio(): number {
    if (this.video.videoWidth > 0 && this.video.videoHeight > 0) {
      return this.video.videoWidth / this.video.videoHeight;
    }
    return 4 / 3;
  }

  get deviceId(): string | undefined {
    return this.currentDeviceId;
  }

  get isMirrored(): boolean {
    return this.mirror;
  }

  setMirror(mirror: boolean): void {
    this.mirror = mirror;
    this.video.style.transform = mirror ? 'scaleX(-1)' : 'none';
  }

  /** Call once per animation frame to compute real-time camera FPS. */
  tickFps(): void {
    this.frameCounter++;
    const now = performance.now();
    const elapsed = now - this.lastFpsUpdate;
    if (elapsed >= 500) {
      this.fps = (this.frameCounter * 1000) / elapsed;
      this.frameCounter = 0;
      this.lastFpsUpdate = now;
    }
  }

  resetFps(): void {
    this.fps = 0;
    this.frameCounter = 0;
    this.lastFpsUpdate = performance.now();
  }

  async start(resolution: CameraResolution, deviceId?: string): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new CameraUnavailableError({
        code: 'InsecureContext',
        message: '浏览器不支持 getUserMedia 或页面不是安全上下文。',
        solution: '使用 Chrome / Edge 通过 http://127.0.0.1:5173 访问；不要双击打开 HTML 文件。'
      });
    }
    this.stop();
    const [width, height] = resolution.split('x').map(Number);
    const videoConstraints: MediaTrackConstraints = {
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: 30, max: 60 }
    };
    if (deviceId) videoConstraints.deviceId = { exact: deviceId };
    else videoConstraints.facingMode = 'user';

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false
      });
    } catch (err) {
      this.stream = null;
      throw new CameraUnavailableError(describeCameraError(err));
    }

    this.currentDeviceId = deviceId;
    this.video.srcObject = this.stream;
    this.video.muted = true;
    try {
      await this.video.play();
    } catch {
      // V2.4.4：iOS Safari 在 srcObject 刚赋值时可能抛 AbortError；
      // muted + playsinline 的内联视频随后会自动开始播放，这里最多等 1.5s 确认。
      await new Promise<void>((resolve) => {
        if (!this.video.paused || this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) resolve();
        else {
          this.video.addEventListener('playing', () => resolve(), { once: true });
          setTimeout(resolve, 1500);
        }
      });
    }
    this.setMirror(this.mirror);
    this.resetFps();
  }

  stop(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    this.video.srcObject = null;
    this.resetFps();
  }

  async listCameras(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'videoinput');
  }

  /** Switches to the next available camera device, if more than one exists. */
  async switchCamera(resolution: CameraResolution): Promise<string | undefined> {
    const cameras = await this.listCameras();
    if (cameras.length <= 1) return undefined;
    const currentIndex = cameras.findIndex((c) => c.deviceId === this.currentDeviceId);
    const next = cameras[(currentIndex + 1) % cameras.length];
    await this.start(resolution, next.deviceId);
    return next.label || next.deviceId;
  }
}
