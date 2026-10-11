import { describe, it, expect } from 'vitest';
import {
  FLEXRAY_LABELS,
  FLEXRAY_NUM_CLASSES,
  FLEXRAY_PREPROCESSING,
  inferFleXrayGroup,
} from './manifest';
import {
  colorTable,
  computeContentBox,
  computeLabelMap,
  grayscaleFromDicomPixels,
  grayscaleFromImageData,
  imagePxToModelGrid,
  labelAreaFractions,
  maskBoundary,
  modelGridToImagePx,
  padToSquare,
  percentileMinmax,
  preprocessGrayscale,
  probeAtModelPixel,
  renderContourBuffer,
  renderOverlayMixBuffer,
  resizeBilinear,
  standardize,
} from './imaging';
import {
  adjustClahe,
  adjustSharpness,
  augmentTtaInput,
  flipImageHorizontal,
  runTtaInference,
  unflipProbabilities,
} from './tta';
import { FleXrayEngine, setOrtModuleForTesting, type OrtModuleLike } from './engine';

describe('FleXray manifest & label schema', () => {
  it('declares 61 ordered labels matching all_structures_flexray_v4', () => {
    expect(FLEXRAY_NUM_CLASSES).toBe(61);
    expect(FLEXRAY_LABELS[0].name).toBe('background');
    expect(FLEXRAY_LABELS[0].color).toBeNull();
    expect(FLEXRAY_LABELS[59].name).toBe('lungs');
    expect(FLEXRAY_LABELS[60].name).toBe('heart');
    for (let i = 0; i < FLEXRAY_LABELS.length; i += 1) {
      expect(FLEXRAY_LABELS[i].index).toBe(i);
    }
  });

  it('assigns every label to the expected anatomical group', () => {
    expect(inferFleXrayGroup('heart')).toBe('soft-tissue');
    expect(inferFleXrayGroup('rib_5')).toBe('chest-bones');
    expect(inferFleXrayGroup('vertebra_t12')).toBe('vertebrae');
    expect(inferFleXrayGroup('hips')).toBe('pelvis');
    expect(inferFleXrayGroup('carpals')).toBe('hand-bones');
    expect(inferFleXrayGroup('tarsals')).toBe('foot-bones');
    expect(inferFleXrayGroup('femurs')).toBe('peripheral-bones');
  });
});

describe('FleXray imaging & preprocessing contract', () => {
  it('converts RGBA ImageData and 16-bit DICOM pixels (including MONOCHROME1) to [0, 1]', () => {
    const rgba = new Uint8ClampedArray([
      255, 255, 255, 255,
      0, 0, 0, 255,
    ]);
    const gray = grayscaleFromImageData({ data: rgba, width: 2, height: 1 });
    expect(gray[0]).toBeCloseTo(1.0, 5);
    expect(gray[1]).toBeCloseTo(0.0, 5);

    const dicom16 = new Int16Array([100, 1100, 600, 100]);
    const norm = grayscaleFromDicomPixels(dicom16, 2, 2, { invert: false });
    expect(norm[0]).toBeCloseTo(0.0, 5);
    expect(norm[1]).toBeCloseTo(1.0, 5);
    expect(norm[2]).toBeCloseTo(0.5, 5);

    const mono1 = grayscaleFromDicomPixels(dicom16, 2, 2, { invert: true });
    expect(mono1[0]).toBeCloseTo(1.0, 5);
    expect(mono1[1]).toBeCloseTo(0.0, 5);
    expect(mono1[2]).toBeCloseTo(0.5, 5);
  });

  it('zero-pads rectangular images to centered square and maps coordinates round-trip', () => {
    const rect = new Float32Array([1, 2, 3, 4, 5, 6]); // 3x2
    const padded = padToSquare(rect, 3, 2);
    expect(padded.side).toBe(3);
    expect(padded.padLeft).toBe(0);
    expect(padded.padTop).toBe(0); // floor((3-2)/2) = 0
    expect(padded.data.slice(0, 6)).toEqual(rect);
    expect(padded.data.slice(6, 9)).toEqual(new Float32Array([0, 0, 0]));

    const tall = new Float32Array(2 * 4).fill(1);
    const paddedTall = padToSquare(tall, 2, 4);
    expect(paddedTall.side).toBe(4);
    expect(paddedTall.padLeft).toBe(1);
    expect(paddedTall.padTop).toBe(0);

    const gridPt = imagePxToModelGrid(1, 2, paddedTall, 256);
    expect(gridPt.inBounds).toBe(true);
    expect(gridPt.mx).toBe(128);
    expect(gridPt.my).toBe(128);

    const back = modelGridToImagePx(128, 128, paddedTall, 256);
    expect(back.imgX).toBeCloseTo(1, 4);
    expect(back.imgY).toBeCloseTo(2, 4);
  });

  it('resizes square images deterministically with PIL triangle filter and normalizes percentiles', () => {
    const src = new Float32Array(16);
    for (let i = 0; i < 16; i += 1) src[i] = i / 15;
    const resized = resizeBilinear(src, 4, 2);
    expect(resized.length).toBe(4);
    expect(resized[0]).toBeLessThan(resized[3]);

    const norm = percentileMinmax(Float32Array.from([0, 10, 20, 30, 100]), [0, 100], 1e-8);
    expect(norm[0]).toBeCloseTo(0, 5);
    expect(norm[4]).toBeCloseTo(1, 5);

    const std = standardize(Float32Array.from([2, 4, 4, 4, 5, 5, 7, 9]), 1e-8);
    const mean = std.reduce((a, b) => a + b, 0) / std.length;
    expect(mean).toBeCloseTo(0, 5);
  });

  it('computes content box area fractions, label maps, alpha-mixed overlays, contours, and probe hits', () => {
    const size = 4;
    const pixels = size * size;
    const numClasses = 61;
    const probs = new Float32Array(numClasses * pixels);

    // Channel 59 (lungs) covers top-left 2x2 with prob 0.8
    // Channel 60 (heart) overlaps at pixel (1, 1) with prob 0.9
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      probs[59 * pixels + y * size + x] = 0.8;
    }
    probs[60 * pixels + 1 * size + 1] = 0.9;

    const geometry = { side: 4, padLeft: 0, padTop: 0, width: 4, height: 4 };
    const fractions = labelAreaFractions(probs, numClasses, size, 0.5, geometry);
    expect(fractions[59]).toBeCloseTo(4 / 16, 5);
    expect(fractions[60]).toBeCloseTo(1 / 16, 5);

    const active = new Set<number>([59, 60]);
    const labelMap = computeLabelMap(probs, numClasses, pixels, 0.5, active);
    expect(labelMap[0]).toBe(59);
    expect(labelMap[1 * size + 1]).toBe(60); // higher probability wins in single-label map

    const colors = colorTable();
    const mix = renderOverlayMixBuffer(probs, size, 0.5, active, colors);
    // At overlap pixel (1,1), color should be exact average of lungs (#32CD32) and heart (#F4A460)
    const lungCol = colors[59]!;
    const heartCol = colors[60]!;
    const overlapIdx = (1 * size + 1) * 4;
    expect(mix[overlapIdx]).toBe(Math.round((lungCol[0] + heartCol[0]) / 2));
    expect(mix[overlapIdx + 1]).toBe(Math.round((lungCol[1] + heartCol[1]) / 2));
    expect(mix[overlapIdx + 2]).toBe(Math.round((lungCol[2] + heartCol[2]) / 2));
    expect(mix[overlapIdx + 3]).toBe(255);

    const contour = renderContourBuffer(probs, size, 0.5, active, colors);
    expect(contour[overlapIdx + 3]).toBe(255);

    const mask = new Uint8Array(pixels);
    mask.fill(1);
    const boundary = maskBoundary(mask, size);
    // Interior pixels (1,1), (2,1), (1,2), (2,2) should be 0; border should be 1
    expect(boundary[0]).toBe(1);
    expect(boundary[1 * size + 1]).toBe(0);

    const hits = probeAtModelPixel(probs, size, 1, 1, 0.5, active);
    expect(hits.map((h) => h.name)).toEqual(['heart', 'lungs']);
  });
});

describe('FleXray TTA v3 & Engine', () => {
  it('inverts horizontal flips and averages TTA passes deterministically', async () => {
    const size = 8;
    const base = new Float32Array(size * size);
    for (let i = 0; i < base.length; i += 1) base[i] = i / base.length;

    const flipped = flipImageHorizontal(base, size);
    const unflipped = flipImageHorizontal(flipped, size);
    expect(unflipped).toEqual(base);

    const sharp = adjustSharpness(base, size, 1.2);
    expect(sharp.length).toBe(base.length);
    const clahe = adjustClahe(base, size, 1.5);
    expect(clahe.length).toBe(base.length);

    let seed = 42;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const aug = augmentTtaInput(base, size, rng);
    expect(aug.input.length).toBe(base.length);

    const probs = new Float32Array(2 * size * size);
    probs[size * size + 0] = 0.9; // channel 1, top-left pixel
    const unflippedProbs = unflipProbabilities(probs, size);
    expect(unflippedProbs[size * size + (size - 1)]).toBeCloseTo(0.9, 5);

    let passCount = 0;
    const runner = async (inp: Float32Array) => {
      const out = new Float32Array(2 * inp.length);
      out.set(inp, inp.length);
      return out;
    };

    const res = await runTtaInference(runner, base, {
      numSamples: 4,
      imageSize: size,
      normalize: (x) => x,
      random: rng,
      onProgress: (done) => {
        passCount = done;
      },
    });
    expect(passCount).toBe(4);
    expect(res.probabilities.length).toBe(2 * size * size);
  });

  it('runs FleXrayEngine with an injected mock ORT session', async () => {
    const fakeOrt: OrtModuleLike = {
      env: { wasm: { wasmPaths: '', numThreads: 1 } },
      Tensor: class {
        constructor(
          public dtype: string,
          public data: Float32Array,
          public dims: readonly number[],
        ) {}
      },
      InferenceSession: {
        async create() {
          return {
            async run() {
              const out = new Float32Array(61 * 256 * 256);
              out[60 * 256 * 256 + 128 * 256 + 128] = 0.95;
              return { probabilities: { data: out } };
            },
          };
        },
      },
    };

    setOrtModuleForTesting(fakeOrt);
    try {
      const engine = new FleXrayEngine();
      const fakeFile = new File([new Uint8Array([1, 2, 3, 4])], 'test-flexray.onnx');
      await engine.loadLocalModelFile(fakeFile);
      expect(engine.getLocalModelName()).toBe('test-flexray.onnx');

      const gray = new Float32Array(64 * 64).fill(0.5);
      const prep = preprocessGrayscale(gray, 64, 64, FLEXRAY_PREPROCESSING);
      expect(computeContentBox(256, prep.geometry).area).toBe(256 * 256);

      const pred = await engine.predict(prep, 'low');
      expect(pred.numPasses).toBe(1);
      expect(pred.probabilities[60 * 256 * 256 + 128 * 256 + 128]).toBeCloseTo(0.95, 5);
    } finally {
      setOrtModuleForTesting(null);
    }
  });
});
