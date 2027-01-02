import type { HandZoomConfig, PinchPose, ZoomPhase } from '../spatial/HandZoomController';

/**
 * V2.8 缩放会话记录 / 导出 / 分析的纯数据类型与纯函数（无 DOM、无 MediaPipe 依赖，可在 Node 测试）。
 *
 * 设计原则：
 *  - 只记录真实测得的数值；缺失一律 null，不用 0 伪造（如无手时的 confidence / palmScale）。
 *  - 隐私：只保存 21 个归一化 landmark 的 x/y/z 元数据，不保存任何图像 / 视频 / 音频。
 *  - schemaVersion 写入文件，保证后续版本可读取旧记录。
 */
export const ZOOM_SESSION_SCHEMA_VERSION = 2;
/** 可读取的 schema 版本：v1（V2.8/V2.9 录制，捏合模型）与 v2（V2.10 起，双手张开模型）。 */
export const SUPPORTED_ZOOM_SESSION_SCHEMA_VERSIONS: readonly number[] = [1, 2];

export type RecordedRole = 'LEFT' | 'RIGHT';
export type RecordedHandedness = 'LEFT' | 'RIGHT' | 'UNKNOWN';

export interface RecordedLandmark {
  x: number;
  y: number;
  z: number;
}

/** 生产管线解析后的单手运行时状态（丢失帧同样记录：landmarks=null、detected=false）。 */
export interface RecordedHandFrame {
  role: RecordedRole;
  handedness: RecordedHandedness;
  /** 21 个归一化图像坐标（未镜像，与 MediaPipe 输出一致）；无手为 null。 */
  landmarks: RecordedLandmark[] | null;
  /** handedness 置信度；无手时为 null（不伪造 0）。 */
  confidence: number | null;
  detected: boolean;
  /** 生产 HandStateManager 追踪状态。 */
  tracking: 'detected' | 'held' | 'lost';
  /** 手丢失时长（ms）；从未检测到 / 非有限时为 null。 */
  heldMs: number | null;
  pinching: boolean;
  /** GestureDetector 的归一化捏合距离（含生产平滑/尺度保持）；无手为 null。 */
  pinchNormalizedDistance: number | null;
  /** landmark 包围盒（归一化 0..1 宽高，非像素）；无手为 null。 */
  boundingBox: { width: number; height: number } | null;
  /** 掌宽（归一化坐标，按画幅修正的 dist(5,17)）；无手为 null。 */
  palmScale: number | null;
}

/** 推理帧返回的手（HandTracker 350ms 宽限合并后）→ 回放经生产 BimanualGestureManager 再处理。 */
export interface RecordedInferenceHand {
  handedness: RecordedHandedness;
  confidence: number | null;
  landmarks: RecordedLandmark[];
}

export interface ZoomFrameRecord {
  /**
   * 生产帧处理时间戳（主循环 requestAnimationFrame 的 now，单调时钟 ms）——
   * 即传给 HandZoomController 的 timeSec = timestampMs / 1000 的同一时间源。
   */
  timestampMs: number;
  /**
   * 推理帧时间戳（HandTracker 生成的 BimanualFrame.timestamp，ms）——
   * 即供给生产 BimanualGestureManager / HandStateManager 的同一时间戳。
   */
  inferenceTimestampMs: number;
  /** 生产控制器实际使用的帧间隔（ms，= dtSec × 1000；首帧 1/60）。 */
  deltaTimeMs: number;
  /** 推理视频宽高比；视频未就绪时为 0（不伪造数值）。 */
  videoAspect: number;
  /** HandTracker 宽限合并后的帧级标志。 */
  frameStale: boolean;
  frameHeldMs: number;
  frameError: boolean;
  /** 该推理帧传给生产管线的手（宽限期内的保留手也在内）。 */
  inferenceHands: RecordedInferenceHand[];
  /** 解析后的左右手运行时状态（始终含 LEFT / RIGHT 两项，丢失帧保留空值）。 */
  hands: RecordedHandFrame[];
  /**
   * 左手归一化捏合距离 d（诊断值）。V2.10 起缩放判定不再使用捏合距离，仅作为诊断保留；
   * 无有效左手帧为 null。
   */
  rawPinchDistance: number | null;
  /** V2.7 起决策路径已移除 EMA 滤波 → 恒为 null（保留字段以区分 raw/filtered）。 */
  filteredPinchDistance: number | null;
  /** V2.10（schema v2）：双手掌心水平间距（掌宽倍数）；非双手张开有效帧为 null。v1 无此字段。 */
  separationPalmWidths?: number | null;
  /** V2.10：双手是否都张开且几何可信（= 手势有效帧）。v1 无此字段。 */
  bothHandsOpen?: boolean;
  /** 手势状态（V2.10 连续模型：INACTIVE / ACTIVE；旧 v1：UNKNOWN / PINCHED / SPREAD）。 */
  currentPose: PinchPose;
  currentPhase: ZoomPhase;
  /** 当前方向已累计的有效运动时长（ms）。 */
  phaseDurationMs: number;
  /** 锁定（LOCKED）已持续时长（ms）；未锁定 0。 */
  endpointDwellMs: number;
  /** 最近一次达标手势的有效运动时长（ms）；尚未完成过为 null。 */
  lastCompletedPhaseMs: number | null;
  validFrame: boolean;
  rejectedReason: string | null;
  axisHover: boolean;
  axisDragActive: boolean;
  gestureEventCount: number;
  acceptedZoomCommandCount: number;
  animationActive: boolean;
  /** 本帧实际触发并启动动画的手势事件；无则 null。 */
  gestureEvent: 'ZOOM_IN' | 'ZOOM_OUT' | null;
  eventSequenceId: number;
  /** 本帧相机距离乘子（动画进行中 ≠1；其余 1）。 */
  cameraZoomFactor: number;
  /** 记录时 overlay 的相机缩放百分比（基准 100%）；不可用为 null。 */
  cameraZoomPercent: number | null;
}

export type ZoomSessionSource = 'DESKTOP_WEBCAM' | 'SMARTPHONE_VIDEO' | 'SYNTHETIC';

export interface ZoomSessionConfigSnapshot {
  pinch: {
    startThreshold: number;
    releaseThreshold: number;
    /** 生产 GestureDetector 使用的画幅比（cameraManager.aspectRatio）。 */
    aspectRatio: number;
    smoothing: number;
    stabilizeFrames: number;
    graceMs: number;
  };
  handLossGraceMs: number;
  mirrorCamera: boolean;
  /** 生产 One-Euro 指尖滤波参数（回放复现用）。 */
  filter: { minCutoff: number; beta: number; dCutoff: number };
  /** 记录期间 captureActive 是否开启（影响传给缩放控制器的 pinching 口径）。 */
  captureActive: boolean;
  /** 生产 HandZoomController 生效配置（回放用同一配置复现）。 */
  handZoom: HandZoomConfig;
}

export interface ZoomSessionMetadata {
  schemaVersion: number;
  sessionId: string;
  startedAt: string;
  source: ZoomSessionSource;
  /** 用户选择的测试场景标签（如 A-Near / B-Normal / C-Far / D-Orientation / E-NormalActivity / F-StaticHold）。 */
  scenarioTag: string;
  videoWidth: number;
  videoHeight: number;
  videoAspect: number;
  /** MediaPipe 推理输入分辨率：本应用直接对同一 <video> 推理，无降采样 → 与 video 尺寸一致。 */
  inferenceWidth: number;
  inferenceHeight: number;
  /** 视频轨标称帧率（track.getSettings().frameRate）；读不到为 null。 */
  nominalFrameRate: number | null;
  /** 由记录帧时间戳实测的推理帧率（导出时计算）；帧数不足为 null。 */
  measuredInferenceFps: number | null;
  config: ZoomSessionConfigSnapshot;
}

export interface ZoomGestureEventRecord {
  frameIndex: number;
  sequenceId: number;
  direction: 'IN' | 'OUT';
  timestampMs: number;
  phaseDurationMs: number | null;
}

export interface ZoomCommandRecord {
  frameIndex: number;
  sequenceId: number;
  direction: 'IN' | 'OUT';
  timestampMs: number;
  cameraZoomFactor: number;
}

export interface ZoomSessionMark {
  frameIndex: number;
  timestampMs: number;
  kind: 'false-trigger' | 'missed-gesture' | 'note';
  note?: string;
}

export interface NumericStats {
  count: number;
  mean: number;
  median: number;
  stdDev: number;
  p10: number;
  p90: number;
  min: number;
  max: number;
}

export interface RejectedReasonCount {
  reason: string;
  count: number;
}

export interface CalibrationReadout {
  /** V2.8 永不自动应用校准（只读证据）。 */
  applied: false;
  pinched: NumericStats | null;
  spread: NumericStats | null;
  /**
   * spread.p10 − pinched.p90（稳态姿势簇；>0 表示两簇可分离）。
   * 注意：簇由生产状态机（阈值）定义 → 正常记录下两簇天然被滞后带隔开；该读数用于评估
   * 「用户实际姿势离阈值还有多少余量」与分支防护，不自动改写任何阈值。
   */
  separation: number | null;
  minSamplesPerCluster: number;
  verdict: 'NOT_EVALUATED' | 'INSUFFICIENT_SAMPLES' | 'OVERLAP_REJECTED' | 'SEPARABLE_CANDIDATE';
  note: string;
}

export interface ZoomSessionSummary {
  totalFrames: number;
  durationMs: number;
  measuredInferenceFps: number | null;
  validLeftHandFrames: number;
  leftTrackingLossFrames: number;
  rightDetectedFrames: number;
  validGestureFrames: number;
  /** 生产控制器接受的手势转换数（gestureEventCount 末值；连续模型恒 0）。 */
  gestureCandidates: number;
  acceptedZoomIn: number;
  acceptedZoomOut: number;
  /** V2.10：缩放模式激活次数（INACTIVE → ACTIVE 边沿）。 */
  zoomActivations: number;
  /** V2.10：缩放模式激活帧数（currentPose === 'ACTIVE'）。 */
  zoomActiveFrames: number;
  rejectedGestures: RejectedReasonCount[];
  /** 左手「检测到 → 未检测到」的边界次数。 */
  trackingDropouts: number;
  falseTriggersMarked: number;
  missedGesturesMarked: number;
  palmScale: NumericStats | null;
  rawPinchDistance: NumericStats | null;
  /** V2.10：双手间距（掌宽倍数）分布在有效帧上的统计；无有效帧为 null。 */
  separationPalmWidths: NumericStats | null;
  calibration: CalibrationReadout;
}

export interface ZoomSessionFile {
  schemaVersion: number;
  sessionId: string;
  startedAt: string;
  meta: ZoomSessionMetadata;
  summary: ZoomSessionSummary;
  events: ZoomGestureEventRecord[];
  commands: ZoomCommandRecord[];
  marks: ZoomSessionMark[];
  frames: ZoomFrameRecord[];
}

// ---------------------------------------------------------------------------
// 统计工具
// ---------------------------------------------------------------------------

/** 对有限数值计算基础描述统计（空数组 → null，不伪造数值）。 */
export function computeStats(values: readonly number[]): NumericStats | null {
  const xs = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = xs.reduce((s, v) => s + v, 0) / n;
  const variance = xs.reduce((s, v) => s + (v - mean) * (v - mean), 0) / n;
  const pick = (p: number): number => {
    // 最近秩（nearest-rank）百分位：确定性、无需插值假设
    const idx = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
    return sorted[idx];
  };
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  return {
    count: n,
    mean,
    median,
    stdDev: Math.sqrt(variance),
    p10: pick(0.1),
    p90: pick(0.9),
    min: sorted[0],
    max: sorted[n - 1]
  };
}

export const CALIBRATION_MIN_SAMPLES = 30;

/** 由记录帧推导手势事件 / 缩放命令日志（与采集时的逐帧计数器一致）。 */
export function extractEventsAndCommands(frames: readonly ZoomFrameRecord[]): {
  events: ZoomGestureEventRecord[];
  commands: ZoomCommandRecord[];
} {
  const events: ZoomGestureEventRecord[] = [];
  const commands: ZoomCommandRecord[] = [];
  let prevCommandCount = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.gestureEvent) {
      events.push({
        frameIndex: i,
        sequenceId: f.eventSequenceId,
        direction: f.gestureEvent === 'ZOOM_IN' ? 'IN' : 'OUT',
        timestampMs: f.timestampMs,
        phaseDurationMs: f.lastCompletedPhaseMs
      });
    }
    if (f.acceptedZoomCommandCount > prevCommandCount) {
      commands.push({
        frameIndex: i,
        sequenceId: f.eventSequenceId,
        direction: f.gestureEvent === 'ZOOM_IN' ? 'IN' : 'OUT',
        timestampMs: f.timestampMs,
        cameraZoomFactor: f.cameraZoomFactor
      });
    }
    prevCommandCount = f.acceptedZoomCommandCount;
  }
  return { events, commands };
}

/** 从记录帧计算最终诊断摘要（全部由数据统计，不含任何假设值）。 */
export function analyzeZoomFrames(
  frames: readonly ZoomFrameRecord[],
  marks: readonly ZoomSessionMark[] = []
): ZoomSessionSummary {
  const totalFrames = frames.length;
  const first = frames[0];
  const last = frames[totalFrames - 1];
  const durationMs = totalFrames >= 2 ? last.timestampMs - first.timestampMs : 0;
  const measuredInferenceFps = durationMs > 0 ? ((totalFrames - 1) * 1000) / durationMs : null;

  let validLeftHandFrames = 0;
  let leftTrackingLossFrames = 0;
  let rightDetectedFrames = 0;
  let validGestureFrames = 0;
  let trackingDropouts = 0;
  let prevLeftDetected = false;
  let gestureCandidates = 0;
  let acceptedZoomIn = 0;
  let acceptedZoomOut = 0;
  let zoomActivations = 0;
  let zoomActiveFrames = 0;
  let prevPoseActive = false;
  const rejectCounts = new Map<string, number>();
  const palmScales: number[] = [];
  const rawDs: number[] = [];
  const separations: number[] = [];

  for (let i = 0; i < totalFrames; i++) {
    const f = frames[i];
    const left = f.hands.find((h) => h.role === 'LEFT');
    const right = f.hands.find((h) => h.role === 'RIGHT');
    const leftDetected = Boolean(left?.detected);
    if (leftDetected) validLeftHandFrames++;
    else leftTrackingLossFrames++;
    // 丢失 = 「上一帧检测到 → 本帧未检测到」的边界次数（初始检测不算）
    if (!leftDetected && prevLeftDetected) trackingDropouts++;
    prevLeftDetected = leftDetected;
    if (right?.detected) rightDetectedFrames++;
    if (f.validFrame) validGestureFrames++;
    if (f.gestureEvent === 'ZOOM_IN') acceptedZoomIn++;
    if (f.gestureEvent === 'ZOOM_OUT') acceptedZoomOut++;
    gestureCandidates = Math.max(gestureCandidates, f.gestureEventCount);
    const poseActive = f.currentPose === 'ACTIVE';
    if (poseActive) zoomActiveFrames++;
    if (poseActive && !prevPoseActive) zoomActivations++;
    prevPoseActive = poseActive;
    if (f.rejectedReason) {
      rejectCounts.set(f.rejectedReason, (rejectCounts.get(f.rejectedReason) ?? 0) + 1);
    }
    if (left?.palmScale !== null && left?.palmScale !== undefined) palmScales.push(left.palmScale);
    if (f.rawPinchDistance !== null) rawDs.push(f.rawPinchDistance);
    if (typeof f.separationPalmWidths === 'number' && Number.isFinite(f.separationPalmWidths)) {
      separations.push(f.separationPalmWidths);
    }
  }

  const rejectedGestures: RejectedReasonCount[] = [...rejectCounts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

  // V2.10：缩放为双手张开「慢拉/慢压」（时间 + 行程判定），旧的捏合速度阈值已退役。
  // 保留 calibration 字段仅为报告 / UI 兼容，不再做任何阈值标定（恒 NOT_EVALUATED）。
  const calibration: CalibrationReadout = {
    applied: false,
    pinched: null,
    spread: null,
    separation: null,
    minSamplesPerCluster: CALIBRATION_MIN_SAMPLES,
    verdict: totalFrames === 0 ? 'NOT_EVALUATED' : 'NOT_EVALUATED',
    note: 'V2.10 起缩放为双手距离连续控制（双手张开 + 距离比），无速度阈值可校准，捏合标定退役。'
  };

  return {
    totalFrames,
    durationMs,
    measuredInferenceFps,
    validLeftHandFrames,
    leftTrackingLossFrames,
    rightDetectedFrames,
    validGestureFrames,
    gestureCandidates,
    acceptedZoomIn,
    acceptedZoomOut,
    zoomActivations,
    zoomActiveFrames,
    rejectedGestures,
    trackingDropouts,
    falseTriggersMarked: marks.filter((m) => m.kind === 'false-trigger').length,
    missedGesturesMarked: marks.filter((m) => m.kind === 'missed-gesture').length,
    palmScale: computeStats(palmScales),
    rawPinchDistance: computeStats(rawDs),
    separationPalmWidths: computeStats(separations),
    calibration
  };
}

// ---------------------------------------------------------------------------
// JSON 序列化 / 解析（schemaVersion 校验）
// ---------------------------------------------------------------------------

export function serializeZoomSession(session: ZoomSessionFile): string {
  return JSON.stringify(session);
}

/** 解析并校验导出的 JSON；不合法时抛出带原因的 Error。 */
export function parseZoomSession(text: string): ZoomSessionFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON 解析失败：${(err as Error).message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('会话文件格式无效：根节点不是对象。');
  }
  const obj = data as Record<string, unknown>;
  const version = obj.schemaVersion;
  if (typeof version !== 'number' || !Number.isFinite(version)) {
    throw new Error('会话文件缺少 schemaVersion。');
  }
  if (!SUPPORTED_ZOOM_SESSION_SCHEMA_VERSIONS.includes(version)) {
    throw new Error(`不支持的会话 schemaVersion=${version}（支持 ${SUPPORTED_ZOOM_SESSION_SCHEMA_VERSIONS.join(' / ')}）。`);
  }
  if (!Array.isArray(obj.frames)) throw new Error('会话文件缺少 frames 数组。');
  if (!obj.meta || typeof obj.meta !== 'object') throw new Error('会话文件缺少 meta。');
  const meta = obj.meta as Partial<ZoomSessionMetadata>;
  if (!meta.config || typeof meta.config !== 'object' || !meta.config.handZoom) {
    throw new Error('会话文件 meta.config 不完整，无法复现生产配置。');
  }
  if (obj.frames.length > 0) {
    const f0 = obj.frames[0] as Partial<ZoomFrameRecord>;
    if (typeof f0.timestampMs !== 'number' || !Array.isArray(f0.hands) || !Array.isArray(f0.inferenceHands)) {
      throw new Error('会话文件 frames 记录结构无效。');
    }
  }
  return data as ZoomSessionFile;
}

// ---------------------------------------------------------------------------
// CSV 导出（一行 = 一个已处理推理帧）
// ---------------------------------------------------------------------------

export const ZOOM_CSV_COLUMNS = [
  'frameIndex',
  'timestampMs',
  'deltaTimeMs',
  'videoAspect',
  'leftDetected',
  'leftTracking',
  'leftPinching',
  'leftConfidence',
  'leftPalmScale',
  'leftBoxW',
  'leftBoxH',
  'rightDetected',
  'rightTracking',
  'rightPinching',
  'rawPinchDistance',
  'filteredPinchDistance',
  'currentPose',
  'currentPhase',
  'phaseDurationMs',
  'endpointDwellMs',
  'lastCompletedPhaseMs',
  'validFrame',
  'rejectedReason',
  'axisHover',
  'axisDragActive',
  'gestureEventCount',
  'acceptedZoomCommandCount',
  'animationActive',
  'gestureEvent',
  'eventSequenceId',
  'cameraZoomFactor',
  'cameraZoomPercent',
  'separationPalmWidths',
  'bothHandsOpen'
] as const;

function csvCell(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function sessionToCsv(session: ZoomSessionFile): string {
  const rows: string[] = [ZOOM_CSV_COLUMNS.join(',')];
  for (let i = 0; i < session.frames.length; i++) {
    const f = session.frames[i];
    const left = f.hands.find((h) => h.role === 'LEFT');
    const right = f.hands.find((h) => h.role === 'RIGHT');
    const cells: Array<string | number | boolean | null | undefined> = [
      i,
      f.timestampMs,
      f.deltaTimeMs,
      f.videoAspect,
      left?.detected ?? false,
      left?.tracking ?? '',
      left?.pinching ?? false,
      left?.confidence ?? null,
      left?.palmScale ?? null,
      left?.boundingBox?.width ?? null,
      left?.boundingBox?.height ?? null,
      right?.detected ?? false,
      right?.tracking ?? '',
      right?.pinching ?? false,
      f.rawPinchDistance,
      f.filteredPinchDistance,
      f.currentPose,
      f.currentPhase,
      f.phaseDurationMs,
      f.endpointDwellMs,
      f.lastCompletedPhaseMs,
      f.validFrame,
      f.rejectedReason,
      f.axisHover,
      f.axisDragActive,
      f.gestureEventCount,
      f.acceptedZoomCommandCount,
      f.animationActive,
      f.gestureEvent,
      f.eventSequenceId,
      f.cameraZoomFactor,
      f.cameraZoomPercent,
      f.separationPalmWidths ?? null,
      f.bothHandsOpen ?? false
    ];
    rows.push(cells.map(csvCell).join(','));
  }
  return rows.join('\r\n');
}

/** 会话文件名时间戳 YYYYMMDD-HHMMSS（本地时间）。 */
export function formatSessionStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
