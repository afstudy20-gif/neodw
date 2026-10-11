/**
 * Pure image math and postprocessing for FleXray inference in NeoDW.
 *
 * Implements the exact preprocessing contract of `fxr.inference.preprocessing`:
 *   grayscale -> [0, 1] -> zero-pad to square -> separable PIL-bilinear resize (256x256)
 *   -> per-image percentile min-max normalization (0.5th / 99.5th, eps=1e-8).
 *
 * Also supports direct 8/16-bit DICOM scalar arrays (including MONOCHROME1 inversion)
 * so radiographs do not lose bit-depth by going through an 8-bit canvas first.
 */

import {
  FLEXRAY_LABELS,
  FLEXRAY_PREPROCESSING,
  type FleXrayLabelSpec,
  type FleXrayPreprocessingSpec,
} from './manifest';

export interface FleXrayPadGeometry {
  side: number;
  padLeft: number;
  padTop: number;
  width: number;
  height: number;
}

export interface FleXrayPreprocessedResult {
  /** Normalized model input tensor data (size * size, float32) */
  input: Float32Array;
  /** Resized [0, 1] square pixels before normalization (used as TTA base input) */
  ttaInput: Float32Array;
  /** Original and padded geometry for mapping predictions back to native space */
  geometry: FleXrayPadGeometry;
}

export interface FleXrayProbeHit {
  index: number;
  name: string;
  labelTr: string;
  labelEn: string;
  color: string;
  probability: number;
}

/**
 * Convert canvas RGBA pixels to a grayscale Float32Array in [0, 1].
 * Matches Pillow's RGB -> L luma weights (0.299 / 0.587 / 0.114).
 */
export function grayscaleFromImageData(imageData: {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}): Float32Array {
  const { data, width, height } = imageData;
  const gray = new Float32Array(width * height);
  for (let i = 0; i < gray.length; i += 1) {
    const o = i * 4;
    gray[i] = (data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114) / 255.0;
  }
  return gray;
}

/**
 * Convert raw DICOM pixel data (8-bit, 16-bit signed/unsigned, float, or RGB)
 * into a 1-channel Float32Array scaled to [0, 1].
 *
 * Honors `invert` (e.g. `MONOCHROME1` radiographs where bone is dark in stored pixels).
 */
export function grayscaleFromDicomPixels(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  options: { invert?: boolean; channels?: number } = {},
): Float32Array {
  const numPixels = width * height;
  if (numPixels <= 0 || pixels.length < numPixels) {
    throw new Error(`Invalid DICOM pixel buffer length ${pixels.length} for ${width}x${height}`);
  }
  const channels = options.channels ?? Math.max(1, Math.floor(pixels.length / numPixels));
  const gray = new Float32Array(numPixels);

  let minVal = Infinity;
  let maxVal = -Infinity;

  if (channels >= 3) {
    for (let i = 0; i < numPixels; i += 1) {
      const o = i * channels;
      const v = pixels[o] * 0.299 + pixels[o + 1] * 0.587 + pixels[o + 2] * 0.114;
      const finite = Number.isFinite(v) ? v : 0;
      gray[i] = finite;
      if (finite < minVal) minVal = finite;
      if (finite > maxVal) maxVal = finite;
    }
  } else {
    for (let i = 0; i < numPixels; i += 1) {
      const v = pixels[i];
      const finite = Number.isFinite(v) ? v : 0;
      gray[i] = finite;
      if (finite < minVal) minVal = finite;
      if (finite > maxVal) maxVal = finite;
    }
  }

  const range = maxVal - minVal;
  if (range > 0 && Number.isFinite(range)) {
    const invRange = 1 / range;
    for (let i = 0; i < numPixels; i += 1) {
      const scaled = (gray[i] - minVal) * invRange;
      gray[i] = options.invert ? 1 - scaled : scaled;
    }
  } else {
    gray.fill(0);
  }

  return gray;
}

/**
 * Zero-pad a grayscale image to a centered square canvas.
 * Matches `fxr`'s `_pad_to_square`: `padLeft = floor((side - w) / 2)`, `padTop = floor((side - h) / 2)`.
 */
export function padToSquare(
  gray: Float32Array,
  width: number,
  height: number,
): FleXrayPadGeometry & { data: Float32Array } {
  const side = Math.max(width, height);
  const padLeft = Math.floor((side - width) / 2);
  const padTop = Math.floor((side - height) / 2);
  if (width === height) {
    return { data: Float32Array.from(gray), side, padLeft, padTop, width, height };
  }
  const padded = new Float32Array(side * side);
  for (let y = 0; y < height; y += 1) {
    padded.set(
      gray.subarray(y * width, (y + 1) * width),
      (y + padTop) * side + padLeft,
    );
  }
  return { data: padded, side, padLeft, padTop, width, height };
}

/**
 * Resample one axis with PIL's BILINEAR (triangle) filter.
 * Deterministic across browsers and identical to Pillow's downscale filter support.
 */
function resampleRows(
  src: Float32Array,
  inWidth: number,
  inHeight: number,
  outWidth: number,
): Float32Array {
  const scale = inWidth / outWidth;
  const filterScale = Math.max(scale, 1.0);
  const support = filterScale;
  const out = new Float32Array(outWidth * inHeight);
  for (let ox = 0; ox < outWidth; ox += 1) {
    const center = (ox + 0.5) * scale;
    const start = Math.max(Math.floor(center - support + 0.5), 0);
    const stop = Math.min(Math.ceil(center + support - 0.5) + 1, inWidth);
    const weights = new Float32Array(stop - start);
    let total = 0;
    for (let sx = start; sx < stop; sx += 1) {
      const t = Math.abs((sx + 0.5 - center) / filterScale);
      const w = t < 1 ? 1 - t : 0;
      weights[sx - start] = w;
      total += w;
    }
    const normTotal = total > 0 ? total : 1;
    for (let y = 0; y < inHeight; y += 1) {
      let value = 0;
      const rowOffset = y * inWidth;
      for (let sx = start; sx < stop; sx += 1) {
        value += src[rowOffset + sx] * weights[sx - start];
      }
      out[y * outWidth + ox] = value / normTotal;
    }
  }
  return out;
}

function transpose(src: Float32Array, width: number, height: number): Float32Array {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      out[x * height + y] = src[y * width + x];
    }
  }
  return out;
}

/**
 * Resize a square grayscale image with the PIL BILINEAR filter.
 */
export function resizeBilinear(src: Float32Array, side: number, outSide: number): Float32Array {
  if (side === outSide) {
    return Float32Array.from(src);
  }
  const rows = resampleRows(src, side, side, outSide);
  const cols = resampleRows(transpose(rows, outSide, side), side, outSide, outSide);
  return transpose(cols, outSide, outSide);
}

/**
 * Apply per-sample percentile min-max normalization in place.
 * Matches `torch.quantile(..., interpolation="linear")`.
 */
export function percentileMinmax(
  data: Float32Array,
  percentiles: readonly [number, number] = [0.5, 99.5],
  eps = 1e-8,
): Float32Array {
  if (data.length === 0) return data;
  const sorted = Float32Array.from(data).sort();
  const quantile = (q: number): number => {
    const position = (q / 100.0) * (sorted.length - 1);
    const lower = Math.floor(position);
    const upper = Math.min(lower + 1, sorted.length - 1);
    const fraction = position - lower;
    return sorted[lower] + fraction * (sorted[upper] - sorted[lower]);
  };
  const lo = quantile(percentiles[0]);
  const hi = quantile(percentiles[1]);
  const denominator = Math.max(hi - lo, eps);
  for (let i = 0; i < data.length; i += 1) {
    const clipped = Math.min(Math.max(data[i], lo), hi);
    data[i] = (clipped - lo) / denominator;
  }
  return data;
}

/**
 * Apply per-sample standardization ((x - mean) / (std + eps)) in place with Bessel correction (n - 1).
 */
export function standardize(data: Float32Array, eps = 1e-8): Float32Array {
  if (data.length <= 1) return data;
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    sum += data[i];
  }
  const mean = sum / data.length;
  let variance = 0;
  for (let i = 0; i < data.length; i += 1) {
    const centered = data[i] - mean;
    variance += centered * centered;
  }
  const std = Math.sqrt(variance / (data.length - 1));
  const denominator = std + eps;
  for (let i = 0; i < data.length; i += 1) {
    data[i] = (data[i] - mean) / denominator;
  }
  return data;
}

/**
 * Apply the manifest's declared normalization to a copy of resized [0, 1] pixels.
 */
export function normalizeInput(
  input: Float32Array,
  normalization: FleXrayPreprocessingSpec['normalization'] = FLEXRAY_PREPROCESSING.normalization,
): Float32Array {
  const normalized = Float32Array.from(input);
  if (normalization.scheme === 'percentile_minmax') {
    return percentileMinmax(normalized, normalization.percentiles, normalization.eps);
  }
  if (normalization.scheme === 'standardize') {
    return standardize(normalized, normalization.eps);
  }
  throw new Error(`Unsupported normalization scheme: ${String((normalization as any).scheme)}`);
}

/**
 * Preprocess a grayscale [0, 1] buffer of dimensions `width x height` into a 256x256 FleXray input.
 */
export function preprocessGrayscale(
  gray: Float32Array,
  width: number,
  height: number,
  preprocessing: FleXrayPreprocessingSpec = FLEXRAY_PREPROCESSING,
): FleXrayPreprocessedResult {
  const [targetH, targetW] = preprocessing.imageSize;
  if (targetH !== targetW) {
    throw new Error('FleXray expects a square model input size.');
  }
  const padded = padToSquare(gray, width, height);
  const resized = resizeBilinear(padded.data, padded.side, targetW);
  const input = normalizeInput(resized, preprocessing.normalization);
  return {
    input,
    ttaInput: resized,
    geometry: {
      side: padded.side,
      padLeft: padded.padLeft,
      padTop: padded.padTop,
      width: padded.width,
      height: padded.height,
    },
  };
}

/**
 * Preprocess an RGBA ImageData buffer into a 256x256 FleXray input.
 */
export function preprocessImageData(
  imageData: { data: Uint8ClampedArray | Uint8Array; width: number; height: number },
  preprocessing: FleXrayPreprocessingSpec = FLEXRAY_PREPROCESSING,
): FleXrayPreprocessedResult {
  const gray = grayscaleFromImageData(imageData);
  return preprocessGrayscale(gray, imageData.width, imageData.height, preprocessing);
}

/**
 * Parse `#RRGGBB` colors into an `[r, g, b]` lookup table indexed by channel id.
 */
export function colorTable(
  labels: readonly Pick<FleXrayLabelSpec, 'index' | 'color'>[] = FLEXRAY_LABELS,
): Array<[number, number, number] | null> {
  return labels.map((label) => {
    if (!label.color) return null;
    const hex = label.color.replace('#', '');
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  });
}

/**
 * Compute the model-canvas content box `[y0, x0, y1, x1]` (exclusive bottom/right)
 * occupied by the unpadded input image.
 */
export function computeContentBox(
  size: number,
  geometry: FleXrayPadGeometry,
): { x0: number; y0: number; x1: number; y1: number; area: number } {
  const x0 = Math.floor((geometry.padLeft / geometry.side) * size);
  const y0 = Math.floor((geometry.padTop / geometry.side) * size);
  const x1 = Math.min(size, Math.ceil(((geometry.padLeft + geometry.width) / geometry.side) * size));
  const y1 = Math.min(size, Math.ceil(((geometry.padTop + geometry.height) / geometry.side) * size));
  const area = Math.max(1, (x1 - x0) * (y1 - y0));
  return { x0, y0, x1, y1, area };
}

/**
 * Measure each channel's area as a fraction of the visible content box in [0, 1].
 */
export function labelAreaFractions(
  probs: Float32Array,
  numClasses: number,
  size: number,
  threshold: number,
  geometry: FleXrayPadGeometry,
): Float64Array {
  const pixels = size * size;
  const { x0, y0, x1, y1, area } = computeContentBox(size, geometry);
  const fractions = new Float64Array(numClasses);
  for (let c = 1; c < numClasses; c += 1) {
    const base = c * pixels;
    let count = 0;
    for (let y = y0; y < y1; y += 1) {
      const row = base + y * size;
      for (let x = x0; x < x1; x += 1) {
        if (probs[row + x] >= threshold) {
          count += 1;
        }
      }
    }
    fractions[c] = count / area;
  }
  return fractions;
}

/**
 * Collapse multilabel probabilities into a single dominant-class label map (`Uint8Array` of length `size * size`).
 */
export function computeLabelMap(
  probs: Float32Array,
  numClasses: number,
  pixels: number,
  threshold: number,
  active: ReadonlySet<number>,
): Uint8Array {
  const labelMap = new Uint8Array(pixels);
  for (let p = 0; p < pixels; p += 1) {
    let best = 0;
    let bestProb = threshold;
    for (let c = 1; c < numClasses; c += 1) {
      if (!active.has(c)) continue;
      const prob = probs[c * pixels + p];
      if (prob >= bestProb) {
        best = c;
        bestProb = prob;
      }
    }
    labelMap[p] = best;
  }
  return labelMap;
}

/**
 * Paint multilabel probabilities as RGBA overlay pixels (`size * size * 4`),
 * alpha-mixing overlapping structures (e.g. ribs over lungs, vertebrae over heart)
 * with equal-weight averaging.
 */
export function renderOverlayMixBuffer(
  probs: Float32Array,
  size: number,
  threshold: number,
  active: ReadonlySet<number>,
  colors: ReadonlyArray<[number, number, number] | null> = colorTable(),
): Uint8ClampedArray {
  const pixels = size * size;
  const out = new Uint8ClampedArray(pixels * 4);
  const entries: Array<{ offset: number; color: [number, number, number] }> = [];
  for (const c of active) {
    const col = colors[c];
    if (col) {
      entries.push({ offset: c * pixels, color: col });
    }
  }
  for (let p = 0; p < pixels; p += 1) {
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (probs[entry.offset + p] >= threshold) {
        r += entry.color[0];
        g += entry.color[1];
        b += entry.color[2];
        n += 1;
      }
    }
    if (n > 0) {
      const o = p * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return out;
}

/**
 * Mark the 1-pixel inner boundary of a binary mask (`size * size`).
 */
export function maskBoundary(mask: Uint8Array, size: number): Uint8Array {
  const boundary = new Uint8Array(mask.length);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const p = y * size + x;
      if (!mask[p]) continue;
      const onEdge = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      const exposed =
        onEdge ||
        !mask[p - 1] ||
        !mask[p + 1] ||
        !mask[p - size] ||
        !mask[p + size];
      boundary[p] = exposed ? 1 : 0;
    }
  }
  return boundary;
}

/**
 * Paint thin 1-pixel per-structure contours as an opaque RGBA buffer (`size * size * 4`).
 */
export function renderContourBuffer(
  probs: Float32Array,
  size: number,
  threshold: number,
  active: ReadonlySet<number>,
  colors: ReadonlyArray<[number, number, number] | null> = colorTable(),
): Uint8ClampedArray {
  const pixels = size * size;
  const out = new Uint8ClampedArray(pixels * 4);
  const mask = new Uint8Array(pixels);
  const channels = [...active].filter((c) => colors[c]).sort((a, b) => b - a);
  for (const c of channels) {
    const offset = c * pixels;
    for (let p = 0; p < pixels; p += 1) {
      mask[p] = probs[offset + p] >= threshold ? 1 : 0;
    }
    const boundary = maskBoundary(mask, size);
    const color = colors[c]!;
    for (let p = 0; p < pixels; p += 1) {
      if (boundary[p]) {
        const o = p * 4;
        out[o] = color[0];
        out[o + 1] = color[1];
        out[o + 2] = color[2];
        out[o + 3] = 255;
      }
    }
  }
  return out;
}

/**
 * Map original image pixel coordinates `(imgX, imgY)` to model grid coordinates `(mx, my)` in `[0, size - 1]`.
 */
export function imagePxToModelGrid(
  imgX: number,
  imgY: number,
  geometry: FleXrayPadGeometry,
  size = 256,
): { mx: number; my: number; inBounds: boolean } {
  const inBounds = imgX >= 0 && imgX < geometry.width && imgY >= 0 && imgY < geometry.height;
  const paddedX = imgX + geometry.padLeft;
  const paddedY = imgY + geometry.padTop;
  const mx = Math.max(0, Math.min(size - 1, Math.floor((paddedX / geometry.side) * size)));
  const my = Math.max(0, Math.min(size - 1, Math.floor((paddedY / geometry.side) * size)));
  return { mx, my, inBounds };
}

/**
 * Map model grid coordinates `(mx, my)` in `[0, size]` back to original unpadded image pixel coordinates `(imgX, imgY)`.
 */
export function modelGridToImagePx(
  mx: number,
  my: number,
  geometry: FleXrayPadGeometry,
  size = 256,
): { imgX: number; imgY: number } {
  const paddedX = (mx / size) * geometry.side;
  const paddedY = (my / size) * geometry.side;
  return {
    imgX: paddedX - geometry.padLeft,
    imgY: paddedY - geometry.padTop,
  };
}

/**
 * Query all active anatomical structures at a model grid pixel `(mx, my)` whose probability >= threshold,
 * sorted descending by confidence.
 */
export function probeAtModelPixel(
  probs: Float32Array,
  size: number,
  mx: number,
  my: number,
  threshold: number,
  active: ReadonlySet<number>,
  labels: readonly FleXrayLabelSpec[] = FLEXRAY_LABELS,
): FleXrayProbeHit[] {
  if (mx < 0 || mx >= size || my < 0 || my >= size) return [];
  const pixels = size * size;
  const p = Math.floor(my) * size + Math.floor(mx);
  const hits: FleXrayProbeHit[] = [];
  for (const c of active) {
    if (c <= 0 || c >= labels.length) continue;
    const prob = probs[c * pixels + p];
    if (prob >= threshold) {
      const spec = labels[c];
      hits.push({
        index: c,
        name: spec.name,
        labelTr: spec.labelTr,
        labelEn: spec.labelEn,
        color: spec.color ?? '#ffffff',
        probability: prob,
      });
    }
  }
  hits.sort((a, b) => b.probability - a.probability);
  return hits;
}
