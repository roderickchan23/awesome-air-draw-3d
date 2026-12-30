import * as THREE from 'three';

export interface SpatialStroke {
  id: string;
  points: THREE.Vector3[];
  timestamps: number[];
  confidence: number;
  closed: boolean;
  radius: number;
  smoothingLevel: number;
  valid: boolean;
}

export interface SpatialStrokeOptions {
  radius?: number;
  smoothingLevel?: number;
  confidence?: number;
}

let strokeCounter = 0;

export function createSpatialStroke(options: SpatialStrokeOptions = {}): SpatialStroke {
  return {
    id: `S${String(++strokeCounter).padStart(2, '0')}`,
    points: [],
    timestamps: [],
    confidence: options.confidence ?? 1,
    closed: false,
    radius: options.radius ?? 1.0,
    smoothingLevel: options.smoothingLevel ?? 45,
    valid: false
  };
}

export function spatialStrokeLength(stroke: SpatialStroke): number {
  let sum = 0;
  for (let i = 1; i < stroke.points.length; i++) {
    sum += stroke.points[i].distanceTo(stroke.points[i - 1]);
  }
  if (stroke.closed && stroke.points.length > 2) {
    sum += stroke.points[0].distanceTo(stroke.points[stroke.points.length - 1]);
  }
  return sum;
}

/** Manages multiple independent spatial strokes with selection, undo/redo and deletion. */
export class SpatialStrokeCollection {
  private strokes: SpatialStroke[] = [];
  private active: SpatialStroke | null = null;
  private selectedId: string | null = null;
  private redoStack: SpatialStroke[][] = [];

  get all(): readonly SpatialStroke[] {
    return this.strokes;
  }

  get current(): SpatialStroke | null {
    return this.active;
  }

  get selected(): SpatialStroke | null {
    return this.strokes.find((s) => s.id === this.selectedId) ?? this.strokes[this.strokes.length - 1] ?? null;
  }

  get count(): number {
    return this.strokes.length;
  }

  private snapshot(): SpatialStroke[] {
    return this.strokes.map((s) => ({
      ...s,
      points: s.points.map((p) => p.clone()),
      timestamps: s.timestamps.slice()
    }));
  }

  private pushUndo(): void {
    this.redoStack = [];
  }

  appendPoint(point: THREE.Vector3, timestampMs: number, confidence = 1): void {
    if (!this.active) {
      this.active = createSpatialStroke({ confidence });
    }
    this.active.points.push(point.clone());
    this.active.timestamps.push(timestampMs);
    this.active.confidence = Math.min(this.active.confidence, confidence);
  }

  finishStroke(minPoints = 3): SpatialStroke | null {
    const stroke = this.active;
    this.active = null;
    if (!stroke) return null;
    if (stroke.points.length < minPoints || spatialStrokeLength(stroke) < 0.5) return null;
    stroke.valid = true;
    this.pushUndo();
    this.strokes.push(stroke);
    this.selectedId = stroke.id;
    return stroke;
  }

  /** Closes a selected stroke by connecting its last point back to the first. */
  closeSelected(): boolean {
    const stroke = this.selected;
    if (!stroke || stroke.points.length < 3) return false;
    stroke.closed = true;
    return true;
  }

  select(id: string | null): void {
    this.selectedId = id;
  }

  delete(id: string): boolean {
    const idx = this.strokes.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    this.pushUndo();
    this.strokes.splice(idx, 1);
    if (this.selectedId === id) this.selectedId = this.strokes[0]?.id ?? null;
    return true;
  }

  clear(): void {
    if (this.strokes.length === 0 && !this.active) return;
    this.pushUndo();
    this.strokes = [];
    this.active = null;
    this.selectedId = null;
  }

  undo(): boolean {
    if (this.strokes.length === 0) return false;
    this.active = null;
    this.redoStack.push(this.snapshot());
    this.strokes.pop();
    this.selectedId = this.strokes[this.strokes.length - 1]?.id ?? null;
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.strokes = next;
    this.selectedId = this.strokes[this.strokes.length - 1]?.id ?? null;
    return true;
  }
}
