/**
 * 笔画多选状态管理。
 *
 * 单一数据源：所有选中状态均由本类维护，鼠标与手势两套输入共用同一实例。
 * 无任何 DOM 依赖，可在任意环境（浏览器 / Worker / 测试）中使用。
 */

/** 点击模式：替换单选 / Ctrl 切换 / Shift 区间选择。 */
export type SelectionClickMode = 'replace' | 'toggle' | 'range';

/**
 * 笔画多选状态管理器。
 *
 * 内部维护：
 * - `_ids`：选中项顺序列表（去重，保持加入顺序）。
 * - `_lastId`：最近一次单点点击的主对象。
 * - `_anchorId`：区间选择的锚点。
 */
export class SpatialStrokeSelection {
  private _ids: string[] = [];
  private _lastId: string | null = null;
  private _anchorId: string | null = null;

  /** 任何变化后回调（同步触发）。 */
  onChange: ((ids: readonly string[]) => void) | null = null;

  constructor() {
    this._ids = [];
    this._lastId = null;
    this._anchorId = null;
    this.onChange = null;
  }

  /** 选中顺序列表（只读视图）。 */
  get ids(): readonly string[] {
    return this._ids;
  }

  /** 选中数量。 */
  get count(): number {
    return this._ids.length;
  }

  /** 最近一次单点点击的主对象；无则为 null。 */
  get lastId(): string | null {
    return this._lastId;
  }

  /** 区间选择的锚点；无则为 null。 */
  get anchorId(): string | null {
    return this._anchorId;
  }

  /** 判断某 id 是否被选中。 */
  isSelected(id: string): boolean {
    return this._ids.indexOf(id) !== -1;
  }

  /** 直接替换为单选；传 null 清空。 */
  select(id: string | null): void {
    if (id === null) {
      this.clear();
      return;
    }
    const next: string[] = [id];
    this._lastId = id;
    this._anchorId = id;
    this._apply(next);
  }

  /**
   * 列表/画布点击。
   * - replace：只选它（并设为新的 anchor）；
   * - toggle：在选中集合中增删该 id（Ctrl+Click），不改变 anchor；
   * - range：从 anchor 到该 id 的区间（按 orderedIds 中的顺序，含两端）全选（Shift+Click）。
   * orderedIds 为当前列表完整顺序（画布调用时按创建顺序传入）。
   */
  click(id: string, mode: SelectionClickMode, orderedIds?: readonly string[]): void {
    switch (mode) {
      case 'replace': {
        this._lastId = id;
        this._anchorId = id;
        this._apply([id]);
        return;
      }
      case 'toggle': {
        const idx = this._ids.indexOf(id);
        let next: string[];
        if (idx === -1) {
          next = this._ids.concat(id);
        } else {
          next = this._ids.slice(0, idx).concat(this._ids.slice(idx + 1));
        }
        this._lastId = id;
        this._apply(next);
        return;
      }
      case 'range': {
        const order = orderedIds ?? [];
        const anchor = this._anchorId;
        const anchorIdx = anchor === null ? -1 : order.indexOf(anchor);
        const targetIdx = order.indexOf(id);

        // anchor 缺失或不在 orderedIds 中：退化为单选该 id。
        if (anchorIdx === -1 || targetIdx === -1) {
          this._lastId = id;
          this._anchorId = id;
          this._apply([id]);
          return;
        }

        const start = Math.min(anchorIdx, targetIdx);
        const end = Math.max(anchorIdx, targetIdx);
        const next = order.slice(start, end + 1);
        this._lastId = id;
        // range 不改变 anchor。
        this._apply(next);
        return;
      }
      default: {
        // 穷尽检查，保证严格模式下模式覆盖完整。
        const _exhaustive: never = mode;
        throw new Error(`Unknown SelectionClickMode: ${String(_exhaustive)}`);
      }
    }
  }

  /** 批量替换选中集合（保持传入顺序，自动去重）。 */
  setIds(ids: readonly string[]): void {
    const seen = new Set<string>();
    const next: string[] = [];
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        next.push(id);
      }
    }
    this._lastId = next.length > 0 ? next[next.length - 1]! : null;
    this._anchorId = next.length > 0 ? next[0]! : null;
    this._apply(next);
  }

  /** 清空选中集合，同时清除 lastId 与 anchorId。 */
  clear(): void {
    this._lastId = null;
    this._anchorId = null;
    this._apply([]);
  }

  /**
   * 应用新的选中集合，并在内容实际变化时同步触发 onChange。
   * @param next 新的选中顺序列表（调用方保证已去重）。
   */
  private _apply(next: string[]): void {
    if (this._sameAs(next)) {
      return;
    }
    this._ids = next;
    const cb = this.onChange;
    if (cb) {
      cb(this._ids);
    }
  }

  /** 比较两个 id 列表是否完全一致（顺序敏感）。 */
  private _sameAs(next: readonly string[]): boolean {
    if (next.length !== this._ids.length) {
      return false;
    }
    for (let i = 0; i < next.length; i++) {
      if (next[i] !== this._ids[i]) {
        return false;
      }
    }
    return true;
  }
}