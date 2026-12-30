import type { Point2D } from '../utils/Constants';

interface Snapshot {
  strokes: Point2D[][];
  activeStroke: Point2D[] | null;
  selectedIndex: number;
}

function clonePoints(points: readonly Point2D[]): Point2D[] {
  return points.map((p) => ({ x: p.x, y: p.y }));
}

function cloneSnapshot(s: Snapshot): Snapshot {
  return {
    strokes: s.strokes.map(clonePoints),
    activeStroke: s.activeStroke ? clonePoints(s.activeStroke) : null,
    selectedIndex: s.selectedIndex
  };
}

/** Manages distinct air-drawn strokes with snapshot-based undo/redo. */
export class StrokeManager {
  private strokes: Point2D[][] = [];
  private activeStroke: Point2D[] | null = null;
  private selectedIndex = -1;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private readonly maxPointsPerStroke = 3000;
  private readonly historyLimit = 60;

  private snapshot(): Snapshot {
    return cloneSnapshot({
      strokes: this.strokes,
      activeStroke: this.activeStroke,
      selectedIndex: this.selectedIndex
    });
  }

  private pushHistory(): void {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > this.historyLimit) this.undoStack.shift();
    this.redoStack = [];
  }

  private restore(s: Snapshot): void {
    const copy = cloneSnapshot(s);
    this.strokes = copy.strokes;
    this.activeStroke = copy.activeStroke;
    this.selectedIndex = copy.selectedIndex;
  }

  get committedStrokes(): readonly Point2D[][] {
    return this.strokes;
  }

  get currentStroke(): readonly Point2D[] | null {
    return this.activeStroke;
  }

  get selectedStroke(): Point2D[] | null {
    const idx = this.selectedIndex >= 0 ? this.selectedIndex : this.strokes.length - 1;
    return idx >= 0 && idx < this.strokes.length ? this.strokes[idx] : null;
  }

  get selectedStrokeIndex(): number {
    return this.selectedIndex;
  }

  get strokeCount(): number {
    return this.strokes.length;
  }

  get totalPoints(): number {
    return this.strokes.reduce((sum, s) => sum + s.length, 0) + (this.activeStroke?.length ?? 0);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0 || this.activeStroke !== null;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  selectStroke(index: number): void {
    if (index >= 0 && index < this.strokes.length) this.selectedIndex = index;
  }

  beginStroke(firstPoint?: Point2D): void {
    this.pushHistory();
    this.activeStroke = firstPoint ? [{ ...firstPoint }] : [];
  }

  appendPoint(point: Point2D): void {
    if (!this.activeStroke) return;
    if (this.activeStroke.length >= this.maxPointsPerStroke) return;
    this.activeStroke.push({ ...point });
  }

  /** Ends the active stroke. Strokes below minPoints are discarded as noise. */
  finishStroke(minPoints = 3): boolean {
    const candidate = this.activeStroke;
    this.activeStroke = null;
    if (!candidate || candidate.length < minPoints) return false;
    this.strokes.push(candidate);
    this.selectedIndex = this.strokes.length - 1;
    return true;
  }

  cancelStroke(): void {
    this.activeStroke = null;
  }

  undo(): void {
    if (this.activeStroke !== null) {
      // Discard the in-progress stroke and restore the pre-begin snapshot.
      const prev = this.undoStack.pop();
      if (prev) this.restore(prev);
      else this.activeStroke = null;
      return;
    }
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(this.snapshot());
    this.restore(prev);
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(this.snapshot());
    this.restore(next);
  }

  replaceSelectedStroke(points: readonly Point2D[]): void {
    const idx = this.selectedIndex >= 0 ? this.selectedIndex : this.strokes.length - 1;
    if (idx < 0 || idx >= this.strokes.length) return;
    this.pushHistory();
    this.strokes[idx] = clonePoints(points);
    this.selectedIndex = idx;
  }

  deleteSelectedStroke(): void {
    const idx = this.selectedIndex >= 0 ? this.selectedIndex : this.strokes.length - 1;
    if (idx < 0 || idx >= this.strokes.length) return;
    this.pushHistory();
    this.strokes.splice(idx, 1);
    this.selectedIndex = Math.min(idx, this.strokes.length - 1);
  }

  clear(): void {
    if (this.strokes.length === 0 && this.activeStroke === null) return;
    this.pushHistory();
    this.strokes = [];
    this.activeStroke = null;
    this.selectedIndex = -1;
  }

  /** Replaces all strokes (Demo Mode / test presets), recording undo history. */
  loadStrokes(strokes: readonly (readonly Point2D[])[]): void {
    this.pushHistory();
    this.strokes = strokes.map(clonePoints);
    this.activeStroke = null;
    this.selectedIndex = this.strokes.length > 0 ? 0 : -1;
  }
}
