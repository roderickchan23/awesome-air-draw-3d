import type { Point2D } from '../utils/Constants';
import { REFERENCE_CANVAS_WIDTH_MM } from '../utils/Constants';
import { computeBounds } from '../utils/MathUtils';
import { buildContourSet, type RawContourInput } from './ContourClassifier';
import { emptyContourSet, type ContourItem, type ContourRole, type ContourSet } from './ContourSet';

export interface ScaledContourSet {
  contours: Array<{ id: string; role: ContourRole; points: Point2D[]; depth: number }>;
  scaleX: number;
  scaleY: number;
  targetWidthMm: number;
  targetHeightMm: number;
  originalWidthMm: number;
  originalHeightMm: number;
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
}

interface Snapshot {
  raw: RawContourInput[];
  selectedId: string | null;
}

/**
 * Manages an ordered collection of closed contours with undo/redo, role overrides,
 * visibility, hierarchical classification and shared millimetre scaling.
 */
export class ContourManager {
  private raw: RawContourInput[] = [];
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private selectedId: string | null = null;
  private set: ContourSet = emptyContourSet();

  get contourSet(): ContourSet {
    return this.set;
  }

  get contours(): readonly ContourItem[] {
    return this.set.contours;
  }

  get count(): number {
    return this.raw.length;
  }

  get selection(): string | null {
    return this.selectedId;
  }

  private rebuild(): void {
    this.set = buildContourSet(this.raw);
    if (this.selectedId && !this.set.contours.some((c) => c.id === this.selectedId)) {
      this.selectedId = this.set.contours[0]?.id ?? null;
    }
  }

  private pushHistory(): void {
    this.undoStack.push({
      raw: this.raw.map((r) => ({ ...r, points: r.points.map((p) => ({ ...p })) })),
      selectedId: this.selectedId
    });
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
  }

  add(points: readonly Point2D[], options: { id?: string; closed?: boolean; manualRole?: ContourRole | null } = {}): ContourItem | null {
    if (points.length < 3) return null;
    this.pushHistory();
    const id = options.id ?? `C${String(this.raw.length + 1).padStart(2, '0')}_${Date.now().toString(36).slice(-4)}`;
    this.raw.push({ id, points: points.map((p) => ({ ...p })), closed: options.closed ?? true, manualRole: options.manualRole ?? null });
    this.rebuild();
    this.selectedId = id;
    return this.set.contours.find((c) => c.id === id) ?? null;
  }

  remove(id: string): boolean {
    const idx = this.raw.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    this.pushHistory();
    this.raw.splice(idx, 1);
    this.rebuild();
    return true;
  }

  setHidden(id: string, hidden: boolean): boolean {
    const item = this.raw.find((r) => r.id === id);
    if (!item) return false;
    this.pushHistory();
    item.hidden = hidden;
    this.rebuild();
    return true;
  }

  setRole(id: string, role: ContourRole | null): boolean {
    const item = this.raw.find((r) => r.id === id);
    if (!item) return false;
    this.pushHistory();
    item.manualRole = role;
    this.rebuild();
    return true;
  }

  autoClassify(): void {
    this.pushHistory();
    for (const item of this.raw) item.manualRole = null;
    this.rebuild();
  }

  select(id: string | null): void {
    this.selectedId = id && this.set.contours.some((c) => c.id === id) ? id : null;
  }

  clear(): void {
    if (this.raw.length === 0) return;
    this.pushHistory();
    this.raw = [];
    this.selectedId = null;
    this.rebuild();
  }

  load(contours: readonly RawContourInput[]): void {
    this.pushHistory();
    this.raw = contours.map((r) => ({ ...r, points: r.points.map((p) => ({ ...p })) }));
    this.selectedId = this.raw[0]?.id ?? null;
    this.rebuild();
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push({
      raw: this.raw.map((r) => ({ ...r, points: r.points.map((p) => ({ ...p })) })),
      selectedId: this.selectedId
    });
    this.raw = prev.raw;
    this.selectedId = prev.selectedId;
    this.rebuild();
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push({
      raw: this.raw.map((r) => ({ ...r, points: r.points.map((p) => ({ ...p })) })),
      selectedId: this.selectedId
    });
    this.raw = next.raw;
    this.selectedId = next.selectedId;
    this.rebuild();
    return true;
  }

  /** Scales ALL contours with one shared transform so holes retain exact relative placement. */
  scaleToMm(
    targetWidthMm: number,
    targetHeightMm: number,
    options: { center?: boolean; referenceWidthMm?: number } = {}
  ): ScaledContourSet {
    if (!Number.isFinite(targetWidthMm) || targetWidthMm <= 0 || !Number.isFinite(targetHeightMm) || targetHeightMm <= 0) {
      throw new Error('目标宽度与高度必须大于 0 mm。');
    }
    const visible = this.set.contours.filter((c) => !c.hidden && c.points.length >= 3);
    const all = visible.flatMap((c) => c.points);
    const bounds = computeBounds(all);
    if (bounds.width <= 0 || bounds.height <= 0) {
      throw new Error('轮廓集合包围盒退化，无法缩放。');
    }
    // Canvas Y grows downward; CAD Y grows upward.
    const mmBounds = {
      minX: bounds.minX * REFERENCE_CANVAS_WIDTH_MM,
      maxX: bounds.maxX * REFERENCE_CANVAS_WIDTH_MM,
      minY: -bounds.maxY * REFERENCE_CANVAS_WIDTH_MM,
      maxY: -bounds.minY * REFERENCE_CANVAS_WIDTH_MM,
      width: bounds.width * REFERENCE_CANVAS_WIDTH_MM,
      height: bounds.height * REFERENCE_CANVAS_WIDTH_MM
    };
    const scaleX = targetWidthMm / mmBounds.width;
    const scaleY = targetHeightMm / mmBounds.height;
    const center = options.center ?? true;
    const originX = center ? (mmBounds.minX + mmBounds.maxX) / 2 : mmBounds.minX;
    const originY = center ? (mmBounds.minY + mmBounds.maxY) / 2 : mmBounds.minY;
    const scaled = visible.map((c) => ({
      id: c.id,
      role: c.role,
      depth: c.depth,
      points: c.points.map((p) => ({
        x: (p.x * REFERENCE_CANVAS_WIDTH_MM - originX) * scaleX,
        y: (-p.y * REFERENCE_CANVAS_WIDTH_MM - originY) * scaleY
      }))
    }));
    return {
      contours: scaled,
      scaleX,
      scaleY,
      targetWidthMm,
      targetHeightMm,
      originalWidthMm: mmBounds.width,
      originalHeightMm: mmBounds.height,
      bounds: {
        minX: -targetWidthMm / 2,
        minY: -targetHeightMm / 2,
        maxX: targetWidthMm / 2,
        maxY: targetHeightMm / 2,
        width: targetWidthMm,
        height: targetHeightMm
      }
    };
  }
}
