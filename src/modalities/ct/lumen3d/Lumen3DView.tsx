/**
 * KaloLumen-style Multi-Layer 3D Surface & Hollow Lumen Viewer.
 *
 * Extracts sub-voxel band-limited Marching Cubes polygon surfaces directly from
 * the loaded Cornerstone DICOM volume in a dedicated Web Worker (with 8×8×8
 * min-max brick acceleration), and renders them via WebGL2 with:
 *  - Wet-tissue PBR shading (GGX + mucosal clearcoat + organic wrapped diffuse)
 *  - Multi-scale hemisphere SSAO + depth-aware bilateral blur (deep cavity depth)
 *  - 1536² PCF soft directional shadows (sunlight enters sliced cavities)
 *  - Independent per-layer section planes (e.g., Soft myocardium vs Contrast lumen)
 *  - Live MPR slice synchronization ("Apply Axial/Coronal/Sagittal to 3D")
 *  - Optional 2D MPR Threshold Highlight overlay ("Thr Highlight")
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as cornerstone from '@cornerstonejs/core';
import IsoSurfaceWorker from '../core/isoSurface.worker?worker';
import {
  indexedMeshToTriangleSoup,
  type IndexedMesh,
  type ScalarArray,
} from '../core/isoSurface';
import type { IsoWorkerRequest, IsoWorkerResponse, SmoothPreset } from '../core/isoSurface.worker';
import { clampSunAngles } from '../core/volumeAppearance';
import { downloadBlob, meshToBinarySTL } from '../la/stlExport';
import {
  LumenWebGL2Renderer,
  type CameraOrientationPreset,
} from './LumenWebGL2Renderer';
import {
  LUMEN_PRESETS,
  anglesToPlaneNormal,
  createDefaultSectionPlanes,
  mprCameraToSectionPlane,
  type LumenLayerConfig,
  type LumenLayerId,
  type LumenPreset,
  type SectionPlaneSlot,
} from './lumenTypes';
import { MprThresholdOverlay } from './MprThresholdOverlay';
import './lumen3d.css';

interface Props {
  renderingEngineId: string;
  volumeId: string;
  /** Whether live MPR viewports exist alongside this view (enables MPR sync & Thr Highlight) */
  hasMprSync?: boolean;
  /** Optional toggle for showing/hiding side MPR column in split-screen mode */
  showMprSplit?: boolean;
  onToggleMprSplit?: () => void;
}

function rgbToHex(rgb: [number, number, number]): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
  return `#${c(rgb[0])}${c(rgb[1])}${c(rgb[2])}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [0.9, 0.9, 0.9];
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

/** Read a flat typed scalar array from a Cornerstone streaming volume. */
function readVolumeScalarCopy(volume: any): {
  scalar: ScalarArray;
  dims: [number, number, number];
  indexToWorld: Float64Array;
  spacing: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
} | null {
  const imageData = volume?.imageData;
  if (!imageData) return null;
  const dims = imageData.getDimensions() as [number, number, number];
  const [dx, dy, dz] = dims;
  const total = dx * dy * dz;
  if (total <= 0) return null;

  const spacing = (imageData.getSpacing?.() ?? [1, 1, 1]) as [number, number, number];
  const rawIdxToWorld = imageData.getIndexToWorld?.();
  const indexToWorld = new Float64Array(16);
  if (rawIdxToWorld && rawIdxToWorld.length === 16) {
    indexToWorld.set(rawIdxToWorld);
  } else {
    indexToWorld[0] = spacing[0];
    indexToWorld[5] = spacing[1];
    indexToWorld[10] = spacing[2];
    indexToWorld[15] = 1;
  }

  const bounds = imageData.getBounds?.() as number[] | undefined;
  const boundsMin: [number, number, number] = bounds
    ? [bounds[0], bounds[2], bounds[4]]
    : [0, 0, 0];
  const boundsMax: [number, number, number] = bounds
    ? [bounds[1], bounds[3], bounds[5]]
    : [dx * spacing[0], dy * spacing[1], dz * spacing[2]];

  // Copy into a dedicated buffer so transferring to the worker never detaches Cornerstone's live memory.
  // Use Int16Array for standard CT HU ranges (half the RAM); clamp safely so high-intensity MR never wraps.
  const out = new Int16Array(total);
  const complete: ArrayLike<number> | undefined =
    volume.voxelManager?.getCompleteScalarDataArray?.()
    ?? imageData.getPointData?.()?.getScalars?.()?.getData?.();

  if (complete && complete.length === total) {
    if (complete instanceof Int16Array) {
      out.set(complete);
    } else {
      for (let i = 0; i < total; i++) {
        const v = complete[i];
        out[i] = v < -32768 ? -32768 : v > 32767 ? 32767 : v;
      }
    }
    return { scalar: out, dims, indexToWorld, spacing, boundsMin, boundsMax };
  }

  // Fallback: stitch from per-slice Cornerstone image cache
  const sliceSize = dx * dy;
  const imageIds: string[] = volume.imageIds ?? [];
  if (imageIds.length === dz) {
    for (let k = 0; k < dz; k++) {
      const img = cornerstone.cache.getImage(imageIds[k]) as any;
      const arr = img?.voxelManager?.getScalarData?.() ?? img?.getPixelData?.();
      if (arr && arr.length === sliceSize) {
        const dstOff = k * sliceSize;
        if (arr instanceof Int16Array) {
          out.set(arr, dstOff);
        } else {
          for (let p = 0; p < sliceSize; p++) {
            const v = arr[p];
            out[dstOff + p] = v < -32768 ? -32768 : v > 32767 ? 32767 : v;
          }
        }
      }
    }
    return { scalar: out, dims, indexToWorld, spacing, boundsMin, boundsMax };
  }

  return null;
}

export function Lumen3DView({
  renderingEngineId,
  volumeId,
  hasMprSync = false,
  showMprSplit = true,
  onToggleMprSplit,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<LumenWebGL2Renderer | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const meshesRef = useRef<Map<LumenLayerId, IndexedMesh>>(new Map());
  const nextReqIdRef = useRef(1);
  const latestReqByLayerRef = useRef<Map<LumenLayerId, number>>(new Map());
  const refineTimersRef = useRef<Map<LumenLayerId, number>>(new Map());

  const [presetKey, setPresetKey] = useState<LumenPreset['key']>('cardiac');
  const [layers, setLayers] = useState<LumenLayerConfig[]>(() =>
    LUMEN_PRESETS[0].layers.map((l) => ({ ...l, color: [...l.color] as [number, number, number] })),
  );
  const [selectedLayerId, setSelectedLayerId] = useState<LumenLayerId>('contrast');
  const [smooth, setSmooth] = useState<SmoothPreset>('light');
  const [sectionPlanes, setSectionPlanes] = useState<SectionPlaneSlot[]>(createDefaultSectionPlanes);
  const [activeSlotIdx, setActiveSlotIdx] = useState(0);

  const [sunEl, setSunEl] = useState(24);
  const [sunAz, setSunAz] = useState(34);
  const [lightDragMode, setLightDragMode] = useState(false);
  const [isDraggingLight, setIsDraggingLight] = useState(false);

  const [aoStrength, setAoStrength] = useState(1.55);
  const [shadowStrength, setShadowStrength] = useState(0.58);
  const [thrHighlight, setThrHighlight] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(true);
  const [sectionOpen, setSectionOpen] = useState(true);

  const [workerReady, setWorkerReady] = useState(false);
  const [statusText, setStatusText] = useState('Preparing 3D volume…');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [layerStats, setLayerStats] = useState<Record<string, { tris: number; stride: number; ms: number }>>({});

  const layersRef = useRef(layers);
  layersRef.current = layers;
  const smoothRef = useRef(smooth);
  smoothRef.current = smooth;
  const sectionPlanesRef = useRef(sectionPlanes);
  sectionPlanesRef.current = sectionPlanes;
  const sunRef = useRef({ elevation: sunEl, azimuth: sunAz });
  sunRef.current = { elevation: sunEl, azimuth: sunAz };

  const selectedLayer = useMemo(
    () => layers.find((l) => l.id === selectedLayerId) ?? layers[0],
    [layers, selectedLayerId],
  );

  // Dispatch extraction for a single layer to the Web Worker
  const requestLayerExtract = useCallback(
    (layer: LumenLayerConfig, stride: 1 | 2 | 4, smoothPreset: SmoothPreset) => {
      const worker = workerRef.current;
      if (!worker || !layer.enabled) return;
      const reqId = nextReqIdRef.current++;
      latestReqByLayerRef.current.set(layer.id, reqId);
      const msg: IsoWorkerRequest = {
        type: 'extract',
        requestId: reqId,
        layerId: layer.id,
        lowerHU: layer.lowerHU,
        upperHU: layer.upperHU,
        stride,
        smooth: smoothPreset,
      };
      worker.postMessage(msg);
    },
    [],
  );

  // Schedule fast preview (stride=2) immediately + crisp native refine (stride=1) after idle
  const scheduleProgressiveExtract = useCallback(
    (layer: LumenLayerConfig, smoothPreset: SmoothPreset, immediateFull = false) => {
      const prevTimer = refineTimersRef.current.get(layer.id);
      if (prevTimer !== undefined) window.clearTimeout(prevTimer);

      if (!layer.enabled) {
        rendererRef.current?.setLayerMesh(layer.id, null);
        rendererRef.current?.render();
        meshesRef.current.delete(layer.id);
        return;
      }

      if (immediateFull) {
        requestLayerExtract(layer, 1, smoothPreset);
        return;
      }

      requestLayerExtract(layer, 2, smoothPreset);
      const timer = window.setTimeout(() => {
        refineTimersRef.current.delete(layer.id);
        const latest = layersRef.current.find((l) => l.id === layer.id);
        if (latest?.enabled) {
          requestLayerExtract(latest, 1, smoothRef.current);
        }
      }, 220);
      refineTimersRef.current.set(layer.id, timer);
    },
    [requestLayerExtract],
  );

  // Initialize WebGL2 renderer + ResizeObserver + IsoSurface Web Worker
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setErrorText(null);
    setWorkerReady(false);
    setStatusText('Indexing CT bricks…');

    let renderer: LumenWebGL2Renderer;
    try {
      renderer = new LumenWebGL2Renderer(canvas);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'WebGL2 initialization failed');
      return;
    }
    rendererRef.current = renderer;
    renderer.setLayers(layersRef.current);
    renderer.setSectionPlanes(sectionPlanesRef.current);
    renderer.setSunAngles(sunRef.current.elevation, sunRef.current.azimuth);

    const ro = new ResizeObserver(() => renderer.resize());
    ro.observe(canvas);

    const worker = new IsoSurfaceWorker();
    workerRef.current = worker;

    let fittedToAnatomy = false;

    worker.onmessage = (ev: MessageEvent<IsoWorkerResponse>) => {
      const msg = ev.data;
      if (msg.type === 'error') {
        setErrorText(msg.message);
        return;
      }
      if (msg.type === 'volumeReady') {
        setWorkerReady(true);
        setStatusText(`Bricks ready (${msg.buildMs} ms) — extracting surfaces…`);
        for (const layer of layersRef.current) {
          if (layer.enabled) {
            scheduleProgressiveExtract(layer, smoothRef.current, false);
          }
        }
        return;
      }
      if (msg.type === 'mesh') {
        const lid = msg.layerId as LumenLayerId;
        const expected = latestReqByLayerRef.current.get(lid);
        if (expected !== undefined && msg.requestId < expected) {
          return; // Drop superseded preview response
        }

        const mesh: IndexedMesh = {
          positions: msg.positions,
          normals: msg.normals,
          indices: msg.indices,
          vertexCount: msg.vertexCount,
          triangleCount: msg.triangleCount,
          boundsMin: msg.boundsMin,
          boundsMax: msg.boundsMax,
        };
        meshesRef.current.set(lid, mesh);
        renderer.setLayerMesh(lid, mesh);
        if (!fittedToAnatomy && mesh.triangleCount > 0) {
          fittedToAnatomy = true;
          renderer.setSceneBounds(mesh.boundsMin, mesh.boundsMax);
        }
        renderer.setLayers(layersRef.current);
        renderer.render();

        setLayerStats((prev) => ({
          ...prev,
          [lid]: { tris: msg.triangleCount, stride: msg.stride, ms: msg.extractMs },
        }));
        setStatusText(
          msg.stride === 1
            ? `Native mesh ready (${msg.extractMs} ms)`
            : `Preview (${msg.extractMs} ms) — refining…`,
        );
      }
    };

    // Load volume into worker
    const volume = cornerstone.cache.getVolume(volumeId) as any;
    const packed = readVolumeScalarCopy(volume);
    if (!packed) {
      setErrorText('CT volume scalar data is not ready yet.');
    } else {
      renderer.setSceneBounds(packed.boundsMin, packed.boundsMax);
      renderer.render();
      const initMsg: IsoWorkerRequest = {
        type: 'setVolume',
        volumeKey: volumeId,
        scalar: packed.scalar,
        dims: packed.dims,
        indexToWorld: packed.indexToWorld,
        spacing: packed.spacing,
      };
      worker.postMessage(initMsg, [packed.scalar.buffer]);
    }

    return () => {
      for (const timer of refineTimersRef.current.values()) window.clearTimeout(timer);
      refineTimersRef.current.clear();
      ro.disconnect();
      try { worker.postMessage({ type: 'dispose' } satisfies IsoWorkerRequest); } catch { /* ignore */ }
      worker.terminate();
      workerRef.current = null;
      renderer.dispose();
      rendererRef.current = null;
      meshesRef.current.clear();
    };
  }, [volumeId, scheduleProgressiveExtract]);

  // Sync visual properties (colors, roughness, wetness, opacity, clip planes, studio AO/shadow) immediately without re-meshing
  useEffect(() => {
    const r = rendererRef.current;
    if (!r) return;
    r.setLayers(layers);
    r.setSectionPlanes(sectionPlanes);
    r.setSunAngles(sunEl, sunAz);
    r.setStudioOptions({ aoStrength, shadowStrength });
    r.render();
  }, [layers, sectionPlanes, sunEl, sunAz, aoStrength, shadowStrength]);

  // Live MPR Slice -> 3D Section Plane synchronization!
  // Any slot with `linkedMpr !== 'none'` updates automatically as the user scrolls that MPR slice.
  useEffect(() => {
    if (!hasMprSync) return;
    const linked = sectionPlanes.filter((s) => s.enabled && s.linkedMpr !== 'none');
    if (linked.length === 0) return;

    const engine = cornerstone.getRenderingEngine(renderingEngineId);
    if (!engine) return;

    const cleanups: Array<() => void> = [];
    const watchedVps = new Set(linked.map((s) => s.linkedMpr));

    const syncFromMpr = (vpId: 'axial' | 'coronal' | 'sagittal') => {
      const vp = engine.getViewport(vpId) as cornerstone.Types.IVolumeViewport | undefined;
      const renderer = rendererRef.current;
      if (!vp || !renderer) return;
      const cam = vp.getCamera();
      if (!cam.viewPlaneNormal || !cam.focalPoint) return;
      const center = renderer.getSceneCenter();
      const mapped = mprCameraToSectionPlane(cam.viewPlaneNormal, cam.focalPoint, center);
      setSectionPlanes((prev) =>
        prev.map((slot) =>
          slot.enabled && slot.linkedMpr === vpId
            ? {
                ...slot,
                normal: mapped.normal,
                offsetMm: Math.round(mapped.offsetMm * 10) / 10,
                azimuthDeg: mapped.azimuthDeg,
                elevationDeg: mapped.elevationDeg,
              }
            : slot,
        ),
      );
    };

    for (const vpId of watchedVps) {
      if (vpId === 'none') continue;
      const vp = engine.getViewport(vpId) as cornerstone.Types.IVolumeViewport | undefined;
      if (!vp?.element) continue;
      const handler = () => syncFromMpr(vpId);
      vp.element.addEventListener(cornerstone.Enums.Events.CAMERA_MODIFIED, handler);
      cleanups.push(() => vp.element.removeEventListener(cornerstone.Enums.Events.CAMERA_MODIFIED, handler));
    }

    return () => {
      for (const fn of cleanups) fn();
    };
  }, [hasMprSync, renderingEngineId, sectionPlanes.map((s) => `${s.enabled}:${s.linkedMpr}`).join('|')]);

  // Mouse interaction on WebGL2 canvas: orbit, pan, zoom, and Alt/Light-mode Sun rotation
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let mode: 'none' | 'orbit' | 'pan' | 'zoom' | 'light' = 'none';
    let lastX = 0;
    let lastY = 0;

    const onDown = (e: MouseEvent) => {
      e.preventDefault();
      lastX = e.clientX;
      lastY = e.clientY;
      if (e.button === 0 && (lightDragMode || e.altKey)) {
        mode = 'light';
        setIsDraggingLight(true);
      } else if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
        mode = 'pan';
      } else if (e.button === 2) {
        mode = 'zoom';
      } else if (e.button === 0) {
        mode = 'orbit';
      }
    };

    const onMove = (e: MouseEvent) => {
      if (mode === 'none') return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      const r = rendererRef.current;
      if (!r) return;

      if (mode === 'orbit') {
        r.orbitBy(dx, dy);
      } else if (mode === 'pan') {
        r.panBy(dx, dy);
      } else if (mode === 'zoom') {
        r.zoomBy(Math.exp(-dy * 0.008));
      } else if (mode === 'light') {
        const cur = sunRef.current;
        const next = clampSunAngles(cur.elevation - dy * 0.45, cur.azimuth + dx * 0.55);
        sunRef.current = next;
        setSunEl(Math.round(next.elevation));
        setSunAz(Math.round(next.azimuth));
        r.setSunAngles(next.elevation, next.azimuth);
        r.render();
      }
    };

    const onUp = () => {
      if (mode === 'light') setIsDraggingLight(false);
      mode = 'none';
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      rendererRef.current?.zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    };

    const onContext = (e: MouseEvent) => e.preventDefault();

    canvas.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContext);

    return () => {
      canvas.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContext);
    };
  }, [lightDragMode]);

  // Preset selection
  const applyPreset = (key: LumenPreset['key']) => {
    const p = LUMEN_PRESETS.find((x) => x.key === key);
    if (!p) return;
    setPresetKey(key);
    const cloned = p.layers.map((l) => ({ ...l, color: [...l.color] as [number, number, number] }));
    setLayers(cloned);
    const firstEnabled = cloned.find((l) => l.enabled);
    if (firstEnabled) setSelectedLayerId(firstEnabled.id);
    if (workerReady) {
      for (const layer of cloned) {
        scheduleProgressiveExtract(layer, smooth, false);
      }
    }
  };

  // Layer mutation helpers
  const updateLayer = (id: LumenLayerId, patch: Partial<LumenLayerConfig>, reExtract = false) => {
    setLayers((prev) => {
      const next = prev.map((l) => (l.id === id ? { ...l, ...patch } : l));
      if (reExtract && workerReady) {
        const updated = next.find((l) => l.id === id);
        if (updated) scheduleProgressiveExtract(updated, smooth, false);
      }
      return next;
    });
  };

  const handleSmoothChange = (nextSmooth: SmoothPreset) => {
    setSmooth(nextSmooth);
    if (!workerReady) return;
    for (const layer of layers) {
      if (layer.enabled) scheduleProgressiveExtract(layer, nextSmooth, false);
    }
  };

  // One-click KaloLumen dual-offset cardiac chamber cutaway
  const applyDualLumenCutaway = () => {
    setSectionPlanes((prev) =>
      prev.map((slot, idx) => {
        if (idx === 0) {
          return {
            ...slot,
            enabled: true,
            target: 'soft',
            normal: [0, 1, 0],
            offsetMm: 6,
            azimuthDeg: 0,
            elevationDeg: 0,
            flip: false,
            linkedMpr: 'none',
          };
        }
        if (idx === 1) {
          return {
            ...slot,
            enabled: true,
            target: 'contrast',
            normal: [0, 1, 0],
            offsetMm: -10,
            azimuthDeg: 0,
            elevationDeg: 0,
            flip: false,
            linkedMpr: 'none',
          };
        }
        return { ...slot, enabled: false };
      }),
    );
    setActiveSlotIdx(0);
    setSectionOpen(true);
  };

  // Snap active section slot to live MPR slice camera
  const applyMprSliceToSlot = (vpId: 'axial' | 'coronal' | 'sagittal', linkLive: boolean) => {
    const engine = cornerstone.getRenderingEngine(renderingEngineId);
    const vp = engine?.getViewport(vpId) as cornerstone.Types.IVolumeViewport | undefined;
    const renderer = rendererRef.current;
    if (!vp || !renderer) return;
    const cam = vp.getCamera();
    if (!cam.viewPlaneNormal || !cam.focalPoint) return;
    const mapped = mprCameraToSectionPlane(cam.viewPlaneNormal, cam.focalPoint, renderer.getSceneCenter());
    setSectionPlanes((prev) =>
      prev.map((slot, idx) =>
        idx === activeSlotIdx
          ? {
              ...slot,
              enabled: true,
              normal: mapped.normal,
              offsetMm: Math.round(mapped.offsetMm * 10) / 10,
              azimuthDeg: mapped.azimuthDeg,
              elevationDeg: mapped.elevationDeg,
              linkedMpr: linkLive ? vpId : 'none',
            }
          : slot,
      ),
    );
  };

  const updateSectionSlot = (idx: number, patch: Partial<SectionPlaneSlot>) => {
    setSectionPlanes((prev) =>
      prev.map((s, i) => {
        if (i !== idx) return s;
        const merged = { ...s, ...patch };
        if (patch.azimuthDeg !== undefined || patch.elevationDeg !== undefined) {
          merged.normal = anglesToPlaneNormal(merged.azimuthDeg, merged.elevationDeg);
          merged.linkedMpr = 'none';
        }
        return merged;
      }),
    );
  };

  const handleExportActiveStl = () => {
    const mesh = meshesRef.current.get(selectedLayer.id);
    if (!mesh || mesh.triangleCount === 0) return;
    const soup = indexedMeshToTriangleSoup(mesh);
    const blob = meshToBinarySTL(soup, `NeoDW-Lumen-${selectedLayer.id}`);
    downloadBlob(blob, `neodw-lumen-${selectedLayer.id}-${selectedLayer.lowerHU}-${selectedLayer.upperHU}HU.stl`);
  };

  const activeSlot = sectionPlanes[activeSlotIdx];
  const radius = rendererRef.current?.getSceneRadius() ?? 140;
  const totalTris = Object.values(layerStats).reduce((s, v) => s + v.tris, 0);

  return (
    <div className="lumen3d-root">
      {/* Live 2D MPR Threshold Highlight (KaloLumen "Thr Highlight") */}
      {hasMprSync && (
        <MprThresholdOverlay
          renderingEngineId={renderingEngineId}
          volumeId={volumeId}
          enabled={thrHighlight}
          lowerHU={selectedLayer.lowerHU}
          upperHU={selectedLayer.upperHU}
        />
      )}

      {/* Full-bleed WebGL2 PBR + SSAO + Shadow Canvas */}
      <canvas
        ref={canvasRef}
        className="lumen3d-canvas"
        style={{ cursor: lightDragMode || isDraggingLight ? 'grabbing' : 'grab' }}
      />

      {/* Top-Left Preset + Quality + Orientation Bar */}
      <div className="lumen3d-hud lumen3d-hud--top-left">
        <div className="lumen3d-row">
          <span className="lumen3d-badge">LUMEN 3D</span>
          {LUMEN_PRESETS.map((p) => (
            <button
              key={p.key}
              className={`render-mode-btn ${presetKey === p.key ? 'active' : ''}`}
              onClick={() => applyPreset(p.key)}
              title={p.description}
            >
              {p.label}
            </button>
          ))}
          {onToggleMprSplit && (
            <button
              className={`render-mode-btn ${showMprSplit ? 'active' : ''}`}
              onClick={onToggleMprSplit}
              title="Toggle side-by-side MPR cross-section comparison"
            >
              {showMprSplit ? 'MPR Split' : 'Show MPR'}
            </button>
          )}
        </div>
        <div className="lumen3d-row" style={{ marginTop: 4 }}>
          <span className="lumen3d-muted">Smooth:</span>
          {(['off', 'light', 'medium'] as SmoothPreset[]).map((lv) => (
            <button
              key={lv}
              className={`render-mode-btn ${smooth === lv ? 'active' : ''}`}
              onClick={() => handleSmoothChange(lv)}
              style={{ fontSize: 10, padding: '1px 6px' }}
            >
              {lv === 'off' ? 'Off' : lv === 'light' ? 'Light' : 'Med'}
            </button>
          ))}
          <span className="lumen3d-divider" />
          <button
            className={`render-mode-btn ${lightDragMode ? 'active' : ''}`}
            onClick={() => setLightDragMode((v) => !v)}
            title="Drag canvas to move Sun light angle (or hold Alt + drag anytime)"
            style={{ fontSize: 10, padding: '1px 7px', color: lightDragMode || isDraggingLight ? '#ffd54f' : undefined }}
          >
            ☀ Sun El {sunEl}° / Az {sunAz}°
          </button>
          <span className="lumen3d-divider" />
          {([
            ['anterior', 'AP'],
            ['lao30', 'LAO30'],
            ['rao30', 'RAO30'],
            ['left', 'L'],
            ['superior', 'Sup'],
            ['posterior', 'Post'],
          ] as [CameraOrientationPreset, string][]).map(([key, label]) => (
            <button
              key={key}
              className="render-mode-btn"
              onClick={() => rendererRef.current?.setOrientation(key)}
              style={{ fontSize: 10, padding: '1px 5px' }}
            >
              {label}
            </button>
          ))}
          <button
            className="render-mode-btn"
            onClick={() => rendererRef.current?.resetCamera()}
            title="Reset 3D camera"
            style={{ fontSize: 10, padding: '1px 6px' }}
          >
            ↺
          </button>
        </div>
        <div className="lumen3d-status">
          {errorText ? (
            <span style={{ color: '#ff6b6b' }}>{errorText}</span>
          ) : (
            <span>
              {statusText} · {totalTris.toLocaleString()} tris · Drag: Orbit · Alt+Drag: Sun · Shift+Drag: Pan
            </span>
          )}
        </div>
      </div>

      {/* Top-Right Multi-Layer HU & Material Panel */}
      <div className="lumen3d-hud lumen3d-hud--top-right">
        <div className="lumen3d-row" style={{ justifyContent: 'space-between' }}>
          <span className="lumen3d-title">Layers &amp; HU Surface</span>
          <div className="lumen3d-row">
            {hasMprSync && (
              <button
                className={`render-mode-btn ${thrHighlight ? 'active' : ''}`}
                onClick={() => setThrHighlight((v) => !v)}
                title="Highlight active layer HU threshold range on 2D MPR CT slices"
                style={{ fontSize: 10, padding: '1px 6px', color: thrHighlight ? '#ffb74d' : undefined }}
              >
                Thr Highlight
              </button>
            )}
            <button
              className="render-mode-btn"
              onClick={() => setControlsOpen((v) => !v)}
              style={{ fontSize: 10, padding: '1px 6px' }}
            >
              {controlsOpen ? '▾' : '▸'}
            </button>
          </div>
        </div>

        {controlsOpen && (
          <>
            <div className="lumen3d-layer-pills">
              {layers.map((l) => (
                <div
                  key={l.id}
                  className={`lumen3d-layer-pill ${selectedLayerId === l.id ? 'selected' : ''}`}
                  onClick={() => setSelectedLayerId(l.id)}
                >
                  <input
                    type="checkbox"
                    checked={l.enabled}
                    onChange={(e) => {
                      e.stopPropagation();
                      updateLayer(l.id, { enabled: e.target.checked }, true);
                    }}
                    title={`Toggle ${l.label} layer`}
                  />
                  <span
                    className="lumen3d-swatch"
                    style={{ background: rgbToHex(l.color) }}
                  />
                  <span className="lumen3d-layer-name">{l.label}</span>
                  {layerStats[l.id]?.tris ? (
                    <span className="lumen3d-layer-tris">
                      {Math.round(layerStats[l.id].tris / 1000)}k
                    </span>
                  ) : null}
                </div>
              ))}
            </div>

            <div className="lumen3d-sliders">
              <div className="lumen3d-slider-row">
                <span>Lower</span>
                <input
                  type="range"
                  min={-600}
                  max={1800}
                  step={5}
                  value={selectedLayer.lowerHU}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    updateLayer(
                      selectedLayer.id,
                      { lowerHU: v, upperHU: Math.max(selectedLayer.upperHU, v + 10) },
                      true,
                    );
                  }}
                />
                <span className="lumen3d-val">{selectedLayer.lowerHU} HU</span>
              </div>
              <div className="lumen3d-slider-row">
                <span>Upper</span>
                <input
                  type="range"
                  min={-400}
                  max={3071}
                  step={5}
                  value={selectedLayer.upperHU}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    updateLayer(
                      selectedLayer.id,
                      { upperHU: v, lowerHU: Math.min(selectedLayer.lowerHU, v - 10) },
                      true,
                    );
                  }}
                />
                <span className="lumen3d-val">{selectedLayer.upperHU} HU</span>
              </div>
              <div className="lumen3d-slider-row">
                <span>Wetness</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={selectedLayer.wetness}
                  onChange={(e) => updateLayer(selectedLayer.id, { wetness: Number(e.target.value) })}
                />
                <span className="lumen3d-val">{selectedLayer.wetness.toFixed(2)}</span>
              </div>
              <div className="lumen3d-slider-row">
                <span>Opacity</span>
                <input
                  type="range"
                  min={0.15}
                  max={1}
                  step={0.05}
                  value={selectedLayer.opacity}
                  onChange={(e) => updateLayer(selectedLayer.id, { opacity: Number(e.target.value) })}
                />
                <span className="lumen3d-val">{Math.round(selectedLayer.opacity * 100)}%</span>
              </div>
              <div className="lumen3d-slider-row">
                <span>Cavity AO</span>
                <input
                  type="range"
                  min={0}
                  max={3}
                  step={0.1}
                  value={aoStrength}
                  onChange={(e) => setAoStrength(Number(e.target.value))}
                />
                <span className="lumen3d-val">{aoStrength.toFixed(1)}</span>
              </div>
              <div className="lumen3d-slider-row">
                <span>Shadow</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={shadowStrength}
                  onChange={(e) => setShadowStrength(Number(e.target.value))}
                />
                <span className="lumen3d-val">{shadowStrength.toFixed(2)}</span>
              </div>
              <div className="lumen3d-row" style={{ marginTop: 4, justifyContent: 'space-between' }}>
                <label className="lumen3d-row" style={{ gap: 4, fontSize: 10, color: 'var(--text-muted)' }}>
                  Color
                  <input
                    type="color"
                    value={rgbToHex(selectedLayer.color)}
                    onChange={(e) => updateLayer(selectedLayer.id, { color: hexToRgb(e.target.value) })}
                    style={{ width: 22, height: 16, border: 'none', background: 'none', padding: 0 }}
                  />
                </label>
                <button
                  className="render-mode-btn"
                  onClick={handleExportActiveStl}
                  style={{ fontSize: 10, padding: '2px 8px' }}
                  title="Export active layer smooth sub-voxel surface mesh as binary STL"
                >
                  Export Layer STL
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Bottom-Left Per-Layer Section Plane HUD (KaloLumen signature cutaway) */}
      <div className="lumen3d-hud lumen3d-hud--bottom-left">
        <div className="lumen3d-row" style={{ justifyContent: 'space-between' }}>
          <span className="lumen3d-title">
            Section Plane [{activeSlot.target.toUpperCase()}] Slot {activeSlotIdx + 1}/4
          </span>
          <div className="lumen3d-row">
            <button
              className="render-mode-btn"
              onClick={applyDualLumenCutaway}
              title="KaloLumen dual-layer cardiac cutaway: slice myocardium (Soft) deeper than Contrast lumen to expose LV cavity"
              style={{ fontSize: 10, padding: '1px 7px', fontWeight: 600 }}
            >
              Dual Lumen Cut
            </button>
            <button
              className="render-mode-btn"
              onClick={() => setSectionPlanes(createDefaultSectionPlanes())}
              title="Disable and reset all section planes"
              style={{ fontSize: 10, padding: '1px 6px' }}
            >
              Reset
            </button>
            <button
              className="render-mode-btn"
              onClick={() => setSectionOpen((v) => !v)}
              style={{ fontSize: 10, padding: '1px 6px' }}
            >
              {sectionOpen ? '▾' : '▸'}
            </button>
          </div>
        </div>

        {sectionOpen && (
          <>
            <div className="lumen3d-row" style={{ marginTop: 4 }}>
              {sectionPlanes.map((slot, idx) => (
                <button
                  key={slot.id}
                  className={`render-mode-btn ${activeSlotIdx === idx ? 'active' : ''}`}
                  onClick={() => setActiveSlotIdx(idx)}
                  style={{
                    fontSize: 10,
                    padding: '1px 7px',
                    borderBottom: slot.enabled ? '2px solid #4fc3f7' : undefined,
                  }}
                >
                  #{idx + 1} {slot.target === 'all' ? 'All' : slot.target}
                </button>
              ))}
              <span className="lumen3d-divider" />
              <button
                className={`render-mode-btn ${activeSlot.enabled ? 'active' : ''}`}
                onClick={() => updateSectionSlot(activeSlotIdx, { enabled: !activeSlot.enabled })}
                style={{ fontSize: 10, padding: '1px 7px', fontWeight: 600 }}
              >
                {activeSlot.enabled ? 'ON' : 'OFF'}
              </button>
              <button
                className={`render-mode-btn ${activeSlot.flip ? 'active' : ''}`}
                onClick={() => updateSectionSlot(activeSlotIdx, { flip: !activeSlot.flip })}
                style={{ fontSize: 10, padding: '1px 6px' }}
                title="Flip cut side"
              >
                Flip
              </button>
            </div>

            <div className="lumen3d-row" style={{ marginTop: 4 }}>
              <span className="lumen3d-muted">Target:</span>
              {(['all', 'soft', 'contrast', 'bone', 'skin'] as const).map((t) => (
                <button
                  key={t}
                  className={`render-mode-btn ${activeSlot.target === t ? 'active' : ''}`}
                  onClick={() => updateSectionSlot(activeSlotIdx, { target: t })}
                  style={{ fontSize: 10, padding: '1px 6px' }}
                >
                  {t === 'all' ? 'All' : t[0].toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>

            {hasMprSync && (
              <div className="lumen3d-row" style={{ marginTop: 4 }}>
                <span className="lumen3d-muted">Apply MPR:</span>
                {(['axial', 'coronal', 'sagittal'] as const).map((vpId) => (
                  <button
                    key={vpId}
                    className={`render-mode-btn ${activeSlot.linkedMpr === vpId && activeSlot.enabled ? 'active' : ''}`}
                    onClick={() =>
                      applyMprSliceToSlot(vpId, activeSlot.linkedMpr !== vpId || !activeSlot.enabled)
                    }
                    title={`Sync this section plane to live ${vpId} MPR slice (moves as you scroll)`}
                    style={{ fontSize: 10, padding: '1px 6px' }}
                  >
                    {vpId[0].toUpperCase() + vpId.slice(1)} {activeSlot.linkedMpr === vpId && activeSlot.enabled ? '●' : ''}
                  </button>
                ))}
              </div>
            )}

            <div className="lumen3d-sliders" style={{ marginTop: 4 }}>
              <div className="lumen3d-slider-row">
                <span>Position</span>
                <input
                  type="range"
                  min={-Math.round(radius)}
                  max={Math.round(radius)}
                  step={1}
                  value={Math.round(activeSlot.offsetMm)}
                  onChange={(e) =>
                    updateSectionSlot(activeSlotIdx, {
                      enabled: true,
                      offsetMm: Number(e.target.value),
                      linkedMpr: 'none',
                    })
                  }
                />
                <span className="lumen3d-val">{Math.round(activeSlot.offsetMm)} mm</span>
              </div>
              <div className="lumen3d-slider-row">
                <span>Yaw</span>
                <input
                  type="range"
                  min={-180}
                  max={180}
                  step={1}
                  value={activeSlot.azimuthDeg}
                  onChange={(e) =>
                    updateSectionSlot(activeSlotIdx, { enabled: true, azimuthDeg: Number(e.target.value) })
                  }
                />
                <span className="lumen3d-val">{activeSlot.azimuthDeg}°</span>
              </div>
              <div className="lumen3d-slider-row">
                <span>Tilt</span>
                <input
                  type="range"
                  min={-90}
                  max={90}
                  step={1}
                  value={activeSlot.elevationDeg}
                  onChange={(e) =>
                    updateSectionSlot(activeSlotIdx, { enabled: true, elevationDeg: Number(e.target.value) })
                  }
                />
                <span className="lumen3d-val">{activeSlot.elevationDeg}°</span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
