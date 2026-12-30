import type { HandRuntimeState } from '../camera/HandStateManager';
import type { SpatialControllerStatus } from '../spatial/SpatialController';

const TEMPLATE = `
<div class="hand-card" data-hand="left">
  <div class="hand-card-head"><b>LEFT HAND</b><span class="hand-pill" data-f="leftTrack">未检测</span></div>
  <div class="kv"><span>Tracking</span><span data-f="leftTrackDetail">Lost</span></div>
  <div class="kv"><span>Gesture</span><span data-f="leftGesture">—</span></div>
  <div class="kv"><span>Control</span><span data-f="leftControl">Locked</span></div>
  <div class="kv"><span>Yaw / Pitch / Roll</span><span data-f="leftRotation">0° / 0° / 0°</span></div>
</div>
<div class="hand-card" data-hand="right">
  <div class="hand-card-head"><b>RIGHT HAND</b><span class="hand-pill" data-f="rightTrack">未检测</span></div>
  <div class="kv"><span>Tracking</span><span data-f="rightTrackDetail">Lost</span></div>
  <div class="kv"><span>Gesture</span><span data-f="rightGesture">—</span></div>
  <div class="kv"><span>Action</span><span data-f="rightAction">Idle</span></div>
  <div class="kv"><span>Approx. Depth</span><span data-f="rightDepth">—</span></div>
</div>
`;

export class HandStatusPanel {
  private fields = new Map<string, HTMLElement>();

  constructor(root: HTMLElement) {
    root.innerHTML = TEMPLATE;
    root.querySelectorAll<HTMLElement>('[data-f]').forEach((el) => {
      this.fields.set(el.dataset.f!, el);
    });
  }

  private set(key: string, text: string, on = false, warn = false): void {
    const el = this.fields.get(key);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('on', on);
    el.classList.toggle('warn', warn);
  }

  update(
    left: HandRuntimeState,
    right: HandRuntimeState,
    controller: SpatialControllerStatus,
    depthMm: number | null,
    outOfBounds: boolean
  ): void {
    this.set('leftTrack', left.detected ? 'Detected' : left.tracking === 'held' ? 'Held' : 'Lost', left.detected);
    this.set('leftTrackDetail', left.detected ? 'Detected' : left.tracking === 'held' ? `Held ${Math.round(left.heldMs)} ms` : 'Lost', left.detected);
    this.set('leftGesture', left.pinch.pinching ? 'Pinch' : left.detected ? 'Open' : '—', left.pinch.pinching);
    this.set('leftControl', controller.controlActive ? 'Orientation Active' : 'Locked', controller.controlActive);
    this.set('leftRotation', `${controller.yaw.toFixed(0)}° / ${controller.pitch.toFixed(0)}° / ${controller.roll.toFixed(0)}°`);

    this.set('rightTrack', right.detected ? 'Detected' : right.tracking === 'held' ? 'Held' : 'Lost', right.detected);
    this.set('rightTrackDetail', right.detected ? 'Detected' : right.tracking === 'held' ? `Held ${Math.round(right.heldMs)} ms` : 'Lost', right.detected);
    this.set('rightGesture', right.pinch.pinching ? 'Pinch' : right.detected ? 'Open' : '—', right.pinch.pinching);
    this.set('rightAction', outOfBounds ? '边界提示' : right.pinch.pinching ? 'Drawing' : 'Idle', right.pinch.pinching, outOfBounds);
    this.set('rightDepth', depthMm === null ? '—' : `${depthMm.toFixed(1)} mm ≈（估算）`);
  }
}
