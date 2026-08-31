import * as cornerstone from '@cornerstonejs/core';
import {
  accumulateSliceAlongZ,
  blurSliceInPlace,
  gaussianKernel1D,
  sigmasFromMillimetres,
  writeAccumulator,
} from './volumeSmooth';

/**
 * Builds a Gaussian-smoothed copy of a loaded CT volume for the 3D viewport.
 *
 * Only the volume rendering reads the smoothed copy — the MPR viewports keep
 * the original, untouched voxels, so nothing diagnostic is ever measured off
 * blurred data.
 */

/** Named smoothing strengths, expressed as a Gaussian sigma in millimetres. */
export const SMOOTHING_LEVELS = {
  off: 0,
  light: 0.6,
  medium: 1.0,
  strong: 1.6,
} as const;

export type SmoothingLevel = keyof typeof SMOOTHING_LEVELS;

/** How many slices to process before yielding so the progress UI can paint. */
const SLICES_PER_YIELD = 24;

export interface SmoothProgress {
  phase: 'through-plane' | 'in-plane';
  done: number;
  total: number;
}

export interface BuildSmoothedVolumeOptions {
  /** Source volume id — must already be loaded into the Cornerstone cache. */
  volumeId: string;
  level: SmoothingLevel;
  onProgress?: (progress: SmoothProgress) => void;
  /** Set to abort a build that is no longer wanted (level changed, unmount). */
  signal?: { aborted: boolean };
}

/** Deterministic id so a rebuild at the same strength reuses the cached copy. */
export function smoothedVolumeId(volumeId: string, level: SmoothingLevel): string {
  return `${volumeId}::vrSmooth::${level}`;
}

/** Bytes the smoothed copy will occupy — surfaced before we try to allocate. */
export function estimateSmoothedVolumeBytes(volumeId: string): number {
  const volume = cornerstone.cache.getVolume(volumeId) as { dimensions?: number[] } | undefined;
  const dims = volume?.dimensions;
  if (!dims) return 0;
  return dims[0] * dims[1] * dims[2] * 2; // Int16
}

function sliceArrayOf(imageId: string | undefined): ArrayLike<number> | null {
  if (!imageId) return null;
  const image = cornerstone.cache.getImage(imageId) as
    | { voxelManager?: { getScalarData?: () => ArrayLike<number> } }
    | undefined;
  return image?.voxelManager?.getScalarData?.() ?? null;
}

/**
 * Hand control back to the event loop without paying a frame of latency.
 *
 * `requestAnimationFrame` would be the obvious choice, but a background tab
 * throttles it to roughly 1 Hz — a 990-slice study then takes 25 minutes
 * instead of half a minute. Message-channel tasks are not throttled, so the
 * build keeps running at full speed whether or not the tab is on screen.
 */
const yieldToEventLoop = (() => {
  if (typeof MessageChannel !== 'function') {
    return () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  const channel = new MessageChannel();
  const pending: Array<() => void> = [];
  channel.port1.onmessage = () => pending.shift()?.();
  return () =>
    new Promise<void>((resolve) => {
      pending.push(resolve);
      channel.port2.postMessage(null);
    });
})();

/**
 * Create (or reuse) the smoothed volume and return its id.
 *
 * The work is split into a through-plane pass that reads the source volume and
 * an in-plane pass that runs over the result, so no intermediate copy of the
 * volume is ever allocated — only the destination buffer and one slice-sized
 * accumulator.
 */
export async function buildSmoothedVolume({
  volumeId,
  level,
  onProgress,
  signal,
}: BuildSmoothedVolumeOptions): Promise<string | null> {
  const sigmaMm = SMOOTHING_LEVELS[level];
  if (!sigmaMm) return null;

  const targetId = smoothedVolumeId(volumeId, level);
  if (cornerstone.cache.getVolume(targetId)) return targetId;

  const source = cornerstone.cache.getVolume(volumeId) as any;
  if (!source?.imageIds?.length || !source?.dimensions) {
    throw new Error(`Smoothing source volume "${volumeId}" is not loaded`);
  }

  const [width, height, depth] = source.dimensions as [number, number, number];
  const sliceLength = width * height;
  const { xy, z } = sigmasFromMillimetres(sigmaMm, source.spacing ?? [1, 1, 1]);
  const kernelZ = gaussianKernel1D(z);
  const kernelXY = gaussianKernel1D(xy);

  const scalarData = new Int16Array(sliceLength * depth);
  const accumulator = new Float32Array(sliceLength);
  const lineScratch = new Float32Array(Math.max(width, height));

  const readSourceSlice = (index: number) => sliceArrayOf(source.imageIds[index]);

  // Pass 1 — through plane. Reads the untouched source, writes the destination.
  for (let k = 0; k < depth; k++) {
    if (signal?.aborted) return null;
    accumulateSliceAlongZ(accumulator, k, depth, kernelZ, readSourceSlice);
    writeAccumulator(scalarData.subarray(k * sliceLength, (k + 1) * sliceLength), accumulator);

    if (k % SLICES_PER_YIELD === SLICES_PER_YIELD - 1) {
      onProgress?.({ phase: 'through-plane', done: k + 1, total: depth });
      await yieldToEventLoop();
    }
  }

  // Pass 2 — in plane, on the destination. Safe in place: each line is copied
  // into a scratch buffer before it is written back.
  for (let k = 0; k < depth; k++) {
    if (signal?.aborted) return null;
    blurSliceInPlace(
      scalarData.subarray(k * sliceLength, (k + 1) * sliceLength),
      width,
      height,
      kernelXY,
      lineScratch
    );

    if (k % SLICES_PER_YIELD === SLICES_PER_YIELD - 1) {
      onProgress?.({ phase: 'in-plane', done: k + 1, total: depth });
      await yieldToEventLoop();
    }
  }

  if (signal?.aborted) return null;

  cornerstone.volumeLoader.createLocalVolume(targetId, {
    scalarData,
    metadata: source.metadata,
    dimensions: source.dimensions,
    spacing: source.spacing,
    origin: source.origin,
    direction: source.direction,
  } as any);

  return targetId;
}

/**
 * Drop every smoothed copy of `volumeId` except `keepLevel`.
 *
 * A 990-slice study is ~0.5 GB per copy, so stale strengths cannot be left in
 * the cache "just in case".
 */
export function releaseSmoothedVolumes(volumeId: string, keepLevel?: SmoothingLevel): void {
  for (const level of Object.keys(SMOOTHING_LEVELS) as SmoothingLevel[]) {
    if (level === 'off' || level === keepLevel) continue;
    const id = smoothedVolumeId(volumeId, level);
    const volume = cornerstone.cache.getVolume(id) as { imageIds?: string[] } | undefined;
    if (!volume) continue;

    // Evict the per-slice images first. createLocalVolume() registers one image
    // per slice under a deterministic id, and dropping only the volume leaves
    // them behind — the next build of the same strength then dies on
    // "putImageSync: imageId already in cache".
    for (const imageId of volume.imageIds ?? []) {
      try {
        cornerstone.cache.removeImageLoadObject(imageId, { force: true });
      } catch {
        /* already evicted */
      }
    }

    try {
      cornerstone.cache.removeVolumeLoadObject(id);
    } catch {
      /* already evicted */
    }
  }
}
