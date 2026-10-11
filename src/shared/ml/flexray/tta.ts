/**
 * Test-Time Augmentation (`tta_v3`) for client-side FleXray inference.
 *
 * Mirrors `fxr.inference.tta` and the MIT CSAIL browser demo (`demo/tta.js`):
 *   1. Horizontal flip (p = 0.5) -> inverted on output probability maps before averaging
 *   2. Intensity inversion `1 - I` (p = 0.5)
 *   3. CLAHE (p = 0.1, 8x8 tiles, clip [1.0, 2.0]) OR Gamma (p = 0.25, gamma [0.9, 1.1], gain [0.9, 1.1])
 *   4. Contrast scaling [0.7, 1.3] (p = 0.25)
 *   5. Sharpness blend [0.7, 1.3] (p = 0.5)
 *   6. Gaussian noise std=0.01 (p = 0.25)
 */

const FLIP_PROBABILITY = 0.5;
const INVERT_PROBABILITY = 0.5;
const CLAHE_PROBABILITY = 0.1;
const CLAHE_CLIP_LIMIT_RANGE: readonly [number, number] = [1.0, 2.0];
const CLAHE_GRID_SIZE = 8;
const GAMMA_PROBABILITY = 0.25;
const GAMMA_RANGE: readonly [number, number] = [0.9, 1.1];
const GAIN_RANGE: readonly [number, number] = [0.9, 1.1];
const CONTRAST_PROBABILITY = 0.25;
const CONTRAST_RANGE: readonly [number, number] = [0.7, 1.3];
const SHARPNESS_PROBABILITY = 0.5;
const SHARPNESS_RANGE: readonly [number, number] = [0.7, 1.3];
const GAUSSIAN_NOISE_PROBABILITY = 0.25;
const GAUSSIAN_NOISE_STD = 0.01;

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function uniform(random: () => number, low: number, high: number): number {
  return low + (high - low) * random();
}

export function flipImageHorizontal(input: Float32Array, imageSize: number): Float32Array {
  const output = new Float32Array(input.length);
  for (let y = 0; y < imageSize; y += 1) {
    const row = y * imageSize;
    for (let x = 0; x < imageSize; x += 1) {
      output[row + x] = input[row + imageSize - 1 - x];
    }
  }
  return output;
}

export function adjustSharpness(
  input: Float32Array,
  imageSize: number,
  factor: number,
): Float32Array {
  if (imageSize <= 2) {
    return Float32Array.from(input);
  }
  const degenerate = Float32Array.from(input);
  for (let y = 1; y < imageSize - 1; y += 1) {
    for (let x = 1; x < imageSize - 1; x += 1) {
      const center = y * imageSize + x;
      let neighborhood = 5 * input[center];
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx !== 0 || dy !== 0) {
            neighborhood += input[(y + dy) * imageSize + x + dx];
          }
        }
      }
      degenerate[center] = neighborhood / 13;
    }
  }
  const output = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    output[i] = clampUnit(factor * input[i] + (1 - factor) * degenerate[i]);
  }
  return output;
}

function reflectCoordinate(coordinate: number, length: number): number {
  if (length <= 1) return 0;
  const period = 2 * length - 2;
  const wrapped = ((coordinate % period) + period) % period;
  return wrapped < length ? wrapped : period - wrapped;
}

export function adjustClahe(
  input: Float32Array,
  imageSize: number,
  clipLimit: number,
): Float32Array {
  const grid = Math.min(CLAHE_GRID_SIZE, imageSize);
  let tileSize = Math.ceil(imageSize / grid);
  if (tileSize % 2 !== 0) tileSize += 1;
  const tilePixels = tileSize * tileSize;
  const luts: Float32Array[] = new Array(grid * grid);
  const maxCount = Math.max(Math.floor((clipLimit * tilePixels) / 256), 1);

  for (let tileY = 0; tileY < grid; tileY += 1) {
    for (let tileX = 0; tileX < grid; tileX += 1) {
      const histogram = new Int32Array(256);
      for (let localY = 0; localY < tileSize; localY += 1) {
        const y = reflectCoordinate(tileY * tileSize + localY, imageSize);
        for (let localX = 0; localX < tileSize; localX += 1) {
          const x = reflectCoordinate(tileX * tileSize + localX, imageSize);
          const bin = Math.floor(255 * clampUnit(input[y * imageSize + x]));
          histogram[bin] += 1;
        }
      }
      let clipped = 0;
      for (let bin = 0; bin < 256; bin += 1) {
        if (histogram[bin] > maxCount) {
          clipped += histogram[bin] - maxCount;
          histogram[bin] = maxCount;
        }
      }
      const redistributed = Math.floor(clipped / 256);
      const residual = clipped % 256;
      const lut = new Float32Array(256);
      let cumulative = 0;
      for (let bin = 0; bin < 256; bin += 1) {
        histogram[bin] += redistributed + (bin < residual ? 1 : 0);
        cumulative += histogram[bin];
        lut[bin] = Math.floor((255 * cumulative) / tilePixels);
      }
      luts[tileY * grid + tileX] = lut;
    }
  }

  const output = new Float32Array(input.length);
  for (let y = 0; y < imageSize; y += 1) {
    const tileY = y / tileSize - 0.5;
    const rawY0 = Math.floor(tileY);
    const y0 = Math.max(0, Math.min(grid - 1, rawY0));
    const y1 = Math.max(0, Math.min(grid - 1, rawY0 + 1));
    const wy = tileY - rawY0;
    for (let x = 0; x < imageSize; x += 1) {
      const tileX = x / tileSize - 0.5;
      const rawX0 = Math.floor(tileX);
      const x0 = Math.max(0, Math.min(grid - 1, rawX0));
      const x1 = Math.max(0, Math.min(grid - 1, rawX0 + 1));
      const wx = tileX - rawX0;
      const bin = Math.floor(255 * clampUnit(input[y * imageSize + x]));
      const top =
        (1 - wx) * luts[y0 * grid + x0][bin] + wx * luts[y0 * grid + x1][bin];
      const bottom =
        (1 - wx) * luts[y1 * grid + x0][bin] + wx * luts[y1 * grid + x1][bin];
      output[y * imageSize + x] = ((1 - wy) * top + wy * bottom) / 255;
    }
  }
  return output;
}

function standardNormal(random: () => number): number {
  const first = Math.max(random(), Number.EPSILON);
  return Math.sqrt(-2 * Math.log(first)) * Math.cos(2 * Math.PI * random());
}

export function augmentTtaInput(
  input: Float32Array,
  imageSize: number,
  random: () => number = Math.random,
): { input: Float32Array; flipped: boolean } {
  if (input.length !== imageSize * imageSize) {
    throw new Error(`TTA input has ${input.length} pixels; expected ${imageSize * imageSize}.`);
  }
  const flipped = random() < FLIP_PROBABILITY;
  let view: Float32Array = flipped ? flipImageHorizontal(input, imageSize) : Float32Array.from(input);

  if (random() < INVERT_PROBABILITY) {
    for (let i = 0; i < view.length; i += 1) {
      view[i] = 1 - view[i];
    }
  }
  const toneChoice = random();
  if (toneChoice < CLAHE_PROBABILITY) {
    view = adjustClahe(view, imageSize, uniform(random, CLAHE_CLIP_LIMIT_RANGE[0], CLAHE_CLIP_LIMIT_RANGE[1]));
  } else if (toneChoice < CLAHE_PROBABILITY + GAMMA_PROBABILITY) {
    const gamma = uniform(random, GAMMA_RANGE[0], GAMMA_RANGE[1]);
    const gain = uniform(random, GAIN_RANGE[0], GAIN_RANGE[1]);
    for (let i = 0; i < view.length; i += 1) {
      view[i] = clampUnit(gain * Math.pow(view[i], gamma));
    }
  }
  if (random() < CONTRAST_PROBABILITY) {
    const contrast = uniform(random, CONTRAST_RANGE[0], CONTRAST_RANGE[1]);
    for (let i = 0; i < view.length; i += 1) {
      view[i] = clampUnit(contrast * view[i]);
    }
  }
  if (random() < SHARPNESS_PROBABILITY) {
    view = adjustSharpness(view, imageSize, uniform(random, SHARPNESS_RANGE[0], SHARPNESS_RANGE[1]));
  }
  if (random() < GAUSSIAN_NOISE_PROBABILITY) {
    for (let i = 0; i < view.length; i += 1) {
      view[i] += GAUSSIAN_NOISE_STD * standardNormal(random);
    }
  }
  return { input: view, flipped };
}

export function unflipProbabilities(
  probabilities: Float32Array,
  imageSize: number,
): Float32Array {
  const pixels = imageSize * imageSize;
  if (probabilities.length % pixels !== 0) {
    throw new Error(`TTA output has ${probabilities.length} values; expected Cx${pixels}.`);
  }
  const output = new Float32Array(probabilities.length);
  const channels = probabilities.length / pixels;
  for (let c = 0; c < channels; c += 1) {
    const channelOffset = c * pixels;
    for (let y = 0; y < imageSize; y += 1) {
      const row = channelOffset + y * imageSize;
      for (let x = 0; x < imageSize; x += 1) {
        output[row + x] = probabilities[row + imageSize - 1 - x];
      }
    }
  }
  return output;
}

export type SingleViewRunner = (normalizedInput: Float32Array) => Promise<Float32Array>;

export interface RunTtaOptions {
  numSamples: number;
  imageSize: number;
  normalize: (resizedPixels: Float32Array) => Float32Array;
  random?: () => number;
  onProgress?: (completedPasses: number, totalPasses: number) => void;
}

export async function runTtaInference(
  runViews: SingleViewRunner | readonly SingleViewRunner[],
  baseInput: Float32Array,
  options: RunTtaOptions,
): Promise<{
  probabilities: Float32Array;
  plainInput: Float32Array;
  plainProbabilities: Float32Array;
}> {
  const {
    numSamples,
    imageSize,
    normalize,
    random = Math.random,
    onProgress,
  } = options;

  if (!Number.isInteger(numSamples) || numSamples < 1) {
    throw new Error(`TTA numSamples must be a positive integer; got ${numSamples}.`);
  }
  const runners: readonly SingleViewRunner[] = Array.isArray(runViews)
    ? runViews
    : [runViews as SingleViewRunner];
  if (runners.length === 0) {
    throw new Error('TTA requires at least one model runner.');
  }

  const totalPasses = numSamples * runners.length;
  let completed = 0;

  const plainInput = normalize(Float32Array.from(baseInput));
  const plainProbabilities: Float32Array = Float32Array.from(await runners[0](plainInput));
  const probabilitySum: Float32Array = Float32Array.from(plainProbabilities);
  completed += 1;
  onProgress?.(completed, totalPasses);

  for (let r = 1; r < runners.length; r += 1) {
    const out = await runners[r](plainInput);
    accumulate(probabilitySum, out);
    completed += 1;
    onProgress?.(completed, totalPasses);
  }

  for (let sample = 1; sample < numSamples; sample += 1) {
    const augmented = augmentTtaInput(baseInput, imageSize, random);
    const viewInput = normalize(augmented.input);
    for (let r = 0; r < runners.length; r += 1) {
      let viewProbs: Float32Array = Float32Array.from(await runners[r](viewInput));
      if (augmented.flipped) {
        viewProbs = unflipProbabilities(viewProbs, imageSize);
      }
      accumulate(probabilitySum, viewProbs);
      completed += 1;
      onProgress?.(completed, totalPasses);
    }
  }

  for (let i = 0; i < probabilitySum.length; i += 1) {
    probabilitySum[i] /= totalPasses;
  }

  return {
    probabilities: probabilitySum,
    plainInput,
    plainProbabilities,
  };
}

function accumulate(probabilitySum: Float32Array, viewProbabilities: Float32Array): void {
  if (viewProbabilities.length !== probabilitySum.length) {
    throw new Error(
      `TTA output changed size from ${probabilitySum.length} to ${viewProbabilities.length}.`,
    );
  }
  for (let i = 0; i < probabilitySum.length; i += 1) {
    probabilitySum[i] += viewProbabilities[i];
  }
}
