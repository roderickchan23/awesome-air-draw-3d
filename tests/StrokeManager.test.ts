import { describe, it } from 'node:test';
import { expect } from './assertHelpers';
import { StrokeManager } from '../src/drawing/StrokeManager';

describe('StrokeManager', () => {
  it('records one undo step per completed stroke and restores it on redo', () => {
    const sm = new StrokeManager();
    sm.beginStroke({ x: 0.1, y: 0.1 });
    sm.appendPoint({ x: 0.2, y: 0.1 });
    sm.appendPoint({ x: 0.2, y: 0.2 });
    expect(sm.finishStroke()).toBe(true);
    expect(sm.strokeCount).toBe(1);
    expect(sm.totalPoints).toBe(3);

    sm.undo();
    expect(sm.strokeCount).toBe(0);
    expect(sm.totalPoints).toBe(0);

    sm.redo();
    expect(sm.strokeCount).toBe(1);
    expect(sm.totalPoints).toBe(3);
  });

  it('discards noise strokes shorter than 3 points', () => {
    const sm = new StrokeManager();
    sm.beginStroke({ x: 0.1, y: 0.1 });
    sm.appendPoint({ x: 0.11, y: 0.1 });
    expect(sm.finishStroke()).toBe(false);
    expect(sm.strokeCount).toBe(0);
  });

  it('replaces strokes cleanly when loading demo shapes', () => {
    const sm = new StrokeManager();
    sm.beginStroke({ x: 0.1, y: 0.1 });
    sm.appendPoint({ x: 0.2, y: 0.1 });
    sm.appendPoint({ x: 0.2, y: 0.2 });
    sm.finishStroke();

    sm.loadStrokes([[{ x: 0.3, y: 0.3 }, { x: 0.4, y: 0.3 }, { x: 0.4, y: 0.4 }]]);
    expect(sm.strokeCount).toBe(1);
    expect(sm.selectedStrokeIndex).toBe(0);
    expect(sm.selectedStroke?.[0].x).toBeCloseTo(0.3, 6);

    sm.undo();
    expect(sm.strokeCount).toBe(1);
    expect(sm.selectedStroke?.[0].x).toBeCloseTo(0.1, 6);
  });

  it('closes a selected stroke without duplicating history entries', () => {
    const sm = new StrokeManager();
    sm.loadStrokes([[
      { x: 0.2, y: 0.2 }, { x: 0.5, y: 0.2 }, { x: 0.5, y: 0.5 }
    ]]);
    sm.replaceSelectedStroke([...sm.selectedStroke!, { ...sm.selectedStroke![0] }]);
    expect(sm.selectedStroke?.length).toBe(4);
    expect(sm.selectedStroke?.[0]).toEqual(sm.selectedStroke?.[3]);
    sm.undo();
    expect(sm.selectedStroke?.length).toBe(3);
  });
});
