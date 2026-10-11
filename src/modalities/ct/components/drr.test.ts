import { describe, expect, it } from 'vitest';
import {
  DRR_HU_AIR,
  huToAttenuation,
  buildAttenuationOpacity,
  buildRadiographColor,
  exposureToDensity,
  huToWeightedAttenuation,
  buildTissueWeightedAttenuationOpacity,
  projectBinaryMaskTo2DDrr,
  computeProjectedMaskOverlap,
} from './drr';

describe('huToAttenuation', () => {
  it('is 1.0 at water (0 HU)', () => {
    expect(huToAttenuation(0)).toBeCloseTo(1.0, 6);
  });

  it('follows μ = 1 + HU/1000 above air', () => {
    expect(huToAttenuation(1000)).toBeCloseTo(2.0, 6);
    expect(huToAttenuation(500)).toBeCloseTo(1.5, 6);
    expect(huToAttenuation(-500)).toBeCloseTo(0.5, 6);
  });

  it('clamps air and below to zero attenuation', () => {
    expect(huToAttenuation(DRR_HU_AIR)).toBe(0);
    expect(huToAttenuation(-1000)).toBe(0);
    expect(huToAttenuation(-3024)).toBe(0);
  });

  it('is monotonic increasing across tissue', () => {
    const hus = [-200, 0, 40, 200, 400, 1000, 2000];
    for (let i = 1; i < hus.length; i++) {
      expect(huToAttenuation(hus[i])).toBeGreaterThan(huToAttenuation(hus[i - 1]));
    }
  });
});

describe('buildAttenuationOpacity', () => {
  it('emits a valid VTK piecewise string: count then hu/opacity pairs', () => {
    const str = buildAttenuationOpacity(0.02, [-1000, 0, 1000]);
    const parts = str.split(' ');
    expect(Number(parts[0])).toBe(6); // 3 points × 2
    expect(parts.length).toBe(1 + 6);
  });

  it('opacity tracks attenuation × density and stays in [0,1]', () => {
    const str = buildAttenuationOpacity(0.1, [0, 1000]);
    const nums = str.split(' ').slice(1).map(Number);
    // [0, 0.1*1.0] then [1000, 0.1*2.0]
    expect(nums[0]).toBe(0);
    expect(nums[1]).toBeCloseTo(0.1, 5);
    expect(nums[2]).toBe(1000);
    expect(nums[3]).toBeCloseTo(0.2, 5);
  });

  it('clamps opacity to 1 for a high density gain', () => {
    const str = buildAttenuationOpacity(10, [1000]);
    const nums = str.split(' ').slice(1).map(Number);
    expect(nums[1]).toBe(1);
  });

  it('air contributes zero opacity regardless of density', () => {
    const str = buildAttenuationOpacity(5, [-1000]);
    const nums = str.split(' ').slice(1).map(Number);
    expect(nums[1]).toBe(0);
  });
});

describe('buildRadiographColor', () => {
  it('is a flat white ramp (grayscale readout)', () => {
    const nums = buildRadiographColor().split(' ').map(Number);
    expect(nums[0]).toBe(2); // 2 control points
    expect(nums.slice(2, 5)).toEqual([1, 1, 1]); // first point white
    expect(nums.slice(6, 9)).toEqual([1, 1, 1]); // second point white
  });
});

describe('exposureToDensity', () => {
  it('increases monotonically and clamps the slider to [0,1]', () => {
    expect(exposureToDensity(-1)).toBe(exposureToDensity(0));
    expect(exposureToDensity(2)).toBe(exposureToDensity(1));
    expect(exposureToDensity(1)).toBeGreaterThan(exposureToDensity(0.5));
    expect(exposureToDensity(0.5)).toBeGreaterThan(exposureToDensity(0));
  });

  it('spans roughly two decades of exposure', () => {
    const ratio = exposureToDensity(1) / exposureToDensity(0);
    expect(ratio).toBeCloseTo(20, 5);
  });
});

describe('FleXray-inspired tissue-selective DRR & 2D mask projection', () => {
  it('supports bone-suppressed DRR transfer functions (boneWeight = 0)', () => {
    // Soft tissue (50 HU) stays intact while cortical bone (800 HU) is suppressed to 0
    const weights = { boneWeight: 0, softTissueWeight: 1 };
    expect(huToWeightedAttenuation(50, weights)).toBeCloseTo(1.05, 5);
    expect(huToWeightedAttenuation(800, weights)).toBe(0);

    const tf = buildTissueWeightedAttenuationOpacity(0.1, weights, [0, 800]);
    const nums = tf.split(' ').slice(1).map(Number);
    expect(nums[1]).toBeCloseTo(0.1, 5); // 0 HU -> 0.1
    expect(nums[3]).toBe(0); // 800 HU -> 0 (bone suppressed)
  });

  it('projects 3D binary masks onto 2D AP/LAT DRR planes and quantifies multi-label overlap', () => {
    // 4x4x4 volume: Organ A occupies x=1..2, y=0..3, z=1..2
    const dims: [number, number, number] = [4, 4, 4];
    const organA = new Uint8Array(64);
    const organB = new Uint8Array(64);

    for (let z = 1; z <= 2; z += 1) {
      for (let y = 0; y < 4; y += 1) {
        for (let x = 1; x <= 2; x += 1) {
          organA[z * 16 + y * 4 + x] = 1;
        }
      }
      // Organ B overlaps at x=2 and extends to x=3 at y=1
      organB[z * 16 + 1 * 4 + 2] = 1;
      organB[z * 16 + 1 * 4 + 3] = 1;
    }

    const projA = projectBinaryMaskTo2DDrr(organA, dims, 'ap');
    const projB = projectBinaryMaskTo2DDrr(organB, dims, 'ap');

    expect(projA.width).toBe(4);
    expect(projA.height).toBe(4);
    // 4 projected pixels out of 16 -> 0.25 area fraction, each ray has thickness 4 along Y
    expect(projA.areaFraction).toBeCloseTo(4 / 16, 5);
    expect(projA.thicknessMap2d[1 * 4 + 1]).toBe(4);

    const overlap = computeProjectedMaskOverlap([projA.binaryMask2d, projB.binaryMask2d]);
    // Organ A covers x={1,2}, z={1,2} (4 px); Organ B covers x={2,3}, z={1,2} (4 px)
    // Union = 6 px, Overlap (x=2, z={1,2}) = 2 px -> overlapRatio = 2/6 = 1/3
    expect(overlap.unionPixels).toBe(6);
    expect(overlap.multiLabelPixels).toBe(2);
    expect(overlap.overlapRatio).toBeCloseTo(1 / 3, 5);
  });
});

