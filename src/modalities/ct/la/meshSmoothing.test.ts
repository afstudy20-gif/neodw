import { describe, expect, it } from 'vitest';
import { marchingCubesBinary } from './marchingCubes';
import { taubinSmooth } from './meshSmoothing';

describe('taubinSmooth smooth vertex normals', () => {
  it('produces shared smooth vertex normals rather than flat face normals by default', () => {
    const dx = 12, dy = 12, dz = 12;
    const vol = new Uint8Array(dx * dy * dz);
    for (let k = 3; k <= 8; k++) {
      for (let j = 3; j <= 8; j++) {
        for (let i = 3; i <= 8; i++) {
          const r2 = (i - 5.5) ** 2 + (j - 5.5) ** 2 + (k - 5.5) ** 2;
          if (r2 <= 9) vol[k * dx * dy + j * dx + i] = 1;
        }
      }
    }

    const raw = marchingCubesBinary(vol, { dx, dy, dz }, (i, j, k) => [i, j, k]);
    expect(raw.triangleCount).toBeGreaterThan(20);

    const smoothed = taubinSmooth(raw, { iterations: 4 });
    expect(smoothed.triangleCount).toBe(raw.triangleCount);

    // Smooth vertex normals vary across the 3 vertices of a triangle (unlike flat face normals)
    let variedTriangles = 0;
    for (let t = 0; t < smoothed.triangleCount; t++) {
      const o = t * 9;
      const n0x = smoothed.normals[o], n0y = smoothed.normals[o + 1], n0z = smoothed.normals[o + 2];
      const n1x = smoothed.normals[o + 3], n1y = smoothed.normals[o + 4], n1z = smoothed.normals[o + 5];
      const len0 = Math.hypot(n0x, n0y, n0z);
      expect(len0).toBeCloseTo(1, 4);
      if (Math.hypot(n0x - n1x, n0y - n1y, n0z - n1z) > 1e-3) {
        variedTriangles++;
      }
    }
    expect(variedTriangles).toBeGreaterThan(smoothed.triangleCount * 0.5);

    // Explicit opt-out restores flat per-triangle normals
    const flat = taubinSmooth(raw, { iterations: 4, smoothNormals: false });
    for (let t = 0; t < flat.triangleCount; t++) {
      const o = t * 9;
      expect(flat.normals[o]).toBeCloseTo(flat.normals[o + 3], 6);
      expect(flat.normals[o + 1]).toBeCloseTo(flat.normals[o + 4], 6);
      expect(flat.normals[o + 2]).toBeCloseTo(flat.normals[o + 5], 6);
    }
  });
});
