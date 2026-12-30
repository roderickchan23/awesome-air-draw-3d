import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { SpatialStrokeDocument, type StrokeRecord } from '../src/spatial/SpatialStrokeDocument';
import { SpatialStrokeSelection } from '../src/spatial/SpatialStrokeSelection';

function makeRecord(id: string): StrokeRecord {
  return {
    id,
    name: id,
    originalPoints: [new THREE.Vector3(0, 0, 0), new THREE.Vector3(10, 0, 1)],
    radius: 1,
    color: '#4a90d9',
    smoothingLevel: 0,
    closed: false,
    transform: {
      position: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      scale: new THREE.Vector3(1, 1, 1)
    },
    visible: true,
    locked: false,
    groupId: null,
    creationTimestamp: Date.now()
  };
}

test('add / remove 入撤销栈，undo/redo 完整恢复顺序', () => {
  const doc = new SpatialStrokeDocument();
  doc.add(makeRecord('S01'));
  doc.add(makeRecord('S02'));
  assert.equal(doc.count, 2);
  doc.remove('S01');
  assert.equal(doc.count, 1);
  assert.equal(doc.all[0].id, 'S02');
  assert.ok(doc.undo());
  assert.equal(doc.count, 2);
  assert.equal(doc.all[0].id, 'S01');
  assert.ok(doc.redo());
  assert.equal(doc.count, 1);
});

test('update 只入 changed 字段并可撤销（transform 不允许经 update 修改）', () => {
  const doc = new SpatialStrokeDocument();
  doc.add(makeRecord('S01'));
  assert.ok(doc.update('S01', { color: '#ff0000', visible: false }, 'edit'));
  const rec = doc.get('S01')!;
  assert.equal(rec.color, '#ff0000');
  assert.equal(rec.visible, false);
  assert.ok(doc.undo());
  assert.equal(doc.get('S01')!.color, '#4a90d9');
});

test('applyTransform 与 replacePoints 各自可撤销且互不串扰', () => {
  const doc = new SpatialStrokeDocument();
  doc.add(makeRecord('S01'));
  const t = {
    position: new THREE.Vector3(5, 0, 0),
    quaternion: new THREE.Quaternion(),
    scale: new THREE.Vector3(1, 1, 1)
  };
  assert.ok(doc.applyTransform('S01', t, 'move'));
  assert.ok(doc.replacePoints('S01', [new THREE.Vector3(1, 1, 1)], 'resample'));
  assert.equal(doc.get('S01')!.originalPoints.length, 1);
  assert.ok(doc.get('S01')!.transform.position.x === 5);
  assert.ok(doc.undo()); // 撤销 replacePoints
  assert.equal(doc.get('S01')!.originalPoints.length, 2);
  assert.ok(doc.undo()); // 撤销 applyTransform
  assert.equal(doc.get('S01')!.transform.position.x, 0);
});

test('group / ungroup 入撤销栈', () => {
  const doc = new SpatialStrokeDocument();
  doc.add(makeRecord('S01'));
  doc.add(makeRecord('S02'));
  const gid = doc.group(['S01', 'S02']);
  assert.ok(gid);
  assert.equal(doc.get('S01')!.groupId, gid);
  assert.ok(doc.ungroup(['S01']));
  assert.equal(doc.get('S01')!.groupId, null);
  assert.ok(doc.undo());
  assert.equal(doc.get('S01')!.groupId, gid);
});

test('nextId 跳过已存在 ID', () => {
  const doc = new SpatialStrokeDocument();
  doc.add(makeRecord('S01'));
  doc.add(makeRecord('S02'));
  assert.equal(doc.nextId, 'S03');
});

// ---------------- SpatialStrokeSelection ----------------

test('单选 / replace 清空旧选择', () => {
  const sel = new SpatialStrokeSelection();
  sel.click('A', 'replace');
  assert.deepEqual(sel.ids, ['A']);
  sel.click('B', 'replace');
  assert.deepEqual(sel.ids, ['B']);
});

test('Ctrl toggle 增删且不改 anchor', () => {
  const sel = new SpatialStrokeSelection();
  sel.click('A', 'replace');
  const anchor = sel.anchorId;
  sel.click('B', 'toggle');
  assert.deepEqual(sel.ids, ['A', 'B']);
  assert.equal(sel.anchorId, anchor);
  sel.click('A', 'toggle');
  assert.deepEqual(sel.ids, ['B']);
});

test('Shift range 依 orderedIds 区间全选（含两端）', () => {
  const sel = new SpatialStrokeSelection();
  sel.click('A', 'replace');
  sel.click('D', 'range', ['A', 'B', 'C', 'D']);
  assert.deepEqual(sel.ids, ['A', 'B', 'C', 'D']);
  // anchor 缺失时退化为单选
  const sel2 = new SpatialStrokeSelection();
  sel2.click('C', 'range', ['A', 'B', 'C', 'D']);
  assert.deepEqual(sel2.ids, ['C']);
});

test('onChange 仅在实际变化时触发；setIds 去重', () => {
  const sel = new SpatialStrokeSelection();
  let calls = 0;
  sel.onChange = () => calls++;
  sel.click('A', 'replace');
  sel.click('A', 'replace'); // 无变化
  assert.equal(calls, 1);
  sel.setIds(['X', 'X', 'Y']);
  assert.deepEqual(sel.ids, ['X', 'Y']);
});
