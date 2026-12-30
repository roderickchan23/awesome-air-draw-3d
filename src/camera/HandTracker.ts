import {
  FilesetResolver,
  HandLandmarker,
  type NormalizedLandmark,
  type WasmFileset
} from '@mediapipe/tasks-vision';
import { MODEL_ASSET_PATH, WASM_BASE_PATH } from '../utils/Constants';
import {
  isHandRole,
  type BimanualFrame,
  type DetectedHand,
  type HandRole
} from './BimanualTypes';

export type DelegatePreference = 'GPU' | 'CPU';

export interface HandTrackerInfo {
  delegate: 'GPU' | 'CPU';
  modelPath: string;
  wasmPath: string;
  minConfidence: number;
  numHands: number;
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
 * MediaPipe HandLandmarker wrapper (numHands = 2) with per-hand short-term
 * detection hold. A single dropped detection frame must not break a stroke.
 * Uses one single HandLandmarker instance for both hands.
 */
export class HandTracker {
  private lastTimestamp = -1;
  private lastLandmarks: NormalizedLandmark[] | null = null;
  private lastValidTime = -Infinity;
  private readonly lastByRole = new Map<HandRole, { hand: DetectedHand; time: number }>();

  private constructor(
    private readonly landmarker: HandLandmarker,
    public readonly info: HandTrackerInfo
  ) {}

  static async create(
    preference: DelegatePreference = 'GPU',
    minConfidence = 0.35,
    numHands = 2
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
      numHands: Math.min(2, Math.max(1, Math.round(numHands))),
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
          minConfidence: confidence,
          numHands: buildOptions(delegate).numHands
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

  private heldHands(timestamp: number, holdMs: number, error = false): BimanualFrame {
    const hands: DetectedHand[] = [];
    let maxHeld = 0;
    for (const [role, entry] of this.lastByRole) {
      const age = timestamp - entry.time;
      if (holdMs > 0 && age <= holdMs) {
        hands.push({ ...entry.hand, timestamp });
        maxHeld = Math.max(maxHeld, age);
      } else {
        this.lastByRole.delete(role);
      }
    }
    return { hands, stale: hands.length > 0, heldMs: maxHeld, error, timestamp };
  }

  /** Detects up to two hands per video frame, returning handedness, normalized and world landmarks. */
  detectBimanual(video: HTMLVideoElement, timestampMs: number, holdMs = 350): BimanualFrame {
    const timestamp = Math.max(timestampMs, this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      return this.heldHands(timestamp, holdMs);
    }

    let result;
    try {
      result = this.landmarker.detectForVideo(video, timestamp);
    } catch {
      return this.heldHands(timestamp, holdMs, true);
    }

    const landmarks = result.landmarks ?? [];
    const world = result.worldLandmarks ?? [];
    const handedness = result.handedness ?? result.handednesses ?? [];
    const hands: DetectedHand[] = [];
    for (let i = 0; i < landmarks.length; i++) {
      const lm = landmarks[i];
      if (!lm || lm.length !== 21) continue;
      const cat = handedness[i]?.[0];
      const role: HandRole = isHandRole(cat?.categoryName) ? cat.categoryName : 'Right';
      const hand: DetectedHand = {
        landmarks: lm,
        worldLandmarks: world[i]?.length === 21 ? world[i] : null,
        handedness: role,
        handednessConfidence: Number.isFinite(cat?.score) ? cat.score : 0,
        timestamp
      };
      hands.push(hand);
      this.lastByRole.set(role, { hand, time: timestamp });
    }

    if (hands.length === 0) return this.heldHands(timestamp, holdMs);
    this.lastLandmarks = hands[0].landmarks;
    this.lastValidTime = timestamp;
    return { hands, stale: false, heldMs: 0, error: false, timestamp };
  }

  /** Backward-compatible single-hand view of the first detected hand. */
  detect(video: HTMLVideoElement, timestampMs: number, holdMs = 350): TrackingFrame {
    const frame = this.detectBimanual(video, timestampMs, holdMs);
    if (frame.hands.length > 0) {
      return { landmarks: frame.hands[0].landmarks, stale: frame.stale, heldMs: frame.heldMs, error: frame.error };
    }
    if (frame.stale && this.lastLandmarks && frame.heldMs > 0 && timestampMs - this.lastValidTime <= holdMs) {
      return { landmarks: this.lastLandmarks, stale: true, heldMs: frame.heldMs, error: frame.error };
    }
    this.lastLandmarks = null;
    return { ...EMPTY_FRAME, error: frame.error };
  }

  close(): void {
    this.landmarker.close();
    this.lastTimestamp = -1;
    this.lastLandmarks = null;
    this.lastValidTime = -Infinity;
    this.lastByRole.clear();
  }
}
