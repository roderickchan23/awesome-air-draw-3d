import {
  FilesetResolver,
  HandLandmarker,
  type NormalizedLandmark,
  type WasmFileset
} from '@mediapipe/tasks-vision';
import { MODEL_ASSET_PATH, WASM_BASE_PATH } from '../utils/Constants';

export type DelegatePreference = 'GPU' | 'CPU';

export interface HandTrackerInfo {
  delegate: 'GPU' | 'CPU';
  modelPath: string;
  wasmPath: string;
  minConfidence: number;
}

export interface TrackingFrame {
  landmarks: NormalizedLandmark[] | null;
  /** True when landmarks are held from the last valid frame during a brief detection drop. */
  stale: boolean;
  /** Age of held landmarks in milliseconds (0 for a fresh detection). */
  heldMs: number;
  /** True when detectForVideo threw an exception on this frame. */
  error: boolean;
}

const EMPTY_FRAME: TrackingFrame = { landmarks: null, stale: false, heldMs: 0, error: false };

/**
 * MediaPipe HandLandmarker wrapper with short-term detection hold.
 * A single dropped detection frame must not break an in-progress air stroke.
 */
export class HandTracker {
  private lastTimestamp = -1;
  private lastLandmarks: NormalizedLandmark[] | null = null;
  private lastValidTime = -Infinity;

  private constructor(
    private readonly landmarker: HandLandmarker,
    public readonly info: HandTrackerInfo
  ) {}

  static async create(
    preference: DelegatePreference = 'GPU',
    minConfidence = 0.35
  ): Promise<HandTracker> {
    if (!navigator.mediaDevices) {
      throw new Error('需要浏览器环境才能加载 HandLandmarker。');
    }
    const wasmPath = new URL(WASM_BASE_PATH, document.baseURI).href;
    const modelPath = new URL(MODEL_ASSET_PATH, document.baseURI).href;
    let fileset: WasmFileset;
    try {
      fileset = await FilesetResolver.forVisionTasks(wasmPath);
    } catch (err) {
      throw new Error(
        `无法加载本地 MediaPipe WASM 资源（${wasmPath}）：${(err as Error).message}。请确认 public/wasm 目录完整。`
      );
    }

    const confidence = Math.min(0.9, Math.max(0.1, minConfidence));
    const buildOptions = (delegate: 'GPU' | 'CPU') => ({
      baseOptions: { modelAssetPath: modelPath, delegate },
      runningMode: 'VIDEO' as const,
      numHands: 1,
      minHandDetectionConfidence: confidence,
      minHandPresenceConfidence: confidence,
      minTrackingConfidence: confidence
    });

    const delegates: Array<'GPU' | 'CPU'> = preference === 'CPU' ? ['CPU'] : ['GPU', 'CPU'];
    let lastError: unknown = null;
    for (const delegate of delegates) {
      try {
        const landmarker = await HandLandmarker.createFromOptions(fileset, buildOptions(delegate));
        return new HandTracker(landmarker, {
          delegate,
          modelPath,
          wasmPath,
          minConfidence: confidence
        });
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(
      `HandLandmarker 模型初始化失败（${modelPath}）：${(lastError as Error)?.message ?? String(lastError)}。` +
      '请确认 public/models/hand_landmarker.task 已下载且 WebGL 可用，或尝试切换 CPU Delegate。'
    );
  }

  private heldFrame(now: number, holdMs: number, error = false): TrackingFrame {
    if (this.lastLandmarks && holdMs > 0 && now - this.lastValidTime <= holdMs) {
      return {
        landmarks: this.lastLandmarks,
        stale: true,
        heldMs: Math.max(0, now - this.lastValidTime),
        error
      };
    }
    this.lastLandmarks = null;
    return { ...EMPTY_FRAME, error };
  }

  /**
   * Returns 21 normalized landmarks for hand #0, plus a stale flag when the
   * result is held across a brief detection drop (up to `holdMs`).
   */
  detect(video: HTMLVideoElement, timestampMs: number, holdMs = 350): TrackingFrame {
    const timestamp = Math.max(timestampMs, this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      return this.heldFrame(timestamp, holdMs);
    }

    let result;
    try {
      result = this.landmarker.detectForVideo(video, timestamp);
    } catch {
      // GPU delegate can throw transiently; keep the stroke alive via stale hold.
      return this.heldFrame(timestamp, holdMs, true);
    }
    const hand = result.landmarks?.[0];
    if (hand && hand.length === 21) {
      this.lastLandmarks = hand;
      this.lastValidTime = timestamp;
      return { landmarks: hand, stale: false, heldMs: 0, error: false };
    }
    return this.heldFrame(timestamp, holdMs);
  }

  close(): void {
    this.landmarker.close();
    this.lastTimestamp = -1;
    this.lastLandmarks = null;
    this.lastValidTime = -Infinity;
  }
}
