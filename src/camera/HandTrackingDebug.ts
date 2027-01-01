import type { AxisDragState, AxisReleaseReason } from '../spatial/AxisGrabController';
import type { IdentityOverrideReason } from './HandIdentityManager';

/**
 * V2.4.3 手部追踪诊断快照（`?debugHands=1` 时启用）。
 *
 * 目的：把「原始检测 → 身份分配 → 捏合识别 → 抓轴状态机」四个阶段的数据
 * 逐帧暴露出来，用于定位连续旋转时追踪中断发生在哪一层，避免把
 * 检测失败与身份/捏合/抓轴失败混为一谈。
 *
 * 隐私：仅包含数值与标签，不含任何图像数据；默认关闭，不写文件、不上传。
 */
export interface HandTrackingDebug {
  timestamp: number;
  /** MediaPipe 原始检测到的手数（当前帧，不含宽限期 held 帧）。 */
  detectedHandCount: number;
  rawHands: Array<{
    handedness?: string;
    handednessScore?: number;
    wrist?: { x: number; y: number };
  }>;
  leftHand: {
    detected: boolean;
    /** 身份层是否把某只手分配为左手。 */
    assigned: boolean;
    /** 手部状态机是否处于可跟踪状态（detected）。 */
    tracked: boolean;
    pinchActive: boolean;
    trackingLossDurationMs: number;
    /** V2.4.3：捏合归一化距离与使用的掌宽尺度（旋转稳定性观测）。 */
    pinchNormalizedDistance?: number;
    pinchHandScale?: number;
  };
  rightHand: {
    detected: boolean;
    assigned: boolean;
    tracked: boolean;
    pinchActive: boolean;
    trackingLossDurationMs: number;
    pinchNormalizedDistance?: number;
    pinchHandScale?: number;
  };
  identity: {
    /** 身份层原始报告的角色与置信度（单手帧）。 */
    reportedRole?: string;
    reportedConfidence?: number;
    assignedRole?: string;
    /** 连续性保护触发原因；null 表示直接采用 MediaPipe 标签。 */
    overrideReason?: IdentityOverrideReason | null;
  };
  axisDrag: {
    /** IDLE / DRAGGING / FROZEN。 */
    state: AxisDragState;
    grabbedAxis?: string;
    /** 最近一次释放原因（DRAGGING 时为 null）。 */
    lastReleaseReason?: AxisReleaseReason | null;
  };
  /** V2.4.4：推理输入视频的解码状态（iPad 上 display:none 视频不解码 → videoWidth=0）。 */
  inferenceVideo?: {
    readyState: number;
    videoWidth: number;
    videoHeight: number;
  };
  /** V2.5：左手手势式缩放诊断（?debugHands=1）。 */
  zoom?: {
    stablePose: string;
    pendingPose: string | null;
    pendingHeldMs: number;
    pose: string;
    rawOpenness: number;
    filteredOpenness: number;
    event: string | null;
    zoomFactor: number;
    animating: boolean;
    fingers: number[];
    palmScale: number;
    rejected: string | null;
    openThreshold: number;
    closedThreshold: number;
    step: number;
    videoAspect: number;
  };
}

const ROLE_LABEL: Record<string, string> = { Left: 'LEFT', Right: 'RIGHT' };

/** 把诊断快照格式化为多行文本（诊断面板与单测共用）。 */
export function formatHandTrackingDebug(d: HandTrackingDebug): string {
  const lines: string[] = [];
  lines.push(`[HAND DEBUG] t=${Math.round(d.timestamp)}`);
  lines.push(`Raw detection: ${d.detectedHandCount}`);
  for (const h of d.rawHands) {
    lines.push(
      `  raw: ${h.handedness ?? 'UNKNOWN'} conf=${h.handednessScore?.toFixed(2) ?? '-'} ` +
      `wrist=(${h.wrist ? `${h.wrist.x.toFixed(3)},${h.wrist.y.toFixed(3)}` : '-'})`
    );
  }
  const hand = (label: string, h: HandTrackingDebug['leftHand']): string => {
    const state = h.tracked ? 'TRACKED' : h.detected ? 'GRACE' : 'LOST';
    return (
      `${label}: identity=${h.assigned ? 'ASSIGNED' : 'NONE'} tracking=${state} ` +
      `pinch=${h.pinchActive ? 'ACTIVE' : 'OFF'} lostMs=${Math.round(h.trackingLossDurationMs)}` +
      (h.pinchNormalizedDistance !== undefined
        ? ` dist=${h.pinchNormalizedDistance.toFixed(3)} scale=${h.pinchHandScale?.toFixed(3) ?? '-'}`
        : '')
    );
  };
  lines.push(hand('Left', d.leftHand));
  lines.push(hand('Right', d.rightHand));
  const id = d.identity;
  lines.push(
    `Identity: reported=${id.reportedRole ? ROLE_LABEL[id.reportedRole] ?? id.reportedRole : 'NONE'} ` +
    `conf=${id.reportedConfidence?.toFixed(2) ?? '-'} ` +
    `assigned=${id.assignedRole ? ROLE_LABEL[id.assignedRole] ?? id.assignedRole : 'NONE'} ` +
    `override=${id.overrideReason ?? 'none'}`
  );
  lines.push(
    `Axis drag: ${d.axisDrag.state}` +
    (d.axisDrag.grabbedAxis ? ` axis=${d.axisDrag.grabbedAxis.toUpperCase()}` : '') +
    (d.axisDrag.lastReleaseReason ? ` lastRelease=${d.axisDrag.lastReleaseReason}` : '')
  );
  if (d.inferenceVideo) {
    const v = d.inferenceVideo;
    const decodable = v.readyState >= 2 && v.videoWidth > 0;
    lines.push(
      `Inference video: readyState=${v.readyState} size=${v.videoWidth}×${v.videoHeight}` +
      (decodable ? '' : '  ← 未解码（iOS 隐藏视频 / 未播放）')
    );
  }
  if (d.zoom) {
    const z = d.zoom;
    lines.push(`LEFT HAND ZOOM DEBUG (gesture)`);
    lines.push(
      `  stable=${z.stablePose} pending=${z.pendingPose ?? '-'}(${Math.round(z.pendingHeldMs)}ms) pose=${z.pose} rejected=${z.rejected ?? 'none'}`
    );
    lines.push(
      `  palmScale=${z.palmScale.toFixed(3)} aspect=${z.videoAspect.toFixed(3)} animating=${z.animating}`
    );
    lines.push(
      `  openness raw=${z.rawOpenness.toFixed(3)} filtered=${z.filteredOpenness.toFixed(3)} ` +
      `(closed<=${z.closedThreshold.toFixed(2)} open>=${z.openThreshold.toFixed(2)} step=${z.step.toFixed(2)})`
    );
    lines.push(
      `  fingers[i,m,r,l,t]=${z.fingers.map((v) => v.toFixed(2)).join(',')} ` +
      `lastEvent=${z.event ?? 'none'} frameFactor=${z.zoomFactor === 1 ? '1' : z.zoomFactor.toFixed(4)}`
    );
  }
  return lines.join('\n');
}
