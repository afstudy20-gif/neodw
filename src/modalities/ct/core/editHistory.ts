/**
 * Per-operation undo for the 3D voxel editing tools (scalpel, region grow).
 *
 * Each edit records only the voxels it changed (sparse diff: flat index +
 * previous stored value), so one undo step reverts exactly one operation —
 * the old single full-volume backup could only ever jump back to baseline.
 * The full baseline snapshot stays in the caller (saveVolumeBackup) and backs
 * the "reset all edits" action.
 *
 * Memory is bounded by entry budgets: an operation larger than
 * MAX_EDIT_ENTRIES_PER_OP is applied but reported as unrecordable (the caller
 * keeps it out of the stack), and the stack as a whole never exceeds
 * MAX_EDIT_ENTRIES_TOTAL by dropping the oldest entries.
 */

export interface VoxelEdit {
  /** Flat voxel indices (k · ny · nx + j · nx + i), unique, in write order. */
  indices: Uint32Array;
  /** Stored value each index held immediately before the edit. */
  previous: Float64Array;
}

export const MAX_EDIT_ENTRIES_PER_OP = 6_000_000;
export const MAX_EDIT_ENTRIES_TOTAL = 12_000_000;

export class EditHistory {
  private stack: VoxelEdit[] = [];
  private totalEntries = 0;

  get depth(): number {
    return this.stack.length;
  }

  get canUndo(): boolean {
    return this.stack.length > 0;
  }

  /**
   * Record a finished operation. Returns false when the operation is too big
   * to step-undo; the caller must then treat it as only resettable via the
   * baseline snapshot.
   */
  push(edit: VoxelEdit): boolean {
    if (edit.indices.length > MAX_EDIT_ENTRIES_PER_OP) return false;
    while (this.totalEntries + edit.indices.length > MAX_EDIT_ENTRIES_TOTAL && this.stack.length > 0) {
      const dropped = this.stack.shift();
      if (dropped) this.totalEntries -= dropped.indices.length;
    }
    this.stack.push(edit);
    this.totalEntries += edit.indices.length;
    return true;
  }

  pop(): VoxelEdit | null {
    const edit = this.stack.pop() ?? null;
    if (edit) this.totalEntries -= edit.indices.length;
    return edit;
  }

  clear(): void {
    this.stack = [];
    this.totalEntries = 0;
  }
}

export interface EditRecorder {
  record(index: number, previousValue: number): void;
  finish(): VoxelEdit;
}

/** Collects the diff of one in-flight edit operation. */
export function createEditRecorder(): EditRecorder {
  const indices: number[] = [];
  const previous: number[] = [];
  return {
    record(index, previousValue) {
      indices.push(index);
      previous.push(previousValue);
    },
    finish() {
      return {
        indices: Uint32Array.from(indices),
        previous: Float64Array.from(previous),
      };
    },
  };
}
