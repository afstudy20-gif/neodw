import { describe, expect, it } from 'vitest';
import {
  clipBoxToIndexBounds,
  coarseContentBounds,
  parallelScaleForOrientedBounds,
  type ImageGeometry,
} from './contentBounds';

function makeVolume(
  nx: number,
  ny: number,
  nz: number,
  valueAt: (i: number, j: number, k: number) => number
) {
  const slices = Array.from({ length: nz }, (_, k) => {
    const slice = new Int16Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) slice[j * nx + i] = valueAt(i, j, k);
    }
    return slice;
  });
  return {
    dimensions: [nx, ny, nz] as [number, number, number],
    readSlice: (k: number) => slices[k] ?? null,
  };
}

const AIR = -1000;
const TISSUE = 50;

describe('coarseContentBounds', () => {
  it('returns null for a volume that is all air', () => {
    const { dimensions, readSlice } = makeVolume(16, 16, 16, () => AIR);
    expect(coarseContentBounds({ dimensions, readSlice, minHU: -300, stride: 4 })).toBeNull();
  });

  it('returns null when no slice can be read', () => {
    const { dimensions } = makeVolume(16, 16, 16, () => TISSUE);
    expect(
      coarseContentBounds({ dimensions, readSlice: () => null, minHU: -300, stride: 4 })
    ).toBeNull();
  });

  it('finds an exact box when the stride resolves every voxel', () => {
    const { dimensions, readSlice } = makeVolume(16, 16, 16, (i, j, k) =>
      i >= 4 && i <= 9 && j >= 5 && j <= 11 && k >= 2 && k <= 6 ? TISSUE : AIR
    );
    const bounds = coarseContentBounds({ dimensions, readSlice, minHU: -300, stride: 1 })!;
    expect(bounds.min).toEqual([4, 5, 2]);
    expect(bounds.max).toEqual([9, 11, 6]);
  });

  it('never reports a box tighter than the real content', () => {
    const inside = { i0: 5, i1: 10, j0: 6, j1: 9, k0: 3, k1: 12 };
    const { dimensions, readSlice } = makeVolume(32, 32, 32, (i, j, k) =>
      i >= inside.i0 && i <= inside.i1 && j >= inside.j0 && j <= inside.j1 &&
      k >= inside.k0 && k <= inside.k1
        ? TISSUE
        : AIR
    );

    const bounds = coarseContentBounds({ dimensions, readSlice, minHU: -300, stride: 4 })!;
    expect(bounds.min[0]).toBeLessThanOrEqual(inside.i0);
    expect(bounds.min[1]).toBeLessThanOrEqual(inside.j0);
    expect(bounds.min[2]).toBeLessThanOrEqual(inside.k0);
    expect(bounds.max[0]).toBeGreaterThanOrEqual(inside.i1);
    expect(bounds.max[1]).toBeGreaterThanOrEqual(inside.j1);
    expect(bounds.max[2]).toBeGreaterThanOrEqual(inside.k1);
  });

  it('clamps the padded box to the volume', () => {
    const { dimensions, readSlice } = makeVolume(8, 8, 8, () => TISSUE);
    const bounds = coarseContentBounds({ dimensions, readSlice, minHU: -300, stride: 4 })!;
    expect(bounds.min).toEqual([0, 0, 0]);
    expect(bounds.max).toEqual([7, 7, 7]);
  });

  it('honours the threshold', () => {
    const { dimensions, readSlice } = makeVolume(8, 8, 8, (i) => (i >= 4 ? 600 : 50));
    const bounds = coarseContentBounds({ dimensions, readSlice, minHU: 500, stride: 1 })!;
    expect(bounds.min[0]).toBe(4);
  });
});

describe('clipBoxToIndexBounds', () => {
  const FULL = { xMin: 0, xMax: 100, yMin: 0, yMax: 100, zMin: 0, zMax: 100 };

  /** 100x100x100 voxels spanning 0..99 mm on every axis, no flips. */
  const identity: ImageGeometry = {
    getBounds: () => [0, 99, 0, 99, 0, 99],
    getDimensions: () => [100, 100, 100],
    worldToIndex: (p) => [...p],
  };

  it('maps the full box onto the whole index range', () => {
    expect(clipBoxToIndexBounds(identity, FULL)).toEqual({
      min: [0, 0, 0],
      max: [99, 99, 99],
    });
  });

  it('maps a sub-box, rounding outwards so nothing is clipped away', () => {
    const bounds = clipBoxToIndexBounds(identity, { ...FULL, xMin: 25, xMax: 75 })!;
    expect(bounds.min[0]).toBeLessThanOrEqual(25);
    expect(bounds.max[0]).toBeGreaterThanOrEqual(74);
    expect(bounds.min[1]).toBe(0);
    expect(bounds.max[1]).toBe(99);
  });

  it('handles a flipped axis without producing an inverted box', () => {
    // Direction cosines that flip Z: world z → index 99 − z.
    const flipped: ImageGeometry = {
      ...identity,
      worldToIndex: ([x, y, z]) => [x, y, 99 - z],
    };
    const bounds = clipBoxToIndexBounds(flipped, { ...FULL, zMin: 0, zMax: 20 })!;
    expect(bounds.min[2]).toBeLessThan(bounds.max[2]);
    expect(bounds.max[2]).toBe(99);
    expect(bounds.min[2]).toBeGreaterThan(70);
  });

  it('clamps a box that maps outside the volume', () => {
    const shifted: ImageGeometry = {
      ...identity,
      worldToIndex: ([x, y, z]) => [x + 500, y - 500, z],
    };
    const bounds = clipBoxToIndexBounds(shifted, FULL)!;
    expect(bounds.min[0]).toBe(99);
    expect(bounds.max[0]).toBe(99);
    expect(bounds.min[1]).toBe(0);
    expect(bounds.max[1]).toBe(0);
  });

  it('returns null when the geometry is unusable', () => {
    expect(clipBoxToIndexBounds({ ...identity, getBounds: () => [] }, FULL)).toBeNull();
    expect(clipBoxToIndexBounds({ ...identity, getDimensions: () => [] }, FULL)).toBeNull();
  });
});

describe('parallelScaleForOrientedBounds', () => {
  // Anterior view: looking along +Y, superior (+Z) is up, so screen height is Z.
  const anterior = { viewDirection: [0, 1, 0] as const, viewUp: [0, 0, 1] as const };
  // Superior view: looking along −Z, anterior (−Y) is up, so screen height is Y.
  const superior = { viewDirection: [0, 0, -1] as const, viewUp: [0, -1, 0] as const };

  it('fits the vertical extent on a square viewport', () => {
    expect(
      parallelScaleForOrientedBounds({ worldSize: [100, 100, 200], aspect: 1, margin: 0, ...anterior })
    ).toBeCloseTo(100, 6);
  });

  it('measures height along the camera up vector, not along world Z', () => {
    // Same 500x500x620 body: tall from the front, but only 250 half-height from
    // above. Using world Z either way is what made auto-fit zoom out.
    const front = parallelScaleForOrientedBounds({
      worldSize: [500, 500, 620],
      aspect: 1,
      margin: 0,
      ...anterior,
    });
    const above = parallelScaleForOrientedBounds({
      worldSize: [500, 500, 620],
      aspect: 1,
      margin: 0,
      ...superior,
    });
    expect(front).toBeCloseTo(310, 6);
    expect(above).toBeCloseTo(250, 6);
  });

  it('grows the scale when the content is too wide for the aspect', () => {
    expect(
      parallelScaleForOrientedBounds({ worldSize: [400, 100, 200], aspect: 1, margin: 0, ...anterior })
    ).toBeCloseTo(200, 6);
  });

  it('needs less height as the viewport gets wider', () => {
    const narrow = parallelScaleForOrientedBounds({ worldSize: [400, 100, 200], aspect: 1, margin: 0, ...anterior });
    const wide = parallelScaleForOrientedBounds({ worldSize: [400, 100, 200], aspect: 2, margin: 0, ...anterior });
    expect(wide).toBeLessThan(narrow);
    expect(wide).toBeCloseTo(100, 6);
  });

  it('covers the diagonal on an oblique view', () => {
    const oblique = parallelScaleForOrientedBounds({
      worldSize: [200, 200, 200],
      viewDirection: [0, 1, 0],
      viewUp: [0, 0, 1],
      aspect: 1,
      margin: 0,
    });
    const rotated = parallelScaleForOrientedBounds({
      worldSize: [200, 200, 200],
      viewDirection: [0, 1, 0],
      viewUp: [1, 0, 1],
      aspect: 1,
      margin: 0,
    });
    expect(rotated).toBeGreaterThan(oblique);
    expect(rotated).toBeCloseTo(Math.SQRT2 * 100, 6);
  });

  it('adds the margin as a fraction', () => {
    expect(
      parallelScaleForOrientedBounds({ worldSize: [100, 100, 200], aspect: 1, margin: 0.1, ...anterior })
    ).toBeCloseTo(110, 6);
  });

  it('falls back to a square aspect for a nonsense value', () => {
    for (const aspect of [0, NaN]) {
      expect(
        parallelScaleForOrientedBounds({ worldSize: [400, 100, 200], aspect, margin: 0, ...anterior })
      ).toBeCloseTo(200, 6);
    }
  });

  it('falls back to the enclosing sphere when the camera basis is degenerate', () => {
    expect(
      parallelScaleForOrientedBounds({
        worldSize: [200, 200, 200],
        viewDirection: [0, 0, 0],
        viewUp: [0, 0, 1],
        aspect: 1,
        margin: 0,
      })
    ).toBeCloseTo(Math.hypot(100, 100, 100), 6);
  });
});
