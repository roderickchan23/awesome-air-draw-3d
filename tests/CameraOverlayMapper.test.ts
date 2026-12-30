import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CameraOverlayMapper } from '../src/spatial/CameraOverlayMapper';

/** 视口 800x600，视频 1280x720（16:9）。cover：scale = max(800/1280, 600/720)=0.8333 */
const VW = 800, VH = 600, VIDW = 1280, VIDH = 720;

test('cover 模式：scale 取较大者并居中裁剪', () => {
  const m = new CameraOverlayMapper();
  m.update(VW, VH, VIDW, VIDH, 'cover', false);
  const { scale, offsetX, offsetY } = m.mapping;
  assert.ok(Math.abs(scale - 600 / 720) < 1e-9);
  // 视频显示宽 = 1280 * 0.8333 = 1066.7 > 800 → offsetX 负
  assert.ok(offsetX < 0);
  assert.ok(Math.abs(offsetY) < 1e-9);
});

test('contain 模式：scale 取较小者并留黑边', () => {
  const m = new CameraOverlayMapper();
  m.update(VW, VH, VIDW, VIDH, 'contain', false);
  const { scale, offsetX, offsetY } = m.mapping;
  assert.ok(Math.abs(scale - 800 / 1280) < 1e-9);
  assert.ok(offsetX < 1e-9 && offsetY > 0);
});

test('landmarkToScreen：cover 镜像后光标与视频像素对齐', () => {
  const m = new CameraOverlayMapper();
  m.update(VW, VH, VIDW, VIDH, 'cover', true);
  // 视频中心 landmark (0.5, 0.5) → 视口中心
  const c = m.landmarkToScreen(0.5, 0.5);
  assert.ok(Math.abs(c.x - VW / 2) < 1e-6);
  assert.ok(Math.abs(c.y - VH / 2) < 1e-6);
  // 镜像：nx=0.25 → u=0.75 → x = offsetX + 0.75*1280*scale
  const p = m.landmarkToScreen(0.25, 0.5);
  const scale = m.mapping.scale;
  const expectedX = m.mapping.offsetX + 0.75 * VIDW * scale;
  assert.ok(Math.abs(p.x - expectedX) < 1e-6);
});

test('landmarkToScreen ↔ screenToVideo 双向可逆（含镜像）', () => {
  const m = new CameraOverlayMapper();
  m.update(VW, VH, VIDW, VIDH, 'cover', true);
  const nx = 0.3, ny = 0.6;
  const s = m.landmarkToScreen(nx, ny);
  const v = m.screenToVideo(s.x, s.y);
  assert.ok(v);
  assert.ok(Math.abs(v.u - nx) < 1e-9);
  assert.ok(Math.abs(v.v - ny) < 1e-9);
});

test('isInsideVideo：cover 裁剪区外的点返回 false', () => {
  const m = new CameraOverlayMapper();
  m.update(VW, VH, VIDW, VIDH, 'contain', false); // contain 有黑边
  assert.equal(m.isInsideVideo(5, 5), false); // 黑边内
  assert.equal(m.isInsideVideo(VW / 2, VH / 2), true);
});

test('异常输入不崩溃（0 尺寸回退安全值）', () => {
  const m = new CameraOverlayMapper();
  m.update(0, 0, 0, 0, 'cover', false);
  const s = m.landmarkToScreen(0.5, 0.5);
  assert.ok(Number.isFinite(s.x) && Number.isFinite(s.y));
});

test('screenToNdc：视口四角映射正确', () => {
  const m = new CameraOverlayMapper();
  m.update(VW, VH, VIDW, VIDH, 'cover', false);
  const tl = m.screenToNdc(0, 0);
  assert.ok(Math.abs(tl.x + 1) < 1e-9 && Math.abs(tl.y - 1) < 1e-9);
  const br = m.screenToNdc(VW, VH);
  assert.ok(Math.abs(br.x - 1) < 1e-9 && Math.abs(br.y + 1) < 1e-9);
});
