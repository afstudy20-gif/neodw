/**
 * Framing the 3D camera on the patient rather than on the acquisition box.
 *
 * `resetCamera()` fits the volume's bounding box, which on a CT is mostly air,
 * table and the reconstruction circle's corners — the patient ends up small and
 * off-centre. Sampling a coarse grid for voxels above an "is this tissue" floor
 * gives the box that actually matters, cheaply enough to run on every reset.
 */

export interface ContentBoundsOptions {
  dimensions: readonly [number, number, number];
  /** Everything at or above this value counts as content. −300 HU skips air. */
  minHU: number;
  readSlice: (sliceIndex: number) => ArrayLike<number> | null;
  /** Sampling step; 4 turns 512³ into 128³ lookups. */
  stride?: number;
}

export interface IndexBounds {
  min: [number, number, number];
  max: [number, number, number];
}

const DEFAULT_STRIDE = 4;

/**
 * Index-space bounding box of the voxels above `minHU`, inclusive on both ends.
 * Returns null when the volume is empty at that threshold.
 */
export function coarseContentBounds({
  dimensions,
  minHU,
  readSlice,
  stride = DEFAULT_STRIDE,
}: ContentBoundsOptions): IndexBounds | null {
  const [nx, ny, nz] = dimensions;

  let minI = Infinity;
  let minJ = Infinity;
  let minK = Infinity;
  let maxI = -Infinity;
  let maxJ = -Infinity;
  let maxK = -Infinity;

  for (let k = 0; k < nz; k += stride) {
    const slice = readSlice(k);
    if (!slice) continue;

    for (let j = 0; j < ny; j += stride) {
      const row = j * nx;
      for (let i = 0; i < nx; i += stride) {
        if (slice[row + i] < minHU) continue;
        if (i < minI) minI = i;
        if (i > maxI) maxI = i;
        if (j < minJ) minJ = j;
        if (j > maxJ) maxJ = j;
        if (k < minK) minK = k;
        if (k > maxK) maxK = k;
      }
    }
  }

  if (minI === Infinity) return null;

  // The grid samples every `stride`th voxel, so the true edge can sit up to
  // stride−1 voxels outside what we saw. Pad, then clamp back into the volume.
  const pad = stride - 1;
  return {
    min: [Math.max(0, minI - pad), Math.max(0, minJ - pad), Math.max(0, minK - pad)],
    max: [
      Math.min(nx - 1, maxI + pad),
      Math.min(ny - 1, maxJ + pad),
      Math.min(nz - 1, maxK + pad),
    ],
  };
}

/** Crop box as percentages of the volume's world bounds, per world axis. */
export interface ClipBoxPercent {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  zMin: number;
  zMax: number;
}

/** The slice of vtkImageData this module needs, kept structural for testing. */
export interface ImageGeometry {
  getBounds: () => number[];
  getDimensions: () => number[];
  worldToIndex: (point: number[]) => number[];
}

/**
 * Convert the crop box into an index-space box.
 *
 * All eight corners are mapped rather than just the two extremes: the volume's
 * direction cosines can permute or flip axes, so "min corner in world" is not
 * reliably "min corner in index".
 */
export function clipBoxToIndexBounds(
  imageData: ImageGeometry,
  box: ClipBoxPercent
): IndexBounds | null {
  const bounds = imageData.getBounds();
  const dimensions = imageData.getDimensions();
  if (!bounds || bounds.length < 6 || !dimensions || dimensions.length < 3) return null;

  const toWorld = (pct: number, min: number, max: number) => min + (pct / 100) * (max - min);
  const xs = [toWorld(box.xMin, bounds[0], bounds[1]), toWorld(box.xMax, bounds[0], bounds[1])];
  const ys = [toWorld(box.yMin, bounds[2], bounds[3]), toWorld(box.yMax, bounds[2], bounds[3])];
  const zs = [toWorld(box.zMin, bounds[4], bounds[5]), toWorld(box.zMax, bounds[4], bounds[5])];

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const index = imageData.worldToIndex([x, y, z]);
        for (let axis = 0; axis < 3; axis++) {
          if (index[axis] < min[axis]) min[axis] = index[axis];
          if (index[axis] > max[axis]) max[axis] = index[axis];
        }
      }
    }
  }

  if (!Number.isFinite(min[0]) || !Number.isFinite(max[0])) return null;

  return {
    min: min.map((v, axis) =>
      Math.max(0, Math.min(dimensions[axis] - 1, Math.floor(v)))
    ) as [number, number, number],
    max: max.map((v, axis) =>
      Math.max(0, Math.min(dimensions[axis] - 1, Math.ceil(v)))
    ) as [number, number, number],
  };
}

type Vec3 = readonly [number, number, number];

function normalise(v: Vec3): [number, number, number] | null {
  const length = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(length) || length < 1e-9) return null;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function cross(a: Vec3, b: Vec3): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/** Half-extent of an axis-aligned box measured along an arbitrary direction. */
function projectedHalfExtent(halfSize: Vec3, axis: Vec3): number {
  return (
    Math.abs(halfSize[0] * axis[0]) +
    Math.abs(halfSize[1] * axis[1]) +
    Math.abs(halfSize[2] * axis[2])
  );
}

export interface FitOptions {
  /** Full world size of the content box, per world axis. */
  worldSize: Vec3;
  /** Camera view direction (focal point − position); need not be normalised. */
  viewDirection: Vec3;
  viewUp: Vec3;
  /** Viewport width / height. */
  aspect: number;
  /** Padding as a fraction of the fitted content. */
  margin?: number;
}

/**
 * The `parallelScale` (half-height in world units) that just fits the content
 * box on screen for the current camera orientation.
 *
 * The box is axis-aligned in world space but the camera rarely is, so the box
 * is projected onto the camera's up and right vectors. Measuring against the
 * world axes instead is what makes an "auto fit" zoom the wrong way as soon as
 * the user rotates off a cardinal view.
 */
export function parallelScaleForOrientedBounds({
  worldSize,
  viewDirection,
  viewUp,
  aspect,
  margin = 0.06,
}: FitOptions): number {
  const halfSize: Vec3 = [worldSize[0] / 2, worldSize[1] / 2, worldSize[2] / 2];
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;

  const up = normalise(viewUp);
  const direction = normalise(viewDirection);
  if (!up || !direction) {
    // No usable orientation — fall back to the enclosing sphere.
    return Math.hypot(halfSize[0], halfSize[1], halfSize[2]) * (1 + margin);
  }

  const right = normalise(cross(direction, up)) ?? ([1, 0, 0] as [number, number, number]);

  const halfHeight = projectedHalfExtent(halfSize, up);
  const halfWidth = projectedHalfExtent(halfSize, right);

  return Math.max(halfHeight, halfWidth / safeAspect) * (1 + margin);
}
