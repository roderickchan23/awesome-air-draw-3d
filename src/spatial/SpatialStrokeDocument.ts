import * as THREE from 'three';

export interface StrokeTransform {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

export interface StrokeRecord {
  id: string;
  name: string;
  originalPoints: THREE.Vector3[];
  radius: number;
  color: string;
  smoothingLevel: number;
  closed: boolean;
  transform: StrokeTransform;
  visible: boolean;
  locked: boolean;
  groupId: string | null;
  creationTimestamp: number;
}

export interface StrokeCommand {
  label: string;
  undo(): void;
  redo(): void;
}

/**
 * 深拷贝点数组（逐点 clone）。
 */
function clonePoints(points: readonly THREE.Vector3[]): THREE.Vector3[] {
  return points.map((p) => p.clone());
}

/**
 * 深拷贝变换对象（各分量 clone）。
 */
function cloneTransform(t: StrokeTransform): StrokeTransform {
  return {
    position: t.position.clone(),
    quaternion: t.quaternion.clone(),
    scale: t.scale.clone(),
  };
}

/**
 * 深拷贝一条笔画的完整状态。
 */
function cloneRecord(r: StrokeRecord): StrokeRecord {
  return {
    id: r.id,
    name: r.name,
    originalPoints: clonePoints(r.originalPoints),
    radius: r.radius,
    color: r.color,
    smoothingLevel: r.smoothingLevel,
    closed: r.closed,
    transform: cloneTransform(r.transform),
    visible: r.visible,
    locked: r.locked,
    groupId: r.groupId,
    creationTimestamp: r.creationTimestamp,
  };
}

/**
 * 空间笔画数据文档：纯数据层，管理笔画集合与命令式撤销/重做。
 * 不涉及任何 Three.js Mesh 或 DOM 操作。
 */
export class SpatialStrokeDocument {
  private readonly records = new Map<string, StrokeRecord>();
  private readonly order: string[] = [];
  private readonly undoStack: StrokeCommand[] = [];
  private readonly redoStack: StrokeCommand[] = [];

  constructor() {}

  /** 所有笔画（按插入顺序）。 */
  get all(): readonly StrokeRecord[] {
    return this.order.map((id) => this.records.get(id)!);
  }

  /** 按 ID 获取笔画。 */
  get(id: string): StrokeRecord | undefined {
    return this.records.get(id);
  }

  /** 笔画数量。 */
  get count(): number {
    return this.records.size;
  }

  /** 下一个可用 ID，形如 "S01"、"S02"…（跳过已存在的）。 */
  get nextId(): string {
    let n = 1;
    while (true) {
      const candidate = `S${String(n).padStart(2, '0')}`;
      if (!this.records.has(candidate)) {
        return candidate;
      }
      n++;
    }
  }

  /**
   * 添加一条笔画（入撤销栈，label "add stroke"）。
   * 若同 ID 已存在则忽略。
   */
  add(record: StrokeRecord): void {
    if (this.records.has(record.id)) {
      return;
    }
    const snapshot = cloneRecord(record);
    const id = record.id;

    const doAdd = (): void => {
      this.records.set(id, cloneRecord(snapshot));
      this.order.push(id);
    };
    const doRemove = (): void => {
      this.records.delete(id);
      const idx = this.order.indexOf(id);
      if (idx !== -1) {
        this.order.splice(idx, 1);
      }
    };

    doAdd();

    this.pushCommand({
      label: 'add stroke',
      undo: doRemove,
      redo: doAdd,
    });
  }

  /**
   * 移除一条笔画（入撤销栈）。
   * @returns 是否成功移除
   */
  remove(id: string): boolean {
    const existing = this.records.get(id);
    if (!existing) {
      return false;
    }
    const snapshot = cloneRecord(existing);
    const index = this.order.indexOf(id);

    const doRemove = (): void => {
      this.records.delete(id);
      const idx = this.order.indexOf(id);
      if (idx !== -1) {
        this.order.splice(idx, 1);
      }
    };
    const doAdd = (): void => {
      this.records.set(id, cloneRecord(snapshot));
      const insertAt = Math.min(Math.max(index, 0), this.order.length);
      this.order.splice(insertAt, 0, id);
    };

    doRemove();

    this.pushCommand({
      label: 'remove stroke',
      undo: doAdd,
      redo: doRemove,
    });

    return true;
  }

  /**
   * 更新笔画的可变字段（入撤销栈）。
   * 不允许修改 id / originalPoints / transform。
   * @returns 是否成功更新
   */
  update(
    id: string,
    patch: Partial<Omit<StrokeRecord, 'id' | 'originalPoints' | 'transform'>>,
    label: string,
  ): boolean {
    const existing = this.records.get(id);
    if (!existing) {
      return false;
    }

    const before: Partial<Omit<StrokeRecord, 'id' | 'originalPoints' | 'transform'>> = {};
    const after: Partial<Omit<StrokeRecord, 'id' | 'originalPoints' | 'transform'>> = {};

    for (const key of Object.keys(patch) as Array<
      keyof Omit<StrokeRecord, 'id' | 'originalPoints' | 'transform'>
    >) {
      const value = patch[key];
      if (value === undefined) {
        continue;
      }
      const prev = existing[key];
      if (prev === value) {
        continue;
      }
      (before as Record<string, unknown>)[key] = prev;
      (after as Record<string, unknown>)[key] = value;
    }

    if (Object.keys(after).length === 0) {
      return false;
    }

    const applyPatch = (
      target: Partial<Omit<StrokeRecord, 'id' | 'originalPoints' | 'transform'>>,
    ): void => {
      const rec = this.records.get(id);
      if (!rec) {
        return;
      }
      for (const key of Object.keys(target) as Array<
        keyof Omit<StrokeRecord, 'id' | 'originalPoints' | 'transform'>
      >) {
        const value = target[key];
        if (value === undefined) {
          continue;
        }
        (rec as unknown as Record<string, unknown>)[key] = value;
      }
    };

    applyPatch(after);

    this.pushCommand({
      label,
      undo: () => applyPatch(before),
      redo: () => applyPatch(after),
    });

    return true;
  }

  /**
   * 替换原始采样轨迹（用于重新平滑），旧数组完整备份（入撤销栈）。
   * @returns 是否成功替换
   */
  replacePoints(id: string, points: readonly THREE.Vector3[], label: string): boolean {
    const existing = this.records.get(id);
    if (!existing) {
      return false;
    }

    const oldPoints = clonePoints(existing.originalPoints);
    const newPoints = clonePoints(points);

    const setPoints = (pts: THREE.Vector3[]): void => {
      const rec = this.records.get(id);
      if (!rec) {
        return;
      }
      rec.originalPoints = clonePoints(pts);
    };

    setPoints(newPoints);

    this.pushCommand({
      label,
      undo: () => setPoints(oldPoints),
      redo: () => setPoints(newPoints),
    });

    return true;
  }

  /**
   * 整体替换 transform，旧值备份（入撤销栈）。
   * @returns 是否成功替换
   */
  applyTransform(id: string, transform: StrokeTransform, label: string): boolean {
    const existing = this.records.get(id);
    if (!existing) {
      return false;
    }

    const oldTransform = cloneTransform(existing.transform);
    const newTransform = cloneTransform(transform);

    const setTransform = (t: StrokeTransform): void => {
      const rec = this.records.get(id);
      if (!rec) {
        return;
      }
      rec.transform = cloneTransform(t);
    };

    setTransform(newTransform);

    this.pushCommand({
      label,
      undo: () => setTransform(oldTransform),
      redo: () => setTransform(newTransform),
    });

    return true;
  }

  /**
   * 世界空间绕原点整体旋转所有笔画（左乘 transform：position 旋转、quaternion 前乘）。
   * 用于「坐标系旋转 → 已有笔画跟着坐标系一起走」。入撤销栈（单条命令）。
   *
   * V2.4：`perIdRotation` 允许为个别笔画指定**不同的**旋转（例如在一次抓轴拖动过程中
   * 才完成的笔画，只应接受「它完成之后」的那部分旋转，否则会被重复变换）。
   * 未出现在该表中的笔画使用 `rotation`。撤销时各自按自己的逆旋转还原。
   *
   * @returns 是否存在可旋转的笔画
   */
  rotateAll(
    rotation: THREE.Quaternion,
    label = 'rotate coordinate frame',
    perIdRotation?: ReadonlyMap<string, THREE.Quaternion>,
  ): boolean {
    const ids = this.order.slice();
    if (ids.length === 0) return false;
    const fwd = rotation.clone().normalize();
    // 每条笔画实际使用的旋转（未指定者用整体旋转）
    const used = new Map<string, THREE.Quaternion>();
    for (const id of ids) {
      const custom = perIdRotation?.get(id);
      used.set(id, custom ? custom.clone().normalize() : fwd.clone());
    }
    const apply = (sign: 1 | -1): void => {
      for (const id of ids) {
        const rec = this.records.get(id);
        if (!rec) continue;
        const r = used.get(id)!;
        const q = sign === 1 ? r : r.clone().invert();
        rec.transform.position.applyQuaternion(q);
        rec.transform.quaternion.premultiply(q).normalize();
      }
    };
    apply(1);
    this.pushCommand({
      label,
      undo: () => apply(-1),
      redo: () => apply(1)
    });
    return true;
  }

  /**
   * 外部自定义命令入栈，并清空 redo 栈。
   */
  pushCommand(cmd: StrokeCommand): void {
    this.undoStack.push(cmd);
    this.redoStack.length = 0;
  }

  /**
   * V2.4.3：对当前全部笔画做深拷贝快照（含顺序），供「清空全部笔画」的
   * 可撤销命令在 undo 时完整还原。不修改文档状态、不入撤销栈。
   */
  snapshotAll(): StrokeRecord[] {
    return this.order.map((id) => cloneRecord(this.records.get(id)!));
  }

  /**
   * V2.4.3：把快照恢复为文档全部内容（替换现有内容）。
   * 仅供「清空全部笔画」命令的 undo / redo 闭包使用；不入撤销栈。
   */
  restoreAll(snapshot: readonly StrokeRecord[]): void {
    this.records.clear();
    this.order.length = 0;
    for (const rec of snapshot) {
      this.records.set(rec.id, cloneRecord(rec));
      this.order.push(rec.id);
    }
  }

  /**
   * V2.4.3：移除全部笔画但**不入撤销栈**（命令由调用方用 pushCommand 组装，
   * 以便把 2D 轮廓 / 预览等一起并入同一个可撤销操作）。
   * @returns 被移除笔画的深拷贝快照（按原顺序）
   */
  removeAllRaw(): StrokeRecord[] {
    const snapshot = this.snapshotAll();
    this.records.clear();
    this.order.length = 0;
    return snapshot;
  }

  /**
   * 撤销一步。
   * @returns 是否有可撤销的命令
   */
  undo(): boolean {
    const cmd = this.undoStack.pop();
    if (!cmd) {
      return false;
    }
    cmd.undo();
    this.redoStack.push(cmd);
    return true;
  }

  /**
   * 重做一步。
   * @returns 是否有可重做的命令
   */
  redo(): boolean {
    const cmd = this.redoStack.pop();
    if (!cmd) {
      return false;
    }
    cmd.redo();
    this.undoStack.push(cmd);
    return true;
  }

  /** 是否可撤销。 */
  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** 是否可重做。 */
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /**
   * 把一组笔画设为同一 groupId；返回 groupId（未传则生成 "G01"…）。入撤销栈。
   * @returns 成功返回 groupId，无有效笔画返回 null
   */
  group(ids: readonly string[], groupId?: string): string | null {
    const validIds = ids.filter((id) => this.records.has(id));
    if (validIds.length === 0) {
      return null;
    }

    const finalGroupId = groupId ?? this.nextGroupId();

    const before = new Map<string, string | null>();
    for (const id of validIds) {
      before.set(id, this.records.get(id)!.groupId);
    }

    const applyGroup = (gid: string | null): void => {
      for (const id of validIds) {
        const rec = this.records.get(id);
        if (rec) {
          rec.groupId = gid;
        }
      }
    };

    applyGroup(finalGroupId);

    this.pushCommand({
      label: 'group strokes',
      undo: () => {
        for (const [id, gid] of before) {
          const rec = this.records.get(id);
          if (rec) {
            rec.groupId = gid;
          }
        }
      },
      redo: () => applyGroup(finalGroupId),
    });

    return finalGroupId;
  }

  /**
   * 清除一组笔画的 groupId。入撤销栈。
   * @returns 是否至少有一条笔画被清除分组
   */
  ungroup(ids: readonly string[]): boolean {
    const validIds = ids.filter((id) => this.records.has(id));
    if (validIds.length === 0) {
      return false;
    }

    const before = new Map<string, string | null>();
    let changed = false;
    for (const id of validIds) {
      const gid = this.records.get(id)!.groupId;
      before.set(id, gid);
      if (gid !== null) {
        changed = true;
      }
    }

    if (!changed) {
      return false;
    }

    const applyUngroup = (): void => {
      for (const id of validIds) {
        const rec = this.records.get(id);
        if (rec) {
          rec.groupId = null;
        }
      }
    };

    applyUngroup();

    this.pushCommand({
      label: 'ungroup strokes',
      undo: () => {
        for (const [id, gid] of before) {
          const rec = this.records.get(id);
          if (rec) {
            rec.groupId = gid;
          }
        }
      },
      redo: applyUngroup,
    });

    return true;
  }

  /**
   * 生成下一个未被占用的 groupId，形如 "G01"、"G02"…
   */
  private nextGroupId(): string {
    const used = new Set<string>();
    for (const rec of this.records.values()) {
      if (rec.groupId !== null) {
        used.add(rec.groupId);
      }
    }
    let n = 1;
    while (true) {
      const candidate = `G${String(n).padStart(2, '0')}`;
      if (!used.has(candidate)) {
        return candidate;
      }
      n++;
    }
  }
}