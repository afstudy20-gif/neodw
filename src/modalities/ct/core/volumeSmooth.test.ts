import { describe, expect, it } from 'vitest';
import {
  accumulateSliceAlongZ,
  blurSliceInPlace,
  clampSliceIndex,
  convolveLineInPlace,
  gaussianKernel1D,
  kernelRadius,
  sigmasFromMillimetres,
  writeAccumulator,
} from './volumeSmooth';

describe('gaussianKernel1D', () => {
  it('returns the identity kernel for a non-positive sigma', () => {
    expect(Array.from(gaussianKernel1D(0))).toEqual([1]);
    expect(Array.from(gaussianKernel1D(-1))).toEqual([1]);
    expect(Array.from(gaussianKernel1D(NaN))).toEqual([1]);
  });

  it('is normalised, symmetric and peaks at the centre', () => {
    const kernel = gaussianKernel1D(1.2);
    const sum = kernel.reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 6);

    const r = kernelRadius(kernel);
    for (let i = 1; i <= r; i++) {
      expect(kernel[r - i]).toBeCloseTo(kernel[r + i], 6);
      expect(kernel[r]).toBeGreaterThan(kernel[r + i]);
    }
  });

  it('cuts the taps at 3 sigma', () => {
    expect(kernelRadius(gaussianKernel1D(1))).toBe(3);
    expect(kernelRadius(gaussianKernel1D(2))).toBe(6);
  });

  it('never degenerates to a single tap for a small positive sigma', () => {
    expect(kernelRadius(gaussianKernel1D(0.05))).toBe(1);
  });
});

describe('convolveLineInPlace', () => {
  it('leaves the line untouched for the identity kernel', () => {
    const data = Int16Array.of(1, 2, 3, 4);
    convolveLineInPlace(data, 0, 4, 1, gaussianKernel1D(0), new Float32Array(4));
    expect(Array.from(data)).toEqual([1, 2, 3, 4]);
  });

  it('preserves a constant line (clamped edges, normalised weights)', () => {
    const data = new Int16Array(8).fill(500);
    convolveLineInPlace(data, 0, 8, 1, gaussianKernel1D(1.5), new Float32Array(8));
    expect(Array.from(data)).toEqual(new Array(8).fill(500));
  });

  it('spreads an impulse into its neighbours', () => {
    const data = Int16Array.of(0, 0, 1000, 0, 0);
    convolveLineInPlace(data, 0, 5, 1, gaussianKernel1D(1), new Float32Array(5));
    expect(data[2]).toBeLessThan(1000);
    expect(data[1]).toBeGreaterThan(0);
    expect(data[3]).toBeGreaterThan(0);
    expect(data[1]).toBe(data[3]);
  });

  it('walks a strided line and leaves the interleaved one alone', () => {
    // Two interleaved lines: even indices vary, odd indices are a constant marker.
    const data = Int16Array.of(0, -1, 0, -1, 900, -1, 0, -1, 0, -1);
    convolveLineInPlace(data, 0, 5, 2, gaussianKernel1D(1), new Float32Array(5));
    expect(data[1]).toBe(-1);
    expect(data[3]).toBe(-1);
    expect(data[2]).toBeGreaterThan(0);
    expect(data[4]).toBeLessThan(900);
  });
});

describe('blurSliceInPlace', () => {
  it('preserves a constant slice', () => {
    const slice = new Int16Array(16).fill(-1000);
    blurSliceInPlace(slice, 4, 4, gaussianKernel1D(1), new Float32Array(4));
    expect(Array.from(slice)).toEqual(new Array(16).fill(-1000));
  });

  it('is a no-op for the identity kernel', () => {
    const slice = Int16Array.from({ length: 9 }, (_, i) => i * 10);
    blurSliceInPlace(slice, 3, 3, gaussianKernel1D(0), new Float32Array(3));
    expect(Array.from(slice)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80]);
  });

  it('lowers the peak and lifts the ring around an isolated bright voxel', () => {
    const slice = new Int16Array(25);
    slice[12] = 1000; // centre of a 5x5 slice
    blurSliceInPlace(slice, 5, 5, gaussianKernel1D(1), new Float32Array(5));

    expect(slice[12]).toBeLessThan(1000);
    expect(slice[11]).toBeGreaterThan(0);
    expect(slice[11]).toBe(slice[13]); // left/right symmetry
    expect(slice[7]).toBe(slice[17]); // up/down symmetry
  });
});

describe('clampSliceIndex', () => {
  it('extends the edges instead of wrapping', () => {
    expect(clampSliceIndex(-4, 10)).toBe(0);
    expect(clampSliceIndex(0, 10)).toBe(0);
    expect(clampSliceIndex(9, 10)).toBe(9);
    expect(clampSliceIndex(40, 10)).toBe(9);
  });
});

describe('accumulateSliceAlongZ', () => {
  const depth = 5;
  const sliceSize = 2;
  const volume = [
    Int16Array.of(0, 0),
    Int16Array.of(0, 0),
    Int16Array.of(600, 600),
    Int16Array.of(0, 0),
    Int16Array.of(0, 0),
  ];
  const read = (index: number) => volume[index];

  it('reproduces the source for the identity kernel', () => {
    const acc = new Float32Array(sliceSize);
    accumulateSliceAlongZ(acc, 2, depth, gaussianKernel1D(0), read);
    expect(Array.from(acc)).toEqual([600, 600]);
  });

  it('bleeds a bright slice into its neighbours symmetrically', () => {
    const kernel = gaussianKernel1D(1);
    const at = (k: number) => {
      const acc = new Float32Array(sliceSize);
      accumulateSliceAlongZ(acc, k, depth, kernel, read);
      return acc[0];
    };

    expect(at(2)).toBeLessThan(600);
    expect(at(1)).toBeGreaterThan(0);
    expect(at(1)).toBeCloseTo(at(3), 5);
  });

  it('clamps past the ends rather than reading undefined slices', () => {
    const acc = new Float32Array(sliceSize);
    expect(() => accumulateSliceAlongZ(acc, 0, depth, gaussianKernel1D(2), read)).not.toThrow();
    expect(acc[0]).toBeGreaterThan(0);
  });

  it('skips slices the reader cannot supply', () => {
    const acc = new Float32Array(sliceSize);
    accumulateSliceAlongZ(acc, 2, depth, gaussianKernel1D(1), (i) => (i === 2 ? volume[2] : null));
    expect(acc[0]).toBeGreaterThan(0);
    expect(acc[0]).toBeLessThan(600);
  });
});

describe('writeAccumulator', () => {
  it('rounds into the target and stops at the shorter length', () => {
    const target = new Int16Array(3);
    writeAccumulator(target, Float32Array.of(1.4, 2.5, -3.5, 99));
    expect(Array.from(target)).toEqual([1, 3, -3]);
  });
});

describe('sigmasFromMillimetres', () => {
  it('is disabled for a non-positive radius', () => {
    expect(sigmasFromMillimetres(0, [1, 1, 1])).toEqual({ xy: 0, z: 0 });
    expect(sigmasFromMillimetres(-2, [1, 1, 1])).toEqual({ xy: 0, z: 0 });
  });

  it('converts millimetres into per-axis voxel sigmas', () => {
    const { xy, z } = sigmasFromMillimetres(1, [0.5, 0.5, 2]);
    expect(xy).toBeCloseTo(2, 6);
    expect(z).toBeCloseTo(0.5, 6);
  });

  it('blurs anisotropic voxels by the same physical distance', () => {
    const spacing = [0.976562, 0.976562, 0.628];
    const { xy, z } = sigmasFromMillimetres(1.2, spacing);
    expect(xy * spacing[0]).toBeCloseTo(z * spacing[2], 6);
  });

  it('falls back to unit spacing when the metadata is unusable', () => {
    expect(sigmasFromMillimetres(1, [0, NaN, -3])).toEqual({ xy: 1, z: 1 });
  });
});
