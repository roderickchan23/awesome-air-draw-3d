import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { CameraProjection } from '../src/spatial/CameraProjection';

const VIDEO_W = 1280, VIDEO_H = 720;

test('针孔模型：中心像素 → 相机空间正前方 (0,0,-depth)', () => {
  const p = new CameraProjection(VIDEO_W / VIDEO_H, { fovDeg: 55 });
  const v = p.cameraSpaceFromVideoPixel(VIDEO_W / 2, VIDEO_H / 2, 500, VIDEO_W, VIDEO_H);
  assert.ok(Math.abs(v.x) < 1e-6);
  assert.ok(Math.abs(v.y) < 1e-6);
  assert.ok(Math.abs(v.z + 500) < 1e-6);
});

test('针孔模型往返一致：cameraSpace ↔ videoPixel', () => {
  const p = new CameraProjection(VIDEO_W / VIDEO_H, { fovDeg: 55 });
  const uPx = 900, vPx = 300, depth = 400;
  const cam = p.cameraSpaceFromVideoPixel(uPx, vPx, depth, VIDEO_W, VIDEO_H);
  const back = p.videoPixelFromCameraSpace(cam, VIDEO_W, VIDEO_H);
  assert.ok(Math.abs(back.uPx - uPx) < 1e-6);
  assert.ok(Math.abs(back.vPx - vPx) < 1e-6);
});

test('深度越大，同一像素的相机空间偏移越大（线性关系）', () => {
  const p = new CameraProjection(VIDEO_W / VIDEO_H, { fovDeg: 55 });
  const near = p.cameraSpaceFromVideoPixel(1000, 400, 200, VIDEO_W, VIDEO_H);
  const far = p.cameraSpaceFromVideoPixel(1000, 400, 800, VIDEO_W, VIDEO_H);
  assert.ok(Math.abs(far.x) > Math.abs(near.x) * 3.5);
  assert.ok(Math.abs(far.x / near.x - 4) < 1e-6);
});

test('projectToNdc：Z>=0 安全返回原点，Z<0 映射到 [-1,1]', () => {
  const p = new CameraProjection(VIDEO_W / VIDEO_H, { fovDeg: 55 });
  const bad = p.projectToNdc(new THREE.Vector3(0, 0, 10));
  assert.deepEqual(bad, { x: 0, y: 0 });
  const center = p.projectToNdc(new THREE.Vector3(0, 0, -500));
  assert.ok(Math.abs(center.x) < 1e-6 && Math.abs(center.y) < 1e-6);
});

test('setVideoAspect 更新投影矩阵（aspect 变化可感知）', () => {
  const p = new CameraProjection(1.0, { fovDeg: 55 });
  p.setVideoAspect(16 / 9);
  assert.ok(Math.abs(p.camera.aspect - 16 / 9) < 1e-9);
  assert.ok(p.fovDeg === 55);
  assert.ok(p.focalLengthPx > 0);
});
