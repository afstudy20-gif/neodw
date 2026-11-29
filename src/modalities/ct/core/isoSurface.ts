/**
 * Sub-voxel band-limited Marching Cubes with 8×8×8 min-max brick acceleration
 * and analytical 3D scalar-gradient vertex normals.
 *
 * Unlike binary 0/1 marching cubes (which places vertices at cell midpoints and
 * creates staircase artifacts), this evaluates a continuous band field:
 *   f(v) = min(v - lowerHU, upperHU - v)   (or v - lowerHU when upperHU >= 2950)
 * and extracts the f = 0 iso-surface with linear sub-voxel edge interpolation
 * and trilinearly-interpolated central-difference volume gradients (-∇f).
 *
 * Output is an indexed triangle mesh (`positions`, `normals`, `indices`) in
 * world (DICOM LPS mm) coordinates with guaranteed outward-facing CCW winding.
 */
import { CORNER_OFFSETS, EDGE_CONNECTIONS, TRI_TABLE } from '../la/marchingCubes';

export type ScalarArray = Int16Array | Uint16Array | Float32Array | Int32Array | Uint8Array;

export const BRICK_SIZE = 8;
const OPEN_UPPER_HU = 2950;

export interface VolumeGrid {
  scalar: ScalarArray;
  dims: [number, number, number];
  /**
   * Column-major 4×4 indexToWorld matrix (VTK / gl-matrix convention):
   *   wx = m[0]*i + m[4]*j + m[8]*k  + m[12]
   *   wy = m[1]*i + m[5]*j + m[9]*k  + m[13]
   *   wz = m[2]*i + m[6]*j + m[10]*k + m[14]
   */
  indexToWorld: Float32Array | Float64Array | number[];
  spacing: [number, number, number];
}

export interface MinMaxBricks {
  brickSize: number;
  bx: number;
  by: number;
  bz: number;
  mins: Float32Array;
  maxs: Float32Array;
}

export interface IndexedMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  triangleCount: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
}

export interface ExtractOptions {
  lowerHU: number;
  upperHU: number;
  /** Grid step: 1 = full native resolution, 2 = fast preview, 4 = coarse. Must divide BRICK_SIZE (1, 2, or 4). */
  stride?: 1 | 2 | 4;
  /** Optional index-space bounding box [iMin, iMax, jMin, jMax, kMin, kMax]. */
  indexBounds?: [number, number, number, number, number, number];
  /** Optional prebuilt min-max brick acceleration structure. */
  bricks?: MinMaxBricks;
  /** Hard vertex budget safety cap to prevent OOM on noisy whole-body thresholds (default 1.8M vertices). */
  maxVertices?: number;
}

// Per-edge base corner offset (di, dj, dk) in units of `stride`, plus axis (0=X, 1=Y, 2=Z)
const EDGE_KEY_SPEC: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 0, 0], // 0:  (0,0,0)-(1,0,0) X
  [1, 0, 0, 1], // 1:  (1,0,0)-(1,1,0) Y
  [0, 1, 0, 0], // 2:  (1,1,0)-(0,1,0) X
  [0, 0, 0, 1], // 3:  (0,1,0)-(0,0,0) Y
  [0, 0, 1, 0], // 4:  (0,0,1)-(1,0,1) X
  [1, 0, 1, 1], // 5:  (1,0,1)-(1,1,1) Y
  [0, 1, 1, 0], // 6:  (1,1,1)-(0,1,1) X
  [0, 0, 1, 1], // 7:  (0,1,1)-(0,0,1) Y
  [0, 0, 0, 2], // 8:  (0,0,0)-(0,0,1) Z
  [1, 0, 0, 2], // 9:  (1,0,0)-(1,0,1) Z
  [1, 1, 0, 2], // 10: (1,1,0)-(1,1,1) Z
  [0, 1, 0, 2], // 11: (0,1,0)-(0,1,1) Z
];

/**
 * Build an 8×8×8 min-max brick table over the scalar volume.
 * Each brick covers voxel indices [bi*8 .. min(dx-1, (bi+1)*8)] (inclusive of
 * the +1 shared corner border) so every cell at stride 1, 2, or 4 inside that
 * brick has all 8 corners bounded by [mins[b], maxs[b]].
 */
export function buildMinMaxBricks(scalar: ScalarArray, dims: [number, number, number]): MinMaxBricks {
  const [dx, dy, dz] = dims;
  const bx = Math.max(1, Math.ceil(Math.max(1, dx - 1) / BRICK_SIZE));
  const by = Math.max(1, Math.ceil(Math.max(1, dy - 1) / BRICK_SIZE));
  const bz = Math.max(1, Math.ceil(Math.max(1, dz - 1) / BRICK_SIZE));
  const total = bx * by * bz;
  const mins = new Float32Array(total);
  const maxs = new Float32Array(total);
  const sliceStride = dx * dy;

  let bIdx = 0;
  for (let bk = 0; bk < bz; bk++) {
    const k0 = bk * BRICK_SIZE;
    const k1 = Math.min(dz - 1, k0 + BRICK_SIZE);
    for (let bj = 0; bj < by; bj++) {
      const j0 = bj * BRICK_SIZE;
      const j1 = Math.min(dy - 1, j0 + BRICK_SIZE);
      for (let bi = 0; bi < bx; bi++) {
        const i0 = bi * BRICK_SIZE;
        const i1 = Math.min(dx - 1, i0 + BRICK_SIZE);
        let mn = Infinity;
        let mx = -Infinity;
        for (let k = k0; k <= k1; k++) {
          const kOff = k * sliceStride;
          for (let j = j0; j <= j1; j++) {
            const row = kOff + j * dx;
            for (let i = i0; i <= i1; i++) {
              const v = scalar[row + i];
              if (v < mn) mn = v;
              if (v > mx) mx = v;
            }
          }
        }
        mins[bIdx] = mn;
        maxs[bIdx] = mx;
        bIdx++;
      }
    }
  }
  return { brickSize: BRICK_SIZE, bx, by, bz, mins, maxs };
}

/**
 * Fast 3D separable binomial [1, 2, 1]/4 filter for light CT noise reduction
 * before iso-surface extraction (equivalent to KaloLumen's "Smooth: Light").
 */
export function smoothScalar3DBinomial(
  scalar: ScalarArray,
  dims: [number, number, number],
  passes = 1,
): Int16Array {
  const [dx, dy, dz] = dims;
  const total = dx * dy * dz;
  const sliceStride = dx * dy;
  let src = new Int16Array(total);
  for (let i = 0; i < total; i++) src[i] = scalar[i];
  let dst = new Int16Array(total);

  for (let p = 0; p < passes; p++) {
    // X pass: src -> dst
    for (let k = 0; k < dz; k++) {
      const kOff = k * sliceStride;
      for (let j = 0; j < dy; j++) {
        const row = kOff + j * dx;
        dst[row] = src[row];
        for (let i = 1; i < dx - 1; i++) {
          dst[row + i] = (src[row + i - 1] + (src[row + i] << 1) + src[row + i + 1] + 2) >> 2;
        }
        if (dx > 1) dst[row + dx - 1] = src[row + dx - 1];
      }
    }
    // Y pass: dst -> src
    for (let k = 0; k < dz; k++) {
      const kOff = k * sliceStride;
      for (let i = 0; i < dx; i++) {
        src[kOff + i] = dst[kOff + i];
        if (dy > 1) src[kOff + (dy - 1) * dx + i] = dst[kOff + (dy - 1) * dx + i];
      }
      for (let j = 1; j < dy - 1; j++) {
        const row = kOff + j * dx;
        const prev = row - dx;
        const next = row + dx;
        for (let i = 0; i < dx; i++) {
          src[row + i] = (dst[prev + i] + (dst[row + i] << 1) + dst[next + i] + 2) >> 2;
        }
      }
    }
    // Z pass: src -> dst
    for (let j = 0; j < dy; j++) {
      const row = j * dx;
      for (let i = 0; i < dx; i++) {
        dst[row + i] = src[row + i];
        if (dz > 1) dst[(dz - 1) * sliceStride + row + i] = src[(dz - 1) * sliceStride + row + i];
      }
    }
    for (let k = 1; k < dz - 1; k++) {
      const kOff = k * sliceStride;
      const prev = kOff - sliceStride;
      const next = kOff + sliceStride;
      for (let idx = 0; idx < sliceStride; idx++) {
        dst[kOff + idx] = (src[prev + idx] + (src[kOff + idx] << 1) + src[next + idx] + 2) >> 2;
      }
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  return src;
}

/**
 * Compute inverse-transpose of the upper-left 3×3 block of column-major 4×4 matrix `m`
 * plus its determinant (to detect left-handed slice ordering).
 */
function computeNormalMatrix3x3(m: ArrayLike<number>): { invT: Float64Array; det: number } {
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;

  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);

  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  const invDet = Math.abs(det) > 1e-12 ? 1 / det : 1;

  // Cofactor matrix divided by det IS the inverse-transpose (row-major here: row r transforms grad -> world[r])
  const invT = new Float64Array([
    c00 * invDet, c01 * invDet, c02 * invDet,
    c10 * invDet, c11 * invDet, c12 * invDet,
    c20 * invDet, c21 * invDet, c22 * invDet,
  ]);
  return { invT, det };
}

/**
 * Extract an indexed sub-voxel iso-surface mesh for the HU band `[lowerHU, upperHU]`.
 */
export function extractBandIsoSurface(grid: VolumeGrid, opts: ExtractOptions): IndexedMesh {
  const { scalar, dims, indexToWorld: m } = grid;
  const [dx, dy, dz] = dims;
  const stride = opts.stride ?? 1;
  const lowerHU = Math.min(opts.lowerHU, opts.upperHU);
  const upperHU = Math.max(opts.lowerHU, opts.upperHU);
  const useUpper = upperHU < OPEN_UPPER_HU;
  const maxVertices = opts.maxVertices ?? 1_800_000;
  const sliceStride = dx * dy;

  const evalField = (v: number): number => {
    if (!useUpper) return v - lowerHU;
    const dLo = v - lowerHU;
    const dHi = upperHU - v;
    return dLo < dHi ? dLo : dHi;
  };

  const sampleField = (i: number, j: number, k: number): number => {
    const ci = i < 0 ? 0 : i >= dx ? dx - 1 : i;
    const cj = j < 0 ? 0 : j >= dy ? dy - 1 : j;
    const ck = k < 0 ? 0 : k >= dz ? dz - 1 : k;
    return evalField(scalar[ck * sliceStride + cj * dx + ci]);
  };

  // Transform matrix components (column-major 4×4)
  const m0 = m[0], m1 = m[1], m2 = m[2];
  const m4 = m[4], m5 = m[5], m6 = m[6];
  const m8 = m[8], m9 = m[9], m10 = m[10];
  const m12 = m[12], m13 = m[13], m14 = m[14];
  const { invT, det } = computeNormalMatrix3x3(m);
  const n00 = invT[0], n01 = invT[1], n02 = invT[2];
  const n10 = invT[3], n11 = invT[4], n12 = invT[5];
  const n20 = invT[6], n21 = invT[7], n22 = invT[8];
  // Paul Bourke's TRI_TABLE emits inward-pointing triangles for positive-inside fields
  // in right-handed index space. Flip winding so front faces are strictly outward CCW.
  const flipWinding = det >= 0;

  // Dynamic typed-array builders (grow geometrically to avoid GC churn)
  let vertCap = 65536;
  let posBuf = new Float32Array(vertCap * 3);
  let normBuf = new Float32Array(vertCap * 3);
  let vertCount = 0;

  let idxCap = 196608;
  let idxBuf = new Uint32Array(idxCap);
  let idxCount = 0;

  const ensureVertCap = (need: number) => {
    if (need <= vertCap) return;
    while (vertCap < need) vertCap *= 2;
    const np = new Float32Array(vertCap * 3);
    np.set(posBuf.subarray(0, vertCount * 3));
    posBuf = np;
    const nn = new Float32Array(vertCap * 3);
    nn.set(normBuf.subarray(0, vertCount * 3));
    normBuf = nn;
  };

  const ensureIdxCap = (need: number) => {
    if (need <= idxCap) return;
    while (idxCap < need) idxCap *= 2;
    const ni = new Uint32Array(idxCap);
    ni.set(idxBuf.subarray(0, idxCount));
    idxBuf = ni;
  };

  const boundsMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const boundsMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  const edgeVertMap = new Map<number, number>();
  const cornerF = new Float32Array(8);

  const iMinLim = opts.indexBounds ? Math.max(0, opts.indexBounds[0]) : 0;
  const iMaxLim = opts.indexBounds ? Math.min(dx - 1 - stride, opts.indexBounds[1]) : dx - 1 - stride;
  const jMinLim = opts.indexBounds ? Math.max(0, opts.indexBounds[2]) : 0;
  const jMaxLim = opts.indexBounds ? Math.min(dy - 1 - stride, opts.indexBounds[3]) : dy - 1 - stride;
  const kMinLim = opts.indexBounds ? Math.max(0, opts.indexBounds[4]) : 0;
  const kMaxLim = opts.indexBounds ? Math.min(dz - 1 - stride, opts.indexBounds[5]) : dz - 1 - stride;

  const bricks = opts.bricks;
  const bx = bricks ? bricks.bx : Math.max(1, Math.ceil(Math.max(1, dx - 1) / BRICK_SIZE));
  const by = bricks ? bricks.by : Math.max(1, Math.ceil(Math.max(1, dy - 1) / BRICK_SIZE));
  const bz = bricks ? bricks.bz : Math.max(1, Math.ceil(Math.max(1, dz - 1) / BRICK_SIZE));

  const biStart = Math.max(0, Math.floor(iMinLim / BRICK_SIZE));
  const biEnd = Math.min(bx - 1, Math.floor(Math.max(0, iMaxLim) / BRICK_SIZE));
  const bjStart = Math.max(0, Math.floor(jMinLim / BRICK_SIZE));
  const bjEnd = Math.min(by - 1, Math.floor(Math.max(0, jMaxLim) / BRICK_SIZE));
  const bkStart = Math.max(0, Math.floor(kMinLim / BRICK_SIZE));
  const bkEnd = Math.min(bz - 1, Math.floor(Math.max(0, kMaxLim) / BRICK_SIZE));

  const getOrCreateEdgeVertex = (
    i: number,
    j: number,
    k: number,
    edge: number,
  ): number => {
    const spec = EDGE_KEY_SPEC[edge];
    const ki = i + spec[0] * stride;
    const kj = j + spec[1] * stride;
    const kk = k + spec[2] * stride;
    const key = ((kk * dy + kj) * dx + ki) * 3 + spec[3];
    const existing = edgeVertMap.get(key);
    if (existing !== undefined) return existing;

    const [a, b] = EDGE_CONNECTIONS[edge];
    const fa = cornerF[a];
    const fb = cornerF[b];
    const denom = fa - fb;
    const t = Math.abs(denom) > 1e-6 ? Math.max(0, Math.min(1, fa / denom)) : 0.5;

    const ca = CORNER_OFFSETS[a];
    const cb = CORNER_OFFSETS[b];
    const ai = i + ca[0] * stride;
    const aj = j + ca[1] * stride;
    const ak = k + ca[2] * stride;
    const biC = i + cb[0] * stride;
    const bjC = j + cb[1] * stride;
    const bkC = k + cb[2] * stride;

    const vi = ai + t * (biC - ai);
    const vj = aj + t * (bjC - aj);
    const vk = ak + t * (bkC - ak);

    // Index -> world position
    const wx = m0 * vi + m4 * vj + m8 * vk + m12;
    const wy = m1 * vi + m5 * vj + m9 * vk + m13;
    const wz = m2 * vi + m6 * vj + m10 * vk + m14;

    // Smooth 3D volume gradient at interpolated edge point (lerp central-diff gradients of corners a & b)
    const gaX = sampleField(ai + 1, aj, ak) - sampleField(ai - 1, aj, ak);
    const gaY = sampleField(ai, aj + 1, ak) - sampleField(ai, aj - 1, ak);
    const gaZ = sampleField(ai, aj, ak + 1) - sampleField(ai, aj, ak - 1);

    const gbX = sampleField(biC + 1, bjC, bkC) - sampleField(biC - 1, bjC, bkC);
    const gbY = sampleField(biC, bjC + 1, bkC) - sampleField(biC, bjC - 1, bkC);
    const gbZ = sampleField(biC, bjC, bkC + 1) - sampleField(biC, bjC, bkC - 1);

    // Outward normal points along -∇f (from inside tissue f>0 toward outside f<0)
    const gi = -(gaX + t * (gbX - gaX));
    const gj = -(gaY + t * (gbY - gaY));
    const gk = -(gaZ + t * (gbZ - gaZ));

    let nx = n00 * gi + n01 * gj + n02 * gk;
    let ny = n10 * gi + n11 * gj + n12 * gk;
    let nz = n20 * gi + n21 * gj + n22 * gk;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-8) {
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
    } else {
      nx = 0; ny = 0; nz = 1;
    }

    const vId = vertCount++;
    ensureVertCap(vertCount);
    const o = vId * 3;
    posBuf[o] = wx;
    posBuf[o + 1] = wy;
    posBuf[o + 2] = wz;
    normBuf[o] = nx;
    normBuf[o + 1] = ny;
    normBuf[o + 2] = nz;

    if (wx < boundsMin[0]) boundsMin[0] = wx;
    if (wy < boundsMin[1]) boundsMin[1] = wy;
    if (wz < boundsMin[2]) boundsMin[2] = wz;
    if (wx > boundsMax[0]) boundsMax[0] = wx;
    if (wy > boundsMax[1]) boundsMax[1] = wy;
    if (wz > boundsMax[2]) boundsMax[2] = wz;

    edgeVertMap.set(key, vId);
    return vId;
  };

  let budgetReached = false;

  for (let bk = bkStart; bk <= bkEnd && !budgetReached; bk++) {
    const k0 = Math.max(kMinLim, bk * BRICK_SIZE);
    const k1 = Math.min(kMaxLim, (bk + 1) * BRICK_SIZE - stride);
    // Align start to stride grid
    const kStart = Math.ceil(k0 / stride) * stride;

    for (let bj = bjStart; bj <= bjEnd && !budgetReached; bj++) {
      const j0 = Math.max(jMinLim, bj * BRICK_SIZE);
      const j1 = Math.min(jMaxLim, (bj + 1) * BRICK_SIZE - stride);
      const jStart = Math.ceil(j0 / stride) * stride;

      for (let bi = biStart; bi <= biEnd && !budgetReached; bi++) {
        if (bricks) {
          const bIdx = (bk * by + bj) * bx + bi;
          const bMin = bricks.mins[bIdx];
          const bMax = bricks.maxs[bIdx];
          if (bMax < lowerHU) continue;
          if (useUpper && bMin > upperHU) continue;
          if (bMin > lowerHU && (!useUpper || bMax < upperHU)) continue;
        }

        const i0 = Math.max(iMinLim, bi * BRICK_SIZE);
        const i1 = Math.min(iMaxLim, (bi + 1) * BRICK_SIZE - stride);
        const iStart = Math.ceil(i0 / stride) * stride;

        for (let k = kStart; k <= k1; k += stride) {
          const k0Off = k * sliceStride;
          const k1Off = (k + stride) * sliceStride;
          for (let j = jStart; j <= j1; j += stride) {
            const r00 = k0Off + j * dx;
            const r10 = k0Off + (j + stride) * dx;
            const r01 = k1Off + j * dx;
            const r11 = k1Off + (j + stride) * dx;
            for (let i = iStart; i <= i1; i += stride) {
              const iNext = i + stride;
              const f0 = evalField(scalar[r00 + i]);
              const f1 = evalField(scalar[r00 + iNext]);
              const f2 = evalField(scalar[r10 + iNext]);
              const f3 = evalField(scalar[r10 + i]);
              const f4 = evalField(scalar[r01 + i]);
              const f5 = evalField(scalar[r01 + iNext]);
              const f6 = evalField(scalar[r11 + iNext]);
              const f7 = evalField(scalar[r11 + i]);

              let cubeIdx = 0;
              if (f0 >= 0) cubeIdx |= 1;
              if (f1 >= 0) cubeIdx |= 2;
              if (f2 >= 0) cubeIdx |= 4;
              if (f3 >= 0) cubeIdx |= 8;
              if (f4 >= 0) cubeIdx |= 16;
              if (f5 >= 0) cubeIdx |= 32;
              if (f6 >= 0) cubeIdx |= 64;
              if (f7 >= 0) cubeIdx |= 128;

              if (cubeIdx === 0 || cubeIdx === 255) continue;

              if (vertCount >= maxVertices) {
                budgetReached = true;
                break;
              }

              cornerF[0] = f0; cornerF[1] = f1; cornerF[2] = f2; cornerF[3] = f3;
              cornerF[4] = f4; cornerF[5] = f5; cornerF[6] = f6; cornerF[7] = f7;

              const base = cubeIdx * 16;
              for (let t = 0; t < 16; t += 3) {
                const e0 = TRI_TABLE[base + t];
                if (e0 === -1) break;
                const e1 = TRI_TABLE[base + t + 1];
                const e2 = TRI_TABLE[base + t + 2];

                const v0 = getOrCreateEdgeVertex(i, j, k, e0);
                const v1 = getOrCreateEdgeVertex(i, j, k, e1);
                const v2 = getOrCreateEdgeVertex(i, j, k, e2);

                // Skip degenerate triangles produced by exact-zero corners
                if (v0 === v1 || v1 === v2 || v0 === v2) continue;

                ensureIdxCap(idxCount + 3);
                if (flipWinding) {
                  idxBuf[idxCount++] = v0;
                  idxBuf[idxCount++] = v2;
                  idxBuf[idxCount++] = v1;
                } else {
                  idxBuf[idxCount++] = v0;
                  idxBuf[idxCount++] = v1;
                  idxBuf[idxCount++] = v2;
                }
              }
            }
            if (budgetReached) break;
          }
          if (budgetReached) break;
        }
      }
    }
  }

  const positions = posBuf.slice(0, vertCount * 3);
  const normals = normBuf.slice(0, vertCount * 3);
  const indices = idxBuf.slice(0, idxCount);

  if (vertCount === 0) {
    boundsMin[0] = boundsMin[1] = boundsMin[2] = 0;
    boundsMax[0] = boundsMax[1] = boundsMax[2] = 0;
  }

  return {
    positions,
    normals,
    indices,
    vertexCount: vertCount,
    triangleCount: Math.floor(idxCount / 3),
    boundsMin,
    boundsMax,
  };
}

/** Expand an indexed mesh to a triangle-soup `Mesh` for STL export compatibility. */
export function indexedMeshToTriangleSoup(mesh: IndexedMesh): {
  positions: Float32Array;
  normals: Float32Array;
  triangleCount: number;
} {
  const { positions, normals, indices, triangleCount } = mesh;
  const outPos = new Float32Array(triangleCount * 9);
  const outNorm = new Float32Array(triangleCount * 9);
  for (let t = 0; t < triangleCount; t++) {
    for (let c = 0; c < 3; c++) {
      const vi = indices[t * 3 + c] * 3;
      const dst = t * 9 + c * 3;
      outPos[dst] = positions[vi];
      outPos[dst + 1] = positions[vi + 1];
      outPos[dst + 2] = positions[vi + 2];
      outNorm[dst] = normals[vi];
      outNorm[dst + 1] = normals[vi + 1];
      outNorm[dst + 2] = normals[vi + 2];
    }
  }
  return { positions: outPos, normals: outNorm, triangleCount };
}
