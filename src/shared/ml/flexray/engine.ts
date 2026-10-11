/**
 * Client-side ONNX Runtime Web engine for FleXray in NeoDW.
 *
 * Features:
 * - Zero initial bundle cost: dynamically imports `onnxruntime-web` on first use.
 * - Offline / hospital air-gap support: users can load a local `.onnx` file from disk
 *   or fetch from Hugging Face (`VictorButoi/flexray`) with SHA-256 verification and
 *   `CacheStorage` persistence (`flexray-neodw-model-v1`).
 * - Automatic WebGPU -> WASM execution provider fallback.
 * - No PHI ever leaves the browser tab.
 */

import {
  FLEXRAY_ENSEMBLE_MEMBERS,
  FLEXRAY_FLAGSHIP_MODEL,
  FLEXRAY_PREPROCESSING,
  FLEXRAY_QUALITY_MODES,
  type FleXrayModelSpec,
  type FleXrayQualityMode,
} from './manifest';
import { normalizeInput, type FleXrayPreprocessedResult } from './imaging';
import { runTtaInference } from './tta';

const ORT_VERSION = '1.27.0';
const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const MODEL_CACHE_NAME = 'flexray-neodw-model-v1';

export type FleXrayBackend = 'webgpu' | 'wasm' | 'custom';

export interface OrtSessionLike {
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array | ArrayLike<number> }>>;
}

export interface OrtModuleLike {
  env: {
    wasm: {
      wasmPaths: string;
      numThreads: number;
    };
  };
  InferenceSession: {
    create(
      buffer: Uint8Array,
      options: { executionProviders: string[] },
    ): Promise<OrtSessionLike>;
  };
  Tensor: new (
    dtype: 'float32',
    data: Float32Array,
    dims: readonly number[],
  ) => unknown;
}

let ortModulePromise: Promise<OrtModuleLike> | null = null;

/** Allow tests or custom offline shells to inject a pre-loaded ORT module. */
export function setOrtModuleForTesting(mod: OrtModuleLike | null): void {
  ortModulePromise = mod ? Promise.resolve(mod) : null;
}

export async function loadOrt(): Promise<OrtModuleLike> {
  if (!ortModulePromise) {
    const moduleUrl = `${ORT_CDN}ort.webgpu.min.mjs`;
    ortModulePromise = import(/* @vite-ignore */ moduleUrl).then((ort: OrtModuleLike) => {
      ort.env.wasm.wasmPaths = ORT_CDN;
      // Avoid multi-thread worker CORS issues when loading WASM from CDN
      ort.env.wasm.numThreads = 1;
      return ort;
    });
  }
  return ortModulePromise;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return '';
  }
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function openModelCache(): Promise<Cache | null> {
  if (typeof window === 'undefined' || !('caches' in window)) {
    return null;
  }
  try {
    return await caches.open(MODEL_CACHE_NAME);
  } catch {
    return null;
  }
}

export async function isModelCached(model: FleXrayModelSpec = FLEXRAY_FLAGSHIP_MODEL): Promise<boolean> {
  const cache = await openModelCache();
  if (!cache) return false;
  try {
    const match = await cache.match(model.url);
    return Boolean(match);
  } catch {
    return false;
  }
}

export async function fetchModelBytes(
  model: FleXrayModelSpec,
  options: {
    overrideUrl?: string;
    signal?: AbortSignal;
    onProgress?: (receivedBytes: number, totalBytes: number) => void;
  } = {},
): Promise<{ buffer: ArrayBuffer; fromCache: boolean }> {
  const url = options.overrideUrl || model.url;
  const cache = await openModelCache();
  if (cache) {
    const cached = await cache.match(url);
    if (cached) {
      const buffer = await cached.arrayBuffer();
      options.onProgress?.(buffer.byteLength, buffer.byteLength);
      return { buffer, fromCache: true };
    }
  }

  const response = await fetch(url, { signal: options.signal });
  if (!response.ok) {
    throw new Error(`FleXray model indirilemedi (HTTP ${response.status}).`);
  }
  const total = Number(response.headers.get('content-length')) || model.sizeBytes || 0;
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    options.onProgress?.(buffer.byteLength, total || buffer.byteLength);
    return { buffer, fromCache: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      options.onProgress?.(received, total);
    }
  }

  const combined = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  if (!options.overrideUrl && model.sha256 && typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await sha256Hex(combined.buffer);
    if (digest && digest !== model.sha256) {
      throw new Error(
        `Model SHA-256 doğrulaması başarısız (beklenen: ${model.sha256.slice(0, 12)}…, alınan: ${digest.slice(0, 12)}…).`,
      );
    }
  }

  if (cache) {
    try {
      await cache.put(url, new Response(combined.buffer.slice(0)));
    } catch (err) {
      console.warn('[FleXray] Model CacheStorage kaydı yapılamadı:', err);
    }
  }

  return { buffer: combined.buffer, fromCache: false };
}

export async function createOrtSession(
  buffer: ArrayBuffer,
): Promise<{ session: OrtSessionLike; backend: FleXrayBackend }> {
  const ort = await loadOrt();
  const bytes = new Uint8Array(buffer);
  const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean((navigator as any).gpu);
  if (hasWebGpu) {
    try {
      const session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['webgpu'],
      });
      return { session, backend: 'webgpu' };
    } catch (err) {
      console.warn('[FleXray] WebGPU oturumu başlatılamadı, WASM kullanılıyor:', err);
    }
  }
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
  });
  return { session, backend: 'wasm' };
}

export async function runSinglePass(
  session: OrtSessionLike,
  model: Pick<FleXrayModelSpec, 'inputName' | 'outputName' | 'inputShape'>,
  input: Float32Array,
): Promise<Float32Array> {
  const ort = await loadOrt();
  const tensor = new ort.Tensor('float32', input, model.inputShape);
  const outputs = await session.run({ [model.inputName]: tensor });
  const output = outputs[model.outputName];
  if (!output) {
    throw new Error(`Model çıktısında '${model.outputName}' tensörü bulunamadı.`);
  }
  return output.data instanceof Float32Array
    ? output.data
    : Float32Array.from(output.data);
}

/**
 * Stateful session manager that caches loaded ONNX sessions in memory
 * across predictions and quality-mode changes.
 */
export class FleXrayEngine {
  private sessions = new Map<string, { session: OrtSessionLike; backend: FleXrayBackend }>();
  private localCustomSession: { session: OrtSessionLike; backend: FleXrayBackend; fileName: string } | null = null;

  getActiveBackend(): FleXrayBackend | null {
    if (this.localCustomSession) return this.localCustomSession.backend;
    const first = this.sessions.values().next().value;
    return first ? first.backend : null;
  }

  getLocalModelName(): string | null {
    return this.localCustomSession?.fileName ?? null;
  }

  /**
   * Load a local `.onnx` file directly from the user's disk (offline / air-gapped mode).
   */
  async loadLocalModelFile(file: File): Promise<{ backend: FleXrayBackend; fileName: string }> {
    const buffer = await file.arrayBuffer();
    const { session, backend } = await createOrtSession(buffer);
    this.localCustomSession = { session, backend, fileName: file.name };
    return { backend, fileName: file.name };
  }

  clearLocalModel(): void {
    this.localCustomSession = null;
  }

  async ensureModelsLoaded(
    models: readonly FleXrayModelSpec[],
    options: {
      signal?: AbortSignal;
      onDownloadProgress?: (modelIndex: number, totalModels: number, receivedBytes: number, totalBytes: number) => void;
    } = {},
  ): Promise<Array<{ model: FleXrayModelSpec; session: OrtSessionLike; backend: FleXrayBackend }>> {
    if (this.localCustomSession) {
      return [
        {
          model: FLEXRAY_FLAGSHIP_MODEL,
          session: this.localCustomSession.session,
          backend: this.localCustomSession.backend,
        },
      ];
    }

    const result: Array<{ model: FleXrayModelSpec; session: OrtSessionLike; backend: FleXrayBackend }> = [];
    for (let i = 0; i < models.length; i += 1) {
      const spec = models[i];
      const existing = this.sessions.get(spec.id);
      if (existing) {
        result.push({ model: spec, session: existing.session, backend: existing.backend });
        continue;
      }
      const { buffer } = await fetchModelBytes(spec, {
        signal: options.signal,
        onProgress: (received, total) => {
          options.onDownloadProgress?.(i + 1, models.length, received, total);
        },
      });
      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const created = await createOrtSession(buffer);
      this.sessions.set(spec.id, created);
      result.push({ model: spec, session: created.session, backend: created.backend });
    }
    return result;
  }

  /**
   * Execute FleXray segmentation on a preprocessed image at the selected quality level.
   */
  async predict(
    preprocessed: FleXrayPreprocessedResult,
    quality: FleXrayQualityMode = 'low',
    options: {
      signal?: AbortSignal;
      random?: () => number;
      onStage?: (stage: 'downloading' | 'running', detail: string, progress01: number) => void;
    } = {},
  ): Promise<{
    probabilities: Float32Array;
    backend: FleXrayBackend;
    numPasses: number;
  }> {
    const modeSpec = FLEXRAY_QUALITY_MODES[quality];
    const models: readonly FleXrayModelSpec[] =
      modeSpec.ensemble && !this.localCustomSession
        ? [FLEXRAY_FLAGSHIP_MODEL, ...FLEXRAY_ENSEMBLE_MEMBERS]
        : [FLEXRAY_FLAGSHIP_MODEL];

    const loaded = await this.ensureModelsLoaded(models, {
      signal: options.signal,
      onDownloadProgress: (idx, count, received, total) => {
        const frac = total > 0 ? received / total : 0;
        const mbDone = Math.round(received / (1024 * 1024));
        const mbTotal = Math.round((total || FLEXRAY_FLAGSHIP_MODEL.sizeBytes) / (1024 * 1024));
        const label =
          count > 1
            ? `Model indiriliyor (${idx}/${count}): ${mbDone} / ${mbTotal} MB`
            : `FleXray modeli indiriliyor: ${mbDone} / ${mbTotal} MB`;
        options.onStage?.('downloading', label, ((idx - 1) + frac) / count);
      },
    });

    const imageSize = FLEXRAY_PREPROCESSING.imageSize[0];
    const runners = loaded.map(({ model, session }) => async (normInput: Float32Array) => {
      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return runSinglePass(session, model, normInput);
    });

    const totalPasses = modeSpec.ttaSamples * runners.length;
    options.onStage?.('running', `Segmentasyon çalışıyor (0/${totalPasses})…`, 0);

    const { probabilities } = await runTtaInference(runners, preprocessed.ttaInput, {
      numSamples: modeSpec.ttaSamples,
      imageSize,
      normalize: (pixels) => normalizeInput(pixels, FLEXRAY_PREPROCESSING.normalization),
      random: options.random,
      onProgress: (done, total) => {
        options.onStage?.('running', `Segmentasyon çalışıyor (${done}/${total})…`, done / Math.max(1, total));
      },
    });

    return {
      probabilities,
      backend: loaded[0].backend,
      numPasses: totalPasses,
    };
  }
}

export const defaultFleXrayEngine = new FleXrayEngine();
