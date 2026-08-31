import { describe, expect, it } from 'vitest';
import { buildCoarseMask, findLargestComponentSeed } from './autoSeed';

/** Build a synthetic volume as a list of slices, filled by a predicate. */
function makeVolume(
  nx: number,
  ny: number,
  nz: number,
  valueAt: (i: number, j: number, k: number) => number
): { dimensions: [number, number, number]; readSlice: (k: number) => Int16Array | null } {
  const slices = Array.from({ length: nz }, (_, k) => {
    const slice = new Int16Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) slice[j * nx + i] = valueAt(i, j, k);
    }
    return slice;
  });
  return { dimensions: [nx, ny, nz], readSlice: (k) => slices[k] ?? null };
}

const AIR = -1000;
const BLOOD = 300;

describe('buildCoarseMask', () => {
  it('decimates the grid by the stride, rounding up', () => {
    const { dimensions, readSlice } = makeVolume(10, 6, 5, () => AIR);
    const { dims, mask } = buildCoarseMask({
      dimensions,
      minHU: 100,
      maxHU: 500,
      readSlice,
      stride: 4,
    });
    expect(dims).toEqual([3, 2, 2]);
    expect(mask.length).toBe(12);
    expect(mask.every((v) => v === 0)).toBe(true);
  });

  it('marks only voxels inside the HU window', () => {
    const { dimensions, readSlice } = makeVolume(4, 4, 4, (i) => (i < 2 ? BLOOD : 1200));
    const { mask, dims } = buildCoarseMask({
      dimensions,
      minHU: 100,
      maxHU: 500,
      readSlice,
      stride: 2,
    });
    const [cx, cy] = dims;
    expect(mask[0]).toBe(1); // i = 0 → blood
    expect(mask[1]).toBe(0); // i = 2 → bone, above the window
    expect(mask[cy * cx]).toBe(1);
  });

  it('treats an uncached slice as empty instead of throwing', () => {
    const { dimensions } = makeVolume(4, 4, 4, () => BLOOD);
    const { mask } = buildCoarseMask({
      dimensions,
      minHU: 100,
      maxHU: 500,
      readSlice: () => null,
      stride: 2,
    });
    expect(mask.every((v) => v === 0)).toBe(true);
  });
});

describe('findLargestComponentSeed', () => {
  const window = { minHU: 100, maxHU: 500 };

  it('returns null when nothing falls inside the window', () => {
    const { dimensions, readSlice } = makeVolume(8, 8, 8, () => AIR);
    expect(findLargestComponentSeed({ dimensions, readSlice, ...window, stride: 2 })).toBeNull();
  });

  it('prefers the large blob over several small ones', () => {
    // A 12-wide cube: a big slab on the left, two isolated specks on the right.
    const { dimensions, readSlice } = makeVolume(12, 12, 12, (i, j, k) => {
      const inSlab = i < 4 && j >= 2 && j < 10 && k >= 2 && k < 10;
      const isSpeck = (i === 10 && j === 2 && k === 2) || (i === 10 && j === 10 && k === 10);
      return inSlab || isSpeck ? BLOOD : AIR;
    });

    const result = findLargestComponentSeed({ dimensions, readSlice, ...window, stride: 2 });
    expect(result).not.toBeNull();
    expect(result!.seed[0]).toBeLessThan(4); // inside the slab, not on a speck
    expect(result!.componentVoxels).toBeGreaterThan(2);
  });

  it('returns a seed that is genuinely inside the HU window', () => {
    const { dimensions, readSlice } = makeVolume(16, 16, 16, (i, j, k) => {
      const inShell =
        i >= 3 && i < 13 && j >= 3 && j < 13 && k >= 3 && k < 13 &&
        !(i >= 6 && i < 10 && j >= 6 && j < 10 && k >= 6 && k < 10);
      return inShell ? BLOOD : AIR;
    });

    const result = findLargestComponentSeed({ dimensions, readSlice, ...window, stride: 2 });
    expect(result).not.toBeNull();

    const [i, j, k] = result!.seed;
    const value = readSlice(k)![j * dimensions[0] + i];
    expect(value).toBeGreaterThanOrEqual(window.minHU);
    expect(value).toBeLessThanOrEqual(window.maxHU);
  });

  it('does not join two blobs that only touch diagonally', () => {
    // 6-connectivity: a corner-to-corner touch is not connectivity.
    const { dimensions, readSlice } = makeVolume(8, 8, 2, (i, j, k) => {
      if (k !== 0) return AIR;
      const left = i < 3 && j < 3;
      const diagonalNeighbour = i === 3 && j === 3;
      return left || diagonalNeighbour ? BLOOD : AIR;
    });

    const result = findLargestComponentSeed({ dimensions, readSlice, ...window, stride: 1 });
    expect(result).not.toBeNull();
    expect(result!.componentVoxels).toBe(9); // the 3x3 block only
  });

  it('keeps the seed inside the volume for a stride that does not divide evenly', () => {
    const { dimensions, readSlice } = makeVolume(7, 7, 7, () => BLOOD);
    const result = findLargestComponentSeed({ dimensions, readSlice, ...window, stride: 4 });
    expect(result).not.toBeNull();
    const [i, j, k] = result!.seed;
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(7);
    expect(j).toBeLessThan(7);
    expect(k).toBeLessThan(7);
  });
});
