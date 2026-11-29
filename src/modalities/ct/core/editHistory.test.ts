import { describe, expect, it } from 'vitest';
import {
  createEditRecorder,
  EditHistory,
  MAX_EDIT_ENTRIES_PER_OP,
  MAX_EDIT_ENTRIES_TOTAL,
  type VoxelEdit,
} from './editHistory';

function makeEdit(entries: Array<[number, number]>): VoxelEdit {
  return {
    indices: Uint32Array.from(entries.map(([i]) => i)),
    previous: Float64Array.from(entries.map(([, v]) => v)),
  };
}

describe('EditHistory', () => {
  it('pushes and pops operations in LIFO order (one undo step per operation)', () => {
    const history = new EditHistory();
    expect(history.canUndo).toBe(false);
    expect(history.pop()).toBeNull();

    history.push(makeEdit([[10, 300]]));
    history.push(makeEdit([[20, 900], [21, 910]]));
    expect(history.depth).toBe(2);
    expect(history.canUndo).toBe(true);

    const first = history.pop();
    expect(first?.indices).toEqual(Uint32Array.from([20, 21]));
    expect(first?.previous).toEqual(Float64Array.from([900, 910]));

    const second = history.pop();
    expect(second?.indices).toEqual(Uint32Array.from([10]));
    expect(history.pop()).toBeNull();
  });

  it('refuses operations larger than the per-op budget (applied but not step-undoable)', () => {
    const history = new EditHistory();
    const oversized = makeEdit(
      Array.from({ length: MAX_EDIT_ENTRIES_PER_OP + 1 }, (_, i) => [i, 0] as [number, number]),
    );
    expect(history.push(oversized)).toBe(false);
    expect(history.depth).toBe(0);
  });

  it('drops the oldest entries when the total budget would overflow', () => {
    const history = new EditHistory();
    const perOp = Math.floor(MAX_EDIT_ENTRIES_TOTAL / 4);
    const makeOp = (op: number) =>
      makeEdit(Array.from({ length: perOp }, (_, i) => [op * 1_000_000 + i, i] as [number, number]));

    history.push(makeOp(0));
    history.push(makeOp(1));
    history.push(makeOp(2));
    history.push(makeOp(3));
    history.push(makeOp(4)); // pushes the total to 1.25 × budget → op 0 drops

    expect(history.depth).toBe(4);
    // LIFO: popping drains ops 4, 3, 2 and the oldest SURVIVING op is #1 —
    // op #0 was dropped when the budget overflowed.
    history.pop(); history.pop(); history.pop();
    const oldest = history.pop();
    expect(oldest?.indices[0]).toBe(1_000_000);
    expect(history.pop()).toBeNull();
  });

  it('clear() empties the stack', () => {
    const history = new EditHistory();
    history.push(makeEdit([[1, 100]]));
    history.clear();
    expect(history.depth).toBe(0);
    expect(history.pop()).toBeNull();
  });
});

describe('createEditRecorder', () => {
  it('records index/previous pairs and finishes into typed arrays', () => {
    const recorder = createEditRecorder();
    recorder.record(5, 320);
    recorder.record(9, -3024);
    const edit = recorder.finish();
    expect(edit.indices).toBeInstanceOf(Uint32Array);
    expect(edit.previous).toBeInstanceOf(Float64Array);
    expect(Array.from(edit.indices)).toEqual([5, 9]);
    expect(Array.from(edit.previous)).toEqual([320, -3024]);
  });

  it('round-trips a large diff through push/pop', () => {
    const history = new EditHistory();
    const recorder = createEditRecorder();
    for (let i = 0; i < 10_000; i += 1) recorder.record(i, 1000 + i);
    expect(history.push(recorder.finish())).toBe(true);
    const edit = history.pop();
    expect(edit?.indices.length).toBe(10_000);
    expect(edit?.previous[9999]).toBe(1000 + 9999);
  });
});
