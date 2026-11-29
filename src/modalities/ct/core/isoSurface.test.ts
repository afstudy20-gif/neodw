import { describe, expect, it } from 'vitest';
import {
  buildMinMaxBricks,
  extractBandIsoSurface,
  indexedMeshToTriangleSoup,
  smoothScalar3DBinomial,
  type VolumeGrid,
} from './isoSurface';

function makeSphereGrid(
  size: number,
  radius: number,
  options: { zFlip?: boolean; anisotropicZ?: number } = {},
): VolumeGrid {
  const dx = size, dy = size, dz = size;
  const scalar = new Int16Array(dx * dy * dz);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const cz = (size - 1) / 2;
  const sz = options.anisotropicZ ?? 1;

  // Smooth signed distance mapped to HU: +400 inside center, 0 at radius, -600 outside
  for (let k = 0; k < dz; k++) {
    for (let j = 0; j < dy; j++) {
      for (let i = 0; i < dx; i++) {
        const dist = Math.hypot(i - cx, j - cy, (k - cz) * sz);
        const hu = Math.round(Math.max(-1000, Math.min(1000, (radius - dist) * 100)));
        scalar[k * dx * dy + j * dx + i] = hu;
      }
    }
  }

  const zScale = (options.zFlip ? -1 : 1) * sz;
  // Column-major 4×4 matrix
  const indexToWorld = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, zScale, 0,
    -cx, -cy, -cz * zScale, 1,
  ];

  return {
    scalar,
    dims: [dx, dy, dz],
    indexToWorld,
    spacing: [1, 1, sz],
  };
}

describe('isoSurface sub-voxel band-limited Marching Cubes', () => {
  it('extracts a smooth sub-voxel sphere with accurate radius, outward normals, and outward CCW winding', () => {
    const radius = 8.3; // fractional radius to verify sub-voxel interpolation
    const grid = makeSphereGrid(24, radius, { anisotropicZ: 1.5 });
    const bricks = buildMinMaxBricks(grid.scalar, grid.dims);

    const mesh = extractBandIsoSurface(grid, {
      lowerHU: 0,
      upperHU: 3071,
      stride: 1,
      bricks,
    });

    expect(mesh.vertexCount).toBeGreaterThan(200);
    expect(mesh.triangleCount).toBeGreaterThan(400);
    // Indexed mesh must weld shared edges (far fewer vertices than 3 × triangles)
    expect(mesh.vertexCount).toBeLessThan(mesh.triangleCount);

    // Verify sub-voxel radius accuracy and outward gradient normals
    let maxRadErr = 0;
    let dotSum = 0;
    for (let v = 0; v < mesh.vertexCount; v++) {
      const x = mesh.positions[v * 3];
      const y = mesh.positions[v * 3 + 1];
      const z = mesh.positions[v * 3 + 2];
      const r = Math.hypot(x, y, z);
      maxRadErr = Math.max(maxRadErr, Math.abs(r - radius));

      const nx = mesh.normals[v * 3];
      const ny = mesh.normals[v * 3 + 1];
      const nz = mesh.normals[v * 3 + 2];
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 3);
      dotSum += (nx * x + ny * y + nz * z) / r;
    }
    expect(maxRadErr).toBeLessThan(0.25);
    expect(dotSum / mesh.vertexCount).toBeGreaterThan(0.97);

    // Verify triangle CCW winding points strictly outward
    let outwardTris = 0;
    for (let t = 0; t < mesh.triangleCount; t++) {
      const i0 = mesh.indices[t * 3] * 3;
      const i1 = mesh.indices[t * 3 + 1] * 3;
      const i2 = mesh.indices[t * 3 + 2] * 3;
      const ax = mesh.positions[i0], ay = mesh.positions[i0 + 1], az = mesh.positions[i0 + 2];
      const bx = mesh.positions[i1], by = mesh.positions[i1 + 1], bz = mesh.positions[i1 + 2];
      const cx = mesh.positions[i2], cy = mesh.positions[i2 + 1], cz = mesh.positions[i2 + 2];
      const ex1 = bx - ax, ey1 = by - ay, ez1 = bz - az;
      const ex2 = cx - ax, ey2 = cy - ay, ez2 = cz - az;
      const fnx = ey1 * ez2 - ez1 * ey2;
      const fny = ez1 * ex2 - ex1 * ez2;
      const fnz = ex1 * ey2 - ey1 * ex2;
      const mx = (ax + bx + cx) / 3;
      const my = (ay + by + cy) / 3;
      const mz = (az + bz + cz) / 3;
      if (fnx * mx + fny * my + fnz * mz > 0) outwardTris++;
    }
    expect(outwardTris).toBe(mesh.triangleCount);
  });

  it('maintains outward normals and CCW winding when DICOM slice order is left-handed (det < 0)', () => {
    const grid = makeSphereGrid(20, 6.5, { zFlip: true });
    const mesh = extractBandIsoSurface(grid, { lowerHU: 0, upperHU: 3071, stride: 1 });
    expect(mesh.triangleCount).toBeGreaterThan(100);

    let outwardTris = 0;
    for (let t = 0; t < mesh.triangleCount; t++) {
      const i0 = mesh.indices[t * 3] * 3;
      const i1 = mesh.indices[t * 3 + 1] * 3;
      const i2 = mesh.indices[t * 3 + 2] * 3;
      const ax = mesh.positions[i0], ay = mesh.positions[i0 + 1], az = mesh.positions[i0 + 2];
      const bx = mesh.positions[i1], by = mesh.positions[i1 + 1], bz = mesh.positions[i1 + 2];
      const cx = mesh.positions[i2], cy = mesh.positions[i2 + 1], cz = mesh.positions[i2 + 2];
      const fnx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
      const fny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
      const fnz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      const mx = (ax + bx + cx) / 3;
      const my = (ay + by + cy) / 3;
      const mz = (az + bz + cz) / 3;
      if (fnx * mx + fny * my + fnz * mz > 0) outwardTris++;
    }
    expect(outwardTris).toBe(mesh.triangleCount);
  });

  it('extracts a hollow shell (both outer and inner walls) for a band-limited HU range', () => {
    // Sphere with HU = (9 - dist) * 100:
    // dist = 9 -> 0 HU, dist = 6 -> 300 HU, dist = 3 -> 600 HU
    // Band [100, 500] should extract a hollow spherical shell with outer radius ~8 and inner radius ~4!
    const grid = makeSphereGrid(24, 9);
    const bricks = buildMinMaxBricks(grid.scalar, grid.dims);
    const mesh = extractBandIsoSurface(grid, {
      lowerHU: 100,
      upperHU: 500,
      stride: 1,
      bricks,
    });

    let nearInner = 0;
    let nearOuter = 0;
    for (let v = 0; v < mesh.vertexCount; v++) {
      const r = Math.hypot(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
      if (Math.abs(r - 4) < 0.35) nearInner++;
      if (Math.abs(r - 8) < 0.35) nearOuter++;
    }
    expect(nearInner).toBeGreaterThan(50);
    expect(nearOuter).toBeGreaterThan(200);
  });

  it('brick acceleration matches brute-force extraction exactly at stride 1 and stride 2', () => {
    const grid = makeSphereGrid(22, 7.2);
    const bricks = buildMinMaxBricks(grid.scalar, grid.dims);

    for (const stride of [1, 2] as const) {
      const withBricks = extractBandIsoSurface(grid, { lowerHU: 50, upperHU: 450, stride, bricks });
      const withoutBricks = extractBandIsoSurface(grid, { lowerHU: 50, upperHU: 450, stride });
      expect(withBricks.vertexCount).toBe(withoutBricks.vertexCount);
      expect(withBricks.triangleCount).toBe(withoutBricks.triangleCount);
    }

    const soup = indexedMeshToTriangleSoup(extractBandIsoSurface(grid, { lowerHU: 50, upperHU: 450, stride: 2, bricks }));
    expect(soup.positions.length).toBe(soup.triangleCount * 9);
  });

  it('smoothScalar3DBinomial attenuates isolated impulse noise while preserving constants', () => {
    const dims: [number, number, number] = [9, 9, 9];
    const data = new Int16Array(9 * 9 * 9).fill(100);
    // Spike in center
    data[4 * 81 + 4 * 9 + 4] = 900;
    const smoothed = smoothScalar3DBinomial(data, dims, 1);
    expect(smoothed[0]).toBe(100);
    expect(smoothed[4 * 81 + 4 * 9 + 4]).toBeLessThan(250);
    expect(smoothed[4 * 81 + 4 * 9 + 4]).toBeGreaterThan(100);
  });
});
