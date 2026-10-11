import { describe, it, expect } from 'vitest';
import { FLEXRAY_NUM_CLASSES } from './manifest';
import {
  buildFleXrayQuantitativeReport,
  computeCardiothoracicRatio,
  computeVertebraeAndCobbAngle,
  summarizeDetectedStructures,
} from './biomarkers';

function fillRectChannel(
  probs: Float32Array,
  size: number,
  channel: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  value = 0.9,
): void {
  const base = channel * size * size;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (x >= 0 && x < size && y >= 0 && y < size) {
        probs[base + y * size + x] = value;
      }
    }
  }
}

describe('FleXray quantitative biomarkers', () => {
  it('computes Cardiothoracic Ratio (CTR) and classifies normal vs cardiomegaly', () => {
    const size = 100;
    const probs = new Float32Array(FLEXRAY_NUM_CLASSES * size * size);
    const geometry = { side: 1000, padLeft: 0, padTop: 0, width: 1000, height: 1000 };

    // Lungs (channel 59): horizontal span x = 10..90 (width = 80 model px = 800 img px)
    fillRectChannel(probs, size, 59, 10, 20, 90, 75, 0.92);
    // Heart (channel 60): horizontal span x = 35..71 (width = 36 model px = 360 img px) -> CTR = 36/80 = 0.45
    fillRectChannel(probs, size, 60, 35, 45, 71, 70, 0.95);

    const ctrNormal = computeCardiothoracicRatio(probs, size, 0.5, geometry, [0.5, 0.5]);
    expect(ctrNormal).not.toBeNull();
    expect(ctrNormal!.ratio).toBeCloseTo(36 / 80, 2);
    expect(ctrNormal!.grade).toBe('normal');
    expect(ctrNormal!.heartWidthMm).toBeCloseTo(360 * 0.5, 1);
    expect(ctrNormal!.thoraxWidthMm).toBeCloseTo(800 * 0.5, 1);

    // Enlarge heart to x = 25..73 (width = 48 model px) -> CTR = 48/80 = 0.60 -> cardiomegaly
    fillRectChannel(probs, size, 60, 25, 45, 73, 70, 0.95);
    const ctrEnlarged = computeCardiothoracicRatio(probs, size, 0.5, geometry);
    expect(ctrEnlarged).not.toBeNull();
    expect(ctrEnlarged!.ratio).toBeCloseTo(48 / 80, 2);
    expect(ctrEnlarged!.grade).toBe('cardiomegaly');
  });

  it('extracts vertebral C/T/L landmarks and computes Scoliosis Cobb angle on curved spine', () => {
    const size = 100;
    const probs = new Float32Array(FLEXRAY_NUM_CLASSES * size * size);
    const geometry = { side: 500, padLeft: 0, padTop: 0, width: 500, height: 500 };

    // Create a lateral S/C-curve across T1..T8 (channels 37..44)
    const offsets = [0, 3, 6, 8, 8, 6, 3, 0];
    for (let i = 0; i < offsets.length; i += 1) {
      const ch = 37 + i;
      const cx = 50 + offsets[i];
      const cy = 20 + i * 8;
      fillRectChannel(probs, size, ch, cx - 2, cy - 1, cx + 2, cy + 1, 0.9);
    }

    const { vertebrae, cobb } = computeVertebraeAndCobbAngle(probs, size, 0.5, geometry);
    expect(vertebrae.length).toBe(8);
    expect(vertebrae[0].shortCode).toBe('T1');
    expect(vertebrae[7].shortCode).toBe('T8');
    expect(cobb).not.toBeNull();
    expect(cobb!.angleDeg).toBeGreaterThan(20);
    expect(['mild', 'moderate', 'severe']).toContain(cobb!.severity);
  });

  it('summarizes detected anatomical structures with physical cm² area', () => {
    const size = 100;
    const probs = new Float32Array(FLEXRAY_NUM_CLASSES * size * size);
    const geometry = { side: 100, padLeft: 0, padTop: 0, width: 100, height: 100 };

    // 10x10 block of pixels = 100 pixels out of 10,000 = 1.0% area fraction
    fillRectChannel(probs, size, 60, 40, 40, 49, 49, 0.85);

    const summaries = summarizeDetectedStructures(probs, size, 0.5, geometry, {
      // 1 mm x 1 mm per pixel -> 100 mm² = 1.0 cm²
      pixelSpacingMm: [1.0, 1.0],
    });
    expect(summaries.length).toBe(1);
    expect(summaries[0].name).toBe('heart');
    expect(summaries[0].areaFraction).toBeCloseTo(0.01, 4);
    expect(summaries[0].areaCm2).toBeCloseTo(1.0, 4);

    const fullReport = buildFleXrayQuantitativeReport(probs, size, geometry, {
      pixelSpacingMm: [1.0, 1.0],
    });
    expect(fullReport.structures.length).toBe(1);
  });
});
