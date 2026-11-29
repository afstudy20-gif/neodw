/**
 * Dedicated Web Worker for interactive KaloLumen-style multi-layer iso-surface
 * extraction. Keeps the scalar volume and 8×8×8 min-max brick acceleration
 * structures resident in worker memory (raw + lightly smoothed copy), so
 * threshold slider updates transfer zero input bytes and return zero-copy
 * Transferable Float32Array/Uint32Array geometry buffers.
 */
import {
  buildMinMaxBricks,
  extractBandIsoSurface,
  smoothScalar3DBinomial,
  type MinMaxBricks,
  type ScalarArray,
} from './isoSurface';

export type SmoothPreset = 'off' | 'light' | 'medium';

export type IsoWorkerRequest =
  | {
      type: 'setVolume';
      volumeKey: string;
      scalar: ScalarArray;
      dims: [number, number, number];
      indexToWorld: Float64Array | number[];
      spacing: [number, number, number];
    }
  | {
      type: 'extract';
      requestId: number;
      layerId: string;
      lowerHU: number;
      upperHU: number;
      stride: 1 | 2 | 4;
      smooth: SmoothPreset;
      indexBounds?: [number, number, number, number, number, number];
    }
  | {
      type: 'dispose';
    };

export type IsoWorkerResponse =
  | {
      type: 'volumeReady';
      volumeKey: string;
      brickCount: number;
      buildMs: number;
    }
  | {
      type: 'mesh';
      requestId: number;
      layerId: string;
      stride: 1 | 2 | 4;
      positions: Float32Array;
      normals: Float32Array;
      indices: Uint32Array;
      vertexCount: number;
      triangleCount: number;
      boundsMin: [number, number, number];
      boundsMax: [number, number, number];
      extractMs: number;
    }
  | {
      type: 'error';
      requestId?: number;
      layerId?: string;
      message: string;
    };

interface ResidentVolume {
  volumeKey: string;
  raw: ScalarArray;
  rawBricks: MinMaxBricks;
  light: Int16Array | null;
  lightBricks: MinMaxBricks | null;
  medium: Int16Array | null;
  mediumBricks: MinMaxBricks | null;
  dims: [number, number, number];
  indexToWorld: Float64Array;
  spacing: [number, number, number];
}

let resident: ResidentVolume | null = null;

function getScalarAndBricks(
  vol: ResidentVolume,
  smooth: SmoothPreset,
): { scalar: ScalarArray; bricks: MinMaxBricks } {
  if (smooth === 'off') {
    return { scalar: vol.raw, bricks: vol.rawBricks };
  }
  if (smooth === 'light') {
    if (!vol.light || !vol.lightBricks) {
      vol.light = smoothScalar3DBinomial(vol.raw, vol.dims, 1);
      vol.lightBricks = buildMinMaxBricks(vol.light, vol.dims);
    }
    return { scalar: vol.light, bricks: vol.lightBricks };
  }
  // medium = 2 binomial passes (built incrementally from light if present)
  if (!vol.medium || !vol.mediumBricks) {
    if (!vol.light || !vol.lightBricks) {
      vol.light = smoothScalar3DBinomial(vol.raw, vol.dims, 1);
      vol.lightBricks = buildMinMaxBricks(vol.light, vol.dims);
    }
    vol.medium = smoothScalar3DBinomial(vol.light, vol.dims, 1);
    vol.mediumBricks = buildMinMaxBricks(vol.medium, vol.dims);
  }
  return { scalar: vol.medium, bricks: vol.mediumBricks };
}

const ctx = self as unknown as {
  onmessage: ((ev: MessageEvent<IsoWorkerRequest>) => void) | null;
  postMessage: (msg: IsoWorkerResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = (ev: MessageEvent<IsoWorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'dispose') {
      resident = null;
      return;
    }

    if (msg.type === 'setVolume') {
      const t0 = performance.now();
      const rawBricks = buildMinMaxBricks(msg.scalar, msg.dims);
      resident = {
        volumeKey: msg.volumeKey,
        raw: msg.scalar,
        rawBricks,
        light: null,
        lightBricks: null,
        medium: null,
        mediumBricks: null,
        dims: msg.dims,
        indexToWorld: new Float64Array(msg.indexToWorld),
        spacing: msg.spacing,
      };
      const buildMs = Math.round(performance.now() - t0);
      ctx.postMessage({
        type: 'volumeReady',
        volumeKey: msg.volumeKey,
        brickCount: rawBricks.mins.length,
        buildMs,
      });
      return;
    }

    if (msg.type === 'extract') {
      if (!resident) {
        ctx.postMessage({
          type: 'error',
          requestId: msg.requestId,
          layerId: msg.layerId,
          message: 'No volume loaded in iso-surface worker',
        });
        return;
      }

      const t0 = performance.now();
      const { scalar, bricks } = getScalarAndBricks(resident, msg.smooth);
      const mesh = extractBandIsoSurface(
        {
          scalar,
          dims: resident.dims,
          indexToWorld: resident.indexToWorld,
          spacing: resident.spacing,
        },
        {
          lowerHU: msg.lowerHU,
          upperHU: msg.upperHU,
          stride: msg.stride,
          bricks,
          indexBounds: msg.indexBounds,
        },
      );
      const extractMs = Math.round(performance.now() - t0);

      ctx.postMessage(
        {
          type: 'mesh',
          requestId: msg.requestId,
          layerId: msg.layerId,
          stride: msg.stride,
          positions: mesh.positions,
          normals: mesh.normals,
          indices: mesh.indices,
          vertexCount: mesh.vertexCount,
          triangleCount: mesh.triangleCount,
          boundsMin: mesh.boundsMin,
          boundsMax: mesh.boundsMax,
          extractMs,
        },
        [mesh.positions.buffer, mesh.normals.buffer, mesh.indices.buffer],
      );
    }
  } catch (err) {
    ctx.postMessage({
      type: 'error',
      requestId: msg.type === 'extract' ? msg.requestId : undefined,
      layerId: msg.type === 'extract' ? msg.layerId : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
