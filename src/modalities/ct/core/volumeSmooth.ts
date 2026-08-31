/**
 * Separable Gaussian smoothing primitives for CT volumes.
 *
 * Volume rendering amplifies CT photon noise: a single ray integrates hundreds
 * of voxels, so grain that is invisible on one MPR slice accumulates into the
 * speckled "sand" that makes browser VRT look cheaper than a workstation's.
 * Blurring the voxels the 3D pass reads removes the speckle while keeping
 * surfaces — the MPR views keep reading the untouched, diagnostic data.
 *
 * Everything here is pure and line/slice oriented so a caller can walk a
 * 990-slice study without ever materialising it as a single buffer.
 */

/** Kernel taps are cut at 3σ, where a Gaussian has ~0.3% of its mass left. */
const KERNEL_SIGMA_CUTOFF = 3;

export interface SmoothingSigmas {
  /** In-plane (columns / rows) sigma, in voxels. */
  xy: number;
  /** Through-plane sigma, in voxels. */
  z: number;
}

/**
 * Normalised 1-D Gaussian kernel, symmetric around its centre tap.
 * `sigma <= 0` yields the identity kernel `[1]`.
 */
export function gaussianKernel1D(sigma: number): Float32Array {
  if (!Number.isFinite(sigma) || sigma <= 0) return Float32Array.of(1);

  const radius = Math.max(1, Math.ceil(KERNEL_SIGMA_CUTOFF * sigma));
  const kernel = new Float32Array(radius * 2 + 1);
  const denom = 2 * sigma * sigma;

  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const w = Math.exp(-(i * i) / denom);
    kernel[i + radius] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  return kernel;
}

/** Half-width of a kernel produced by {@link gaussianKernel1D}. */
export function kernelRadius(kernel: Float32Array): number {
  return (kernel.length - 1) / 2;
}

/**
 * Convolve one strided line of `data` in place, clamping at both ends so edge
 * voxels are extended rather than darkened toward zero.
 *
 * `scratch` must hold at least `count` entries; it is reused across lines so a
 * full slice pass allocates nothing.
 */
export function convolveLineInPlace(
  data: { [index: number]: number; length: number },
  start: number,
  count: number,
  stride: number,
  kernel: Float32Array,
  scratch: Float32Array
): void {
  if (kernel.length === 1 || count === 0) return;

  const radius = kernelRadius(kernel);
  const last = count - 1;

  for (let i = 0; i < count; i++) scratch[i] = data[start + i * stride];

  for (let i = 0; i < count; i++) {
    let acc = 0;
    for (let k = -radius; k <= radius; k++) {
      let j = i + k;
      if (j < 0) j = 0;
      else if (j > last) j = last;
      acc += scratch[j] * kernel[k + radius];
    }
    data[start + i * stride] = Math.round(acc);
  }
}

/**
 * Blur a single slice in place along both in-plane axes.
 * `scratch` must hold at least `max(width, height)` entries.
 */
export function blurSliceInPlace(
  slice: { [index: number]: number; length: number },
  width: number,
  height: number,
  kernel: Float32Array,
  scratch: Float32Array
): void {
  if (kernel.length === 1) return;

  for (let y = 0; y < height; y++) {
    convolveLineInPlace(slice, y * width, width, 1, kernel, scratch);
  }
  for (let x = 0; x < width; x++) {
    convolveLineInPlace(slice, x, height, width, kernel, scratch);
  }
}

/** Clamp a slice index into `[0, depth - 1]` (edge extension along Z). */
export function clampSliceIndex(index: number, depth: number): number {
  if (index < 0) return 0;
  if (index >= depth) return depth - 1;
  return index;
}

/**
 * Through-plane pass for one output slice: `Σ kernel[j] · source(k + j)`.
 *
 * The caller supplies `readSlice`, so the source slices are fetched lazily and
 * the accumulator is the only buffer that has to exist.
 */
export function accumulateSliceAlongZ(
  accumulator: Float32Array,
  sliceIndex: number,
  depth: number,
  kernel: Float32Array,
  readSlice: (index: number) => ArrayLike<number> | null
): void {
  accumulator.fill(0);
  const radius = kernelRadius(kernel);

  for (let k = -radius; k <= radius; k++) {
    const weight = kernel[k + radius];
    if (weight === 0) continue;

    const source = readSlice(clampSliceIndex(sliceIndex + k, depth));
    if (!source) continue;

    const n = Math.min(accumulator.length, source.length);
    for (let i = 0; i < n; i++) accumulator[i] += source[i] * weight;
  }
}

/** Write a Float32 accumulator back into an integer slice, rounding once. */
export function writeAccumulator(
  target: { [index: number]: number; length: number },
  accumulator: Float32Array
): void {
  const n = Math.min(target.length, accumulator.length);
  for (let i = 0; i < n; i++) target[i] = Math.round(accumulator[i]);
}

/**
 * Convert a physical smoothing radius into per-axis voxel sigmas.
 *
 * CT voxels are almost never isotropic (0.98 × 0.98 × 0.63 mm here), so a
 * single voxel sigma would blur the axes by different physical amounts and
 * flatten anatomy along the thin axis.
 */
export function sigmasFromMillimetres(
  sigmaMm: number,
  spacing: readonly number[]
): SmoothingSigmas {
  if (!Number.isFinite(sigmaMm) || sigmaMm <= 0) return { xy: 0, z: 0 };

  const spacingX = Number.isFinite(spacing[0]) && spacing[0] > 0 ? spacing[0] : 1;
  const spacingY = Number.isFinite(spacing[1]) && spacing[1] > 0 ? spacing[1] : 1;
  const spacingZ = Number.isFinite(spacing[2]) && spacing[2] > 0 ? spacing[2] : 1;

  // One in-plane sigma: rows and columns are equally spaced on every CT we read.
  const inPlaneSpacing = (spacingX + spacingY) / 2;

  return {
    xy: sigmaMm / inPlaneSpacing,
    z: sigmaMm / spacingZ,
  };
}
