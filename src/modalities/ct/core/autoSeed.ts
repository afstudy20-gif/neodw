/**
 * Automatic seed picking for the 3D region-grow isolate.
 *
 * A contrast CT cannot be separated into "heart" and "bone" by HU alone —
 * trabecular bone and contrast-filled blood both sit around 250–450 HU, so any
 * pure threshold that keeps the chambers keeps the ribs too. Connectivity is
 * what actually separates them: the chambers, aorta and great vessels form one
 * large connected blob, and the ribs form many small ones.
 *
 * Finding that blob at full resolution would mean a 250-million-voxel flood
 * fill just to choose a starting point, so the search runs on a strided grid
 * and only the resulting seed is mapped back to full resolution — the caller's
 * real grow still runs on every voxel.
 */

import type { IndexBounds } from './contentBounds';

export interface SeedSearchOptions {
  dimensions: readonly [number, number, number];
  minHU: number;
  maxHU: number;
  /** Returns one full-resolution slice, or null when it is not cached. */
  readSlice: (sliceIndex: number) => ArrayLike<number> | null;
  /** Search-grid decimation. 4 turns 512³ into a 128³ problem. */
  stride?: number;
  /** Optional index-space box to search inside, e.g. the active crop box. */
  bounds?: IndexBounds;
}

export interface SeedResult {
  /** Seed in full-resolution index space. */
  seed: [number, number, number];
  /** Size of the winning component, counted on the search grid. */
  componentVoxels: number;
}

const DEFAULT_STRIDE = 4;

/** Neighbour offsets for 6-connectivity, as (di, dj, dk). */
const NEIGHBOURS: readonly [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

/**
 * Sample the volume onto a coarse binary grid of "in the HU window" voxels.
 * Exported for testing; callers normally want {@link findLargestComponentSeed}.
 */
export function buildCoarseMask({
  dimensions,
  minHU,
  maxHU,
  readSlice,
  stride = DEFAULT_STRIDE,
  bounds,
}: SeedSearchOptions): { mask: Uint8Array; dims: [number, number, number] } {
  const [nx, ny, nz] = dimensions;
  const cx = Math.ceil(nx / stride);
  const cy = Math.ceil(ny / stride);
  const cz = Math.ceil(nz / stride);
  const mask = new Uint8Array(cx * cy * cz);

  const loI = bounds ? bounds.min[0] : 0;
  const hiI = bounds ? bounds.max[0] : nx - 1;
  const loJ = bounds ? bounds.min[1] : 0;
  const hiJ = bounds ? bounds.max[1] : ny - 1;
  const loK = bounds ? bounds.min[2] : 0;
  const hiK = bounds ? bounds.max[2] : nz - 1;

  for (let ck = 0; ck < cz; ck++) {
    const k = Math.min(ck * stride, nz - 1);
    if (k < loK || k > hiK) continue;
    const slice = readSlice(k);
    if (!slice) continue;

    for (let cj = 0; cj < cy; cj++) {
      const j = Math.min(cj * stride, ny - 1);
      if (j < loJ || j > hiJ) continue;
      const row = j * nx;
      for (let ci = 0; ci < cx; ci++) {
        const i = Math.min(ci * stride, nx - 1);
        if (i < loI || i > hiI) continue;
        const value = slice[row + i];
        if (value >= minHU && value <= maxHU) {
          mask[ck * cx * cy + cj * cx + ci] = 1;
        }
      }
    }
  }

  return { mask, dims: [cx, cy, cz] };
}

/**
 * Locate the largest connected in-window component and return a seed inside it,
 * in full-resolution index space.
 *
 * The seed is the member voxel closest to the component's centroid rather than
 * the centroid itself: a cardiac blood pool wraps around the myocardium, so its
 * centroid frequently lands in muscle that is outside the HU window.
 */
export function findLargestComponentSeed(options: SeedSearchOptions): SeedResult | null {
  const stride = options.stride ?? DEFAULT_STRIDE;
  const { mask, dims } = buildCoarseMask({ ...options, stride });
  const [cx, cy, cz] = dims;
  const sliceSize = cx * cy;

  const visited = new Uint8Array(mask.length);
  const queue = new Int32Array(mask.length);

  let bestMembers: Int32Array | null = null;
  let bestSize = 0;
  let bestCentroid: [number, number, number] = [0, 0, 0];

  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;

    visited[start] = 1;
    queue[0] = start;
    let head = 0;
    let tail = 1;
    let sumI = 0;
    let sumJ = 0;
    let sumK = 0;

    while (head < tail) {
      const index = queue[head++];
      const k = Math.floor(index / sliceSize);
      const rest = index - k * sliceSize;
      const j = Math.floor(rest / cx);
      const i = rest - j * cx;
      sumI += i;
      sumJ += j;
      sumK += k;

      for (const [di, dj, dk] of NEIGHBOURS) {
        const ni = i + di;
        const nj = j + dj;
        const nk = k + dk;
        if (ni < 0 || ni >= cx || nj < 0 || nj >= cy || nk < 0 || nk >= cz) continue;
        const neighbour = nk * sliceSize + nj * cx + ni;
        if (visited[neighbour] || !mask[neighbour]) continue;
        visited[neighbour] = 1;
        queue[tail++] = neighbour;
      }
    }

    if (tail > bestSize) {
      bestSize = tail;
      bestMembers = queue.slice(0, tail);
      bestCentroid = [sumI / tail, sumJ / tail, sumK / tail];
    }
  }

  if (!bestMembers || bestSize === 0) return null;

  let bestIndex = bestMembers[0];
  let bestDistance = Infinity;
  for (const index of bestMembers) {
    const k = Math.floor(index / sliceSize);
    const rest = index - k * sliceSize;
    const j = Math.floor(rest / cx);
    const i = rest - j * cx;
    const distance =
      (i - bestCentroid[0]) ** 2 + (j - bestCentroid[1]) ** 2 + (k - bestCentroid[2]) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }

  const k = Math.floor(bestIndex / sliceSize);
  const rest = bestIndex - k * sliceSize;
  const j = Math.floor(rest / cx);
  const i = rest - j * cx;

  const [nx, ny, nz] = options.dimensions;
  const coarseSeed: [number, number, number] = [
    Math.min(i * stride, nx - 1),
    Math.min(j * stride, ny - 1),
    Math.min(k * stride, nz - 1),
  ];

  const refined = refineSeedToWindow(coarseSeed, options, stride);
  return refined ? { seed: refined, componentVoxels: bestSize } : null;
}

/**
 * The coarse grid samples one voxel in `stride³`, so the mapped-back seed can
 * land just outside the window. Search its own stride-sized cell for a voxel
 * that really is in range before handing it to the grow.
 */
function refineSeedToWindow(
  seed: [number, number, number],
  { dimensions, minHU, maxHU, readSlice, bounds }: SeedSearchOptions,
  stride: number
): [number, number, number] | null {
  const [nx, ny, nz] = dimensions;
  const [si, sj, sk] = seed;
  const reach = Math.max(1, stride);

  // Stay inside the search box: a seed one voxel outside it would be rejected
  // by the grow that follows.
  const hiI = Math.min(nx - 1, bounds ? bounds.max[0] : nx - 1);
  const hiJ = Math.min(ny - 1, bounds ? bounds.max[1] : ny - 1);
  const hiK = Math.min(nz - 1, bounds ? bounds.max[2] : nz - 1);

  for (let dk = 0; dk < reach; dk++) {
    const k = Math.min(sk + dk, hiK);
    const slice = readSlice(k);
    if (!slice) continue;

    for (let dj = 0; dj < reach; dj++) {
      const j = Math.min(sj + dj, hiJ);
      for (let di = 0; di < reach; di++) {
        const i = Math.min(si + di, hiI);
        const value = slice[j * nx + i];
        if (value >= minHU && value <= maxHU) return [i, j, k];
      }
    }
  }

  return null;
}
