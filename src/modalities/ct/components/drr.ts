/**
 * DRR — digitally reconstructed radiograph (X-ray fluoroscopy simulation).
 *
 * A radiograph is the line integral of X-ray attenuation along each ray:
 *
 *     S(u, v) = ∫ μ(HU(x)) dl
 *
 * We realise this physically on the GPU with VTK.js's ADDITIVE_INTENSITY_BLEND
 * volume ray-cast: the mapper accumulates colour·opacity at each sample along the
 * ray. Mapping the colour to a flat white ramp and the opacity to μ(HU) makes the
 * accumulated value proportional to ∫μ dl — a true attenuation projection, from
 * whatever direction the camera points (arbitrary-angle fluoroscopy). Denser
 * tissue accumulates more, so bone is bright on a black field, matching a
 * fluoroscopy/DRR positive.
 *
 * Cornerstone's BlendModes enum does not expose additive blend, so the caller
 * sets it on the underlying vtk mapper directly (setBlendModeToAdditiveIntensity
 * / setBlendMode(4)). This module holds the pure, GPU-independent math so it can
 * be unit-tested without a WebGL context.
 */

/** HU at/below which a voxel is air and contributes no attenuation. */
export const DRR_HU_AIR = -1000;

/** HU control points spanning the CT range for the attenuation transfer function. */
export const DRR_HU_POINTS = [-1000, -500, -200, 0, 200, 500, 1000, 2000, 3071];

/**
 * Relative linear attenuation coefficient for a CT number (water = 1.0 at 0 HU).
 *
 *     μ(HU) = 1 + HU/1000   for HU > -1000, clamped at 0.
 *
 * This is the standard first-order relation between CT number and attenuation
 * (HU is defined as 1000·(μ − μ_water)/μ_water, so μ/μ_water = 1 + HU/1000).
 * Air (HU ≤ -1000) and anything below it contributes nothing.
 */
export function huToAttenuation(hu: number): number {
  if (hu <= DRR_HU_AIR) return 0;
  return Math.max(0, 1 + hu / 1000);
}

/**
 * Build a VTK scalarOpacity transfer-function string whose opacity at each HU is
 * μ(HU) scaled by `density`. Under additive blend the mapper then accumulates
 * roughly `density · ∫μ dl` along each ray.
 *
 * `density` is the exposure gain: higher makes the projection brighter/denser.
 * The per-sample opacity is clamped to [0, 1] as the mapper requires.
 */
export function buildAttenuationOpacity(density: number, huPoints: number[] = DRR_HU_POINTS): string {
  const gain = Math.max(0, density);
  const pts = huPoints.map(
    (hu) => [hu, Math.max(0, Math.min(1, huToAttenuation(hu) * gain))] as [number, number],
  );
  return pts.length * 2 + ' ' + pts.map(([h, o]) => `${h} ${o.toFixed(5)}`).join(' ');
}

/**
 * Flat white colour ramp so the additive accumulation reads out as grayscale
 * (a radiograph). Two control points across the full CT range are enough.
 */
export function buildRadiographColor(): string {
  // 'N hu r g b  hu r g b ...' — white at both ends.
  return `2 ${DRR_HU_AIR} 1 1 1 3071 1 1 1`;
}

/**
 * Map a 0..1 UI exposure slider to a transfer-function density gain. The response
 * is exponential so the low end has fine control (typical for X-ray exposure):
 * exposure 0 → very faint, 1 → dense. Anchored so the mid slider is a sensible
 * default for chest/abdomen CT.
 */
export function exposureToDensity(exposure01: number): number {
  const e = Math.max(0, Math.min(1, exposure01));
  // 0.004 … 0.08 spanning two decades, exponential.
  return 0.004 * Math.pow(20, e);
}

/**
 * Tissue-selective attenuation multipliers inspired by FleXray's synthetic DRR
 * decomposition and dual-energy / bone-suppressed chest radiography.
 *
 * - Setting `boneWeight = 0` produces a **Bone-Suppressed DRR** (soft tissue & lung
 *   parenchyma isolated without rib/spine superposition).
 * - Setting `softTissueWeight = 0, boneWeight = 1.5` produces a **Skeletal DRR**.
 */
export interface TissueAttenuationWeights {
  /** Multiplier for aerated lung parenchyma (-1000 < HU <= -150). Default 1.0 */
  airLungWeight?: number;
  /** Multiplier for fat, fluid, and soft tissue (-150 < HU <= 200). Default 1.0 */
  softTissueWeight?: number;
  /** Multiplier for cortical/trabecular bone (200 < HU <= 1500). Default 1.0 */
  boneWeight?: number;
  /** Multiplier for high-Z contrast/metal/implants (HU > 1500). Default 1.0 */
  metalContrastWeight?: number;
}

/**
 * Relative linear attenuation coefficient with tissue-band weighting.
 */
export function huToWeightedAttenuation(
  hu: number,
  weights: TissueAttenuationWeights = {},
): number {
  const base = huToAttenuation(hu);
  if (base <= 0) return 0;

  const wLung = Math.max(0, weights.airLungWeight ?? 1);
  const wSoft = Math.max(0, weights.softTissueWeight ?? 1);
  const wBone = Math.max(0, weights.boneWeight ?? 1);
  const wMetal = Math.max(0, weights.metalContrastWeight ?? 1);

  if (hu <= -150) return base * wLung;
  if (hu <= 200) return base * wSoft;
  if (hu <= 1500) return base * wBone;
  return base * wMetal;
}

/**
 * Build a VTK scalarOpacity transfer-function string using tissue-selective weights
 * (e.g., bone-suppressed DRR or contrast-enhanced fluoroscopy).
 */
export function buildTissueWeightedAttenuationOpacity(
  density: number,
  weights: TissueAttenuationWeights,
  huPoints: number[] = DRR_HU_POINTS,
): string {
  const gain = Math.max(0, density);
  const pts = huPoints.map(
    (hu) =>
      [
        hu,
        Math.max(0, Math.min(1, huToWeightedAttenuation(hu, weights) * gain)),
      ] as [number, number],
  );
  return pts.length * 2 + ' ' + pts.map(([h, o]) => `${h} ${o.toFixed(5)}`).join(' ');
}

export interface ProjectedDrrMaskResult {
  width: number;
  height: number;
  /** Binary 2D footprint ∈ {0, 1} matching FleXray's 2D projected structure channel. */
  binaryMask2d: Uint8Array;
  /** Ray-integrated voxel thickness along the projection axis. */
  thicknessMap2d: Uint16Array;
  /** Fraction of 2D detector pixels covered by the projected structure [0, 1]. */
  areaFraction: number;
}

/**
 * Project a 3D binary CT mask (`[cols, rows, slices]`, layout `z*rows*cols + y*cols + x`)
 * onto a 2D virtual detector plane (`ap`, `lat`, or `axial`), producing both a binary
 * FleXray-compatible 2D mask and a ray-thickness map.
 */
export function projectBinaryMaskTo2DDrr(
  mask3d: Uint8Array,
  dims: [number, number, number],
  axis: 'ap' | 'lat' | 'axial' = 'ap',
): ProjectedDrrMaskResult {
  const [cols, rows, slices] = dims;
  if (cols <= 0 || rows <= 0 || slices <= 0) {
    throw new Error(`Invalid 3D mask dimensions: [${cols}, ${rows}, ${slices}]`);
  }
  const expected = cols * rows * slices;
  if (mask3d.length !== expected) {
    throw new Error(`3D mask length mismatch: expected ${expected}, got ${mask3d.length}`);
  }

  let width = cols;
  let height = slices;
  if (axis === 'lat') {
    width = rows;
    height = slices;
  } else if (axis === 'axial') {
    width = cols;
    height = rows;
  }

  const total2d = width * height;
  const binaryMask2d = new Uint8Array(total2d);
  const thicknessMap2d = new Uint16Array(total2d);
  const sliceStride = rows * cols;

  for (let z = 0; z < slices; z += 1) {
    const zBase = z * sliceStride;
    for (let y = 0; y < rows; y += 1) {
      const yBase = zBase + y * cols;
      for (let x = 0; x < cols; x += 1) {
        if (!mask3d[yBase + x]) continue;
        let idx2d = 0;
        if (axis === 'ap') {
          idx2d = z * width + x;
        } else if (axis === 'lat') {
          idx2d = z * width + y;
        } else {
          idx2d = y * width + x;
        }
        binaryMask2d[idx2d] = 1;
        if (thicknessMap2d[idx2d] < 65535) {
          thicknessMap2d[idx2d] += 1;
        }
      }
    }
  }

  let active = 0;
  for (let i = 0; i < total2d; i += 1) {
    if (binaryMask2d[i]) active += 1;
  }

  return {
    width,
    height,
    binaryMask2d,
    thicknessMap2d,
    areaFraction: total2d > 0 ? active / total2d : 0,
  };
}

/**
 * Quantify multi-label anatomical superposition across projected 2D binary masks
 * (e.g., heart + lungs + ribs overlapping along the same X-ray beam).
 */
export function computeProjectedMaskOverlap(masks2d: readonly Uint8Array[]): {
  unionPixels: number;
  multiLabelPixels: number;
  overlapRatio: number;
} {
  if (masks2d.length === 0) {
    return { unionPixels: 0, multiLabelPixels: 0, overlapRatio: 0 };
  }
  const len = masks2d[0].length;
  let unionPixels = 0;
  let multiLabelPixels = 0;

  for (let i = 0; i < len; i += 1) {
    let count = 0;
    for (let m = 0; m < masks2d.length; m += 1) {
      if (masks2d[m][i]) count += 1;
    }
    if (count >= 1) unionPixels += 1;
    if (count >= 2) multiLabelPixels += 1;
  }

  return {
    unionPixels,
    multiLabelPixels,
    overlapRatio: unionPixels > 0 ? multiLabelPixels / unionPixels : 0,
  };
}

