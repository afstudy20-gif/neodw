import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import * as cornerstone from '@cornerstonejs/core';
import * as cornerstoneTools from '@cornerstonejs/tools';
import { applyLinearInterpolation } from '../../../shared/core/cornerstone';
import {
  addScaled,
  buildViewRay,
  collectPolygonRaySamples,
  collectComplementRaySamples,
  firstHitT,
  frontEraseEndT,
  marchRangeAlongRay,
  shouldEraseVoxel,
  eraseValueForScalarType,
  SCALPEL_TISSUE_MIN_HU,
} from './scalpelRayMarch';
import { createEditRecorder, EditHistory } from '../core/editHistory';
import {
  buildAttenuationOpacity,
  buildRadiographColor,
  exposureToDensity,
} from './drr';
import { buildThresholdMask } from './isoMask';
import {
  SMOOTHING_LEVELS,
  buildSmoothedVolume,
  estimateSmoothedVolumeBytes,
  releaseSmoothedVolumes,
  type SmoothingLevel,
} from '../core/smoothedVolume';
import {
  EDGE_ENHANCING_GRADIENT_OPACITY,
  captureVolumeAppearance,
  clampSunAngles,
  restoreVolumeAppearance,
} from '../core/volumeAppearance';
import { findLargestComponentSeed } from '../core/autoSeed';
import {
  clipBoxToIndexBounds,
  coarseContentBounds,
  parallelScaleForOrientedBounds,
  type IndexBounds,
} from '../core/contentBounds';
import { marchingCubesBinary } from '../la/marchingCubes';
import { meshToBinarySTL, downloadBlob } from '../la/stlExport';
import {
  computeValue,
  formatMeasurement,
  deserializeRecord,
  serializeRecord,
  storageKey,
  type Measurement,
  type Vec3,
} from './measure3d';

type ScalpelMode = 'off' | 'draw' | 'rect' | 'protect';
type ScalpelDepth = 'front' | 'full';
type RenderMode =
  | 'volume'
  | 'mip'
  | 'soft-tissue'
  | 'bone'
  | 'cardiac'
  | 'cardiac3'
  | 'coronary'
  | 'coronary3';

type ScalpelBackupArray =
  | Float64Array
  | Float32Array
  | Int32Array
  | Int16Array
  | Int8Array
  | Uint32Array
  | Uint16Array
  | Uint8Array
  | Uint8ClampedArray;

const PRESETS: { key: RenderMode; label: string; preset: string; description: string }[] = [
  { key: 'volume', label: 'Volume', preset: 'CT-Chest-Contrast-Enhanced', description: 'Standard contrast-enhanced volume rendering' },
  { key: 'cardiac3', label: 'Cardiac VRT', preset: 'CT-Cardiac3', description: 'Cinematic heart VRT — multi-color myocardium + calcium' },
  { key: 'coronary3', label: 'Coronary VRT', preset: 'CT-Coronary-Arteries-3', description: 'Coronary arteries with vessel/myocardium contrast' },
  { key: 'cardiac', label: 'Cardiac', preset: 'CT-Cardiac', description: 'Cardiac optimized — bone removed' },
  { key: 'coronary', label: 'Coronary', preset: 'CT-Coronary-Arteries-2', description: 'Coronary arteries (alt preset)' },
  { key: 'mip', label: 'MIP', preset: 'CT-MIP', description: 'Maximum Intensity Projection' },
  { key: 'soft-tissue', label: 'Soft Tissue', preset: 'CT-Soft-Tissue', description: 'Soft tissue only — bone removed' },
  { key: 'bone', label: 'Bone', preset: 'CT-Bone', description: 'Bone structures only' },
];

interface ShadingConfig {
  ambient: number;
  diffuse: number;
  specular: number;
  specularPower: number;
  lao: boolean;
  laoKernelSize: number;
  laoKernelRadius: number;
  vsb: number;
  giReach: number;
  anisotropy: number;
  label: string;
  desc: string;
}

// Volumetric + surface shading presets (VTK.js 34+ LAO & Volumetric Scattering)
const SHADING_PRESETS: Record<
  'cinematic' | 'globalIllum' | 'dramatic' | 'standard' | 'soft',
  ShadingConfig
> = {
  cinematic: {
    ambient: 0.24,
    diffuse: 0.76,
    specular: 0.68,
    specularPower: 64,
    lao: true,
    laoKernelSize: 16,
    laoKernelRadius: 6,
    vsb: 0,
    giReach: 0,
    anisotropy: 0,
    label: 'Cinematic',
    desc: 'Wet specular + Local Ambient Occlusion cavity depth',
  },
  globalIllum: {
    ambient: 0.14,
    diffuse: 0.84,
    specular: 0.58,
    specularPower: 56,
    lao: false,
    laoKernelSize: 15,
    laoKernelRadius: 7,
    vsb: 0.42,
    giReach: 0.55,
    anisotropy: 0.25,
    label: 'Global Illum',
    desc: 'Volumetric shadow ray scattering + directional highlights',
  },
  dramatic: {
    ambient: 0.18,
    diffuse: 0.72,
    specular: 0.82,
    specularPower: 96,
    lao: true,
    laoKernelSize: 20,
    laoKernelRadius: 8,
    vsb: 0,
    giReach: 0,
    anisotropy: 0,
    label: 'Dramatic',
    desc: 'Deep cavity AO + crisp wet-tissue highlights',
  },
  standard: {
    ambient: 0.15,
    diffuse: 0.85,
    specular: 0.25,
    specularPower: 16,
    lao: false,
    laoKernelSize: 15,
    laoKernelRadius: 7,
    vsb: 0,
    giReach: 0,
    anisotropy: 0,
    label: 'Standard',
    desc: 'Fast classic Phong shading',
  },
  soft: {
    ambient: 0.32,
    diffuse: 0.78,
    specular: 0.12,
    specularPower: 8,
    lao: true,
    laoKernelSize: 12,
    laoKernelRadius: 5,
    vsb: 0,
    giReach: 0,
    anisotropy: 0,
    label: 'Soft',
    desc: 'Matte organic shading with gentle cavity occlusion',
  },
};

type ShadingPreset = keyof typeof SHADING_PRESETS;

const PANEL_EXPANDED_KEY = 'neodw.ct.vol3dToolsExpanded';

/**
 * Above this the voxel counts as content rather than air, lung or table foam.
 *
 * −150 HU, not −300: the scalpel and region grow leave everything at or below
 * SCALPEL_TISSUE_MIN_HU (−200 HU) untouched, so a −300 floor would count the
 * leftover noise scattered across an already-isolated volume as content and the
 * "fit" would still frame the whole scan. Fat starts around −100, so nothing
 * real is lost.
 */
const BODY_THRESHOLD_HU = -150;

const SMOOTHING_OPTIONS: { key: SmoothingLevel; label: string; description: string }[] = [
  { key: 'off', label: 'Off', description: 'Raw voxels — sharpest, but CT noise shows as speckle' },
  { key: 'light', label: 'Light', description: '0.6 mm Gaussian — takes the grain off, keeps fine vessels' },
  { key: 'medium', label: 'Medium', description: '1.0 mm Gaussian — workstation-like clean surfaces' },
  { key: 'strong', label: 'Strong', description: '1.6 mm Gaussian — smoothest, softens small vessels' },
];

interface Props {
  renderingEngineId: string;
  volumeId: string;
}

// Tissue density layers — each can be toggled on/off
// Original CT-Chest-Contrast-Enhanced opacity reference:
//   HU -3024→0, 67→0, 251→0.45, 439→0.625, 3071→0.616
interface TissueLayer {
  key: string;
  label: string;
  // Each layer defines opacity control points: [HU, opacity] pairs
  // When hidden, all opacities become 0
  points: [number, number][];
  color: string;
}

const TISSUE_LAYERS: TissueLayer[] = [
  {
    key: 'air',
    label: 'Lung',
    points: [[-1024, 0.0], [-900, 0.02], [-600, 0.04], [-500, 0.0]],
    color: '#4a90d9',
  },
  {
    key: 'fat',
    label: 'Fat',
    points: [[-500, 0.0], [-200, 0.02], [-100, 0.04]],
    color: '#d4a574',
  },
  {
    key: 'soft',
    label: 'Soft Tissue',
    points: [[-100, 0.0], [0, 0.05], [60, 0.0]],
    color: '#e8967a',
  },
  {
    key: 'blood',
    label: 'Contrast',
    // Contrast-enhanced blood: peaks at ~200-350 HU, drops off before bone starts
    points: [[60, 0.0], [150, 0.30], [250, 0.55], [350, 0.65], [450, 0.50], [500, 0.0]],
    color: '#ff4444',
  },
  {
    key: 'bone',
    label: 'Bone',
    // Bone starts at ~500 HU — no overlap with contrast layer
    points: [[500, 0.0], [600, 0.55], [800, 0.65], [1200, 0.65], [3071, 0.62]],
    color: '#e8e8d0',
  },
];

export function RenderModeSelector({ renderingEngineId, volumeId }: Props) {
  const [mode, setMode] = useState<RenderMode>('cardiac3');
  const [shadingPreset, setShadingPreset] = useState<ShadingPreset>('cinematic');
  const [showAdvanced, setShowAdvanced] = useState(false);
  // The tool deck is an overlay on the 3D viewport; fully expanded it covers
  // roughly 40% of it. Start collapsed so the volume gets the screen, and
  // remember whichever way the user leaves it.
  const [panelExpanded, setPanelExpanded] = useState<boolean>(() => {
    try {
      return localStorage.getItem(PANEL_EXPANDED_KEY) === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(PANEL_EXPANDED_KEY, panelExpanded ? '1' : '0');
    } catch {
      /* private mode — the preference just won't persist */
    }
  }, [panelExpanded]);

  useEffect(() => {
    (window as any).cornerstone = cornerstone;
    (window as any).cornerstoneTools = cornerstoneTools;
  }, []);

  // Tissue visibility toggles
  const [tissueVisibility, setTissueVisibility] = useState<Record<string, boolean>>({
    air: false,
    fat: false,
    soft: true,
    blood: true,
    bone: true,
  });
  const presetCounterRef = useRef(0); // Force unique preset names to bypass cache

  // Advanced shading sliders
  // Defaults match the 'cinematic' shading preset (wet specular + VTK LAO).
  const [ambient, setAmbient] = useState(SHADING_PRESETS.cinematic.ambient);
  const [diffuse, setDiffuse] = useState(SHADING_PRESETS.cinematic.diffuse);
  const [specular, setSpecular] = useState(SHADING_PRESETS.cinematic.specular);
  const [specularPower, setSpecularPower] = useState(SHADING_PRESETS.cinematic.specularPower);
  const [laoEnabled, setLaoEnabled] = useState(SHADING_PRESETS.cinematic.lao);
  const [laoKernelSize, setLaoKernelSize] = useState(SHADING_PRESETS.cinematic.laoKernelSize);
  const [laoKernelRadius, setLaoKernelRadius] = useState(SHADING_PRESETS.cinematic.laoKernelRadius);
  const [vsb, setVsb] = useState(SHADING_PRESETS.cinematic.vsb);
  const [giReach, setGiReach] = useState(SHADING_PRESETS.cinematic.giReach);
  const [anisotropy, setAnisotropy] = useState(SHADING_PRESETS.cinematic.anisotropy);
  const [sampleQuality, setSampleQuality] = useState(1.0);

  // Directional camera-space key light ("Sun El / Az", KaloLumen-style)
  const [sunEl, setSunEl] = useState(26);
  const [sunAz, setSunAz] = useState(34);
  const [lightDragMode, setLightDragMode] = useState(false);
  const [isDraggingLight, setIsDraggingLight] = useState(false);
  const sunAnglesRef = useRef({ elevation: 26, azimuth: 34 });

  const shadingStateRef = useRef<Omit<ShadingConfig, 'label' | 'desc'>>({
    ambient: SHADING_PRESETS.cinematic.ambient,
    diffuse: SHADING_PRESETS.cinematic.diffuse,
    specular: SHADING_PRESETS.cinematic.specular,
    specularPower: SHADING_PRESETS.cinematic.specularPower,
    lao: SHADING_PRESETS.cinematic.lao,
    laoKernelSize: SHADING_PRESETS.cinematic.laoKernelSize,
    laoKernelRadius: SHADING_PRESETS.cinematic.laoKernelRadius,
    vsb: SHADING_PRESETS.cinematic.vsb,
    giReach: SHADING_PRESETS.cinematic.giReach,
    anisotropy: SHADING_PRESETS.cinematic.anisotropy,
  });

  const getViewport3d = () => {
    const engine = cornerstone.getRenderingEngine(renderingEngineId);
    return engine?.getViewport('volume3d') as cornerstone.Types.IVolumeViewport | undefined;
  };

  // ── VR noise smoothing ──
  // The 3D viewport may be showing a Gaussian-smoothed copy of the study while
  // the MPR viewports keep the original voxels. Every voxel-level 3D tool
  // (scalpel, region grow, HU crop, mesh export, DRR) has to read and write the
  // volume that is actually on screen, so they all resolve it through
  // `activeVolumeIdRef` instead of capturing the `volumeId` prop.
  const [smoothing, setSmoothing] = useState<SmoothingLevel>('off');
  const [smoothingStatus, setSmoothingStatus] = useState<string | null>(null);
  const activeVolumeIdRef = useRef(volumeId);
  const smoothingBuildRef = useRef<{ aborted: boolean } | null>(null);

  useEffect(() => {
    activeVolumeIdRef.current = volumeId;
    setSmoothing('off');
    setSmoothingStatus(null);
  }, [volumeId]);

  const getActiveVolume = useCallback(
    () => cornerstone.cache.getVolume(activeVolumeIdRef.current) as any,
    []
  );

  // Cornerstone's applyPreset() sets FAST_LINEAR interpolation on every
  // viewport.setProperties({ preset }) call, silently overriding the true
  // LINEAR + fine-sampling actor config applyLinearInterpolation() sets up.
  // Every code path that re-applies a preset/appearance to the 3D viewport
  // must re-call this afterward so quality doesn't regress.
  const reassert3dQuality = useCallback(() => {
    const viewport = getViewport3d();
    if (viewport) applyLinearInterpolation(viewport);
  }, []);

  // Apply directional camera-space light angle on VTK renderer's primary light
  // without adding extra lights (avoids WebGL shader recompilation during drag).
  const applySunLight = useCallback((elevation: number, azimuth: number, renderNow = true) => {
    const clamped = clampSunAngles(elevation, azimuth);
    sunAnglesRef.current = clamped;
    const viewport = getViewport3d();
    if (!viewport) return;
    try {
      const renderer = (viewport as any).getRenderer?.();
      if (!renderer) return;
      let lights = renderer.getLights?.() ?? [];
      if (lights.length === 0 && renderer.createLight) {
        renderer.createLight();
        lights = renderer.getLights?.() ?? [];
      }
      const keyLight = lights[0];
      if (!keyLight) return;
      keyLight.setLightTypeToCameraLight?.();
      keyLight.setDirectionAngle?.(clamped.elevation, clamped.azimuth);
      keyLight.setIntensity?.(1.0);
      keyLight.setColor?.(1.0, 0.99, 0.97);
      if (renderNow) viewport.render();
    } catch (e) {
      console.warn('[RenderMode] Could not apply directional light:', e);
    }
  }, []);

  // Apply VTK.js surface + volumetric shading (LAO & Volumetric Scattering) directly on the volume actor
  const applyShadingConfig = useCallback((cfg: Omit<ShadingConfig, 'label' | 'desc'>, renderNow = true) => {
    shadingStateRef.current = { ...cfg };
    const viewport = getViewport3d();
    if (!viewport) return;
    try {
      const actor = viewport.getDefaultActor()?.actor as any;
      if (!actor) return;
      const property = actor.getProperty?.();
      const mapper = actor.getMapper?.();
      if (!property) return;

      property.setShade?.(true);
      property.setAmbient?.(cfg.ambient);
      property.setDiffuse?.(cfg.diffuse);
      property.setSpecular?.(cfg.specular);
      property.setSpecularPower?.(cfg.specularPower);

      // VTK.js 34+: LAO only activates when volumeScatterBlendCoef === 0 and ambient > 0.
      const effectiveVsb = Math.max(0, Math.min(1, cfg.vsb));
      property.setVolumetricScatteringBlending?.(effectiveVsb);
      if (effectiveVsb > 0) {
        property.setGlobalIlluminationReach?.(Math.max(0, Math.min(1, cfg.giReach)));
        property.setAnisotropy?.(Math.max(-0.95, Math.min(0.95, cfg.anisotropy)));
        property.setLocalAmbientOcclusion?.(false);
        mapper?.setVolumeShadowSamplingDistFactor?.(3.0);
      } else {
        property.setGlobalIlluminationReach?.(0);
        property.setAnisotropy?.(0);
        const enableLao = cfg.lao && cfg.ambient > 0;
        property.setLocalAmbientOcclusion?.(enableLao);
        if (enableLao) {
          property.setLAOKernelSize?.(Math.max(1, Math.min(32, Math.round(cfg.laoKernelSize))));
          property.setLAOKernelRadius?.(Math.max(1, Math.round(cfg.laoKernelRadius)));
        }
      }

      // Edge-sharpening gradient opacity suppresses flat CT noise while keeping lumen/wall boundaries crisp.
      property.setUseGradientOpacity?.(0, true);
      property.setGradientOpacityMinimumValue?.(0, 8);
      property.setGradientOpacityMinimumOpacity?.(0, 0.08);
      property.setGradientOpacityMaximumValue?.(0, 65);
      property.setGradientOpacityMaximumOpacity?.(0, 1.0);
      property.modified?.();

      applySunLight(sunAnglesRef.current.elevation, sunAnglesRef.current.azimuth, false);
      if (renderNow) viewport.render();
    } catch (e) {
      console.warn('[RenderMode] Could not apply shading:', e);
    }
  }, [applySunLight]);

  const applyShading = useCallback((amb: number, diff: number, spec: number, specPow: number) => {
    applyShadingConfig({
      ...shadingStateRef.current,
      ambient: amb,
      diffuse: diff,
      specular: spec,
      specularPower: specPow,
    });
  }, [applyShadingConfig]);

  // Apply initial Cinematic + LAO + directional sun light once the 3D viewport is mounted.
  useEffect(() => {
    const t = window.setTimeout(() => {
      reassert3dQuality();
      applyShadingConfig(shadingStateRef.current, true);
    }, 120);
    return () => window.clearTimeout(t);
  }, [volumeId, renderingEngineId, reassert3dQuality, applyShadingConfig]);

  // Interactive directional light drag: Alt + drag (always available) or primary drag when lightDragMode is ON.
  useEffect(() => {
    const viewport = getViewport3d();
    const el = viewport?.element;
    if (!el) return;

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let baseEl = 26;
    let baseAz = 34;
    let rafId: number | null = null;

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const wantsLight = lightDragMode || e.altKey;
      if (!wantsLight) return;
      if (!el.contains(e.target as Node)) return;
      // Ignore clicks on overlay buttons/sliders
      if ((e.target as HTMLElement)?.closest?.('.vol3d-overlay-controls, .cardiac-3d-controls')) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      baseEl = sunAnglesRef.current.elevation;
      baseAz = sunAnglesRef.current.azimuth;
      setIsDraggingLight(true);
    };

    const onMove = (e: MouseEvent) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const next = clampSunAngles(baseEl - dy * 0.45, baseAz + dx * 0.55);
      sunAnglesRef.current = next;
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          const cur = sunAnglesRef.current;
          setSunEl(Math.round(cur.elevation));
          setSunAz(Math.round(cur.azimuth));
          applySunLight(cur.elevation, cur.azimuth, true);
        });
      }
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      setIsDraggingLight(false);
    };

    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', onUp, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [lightDragMode, applySunLight, renderingEngineId, volumeId]);

  const setRenderMode = (newMode: RenderMode) => {
    const viewport = getViewport3d();
    if (!viewport) return;

    const presetInfo = PRESETS.find(p => p.key === newMode);
    if (presetInfo) {
      viewport.setProperties({ preset: presetInfo.preset });
    }

    reassert3dQuality();
    if (newMode !== 'mip') {
      applyShadingConfig(shadingStateRef.current, false);
    }
    viewport.render();
    setMode(newMode);

    // Re-apply tissue visibility ONLY if HU crop is not active
    setTimeout(() => {
      if (newMode !== 'mip') {
        applyShadingConfig(shadingStateRef.current, true);
      }
      if (!huCropEnabled) {
        const hasHidden = Object.values(tissueVisibility).some(v => !v) ||
                          !tissueVisibility['air'] || !tissueVisibility['fat'];
        if (hasHidden && newMode !== 'mip') {
          applyTissueVisibility(tissueVisibility);
        }
      }
    }, 50);
  };

  const applyShadingPreset = (preset: ShadingPreset) => {
    const s = SHADING_PRESETS[preset];
    setShadingPreset(preset);
    setAmbient(s.ambient);
    setDiffuse(s.diffuse);
    setSpecular(s.specular);
    setSpecularPower(s.specularPower);
    setLaoEnabled(s.lao);
    setLaoKernelSize(s.laoKernelSize);
    setLaoKernelRadius(s.laoKernelRadius);
    setVsb(s.vsb);
    setGiReach(s.giReach);
    setAnisotropy(s.anisotropy);
    applyShadingConfig({
      ambient: s.ambient,
      diffuse: s.diffuse,
      specular: s.specular,
      specularPower: s.specularPower,
      lao: s.lao,
      laoKernelSize: s.laoKernelSize,
      laoKernelRadius: s.laoKernelRadius,
      vsb: s.vsb,
      giReach: s.giReach,
      anisotropy: s.anisotropy,
    });
  };

  const handleShadingSlider = (
    param: 'ambient' | 'diffuse' | 'specular' | 'specularPower' | 'vsb' | 'giReach' | 'laoKernelSize',
    value: number,
  ) => {
    const next = {
      ...shadingStateRef.current,
      [param]: value,
    };
    if (param === 'ambient') setAmbient(value);
    if (param === 'diffuse') setDiffuse(value);
    if (param === 'specular') setSpecular(value);
    if (param === 'specularPower') setSpecularPower(value);
    if (param === 'vsb') {
      setVsb(value);
      if (value > 0 && next.giReach === 0) {
        next.giReach = 0.5;
        setGiReach(0.5);
      }
    }
    if (param === 'giReach') setGiReach(value);
    if (param === 'laoKernelSize') setLaoKernelSize(value);

    applyShadingConfig(next);
  };

  // Swap the volume the 3D viewport renders. setVolumes() rebuilds the actor
  // from preset defaults and re-frames the camera, so the current look and view
  // are captured first and replayed afterwards — the swap must be invisible
  // apart from the voxels being sampled.
  const bind3dVolume = useCallback(
    async (targetVolumeId: string) => {
      const viewport = getViewport3d();
      if (!viewport) return;

      const appearance = captureVolumeAppearance(viewport.getDefaultActor()?.actor as any);
      const camera = viewport.getCamera();

      await (viewport as any).setVolumes([{ volumeId: targetVolumeId }]);
      activeVolumeIdRef.current = targetVolumeId;

      const actor = viewport.getDefaultActor()?.actor as any;
      if (appearance) {
        restoreVolumeAppearance(actor, appearance);
      } else {
        const presetInfo = PRESETS.find((p) => p.key === mode);
        if (presetInfo) viewport.setProperties({ preset: presetInfo.preset });
        applyShading(ambient, diffuse, specular, specularPower);
      }

      viewport.setCamera(camera);
      reassert3dQuality();
      viewport.render();
    },
    [mode, ambient, diffuse, specular, specularPower, reassert3dQuality, applyShading]
  );

  const applySmoothing = useCallback(
    async (level: SmoothingLevel) => {
      // Abandon a build still walking the slices — its result is stale now.
      if (smoothingBuildRef.current) smoothingBuildRef.current.aborted = true;
      const signal = { aborted: false };
      smoothingBuildRef.current = signal;
      setSmoothing(level);

      try {
        if (level === 'off') {
          setSmoothingStatus(null);
          await bind3dVolume(volumeId);
          releaseSmoothedVolumes(volumeId);
          return;
        }

        const megabytes = Math.round(estimateSmoothedVolumeBytes(volumeId) / (1024 * 1024));
        setSmoothingStatus(`Smoothing… (${megabytes} MB)`);

        const smoothedId = await buildSmoothedVolume({
          volumeId,
          level,
          signal,
          onProgress: ({ phase, done, total }) => {
            const label = phase === 'through-plane' ? 'Smoothing Z' : 'Smoothing XY';
            setSmoothingStatus(`${label} ${Math.round((done / total) * 100)}%`);
          },
        });

        if (signal.aborted) return;
        if (!smoothedId) {
          setSmoothingStatus(null);
          return;
        }

        await bind3dVolume(smoothedId);
        releaseSmoothedVolumes(volumeId, level);
        setSmoothingStatus(null);
      } catch (e) {
        console.error('[Smoothing] Failed:', e);
        setSmoothingStatus(e instanceof Error ? e.message : 'Smoothing failed');
        setSmoothing('off');
      }
    },
    [volumeId, bind3dVolume]
  );

  // Stop any in-flight build and hand back the ~0.5 GB a smoothed copy holds.
  useEffect(
    () => () => {
      if (smoothingBuildRef.current) smoothingBuildRef.current.aborted = true;
      releaseSmoothedVolumes(volumeId);
    },
    [volumeId]
  );

  const handleSampleQuality = (value: number) => {
    setSampleQuality(value);
    const viewport = getViewport3d();
    if (!viewport) return;
    // Lower multiplier = more samples = better quality but slower
    viewport.setProperties({ sampleDistanceMultiplier: value });
    viewport.render();
  };

  // Apply tissue visibility by directly modifying the vtkPiecewiseFunction
  // on the volume actor's property, then calling property.modified() to
  // trigger the StreamingOpenGLVolumeMapper to rebuild its GPU opacity texture.
  //
  // Key discovery: property.modified() is ESSENTIAL — it updates the property's
  // MTime so getNeedToRebuildBufferObjects() returns true, which then causes
  // buildBufferObjects() to regenerate the opacity texture from the ofun.
  const applyTissueVisibility = useCallback((visibility: Record<string, boolean>) => {
    const viewport = getViewport3d();
    if (!viewport) return;
    try {
      // Evaluate a layer's opacity at a given HU via linear interpolation
      const evalLayer = (points: [number, number][], hu: number): number => {
        if (hu <= points[0][0]) return points[0][1];
        if (hu >= points[points.length - 1][0]) return points[points.length - 1][1];
        for (let i = 0; i < points.length - 1; i++) {
          const [h0, o0] = points[i];
          const [h1, o1] = points[i + 1];
          if (hu >= h0 && hu <= h1) {
            const t = (hu - h0) / (h1 - h0);
            return o0 + t * (o1 - o0);
          }
        }
        return 0;
      };

      // Collect all breakpoint HU values from all layers
      const huSet = new Set<number>([-3024, 3071]);
      for (const layer of TISSUE_LAYERS) {
        for (const [hu] of layer.points) {
          huSet.add(hu);
          huSet.add(hu - 1); // Sharp boundary transitions
          huSet.add(hu + 1);
        }
      }
      const sortedHU = Array.from(huSet).sort((a, b) => a - b);

      // Build opacity points and apply via preset (creates new ofun internally)
      const allPoints: [number, number][] = [];
      for (const hu of sortedHU) {
        let totalOp = 0;
        for (const layer of TISSUE_LAYERS) {
          if (!(visibility[layer.key] ?? false)) continue;
          const firstHU = layer.points[0][0];
          const lastHU = layer.points[layer.points.length - 1][0];
          if (hu >= firstHU && hu <= lastHU) {
            totalOp += evalLayer(layer.points, hu);
          }
        }
        allPoints.push([hu, Math.max(0, Math.min(1, totalOp))]);
      }

      const count = allPoints.length * 2;
      const opStr = count + ' ' + allPoints.map(([h, o]) => `${h} ${o.toFixed(4)}`).join(' ');
      const curShading = shadingStateRef.current;
      viewport.setProperties({
        preset: {
          name: `tissue-${Date.now()}`,
          scalarOpacity: opStr,
          colorTransfer: '20 -3024 0 0 0 67.0106 0.54902 0.25098 0.14902 251.105 0.882353 0.603922 0.290196 439.291 1 0.937033 0.954531 3071 0.827451 0.658824 1',
          gradientOpacity: EDGE_ENHANCING_GRADIENT_OPACITY,
          specularPower: String(curShading.specularPower),
          specular: String(curShading.specular),
          shade: '1',
          ambient: String(curShading.ambient),
          diffuse: String(curShading.diffuse),
          interpolation: '1',
        } as any,
      });
      reassert3dQuality();
      applyShadingConfig(curShading, true);

      const visibleList = Object.keys(visibility).filter(k => visibility[k]);
      console.log('[TissueVis] Opacity updated, visible:', visibleList.join(', '));
    } catch (e) {
      console.warn('[TissueVis] Error:', e);
    }
  }, [reassert3dQuality, applyShadingConfig]);

  const toggleTissue = (key: string) => {
    const newVis = { ...tissueVisibility, [key]: !tissueVisibility[key] };
    setTissueVisibility(newVis);
    applyTissueVisibility(newVis);
  };

  // Quick scene presets
  const setScene = (scene: Record<string, boolean>) => {
    setTissueVisibility(scene);
    applyTissueVisibility(scene);
  };

  const SCENE_PRESETS = [
    { label: 'All', desc: 'Show everything', vis: { air: false, fat: true, soft: true, blood: true, bone: true } },
    // "bone: false" only drops the >500 HU cortical layer. Trabecular bone and
    // rib ends live in the same 250–450 HU band as contrast-filled blood, so a
    // transfer function cannot take the ribs out — Isolate ▸ Auto (connectivity)
    // or the crop box is what actually removes them.
    { label: 'Heart', desc: 'Contrast window only (60–500 HU) — ribs still show through; use Isolate ▸ Auto to remove them', vis: { air: false, fat: false, soft: false, blood: true, bone: false } },
    { label: 'No Bone', desc: 'HU visibility filter — hides cortical bone (>500 HU) only. This is a display setting, not a bone-removal edit; use Crop/Scalpel to actually remove bone.', vis: { air: false, fat: false, soft: true, blood: true, bone: false } },
    { label: 'Lung', desc: 'Show lung parenchyma + airways', vis: { air: true, fat: false, soft: false, blood: false, bone: false } },
  ];

  // ── Scalpel Tool: remove structures by painting on 3D viewport ──
  const [scalpelMode, setScalpelMode] = useState<ScalpelMode>('off');
  // HU Crop range for 3D isolation (KaloLumen-style live HU window)
  const [huCropEnabled, setHuCropEnabled] = useState(false);
  const [huCropMin, setHuCropMin] = useState(100);
  const [huCropMax, setHuCropMax] = useState(500);
  // Gamma shapes the opacity ramp inside the HU window: >1 fills structures in
  // (denser, cinematic look); <1 keeps only the densest surfaces (thin).
  const [huGamma, setHuGamma] = useState(1.5);
  // rAF handle so dragging the window sliders re-renders live without flooding
  // the mapper with a transfer-function rebuild on every input event.
  const huCropRafRef = useRef<number | null>(null);

  // DRR — X-ray fluoroscopy simulation (attenuation line integral, additive GPU
  // ray-cast). Rotating the 3D camera changes the projection direction, so this
  // is arbitrary-angle fluoroscopy.
  const [drrEnabled, setDrrEnabled] = useState(false);
  const [drrExposure, setDrrExposure] = useState(0.5);
  const drrRafRef = useRef<number | null>(null);

  // STL export of the thresholded / cropped region (marching cubes → binary STL).
  const [stlStatus, setStlStatus] = useState('');
  const [stlBusy, setStlBusy] = useState(false);

  // 3D surface measurement + annotation (points picked by ray-march first-hit).
  const [measureMode, setMeasureMode] = useState<'off' | 'distance' | 'angle'>('off');
  const [measurements, setMeasurements] = useState<Measurement[]>([]);
  const measurePendingRef = useRef<Vec3[]>([]);
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Clipping Box — 6 planes to crop the volume to a bounding box (hide chest
  // wall / spine / ribs and focus on the heart + coronaries, KaloLumen-style)
  const [clipEnabled, setClipEnabled] = useState(false);
  const [clipBox, setClipBox] = useState({ xMin: 0, xMax: 100, yMin: 0, yMax: 100, zMin: 0, zMax: 100 }); // percentages
  const clipRafRef = useRef<number | null>(null);

  // Region Growing — flood fill from seed point within HU range
  const [regionGrowMode, setRegionGrowMode] = useState<'off' | 'picking'>('off');
  // 200 HU, not 100: in a contrast study myocardium and liver enhance into the
  // 80–150 band, so a 100 HU floor lets the grow leak out of the blood pool and
  // swallow half the scan instead of isolating the heart.
  const [regionGrowHuMin, setRegionGrowHuMin] = useState(200);
  const [regionGrowHuMax, setRegionGrowHuMax] = useState(500);
  const [regionGrowStatus, setRegionGrowStatus] = useState('');
  const regionGrowSeedRef = useRef<[number, number, number] | null>(null);

  const scalpelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scalpelPointsRef = useRef<[number, number][]>([]);
  const scalpelStartRef = useRef<[number, number] | null>(null);
  const volumeBackupRef = useRef<{ data: ScalpelBackupArray | null; saved: boolean }>({ data: null, saved: false });
  const isDrawingRef = useRef(false);
  // One undo step per editing operation. The baseline snapshot in
  // volumeBackupRef backs "reset all"; the sparse diffs here back single steps.
  const editHistoryRef = useRef(new EditHistory());
  const [editDepth, setEditDepth] = useState(0);
  const [hasBaseline, setHasBaseline] = useState(false);
  // Depth scope of the erase: 'front' stops at the air gap behind the frontmost
  // structure on each ray (a rib over the lung is removed, the heart behind it
  // is spared); 'full' walks the whole ray — the old, more destructive default.
  const [scalpelDepth, setScalpelDepth] = useState<ScalpelDepth>('front');
  const [heartPrepStatus, setHeartPrepStatus] = useState<string | null>(null);

  // New series → the whole editing session is void: drop the undo stack, the
  // baseline snapshot and any in-flight tool state so nothing can leak from
  // one volume into the next.
  useEffect(() => {
    editHistoryRef.current.clear();
    setEditDepth(0);
    volumeBackupRef.current = { data: null, saved: false };
    setHasBaseline(false);
    setScalpelMode('off');
    setRegionGrowStatus('');
    setHeartPrepStatus(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volumeId]);

  const getOriginalVolume = useCallback(
    // The persistent edit target is ALWAYS the study's original volume: the
    // Gaussian-smoothed display copies are transient caches rebuilt from the
    // per-slice image data, so edits landing on them would silently vanish at
    // the next smoothing change. Smoothed copies only mirror the diff for the
    // live render (see the mirrorWrite pass in applyScalpel below).
    () => cornerstone.cache.getVolume(volumeId) as any,
    [volumeId],
  );

  const getSliceScalarData = useCallback((volume: any, kk: number) => {
    const imageId = volume?.imageIds?.[kk];
    if (!imageId) return null;
    try {
      const image = cornerstone.cache.getImage(imageId) as any;
      return image?.voxelManager?.getScalarData?.()
        ?? image?.getPixelData?.()
        ?? image?.pixelData
        ?? null;
    } catch (e) {
      console.error('[Scalpel] Error fetching slice image:', e);
      return null;
    }
  }, []);

  const getTransparentVoxelValue = useCallback((volume: any): number => {
    // The erase value must be expressed in the array's STORED units, not raw HU.
    // For an UNSIGNED scalar array (Uint16 CT, PixelRepresentation 0) writing a
    // raw −3024 wraps to a huge dense value — the structure gets brighter instead
    // of disappearing. eraseValueForScalarType returns 0 (air) for unsigned data
    // and −3024 for signed/float, where −3024 HU maps to zero VRT opacity.
    let ctorName: string | undefined;
    try {
      const firstImageId = volume?.imageIds?.[0];
      const img = firstImageId ? (cornerstone.cache.getImage(firstImageId) as any) : null;
      const arr = img?.voxelManager?.getScalarData?.() ?? volume?.voxelManager?.getCompleteScalarDataArray?.();
      ctorName = arr?.constructor?.name;
    } catch { /* ignore */ }
    return eraseValueForScalarType(ctorName);
  }, []);

  const markVolumeFramesModified = useCallback((volume: any, viewport: cornerstone.Types.IVolumeViewport, modifiedSlices?: Set<number>) => {
    const texture = volume?.vtkOpenGLTexture;
    if (texture?.setUpdatedFrame && modifiedSlices?.size) {
      for (const kk of modifiedSlices) {
        try { texture.setUpdatedFrame(kk); } catch { /* ignore */ }
      }
    } else if (volume?.invalidateVolume) {
      try { volume.invalidateVolume(false); } catch { /* ignore */ }
    } else if (volume?.invalidate) {
      try { volume.invalidate(); } catch { /* ignore */ }
    }

    try { volume?.modified?.(); } catch { /* ignore */ }
    try { volume?.imageData?.modified?.(); } catch { /* ignore */ }
    try { volume?.imageData?.getPointData?.()?.getScalars?.()?.modified?.(); } catch { /* ignore */ }

    try {
      const actor = viewport.getDefaultActor()?.actor;
      const mapper = actor?.getMapper?.() as { modified?: () => void } | undefined;
      mapper?.modified?.();
    } catch { /* ignore */ }

    // setUpdatedFrame only FLAGS frames dirty; the actual GPU upload happens in
    // vtkStreamingOpenGLTexture.update3DFromRaw() during the next render pass,
    // driven by the MTime bumps above. Calling update3DFromRaw() by hand here
    // is wrong: it clears the dirty-frame flags outside a render pass, so the
    // real render finds nothing left to upload. Just flag + render, and let the
    // mapper do the upload.
    //
    // Re-render every viewport, not just the 3D one — the MPR views read the
    // same per-image cache and must show the same edit.
    const engine = cornerstone.getRenderingEngine(renderingEngineId);
    viewport.render();
    try { engine?.render(); } catch { /* ignore */ }
  }, [renderingEngineId]);

  // Save volume data backup for undo.
  // Cornerstone3D streaming volumes store each slice in a separate image cache entry.
  // For blazing fast copy and low memory usage, we clone the live VTK scalar typed array if available.
  // The snapshot is taken from the ORIGINAL volume and backs "reset all edits";
  // single-step undo uses the sparse diffs in editHistoryRef instead.
  const saveVolumeBackup = useCallback(() => {
    if (volumeBackupRef.current.saved) {
      setHasBaseline(true);
      return;
    }
    const volume = getOriginalVolume();
    if (!volume?.voxelManager || !volume?.imageData) return;
    const dims = volume.imageData.getDimensions();
    const [nx, ny, nz] = dims;
    const total = nx * ny * nz;
    
    const vm = volume.voxelManager;
    let backup: ScalpelBackupArray;
    const completeArray = vm.getCompleteScalarDataArray?.();
    
    if (completeArray) {
      const BackupArray = completeArray.constructor as { new (data: ArrayLike<number>): ScalpelBackupArray };
      backup = new BackupArray(completeArray);
    } else {
      const vtkScalars = volume.imageData.getPointData?.()?.getScalars?.();
      const vtkScalarData = vtkScalars?.getData?.();
      if (vtkScalarData) {
        const BackupArray = vtkScalarData.constructor as { new (data: ArrayLike<number>): ScalpelBackupArray };
        backup = new BackupArray(vtkScalarData);
      } else {
        backup = new Int16Array(total);
        let idx = 0;
        for (let k = 0; k < nz; k++) {
          for (let j = 0; j < ny; j++) {
            for (let i = 0; i < nx; i++) {
              backup[idx++] = vm.getAtIJK(i, j, k) ?? -1024;
            }
          }
        }
      }
    }
    
    volumeBackupRef.current = { data: backup, saved: true };
    setHasBaseline(true);
    console.log('[Scalpel] Baseline snapshot saved, voxels:', total);
  }, [volumeId, getOriginalVolume]);

  // Resolve a flat voxel index into (i, j, k) and write `value` into every
  // live representation of `targetVolume` (voxelManager, complete scalar array,
  // VTK scalars, per-slice image cache). Returns the slice index so callers
  // can batch texture invalidation.
  const makeVoxelWriter = useCallback((targetVolume: any) => {
    const dims: [number, number, number] = targetVolume.imageData.getDimensions();
    const tvm = targetVolume.voxelManager;
    let complete: ScalpelBackupArray | null = null;
    try { complete = tvm.getCompleteScalarDataArray?.() ?? null; } catch { /* ignore */ }
    let vtkData: ScalpelBackupArray | null = null;
    try { vtkData = targetVolume.imageData.getPointData?.()?.getScalars?.()?.getData?.() ?? null; } catch { /* ignore */ }
    const sliceCache: { [kk: number]: ScalpelBackupArray | null | undefined } = {};
    const sliceStride = dims[0] * dims[1];

    return (ii: number, jj: number, kk: number, value: number): number => {
      const flat = kk * sliceStride + jj * dims[0] + ii;
      tvm.setAtIJK(ii, jj, kk, value);
      if (complete) complete[flat] = value;
      if (vtkData && vtkData !== complete) vtkData[flat] = value;
      if (sliceCache[kk] === undefined) sliceCache[kk] = getSliceScalarData(targetVolume, kk);
      const sliceData = sliceCache[kk];
      if (sliceData) sliceData[jj * dims[0] + ii] = value;
      return kk;
    };
  }, [getSliceScalarData]);

  // Flag a volume's GPU texture frames + MTimes as dirty WITHOUT rendering —
  // used to batch several volumes (original + smoothed mirror) into one render
  // pass. The actual upload happens in the next render, driven by these bumps.
  const flagVolumeTexture = useCallback((volume: any, modifiedSlices?: Set<number>) => {
    const texture = volume?.vtkOpenGLTexture;
    if (texture?.setUpdatedFrame && modifiedSlices?.size) {
      for (const kk of modifiedSlices) {
        try { texture.setUpdatedFrame(kk); } catch { /* ignore */ }
      }
    } else if (volume?.invalidateVolume) {
      try { volume.invalidateVolume(false); } catch { /* ignore */ }
    } else if (volume?.invalidate) {
      try { volume.invalidate(); } catch { /* ignore */ }
    }
    try { volume?.modified?.(); } catch { /* ignore */ }
    try { volume?.imageData?.modified?.(); } catch { /* ignore */ }
    try { volume?.imageData?.getPointData?.()?.getScalars?.()?.modified?.(); } catch { /* ignore */ }
  }, []);

  // Undo exactly one recorded operation: restore the previous stored value of
  // each touched voxel in the original volume, mirror the revert into the
  // bound display copy, and refresh the render.
  const undoLastEdit = useCallback(() => {
    const edit = editHistoryRef.current.pop();
    setEditDepth(editHistoryRef.current.depth);
    if (!edit) return;

    const volume = getOriginalVolume();
    if (!volume?.voxelManager || !volume?.imageData) return;
    const viewport = getViewport3d();
    if (!viewport) return;

    const dims: [number, number, number] = volume.imageData.getDimensions();
    const sliceStride = dims[0] * dims[1];
    const writeVoxel = makeVoxelWriter(volume);
    const modifiedSlices = new Set<number>();
    const mirrorVolume = cornerstone.cache.getVolume(activeVolumeIdRef.current) as any;
    const mirrorWrite = mirrorVolume && mirrorVolume !== volume ? makeVoxelWriter(mirrorVolume) : null;
    const mirrorSlices = new Set<number>();

    for (let n = 0; n < edit.indices.length; n += 1) {
      const flat = edit.indices[n];
      const kk = Math.floor(flat / sliceStride);
      const rem = flat - kk * sliceStride;
      const jj = Math.floor(rem / dims[0]);
      const ii = rem - jj * dims[0];
      const prev = edit.previous[n];
      writeVoxel(ii, jj, kk, prev);
      modifiedSlices.add(kk);
      if (mirrorWrite) {
        mirrorWrite(ii, jj, kk, prev);
        mirrorSlices.add(kk);
      }
    }

    // Keep the on-screen (possibly smoothed) copy in sync with the revert.
    if (mirrorVolume && mirrorSlices.size > 0) {
      flagVolumeTexture(mirrorVolume, mirrorSlices);
    }

    flagVolumeTexture(volume, modifiedSlices);
    markVolumeFramesModified(volume, viewport, modifiedSlices);
    console.log(`[Scalpel] Undo: restored ${edit.indices.length} voxels across ${modifiedSlices.size} slices`);
  }, [volumeId, getOriginalVolume, makeVoxelWriter, markVolumeFramesModified, flagVolumeTexture]);

  // Reset every edit in one action: restore the full baseline snapshot.
  const resetAllEdits = useCallback(() => {
    const backup = volumeBackupRef.current;
    if (!backup.saved || !backup.data) return;
    const volume = getOriginalVolume();
    if (!volume?.voxelManager || !volume?.imageData) return;
    const viewport = getViewport3d();
    if (!viewport) return;

    const dims: [number, number, number] = volume.imageData.getDimensions();
    const [nx, ny, nz] = dims;
    const sliceSize = nx * ny;

    if (typeof volume.voxelManager.setCompleteScalarDataArray === 'function') {
      volume.voxelManager.setCompleteScalarDataArray(backup.data);
    } else {
      for (let k = 0; k < nz; k++) {
        const offset = k * sliceSize;
        const sliceData = getSliceScalarData(volume, k);
        if (sliceData) {
          sliceData.set(backup.data.subarray(offset, offset + sliceSize));
        } else {
          for (let j = 0; j < ny; j++) {
            for (let i = 0; i < nx; i++) {
              volume.voxelManager.setAtIJK(i, j, k, backup.data[offset + j * nx + i]);
            }
          }
        }
      }
    }

    const vtkScalars = volume.imageData.getPointData?.()?.getScalars?.();
    const vtkScalarData = vtkScalars?.getData?.();
    if (vtkScalarData) {
      vtkScalarData.set(backup.data);
    }

    let scalarData = null;
    try {
      scalarData = volume.getScalarData ? volume.getScalarData() : volume.scalarData;
    } catch { /* ignore */ }
    if (scalarData && scalarData !== vtkScalarData) {
      scalarData.set(backup.data);
    }

    // The mirrored (smoothed) display copy is now entirely stale — it was
    // built from pre-edit voxels. Drop it so the next smoothing selection
    // rebuilds from the restored baseline instead of reusing a wrong cache.
    const mirrorVolume = cornerstone.cache.getVolume(activeVolumeIdRef.current) as any;
    if (mirrorVolume && mirrorVolume !== volume) {
      releaseSmoothedVolumes(volumeId);
      void applySmoothing(smoothing);
    }

    const allSlices = new Set<number>();
    for (let k = 0; k < nz; k++) allSlices.add(k);
    markVolumeFramesModified(volume, viewport, allSlices);

    editHistoryRef.current.clear();
    setEditDepth(0);
    volumeBackupRef.current = { data: null, saved: false };
    setHasBaseline(false);
    console.log('[Scalpel] All edits reset to baseline');
  }, [volumeId, getOriginalVolume, getSliceScalarData, markVolumeFramesModified, smoothing, applySmoothing]);

  // Apply scalpel: erase voxels under the drawn/selected region via ray-march.
  // Architecture: edits persist on the ORIGINAL volume — voxelManager.setAtIJK()
  // updates the right per-image cache entry, which is what MPR and any rebuilt
  // display copy read. When a smoothed copy is currently bound to the viewport
  // the same diff is mirrored into it so the change shows immediately. Every
  // operation records a sparse diff for single-step undo.
  const applyScalpel = useCallback((canvasPoints: [number, number][], options: { outside?: boolean } = {}) => {
    if (canvasPoints.length < 3) return;

    const viewport = getViewport3d();
    if (!viewport) return;
    const volume = getOriginalVolume();
    if (!volume?.voxelManager || !volume?.imageData) return;
    const activeVolume = cornerstone.cache.getVolume(activeVolumeIdRef.current) as any;
    const mirrorVolume = activeVolume && activeVolume !== volume ? activeVolume : null;

    saveVolumeBackup();

    const cam = viewport.getCamera();
    if (!cam.position || !cam.focalPoint) return;

    const imageData = volume.imageData;
    const dims = imageData.getDimensions();
    const spacing = imageData.getSpacing();
    const vm = volume.voxelManager;
    const bounds = imageData.getBounds(); // [xmin, xmax, ymin, ymax, zmin, zmax]

    const ERASE_VALUE = getTransparentVoxelValue(volume);
    const MIRROR_ERASE_VALUE = mirrorVolume ? getTransparentVoxelValue(mirrorVolume) : ERASE_VALUE;

    const vtkScalars = imageData.getPointData?.()?.getScalars?.();
    const vtkScalarData = vtkScalars?.getData?.();

    let scalarData: ScalpelBackupArray | null = null;
    try {
      scalarData = vm.getCompleteScalarDataArray?.() ?? null;
    } catch { /* ignore */ }
    if (!scalarData) {
      try {
        scalarData = volume.getScalarData ? volume.getScalarData() : volume.scalarData;
      } catch { /* ignore */ }
    }

    const sliceStride = dims[0] * dims[1];
    const writeVoxel = makeVoxelWriter(volume);
    const mirrorWrite = mirrorVolume ? makeVoxelWriter(mirrorVolume) : null;

    const recorder = createEditRecorder();

    // Ray budget: a "protect"-mode pass samples the whole canvas, a big
    // rectangle most of it — cap the grid so the pass stays interactive.
    const MAX_SCALPEL_RAYS = 60_000;
    const samples = options.outside
      ? collectComplementRaySamples(canvasPoints, viewport.element?.clientWidth ?? 0, viewport.element?.clientHeight ?? 0, MAX_SCALPEL_RAYS)
      : collectPolygonRaySamples(canvasPoints, 2, MAX_SCALPEL_RAYS);

    const rayStep = Math.min(spacing[0], spacing[1], spacing[2]) * 0.5;
    let erased = 0;
    const modifiedSlices = new Set<number>();
    const erasedSet = new Set<number>();
    let rays = 0;
    let rayHits = 0;
    let frontProtectedRays = 0;
    let mapFailures = 0;

    const writeErasedVoxel = (ii: number, jj: number, kk: number) => {
      const voxelKey = kk * sliceStride + jj * dims[0] + ii;
      if (erasedSet.has(voxelKey)) return;

      const hu = vm.getAtIJK(ii, jj, kk);
      if (!shouldEraseVoxel(hu, ERASE_VALUE)) return;

      recorder.record(voxelKey, hu);
      writeVoxel(ii, jj, kk, ERASE_VALUE);
      if (mirrorWrite) mirrorWrite(ii, jj, kk, MIRROR_ERASE_VALUE);

      erasedSet.add(voxelKey);
      modifiedSlices.add(kk);
      erased++;
    };

    for (const [cx, cy] of samples) {
      rays++;

      const worldTarget = viewport.canvasToWorld?.([cx, cy]);
      if (!worldTarget) {
        mapFailures++;
        continue;
      }

      const viewRay = buildViewRay(cam, worldTarget);
      if (!viewRay) continue;

      const march = marchRangeAlongRay(viewRay.origin, viewRay.dir, bounds, cam, worldTarget);
      if (!march) continue;
      rayHits++;

      // HU sample along the ray for depth scoping. Air (below the tissue
      // floor), already-erased voxels and out-of-volume samples all read as
      // null so 'front' depth treats them as gaps — lung air behind a rib
      // must terminate the segment instead of extending it.
      const sampleHuAt = (t: number): number | null => {
        const ijk = imageData.worldToIndex(addScaled(viewRay.origin, viewRay.dir, t));
        const ii = Math.round(ijk[0]);
        const jj = Math.round(ijk[1]);
        const kk = Math.round(ijk[2]);
        if (ii < 0 || ii >= dims[0] || jj < 0 || jj >= dims[1] || kk < 0 || kk >= dims[2]) return null;
        const hu = vm.getAtIJK(ii, jj, kk);
        if (hu === null || hu === undefined || hu === ERASE_VALUE || hu <= SCALPEL_TISSUE_MIN_HU) return null;
        return hu;
      };

      let dStart = march.tMin;
      let dEnd = march.tMax;
      if (scalpelDepth === 'front') {
        const tHit = firstHitT(march, rayStep, sampleHuAt, SCALPEL_TISSUE_MIN_HU + 1, 1e9);
        if (tHit === null) continue; // nothing visible on this ray
        dStart = tHit;
        dEnd = frontEraseEndT(tHit, march.tMax, rayStep, sampleHuAt);
        frontProtectedRays += 1;
      }

      for (let d = dStart; d <= dEnd; d += rayStep) {
        const worldPos = addScaled(viewRay.origin, viewRay.dir, d);
        const ijk = imageData.worldToIndex(worldPos);
        const ii = Math.round(ijk[0]);
        const jj = Math.round(ijk[1]);
        const kk = Math.round(ijk[2]);

        if (ii < 0 || ii >= dims[0] || jj < 0 || jj >= dims[1] || kk < 0 || kk >= dims[2]) continue;
        writeErasedVoxel(ii, jj, kk);
      }
    }

    // Read-back verification: confirm the erase value actually landed in the
    // LIVE per-image array the GPU texture uploads from (cache.getImage →
    // voxelManager.getScalarData). If `wrote` is false, the write target is
    // wrong; if true but the structure still shows, it's a texture-refresh issue.
    let readbackOk: boolean | null = null;
    let scalarTypeName: string | undefined;
    if (erasedSet.size > 0) {
      const anyKey = erasedSet.values().next().value as number;
      const kk = Math.floor(anyKey / sliceStride);
      const within = anyKey - kk * sliceStride;
      try {
        const img = cornerstone.cache.getImage(volume.imageIds[kk]) as any;
        const liveArr = img?.voxelManager?.getScalarData?.();
        scalarTypeName = liveArr?.constructor?.name;
        if (liveArr) readbackOk = liveArr[within] === ERASE_VALUE;
      } catch { /* ignore */ }
    }

    (window as any).__lastScalpelStats = {
      erased,
      modifiedSlices: modifiedSlices.size,
      rays,
      rayHits,
      mapFailures,
      depth: scalpelDepth,
      outside: !!options.outside,
      eraseValue: ERASE_VALUE,
      scalarTypeName,
      readbackOk,
      dims,
      bounds,
    };

    console.log(
      `[Scalpel] Ray-march complete: erased=${erased}, slices=${modifiedSlices.size}, ` +
      `rays=${rays}, hits=${rayHits}, mapFailures=${mapFailures}, depth=${scalpelDepth}, ` +
      `outside=${!!options.outside}, eraseValue=${ERASE_VALUE}, ` +
      `scalarType=${scalarTypeName}, readbackOk=${readbackOk}`
    );

    if (erased > 0) {
      if (!!scalarData && typeof vm.setCompleteScalarDataArray === 'function') {
        try {
          vm.setCompleteScalarDataArray(scalarData);
        } catch (e) {
          console.warn('[Scalpel] Could not commit complete scalar array:', e);
        }
      }
      if (vtkScalarData && scalarData && vtkScalarData.length === scalarData.length) {
        try {
          vtkScalarData.set(scalarData);
        } catch { /* ignore */ }
      }

      // Flag the mirrored (smoothed) copy first, then flag + render the
      // original — one render pass uploads both volumes' dirty frames. The
      // mirror needs the same voxels rewritten (it shares the volume layout).
      if (mirrorVolume && mirrorWrite) {
        const mirrorSlices = new Set<number>();
        for (const flat of erasedSet) {
          const kk = Math.floor(flat / sliceStride);
          const rem = flat - kk * sliceStride;
          const jj = Math.floor(rem / dims[0]);
          const ii = rem - jj * dims[0];
          mirrorWrite(ii, jj, kk, MIRROR_ERASE_VALUE);
          mirrorSlices.add(kk);
        }
        flagVolumeTexture(mirrorVolume, mirrorSlices);
      }
      markVolumeFramesModified(volume, viewport, modifiedSlices);

      // Record the operation for single-step undo. Very large operations
      // (e.g. a full "isolate" erase) stay unrecorded — reset-all still works.
      const recorded = editHistoryRef.current.push(recorder.finish());
      setEditDepth(editHistoryRef.current.depth);
      if (!recorded) {
        console.warn('[Scalpel] Operation too large for step undo — use "Reset all" to revert it');
      }

      console.log(`[Scalpel] ✓ Rendered: erased ${erased} voxels across ${modifiedSlices.size} slices` +
        (scalpelDepth === 'front' ? ` (depth-limited rays: ${frontProtectedRays})` : ''));
    } else {
      console.warn('[Scalpel] No voxels erased — check that canvasToWorld and ray march are hitting the volume bounds');
    }
  }, [volumeId, saveVolumeBackup, getOriginalVolume, getTransparentVoxelValue, makeVoxelWriter, markVolumeFramesModified, flagVolumeTexture, scalpelDepth]);

  // Setup/teardown scalpel canvas overlay on 3D viewport
  useEffect(() => {
    const viewport = getViewport3d();

    // Find every cornerstone-tools ToolGroup that has the volume3d viewport
    // attached. We deactivate trackball/pan/zoom on these during scalpel
    // draw mode so primary-mouse drag reaches the scalpel canvas instead of
    // rotating the camera. Restored on scalpel-off. Without this, the
    // Cardiac3DView modal's `cardiac3dToolGroup` (CCTA) and the main
    // CtApp's `vol3dToolGroup` keep TrackballRotate bound to primary mouse
    // and either intercept the drag or fight with the document-capture
    // listener below, leaving the eraser non-functional.
    function getVolume3dToolGroups(): unknown[] {
      const groups: unknown[] = [];
      const seen = new Set<unknown>();
      const addGroup = (tg: unknown | undefined) => {
        if (!tg || seen.has(tg)) return;
        seen.add(tg);
        groups.push(tg);
      };

      try {
        const mgr = cornerstoneTools.ToolGroupManager as unknown as {
          getAllToolGroups?: () => unknown[];
          getToolGroup?: (id: string) => unknown;
        };

        for (const id of ['vol3dToolGroup', 'cardiac3dToolGroup']) {
          addGroup(mgr.getToolGroup?.(id));
        }

        if (typeof mgr.getAllToolGroups === 'function') {
          for (const tg of mgr.getAllToolGroups()) {
            const info = (tg as { viewportsInfo?: Array<{ viewportId: string }> }).viewportsInfo;
            if (Array.isArray(info) && info.some((v) => v.viewportId === 'volume3d')) {
              addGroup(tg);
            }
          }
        }
      } catch { /* ignore */ }

      return groups;
    }

    function setVolume3dPrimaryToolsActive(active: boolean) {
      const names = [
        cornerstoneTools.TrackballRotateTool.toolName,
        cornerstoneTools.PanTool.toolName,
        cornerstoneTools.ZoomTool.toolName,
      ];
      for (const tg of getVolume3dToolGroups()) {
        const group = tg as {
          setToolPassive?: (n: string) => void;
          setToolActive?: (n: string, opts: unknown) => void;
        };
        for (const n of names) {
          try {
            if (active) {
              if (n === cornerstoneTools.TrackballRotateTool.toolName) {
                group.setToolActive?.(n, {
                  bindings: [{ mouseButton: cornerstoneTools.Enums.MouseBindings.Primary }],
                });
              } else if (n === cornerstoneTools.PanTool.toolName) {
                group.setToolActive?.(n, {
                  bindings: [
                    { mouseButton: cornerstoneTools.Enums.MouseBindings.Auxiliary },
                    {
                      mouseButton: cornerstoneTools.Enums.MouseBindings.Primary,
                      modifierKey: cornerstoneTools.Enums.KeyboardBindings.Shift,
                    },
                  ],
                });
              } else if (n === cornerstoneTools.ZoomTool.toolName) {
                group.setToolActive?.(n, {
                  bindings: [{ mouseButton: cornerstoneTools.Enums.MouseBindings.Secondary }],
                });
              }
            } else {
              group.setToolPassive?.(n);
            }
          } catch { /* ignore */ }
        }
      }
    }

    if (scalpelMode === 'off') {
      if (scalpelCanvasRef.current) {
        scalpelCanvasRef.current.remove();
        scalpelCanvasRef.current = null;
      }
      try {
        if (viewport?.canvas) viewport.canvas.style.pointerEvents = '';
      } catch { /* ignore */ }
      setVolume3dPrimaryToolsActive(true);
      return;
    }

    if (!viewport?.element) return;
    const el = viewport.element;

    // Deactivate competing tools BEFORE attaching our canvas + listeners.
    setVolume3dPrimaryToolsActive(false);

    // Keep VTK from stealing drags; overlay canvas receives the stroke.
    //
    // Do NOT disable the VTK render-window interactor here. That was the cause
    // of "scalpel says Erasing… but nothing happens": with the interactor
    // disabled the 3D volume mapper is no longer traversed by the render pass,
    // so vtkStreamingOpenGLTexture.update3DFromRaw() never runs and the erased
    // voxels are never re-uploaded to the GPU texture — the carve only became
    // visible after leaving scalpel mode. Cornerstone3D routes interaction
    // through its own tools (deactivated just above), so the VTK interactor
    // does not need to be touched at all.
    try {
      if (viewport.canvas) viewport.canvas.style.pointerEvents = 'none';
    } catch { /* ignore */ }

    // Create drawing canvas
    let canvas = scalpelCanvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;z-index:55;cursor:crosshair;touch-action:none;';
      el.style.position = 'relative';
      el.appendChild(canvas);
      scalpelCanvasRef.current = canvas;
    }

    const dpr = window.devicePixelRatio || 1;
    canvas.width = el.clientWidth * dpr;
    canvas.height = el.clientHeight * dpr;

    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const mode = scalpelMode; // 'draw' | 'rect' | 'protect'
    const strokeColor = mode === 'protect' ? '#3ecf8e' : '#ff3c3c';
    const strokeFill = mode === 'protect' ? 'rgba(62, 207, 142, 0.25)' : 'rgba(255, 60, 60, 0.25)';

    const drawPath = () => {
      ctx.clearRect(0, 0, el.clientWidth, el.clientHeight);
      if (mode === 'rect') {
        const start = scalpelStartRef.current;
        const pts = scalpelPointsRef.current;
        if (!start || pts.length === 0) return;
        const [x0, y0] = start;
        const [x1, y1] = pts[pts.length - 1];
        ctx.beginPath();
        ctx.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
        ctx.fillStyle = strokeFill;
        ctx.fill();
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
        return;
      }
      const pts = scalpelPointsRef.current;
      if (pts.length < 2) return;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fillStyle = strokeFill;
      ctx.fill();
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    };

    // DOCUMENT-level capture listeners bypass VTK event capturing; the stroke
    // is gated on e.target === canvas (see onDown) so the control deck stays
    // clickable.
    const toLocal = (e: MouseEvent): [number, number] => {
      const rect = canvas!.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top];
    };

    const onDown = (e: MouseEvent) => {
      // Only start a stroke when the click actually lands on the overlay canvas.
      // Using the event target (not a bounding-rect test) means clicks on the
      // control deck — which sits ON TOP of the canvas — pass straight through
      // to its buttons instead of being swallowed in the capture phase. This is
      // the fix for "after pressing Erase, no 3D menu is clickable".
      if (e.button !== 0 || e.target !== canvas) return;
      e.preventDefault();
      e.stopPropagation();
      isDrawingRef.current = true;
      const pt = toLocal(e);
      scalpelStartRef.current = pt;
      scalpelPointsRef.current = [pt];
    };

    const onMove = (e: MouseEvent) => {
      if (!isDrawingRef.current) return;
      e.preventDefault();
      scalpelPointsRef.current.push(toLocal(e));
      drawPath();
    };

    const onUp = (e: MouseEvent) => {
      if (!isDrawingRef.current) return;
      e.preventDefault();
      isDrawingRef.current = false;
      const start = scalpelStartRef.current;
      scalpelStartRef.current = null;
      const pts = [...scalpelPointsRef.current];
      scalpelPointsRef.current = [];

      // Rect mode: the drawn shape is the axis-aligned rectangle between the
      // down and up points. Freehand modes use the stroke itself.
      let polygon = pts;
      if (mode === 'rect' && start && pts.length > 0) {
        const [x1, y1] = pts[pts.length - 1];
        const lx = Math.min(start[0], x1);
        const rx = Math.max(start[0], x1);
        const ty = Math.min(start[1], y1);
        const by = Math.max(start[1], y1);
        if (rx - lx < 3 || by - ty < 3) {
          ctx.clearRect(0, 0, el.clientWidth, el.clientHeight);
          return;
        }
        polygon = [[lx, ty], [rx, ty], [rx, by], [lx, by]];
      }

      if (polygon.length >= 3) {
        // Show "Processing..." feedback
        ctx.clearRect(0, 0, el.clientWidth, el.clientHeight);
        ctx.beginPath();
        ctx.moveTo(polygon[0][0], polygon[0][1]);
        for (let p = 1; p < polygon.length; p++) ctx.lineTo(polygon[p][0], polygon[p][1]);
        ctx.closePath();
        ctx.fillStyle = strokeFill;
        ctx.fill();
        ctx.font = 'bold 14px -apple-system, sans-serif';
        ctx.fillStyle = strokeColor;
        ctx.textAlign = 'center';
        const centX = polygon.reduce((s, p) => s + p[0], 0) / polygon.length;
        const centY = polygon.reduce((s, p) => s + p[1], 0) / polygon.length;
        ctx.fillText(mode === 'protect' ? 'Protecting…' : 'Erasing…', centX, centY);

        setTimeout(() => {
          applyScalpel(polygon, { outside: mode === 'protect' });
          ctx.clearRect(0, 0, el.clientWidth, el.clientHeight);
        }, 30);
      } else {
        ctx.clearRect(0, 0, el.clientWidth, el.clientHeight);
      }
    };

    // Escape key exits scalpel mode
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setScalpelMode('off');
    };

    // Listen on DOCUMENT in capture phase — guaranteed to fire before any VTK handler
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', onUp, true);
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [scalpelMode, applyScalpel]);

  // Apply HU crop via viewport.setProperties({ preset }) — this calls applyPreset()
  // which creates a NEW vtkPiecewiseFunction internally, busting the mapper's hash cache.
  // Apply clipping box — 6 planes to crop the 3D volume
  const applyClipBox = useCallback((enabled: boolean, box: typeof clipBox) => {
    const viewport = getViewport3d();
    if (!viewport) return;
    try {
      const actor = viewport.getDefaultActor()?.actor;
      const mapper = actor?.getMapper?.() as any;
      if (!mapper) return;

      // Remove existing clipping planes
      mapper.removeAllClippingPlanes();

      if (enabled) {
        const volume = getActiveVolume();
        if (!volume?.imageData) return;
        const bounds = volume.imageData.getBounds(); // [xmin,xmax,ymin,ymax,zmin,zmax]

        // Convert percentages to world coordinates
        const toWorld = (pct: number, min: number, max: number) => min + (pct / 100) * (max - min);

        const xLo = toWorld(box.xMin, bounds[0], bounds[1]);
        const xHi = toWorld(box.xMax, bounds[0], bounds[1]);
        const yLo = toWorld(box.yMin, bounds[2], bounds[3]);
        const yHi = toWorld(box.yMax, bounds[2], bounds[3]);
        const zLo = toWorld(box.zMin, bounds[4], bounds[5]);
        const zHi = toWorld(box.zMax, bounds[4], bounds[5]);

        // 6 clipping planes forming a box
        const planes = [
          { origin: [xLo, 0, 0], normal: [1, 0, 0] },   // +X (keep right of xLo)
          { origin: [xHi, 0, 0], normal: [-1, 0, 0] },   // -X (keep left of xHi)
          { origin: [0, yLo, 0], normal: [0, 1, 0] },     // +Y (keep above yLo)
          { origin: [0, yHi, 0], normal: [0, -1, 0] },    // -Y (keep below yHi)
          { origin: [0, 0, zLo], normal: [0, 0, 1] },     // +Z (keep above zLo)
          { origin: [0, 0, zHi], normal: [0, 0, -1] },    // -Z (keep below zHi)
        ];

        for (const p of planes) {
          // IMMUTABLE fake vtkPlane: VTK.js internally calls setOrigin()/setNormal()
          // to transform planes into data coordinates on each render. If we store
          // those transformed values, the next render double-transforms them, causing
          // cascading corruption (image disappears on rotation/click).
          // Fix: getOrigin/getNormal always return fresh copies of the ORIGINAL
          // world-space values. setOrigin/setNormal are no-ops.
          const origOrigin = [...p.origin] as [number, number, number];
          const origNormal = [...p.normal] as [number, number, number];
          let mtime = Date.now();
          const plane: any = {
            isA: (cls: string) => cls === 'vtkPlane',
            getClassName: () => 'vtkPlane',
            getOrigin: () => [...origOrigin],
            getNormal: () => [...origNormal],
            setOrigin: () => {},  // no-op — preserve original world-space values
            setNormal: () => {},  // no-op — preserve original world-space values
            getMTime: () => mtime,
            modified: () => { mtime = Date.now(); },
            onModified: () => ({ unsubscribe: () => {} }),
          };
          mapper.addClippingPlane(plane);
        }
      }

      mapper.modified();
      // Cornerstone's viewport.render() runs the VTK render AND copies the
      // offscreen buffer to the on-screen canvas. A raw
      // renderWindow.render() only updates the offscreen buffer, so the crop
      // wouldn't appear until the next Cornerstone render (e.g. a camera
      // interaction) — that was the "crop only shows after clicking" bug.
      viewport.render();
    } catch (e) {
      console.warn('[ClipBox] Error:', e);
    }
  }, [volumeId]);

  // Throttle live bounding-box dragging to one clip-plane rebuild per frame.
  const scheduleClipBox = useCallback((box: typeof clipBox) => {
    if (clipRafRef.current !== null) cancelAnimationFrame(clipRafRef.current);
    clipRafRef.current = requestAnimationFrame(() => {
      clipRafRef.current = null;
      applyClipBox(true, box);
    });
  }, [applyClipBox]);

  useEffect(() => () => {
    if (clipRafRef.current !== null) cancelAnimationFrame(clipRafRef.current);
  }, []);

  // ── Region Growing: 3D flood fill from seed within HU range ──
  // Picks a seed from the 3D viewport click, runs BFS to find all connected
  // voxels in the HU range, then erases everything else.
  const applyRegionGrow = useCallback((
    seedIJK: [number, number, number],
    minHU: number,
    maxHU: number,
    limit?: IndexBounds,
  ) => {
    const viewport = getViewport3d();
    if (!viewport) return;
    // The grow edits the ORIGINAL volume (see applyScalpel): smoothed display
    // copies are transient and only mirror the diff.
    const volume = getOriginalVolume();
    if (!volume?.voxelManager || !volume?.imageData) return;
    const activeVolume = cornerstone.cache.getVolume(activeVolumeIdRef.current) as any;
    const mirrorVolume = activeVolume && activeVolume !== volume ? activeVolume : null;

    saveVolumeBackup();
    setRegionGrowStatus('Growing...');

    const imageData = volume.imageData;
    const dims = imageData.getDimensions();
    const [nx, ny, nz] = dims;
    const totalVoxels = nx * ny * nz;

    // Fast path: direct copy of the live VTK scalar array
    const scalarData = volume.voxelManager.getCompleteScalarDataArray();
    if (!scalarData) return;

    const toIdx = (i: number, j: number, k: number) => k * nx * ny + j * nx + i;

    // Verify seed is in range
    const seedIdx = toIdx(seedIJK[0], seedIJK[1], seedIJK[2]);
    const seedHU = scalarData[seedIdx];
    if (seedHU < minHU || seedHU > maxHU) {
      setRegionGrowStatus(`Seed HU=${seedHU} outside range [${minHU}, ${maxHU}]`);
      return;
    }

    // The grow may be confined to a box. In a contrast study the blood pool
    // physically touches bone — the aorta lies on the spine, intercostal
    // vessels run onto the ribs — so an unbounded fill in the contrast window
    // walks straight out of the heart and into the whole skeleton. Confining it
    // to the crop box is what makes "isolate the heart" actually isolate it.
    const loI = limit ? Math.max(0, limit.min[0]) : 0;
    const hiI = limit ? Math.min(nx - 1, limit.max[0]) : nx - 1;
    const loJ = limit ? Math.max(0, limit.min[1]) : 0;
    const hiJ = limit ? Math.min(ny - 1, limit.max[1]) : ny - 1;
    const loK = limit ? Math.max(0, limit.min[2]) : 0;
    const hiK = limit ? Math.min(nz - 1, limit.max[2]) : nz - 1;

    if (
      seedIJK[0] < loI || seedIJK[0] > hiI ||
      seedIJK[1] < loJ || seedIJK[1] > hiJ ||
      seedIJK[2] < loK || seedIJK[2] > hiK
    ) {
      setRegionGrowStatus('Seed is outside the crop box — turn the crop off or move it.');
      return;
    }

    // BFS flood fill — use Uint8Array as visited mask
    const mask = new Uint8Array(totalVoxels); // 0 = not in region, 1 = in region

    const queue: number[] = []; // flat indices
    queue.push(seedIdx);
    mask[seedIdx] = 1;
    let regionSize = 0;
    const MAX_REGION = 20_000_000; // safety limit

    // 6-connected neighbors
    const dx = [1, -1, 0, 0, 0, 0];
    const dy = [0, 0, 1, -1, 0, 0];
    const dz = [0, 0, 0, 0, 1, -1];

    let head = 0;
    while (head < queue.length && regionSize < MAX_REGION) {
      const idx = queue[head++];
      regionSize++;
      const k = Math.floor(idx / (nx * ny));
      const rem = idx % (nx * ny);
      const j = Math.floor(rem / nx);
      const i = rem % nx;

      for (let d = 0; d < 6; d++) {
        const ni = i + dx[d], nj = j + dy[d], nk = k + dz[d];
        if (ni < loI || ni > hiI || nj < loJ || nj > hiJ || nk < loK || nk > hiK) continue;
        const nIdx = toIdx(ni, nj, nk);
        if (mask[nIdx]) continue;
        const hu = scalarData[nIdx];
        if (hu >= minHU && hu <= maxHU) {
          mask[nIdx] = 1;
          queue.push(nIdx);
        }
      }
    }

    console.log(`[RegionGrow] Found ${regionSize} voxels in region`);

    // Erase everything OUTSIDE the region.
    // The erase value must be in the array's STORED units, not raw HU: writing
    // −1024 into an UNSIGNED (Uint16) CT array wraps to a huge dense value, so
    // the "erased" background turns bright instead of transparent. Mirror the
    // scalpel and use eraseValueForScalarType via getTransparentVoxelValue.
    // shouldEraseVoxel() then skips air / already-transparent voxels so we don't
    // rewrite (and on unsigned data, corrupt) the background.
    const ERASE_VALUE = getTransparentVoxelValue(volume);
    const MIRROR_ERASE_VALUE = mirrorVolume ? getTransparentVoxelValue(mirrorVolume) : ERASE_VALUE;
    const writeVoxel = makeVoxelWriter(volume);
    const mirrorWrite = mirrorVolume ? makeVoxelWriter(mirrorVolume) : null;
    const recorder = createEditRecorder();
    let erased = 0;
    const modifiedSlices = new Set<number>();
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const idx = toIdx(i, j, k);
          const hu = scalarData[idx];
          if (!mask[idx] && shouldEraseVoxel(hu, ERASE_VALUE)) {
            recorder.record(idx, hu);
            writeVoxel(i, j, k, ERASE_VALUE);
            if (mirrorWrite) mirrorWrite(i, j, k, MIRROR_ERASE_VALUE);
            scalarData[idx] = ERASE_VALUE;
            modifiedSlices.add(k);
            erased++;
          }
        }
      }
    }

    console.log(`[RegionGrow] Erased ${erased} voxels outside region`);

    // Mark each modified slice as updated in the volume's OpenGL texture
    if (mirrorVolume) {
      flagVolumeTexture(mirrorVolume, modifiedSlices);
    }
    if (volume.vtkOpenGLTexture?.setUpdatedFrame) {
      for (const kk of modifiedSlices) {
        try {
          volume.vtkOpenGLTexture.setUpdatedFrame(kk);
        } catch { /* ignore */ }
      }
    } else {
      try { volume.invalidate?.(); } catch { /* ignore */ }
    }

    // Call volume.modified to increment the Modified Times
    try {
      volume.modified?.();
    } catch { /* ignore */ }

    imageData.modified();
    if (imageData.getPointData) {
      imageData.getPointData().getScalars()?.modified?.();
    }
    const actor = viewport.getDefaultActor()?.actor;
    const mapper = actor?.getMapper?.();
    if (mapper) (mapper as any).modified?.();
    viewport.render();

    try {
      const engine = cornerstone.getRenderingEngine(renderingEngineId);
      engine?.renderViewport(viewport.id);
      engine?.render(); // refresh all viewports (MPRs) in the engine
    } catch { /* ignore */ }

    // Record the operation for single-step undo (bounded; oversized isolations
    // stay unrecorded and can only be reverted via reset-all).
    const recorded = editHistoryRef.current.push(recorder.finish());
    setEditDepth(editHistoryRef.current.depth);

    setRegionGrowStatus(
      `Isolated ${regionSize.toLocaleString()} voxels (${modifiedSlices.size} slices)` +
      (recorded ? '' : ' — too large for step undo, use Reset all'),
    );
  }, [volumeId, saveVolumeBackup, getOriginalVolume, getTransparentVoxelValue, makeVoxelWriter, flagVolumeTexture, renderingEngineId]);

  // Handle seed picking from 3D viewport click
  useEffect(() => {
    if (regionGrowMode !== 'picking') return;
    const viewport = getViewport3d();
    if (!viewport?.element) return;

    const el = viewport.element;

    const onClick = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;

      const worldTarget = (viewport as any).canvasToWorld?.([cx, cy]) as number[] | undefined;
      if (!worldTarget) { setRegionGrowStatus('Could not map click to world'); return; }

      // Seed on the ORIGINAL volume — the grow operates on it, and the
      // smoothed display copy's Gaussian would shift HU values.
      const volume = getOriginalVolume();
      if (!volume?.imageData) return;
      const imageData = volume.imageData;
      const vm = volume.voxelManager;
      const dims = imageData.getDimensions();

      const toIJK = (world: number[]): [number, number, number] => {
        const ijk = imageData.worldToIndex(world);
        return [Math.round(ijk[0]), Math.round(ijk[1]), Math.round(ijk[2])];
      };
      const huAt = (seedIJK: [number, number, number]): number | null => {
        const [i, j, k] = seedIJK;
        if (i < 0 || i >= dims[0] || j < 0 || j >= dims[1] || k < 0 || k >= dims[2]) return null;
        const v = vm?.getAtIJK?.(i, j, k);
        return typeof v === 'number' ? v : null;
      };

      // Turn the 2D pick into an accurate 3D seed by marching the view ray
      // front-to-back and taking the FIRST voxel inside the contrast window.
      // canvasToWorld on a volume viewport only yields the focal-plane depth, so
      // a naive seed lands at an arbitrary depth (usually air) and the grow fails
      // — this is the long-standing "region grow never works on 3D" cause.
      let seed: [number, number, number] | null = null;
      const cam = viewport.getCamera();
      const viewRay = buildViewRay(cam as any, worldTarget as [number, number, number]);
      if (viewRay) {
        const bounds = imageData.getBounds();
        const spacing = imageData.getSpacing();
        const step = Math.min(spacing[0], spacing[1], spacing[2]) * 0.5;
        const range = marchRangeAlongRay(
          viewRay.origin, viewRay.dir, bounds, cam as any, worldTarget as [number, number, number],
        );
        if (range) {
          const tHit = firstHitT(
            range,
            step,
            (t) => huAt(toIJK(addScaled(viewRay.origin, viewRay.dir, t))),
            regionGrowHuMin,
            regionGrowHuMax,
          );
          if (tHit !== null) seed = toIJK(addScaled(viewRay.origin, viewRay.dir, tHit));
        }
      }
      // Fallback to the focal-plane point (previous behaviour) if the ray missed.
      if (!seed) seed = toIJK(worldTarget);
      regionGrowSeedRef.current = seed;

      const hu = huAt(seed);
      if (hu === null || hu < regionGrowHuMin || hu > regionGrowHuMax) {
        setRegionGrowStatus(
          `No contrast voxel under cursor (HU=${hu ?? 'n/a'}). Aim at the blood pool / aorta, or widen the HU range.`,
        );
        setRegionGrowMode('off');
        return;
      }
      setRegionGrowStatus(`Seed [${seed.join(',')}] HU=${Math.round(hu)} — growing…`);
      setRegionGrowMode('off');

      // Auto-run grow
      setTimeout(() => applyRegionGrow(seed!, regionGrowHuMin, regionGrowHuMax), 50);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setRegionGrowMode('off'); setRegionGrowStatus('Cancelled'); }
    };

    // NOTE: the VTK interactor is deliberately left enabled — disabling it
    // stops the 3D volume mapper from being traversed, which silently freezes
    // the GPU texture (see the scalpel setup effect for the full explanation).

    el.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown);

    return () => {
      el.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [regionGrowMode, volumeId, regionGrowHuMin, regionGrowHuMax, applyRegionGrow, getOriginalVolume]);

  // Pick the seed without asking the user to aim at anything.
  //
  // In a contrast study the chambers, aorta and great vessels are a single
  // large connected blob while the ribs are dozens of small ones, so "the
  // biggest connected thing inside the contrast window" is the heart — which is
  // exactly the separation HU thresholding alone cannot make.
  const autoIsolate = useCallback(() => {
    const volume = getOriginalVolume();
    if (!volume?.imageData || !volume?.imageIds?.length) {
      setRegionGrowStatus('Volume not ready');
      return;
    }

    setRegionGrowMode('off');
    setRegionGrowStatus('Finding the blood pool…');

    const dimensions = volume.imageData.getDimensions() as [number, number, number];
    const readSlice = (k: number) => {
      const image = cornerstone.cache.getImage(volume.imageIds[k]) as any;
      return image?.voxelManager?.getScalarData?.() ?? null;
    };
    const limit = (clipEnabled ? clipBoxToIndexBounds(volume.imageData, clipBox) : null) ?? undefined;

    // Yield once so the status text paints before the search blocks the thread.
    setTimeout(() => {
      try {
        const found = findLargestComponentSeed({
          dimensions,
          minHU: regionGrowHuMin,
          maxHU: regionGrowHuMax,
          readSlice,
          bounds: limit,
        });

        if (!found) {
          setRegionGrowStatus(
            `Nothing connected inside ${regionGrowHuMin}–${regionGrowHuMax} HU — widen the range.`
          );
          return;
        }

        setRegionGrowStatus(`Seed [${found.seed.join(',')}] — growing…`);
        applyRegionGrow(found.seed, regionGrowHuMin, regionGrowHuMax, limit);
      } catch (e) {
        console.error('[AutoIsolate] Failed:', e);
        setRegionGrowStatus(e instanceof Error ? e.message : 'Auto seed failed');
      }
    }, 0);
  }, [getOriginalVolume, regionGrowHuMin, regionGrowHuMax, applyRegionGrow, clipEnabled, clipBox]);

  const BASE_COLOR = '20 -3024 0 0 0 67.0106 0.54902 0.25098 0.14902 251.105 0.882353 0.603922 0.290196 439.291 1 0.937033 0.954531 3071 0.827451 0.658824 1';

  const applyHuCrop = useCallback((enabled: boolean, minHU: number, maxHU: number, gamma: number) => {
    const viewport = getViewport3d();
    if (!viewport) return;
    try {
      let opacityStr: string;
      if (!enabled) {
        opacityStr = '10 -3024 0 67.0106 0 251.105 0.446429 439.291 0.625 3071 0.616071';
      } else {
        // Guarantee a valid window even if the handles cross.
        const lo = Math.min(minHU, maxHU);
        const hi = Math.max(minHU, maxHU);
        const ramp = Math.max(1, Math.min(20, (hi - lo) / 4));
        const basePts: [number, number][] = [
          [-3024, 0], [lo - ramp, 0], [lo, 0.05], [lo + ramp, 0.4],
          [(lo + hi) / 2, 0.6],
          [hi - ramp, 0.5], [hi, 0.05], [hi + ramp, 0], [3071, 0],
        ];
        // Gamma bends the normalized opacity: exponent = 1/gamma, so gamma > 1
        // raises low opacities (fills structures in, cinematic), gamma < 1 keeps
        // only the densest core (surface-only). This is the tweet's live "gamma".
        const exp = 1 / Math.max(0.1, gamma);
        const pts = basePts.map(
          ([h, o]) => [h, Math.max(0, Math.min(1, Math.pow(o, exp)))] as [number, number],
        );
        const count = pts.length * 2;
        opacityStr = count + ' ' + pts.map(([h, o]) => `${h} ${o.toFixed(4)}`).join(' ');
      }

      const curShading = shadingStateRef.current;
      viewport.setProperties({
        preset: {
          name: `crop-${Date.now()}`,
          scalarOpacity: opacityStr,
          colorTransfer: BASE_COLOR,
          gradientOpacity: EDGE_ENHANCING_GRADIENT_OPACITY,
          specularPower: String(curShading.specularPower),
          specular: String(curShading.specular),
          shade: '1',
          ambient: String(curShading.ambient),
          diffuse: String(curShading.diffuse),
          interpolation: '1',
        } as any,
      });
      reassert3dQuality();
      applyShadingConfig(curShading, true);
    } catch (e) {
      console.warn('[HUCrop] Error:', e);
    }
  }, [reassert3dQuality, applyShadingConfig]);

  // Throttle live window/gamma dragging to one transfer-function rebuild per
  // animation frame — keeps the 3D render responsive during a drag.
  const scheduleHuCrop = useCallback((minHU: number, maxHU: number, gamma: number) => {
    if (huCropRafRef.current !== null) cancelAnimationFrame(huCropRafRef.current);
    huCropRafRef.current = requestAnimationFrame(() => {
      huCropRafRef.current = null;
      applyHuCrop(true, minHU, maxHU, gamma);
    });
  }, [applyHuCrop]);

  useEffect(() => () => {
    if (huCropRafRef.current !== null) cancelAnimationFrame(huCropRafRef.current);
  }, []);

  // Single entry point for the bone-clearing workflow: crop to the heart
  // region, open the contrast HU window, and set the scalpel to front depth.
  // Actual bone removal stays manual (Scalpel / Isolate) — an HU window alone
  // is a display filter, not a completed anatomical cleanup.
  const prepHeartWorkflow = useCallback(() => {
    const b = { xMin: 25, xMax: 80, yMin: 0, yMax: 55, zMin: 50, zMax: 90 };
    setClipBox(b);
    setClipEnabled(true);
    applyClipBox(true, b);
    setHuCropMin(100);
    setHuCropMax(500);
    setHuCropEnabled(true);
    applyHuCrop(true, 100, 500, huGamma);
    setScalpelDepth('front');
    setScalpelMode('off');
    setHeartPrepStatus('Heart region cropped + HU window 100–500. Remove leftover bone with Scalpel ▸ Erase (front depth); Undo / Reset all can revert every step.');
  }, [applyClipBox, applyHuCrop, huGamma]);

  // Switch the 3D viewport between the cinematic composite VR and a DRR (X-ray
  // fluoroscopy simulation). DRR uses VTK's additive-intensity blend so the GPU
  // ray-cast accumulates ∫μ dl — a physically-grounded attenuation projection.
  const applyDrr = useCallback((enabled: boolean, exposure: number) => {
    const viewport = getViewport3d();
    if (!viewport) return;
    try {
      if (!enabled) {
        // Restore composite VR and re-apply the active preset + shading.
        // NOTE: VolumeViewport3D.setBlendMode is a no-op, so reset the blend on
        // the vtk mapper directly or the restored preset renders additively.
        const actor = viewport.getDefaultActor()?.actor;
        const mapper = actor?.getMapper?.() as {
          setBlendModeToComposite?: () => void;
          setBlendMode?: (m: number) => void;
        } | undefined;
        if (mapper?.setBlendModeToComposite) mapper.setBlendModeToComposite();
        else mapper?.setBlendMode?.(0); // VTK COMPOSITE_BLEND = 0
        const presetInfo = PRESETS.find((p) => p.key === mode);
        if (presetInfo) viewport.setProperties({ preset: presetInfo.preset });
        reassert3dQuality();
        viewport.render();
        applyShading(ambient, diffuse, specular, specularPower);
        return;
      }

      const density = exposureToDensity(exposure);
      viewport.setProperties({
        preset: {
          name: `drr-${Date.now()}`,
          scalarOpacity: buildAttenuationOpacity(density),
          colorTransfer: buildRadiographColor(),
          gradientOpacity: '4 0 1 255 1',
          // An X-ray has no surface lighting — flat emission only.
          shade: '0', ambient: '1', diffuse: '0', specular: '0',
          interpolation: '1',
        } as any,
      });

      // VTK ADDITIVE_INTENSITY_BLEND = 4. Cornerstone's BlendModes enum does not
      // expose it, so set it on the underlying vtk mapper directly.
      const actor = viewport.getDefaultActor()?.actor as any;
      const prop = actor?.getProperty?.();
      prop?.setLocalAmbientOcclusion?.(false);
      prop?.setVolumetricScatteringBlending?.(0);
      const mapper = actor?.getMapper?.() as {
        setBlendModeToAdditiveIntensity?: () => void;
        setBlendMode?: (m: number) => void;
      } | undefined;
      if (mapper?.setBlendModeToAdditiveIntensity) mapper.setBlendModeToAdditiveIntensity();
      else mapper?.setBlendMode?.(4);

      reassert3dQuality();
      viewport.render();
    } catch (e) {
      console.warn('[DRR] Error:', e);
    }
  }, [mode, ambient, diffuse, specular, specularPower, applyShading]);

  // Throttle live exposure dragging to one rebuild per frame.
  const scheduleDrr = useCallback((exposure: number) => {
    if (drrRafRef.current !== null) cancelAnimationFrame(drrRafRef.current);
    drrRafRef.current = requestAnimationFrame(() => {
      drrRafRef.current = null;
      applyDrr(true, exposure);
    });
  }, [applyDrr]);

  useEffect(() => () => {
    if (drrRafRef.current !== null) cancelAnimationFrame(drrRafRef.current);
  }, []);

  // Export the currently-thresholded / cropped region as a binary STL surface.
  // Uses the live HU window when enabled (else a bone+contrast default) and the
  // clip box when enabled — i.e. exactly what the 3D view is showing.
  const exportStl = useCallback(async () => {
    const volume = getActiveVolume();
    if (!volume?.imageData) { setStlStatus('No volume loaded'); return; }
    setStlBusy(true);
    setStlStatus('Building surface…');
    try {
      const imageData = volume.imageData;
      const [dx, dy, dz] = imageData.getDimensions();
      const scalar: ArrayLike<number> | null =
        imageData.getPointData?.()?.getScalars?.()?.getData?.()
        ?? volume.voxelManager?.getCompleteScalarDataArray?.()
        ?? null;
      if (!scalar) { setStlStatus('Scalar data not ready'); setStlBusy(false); return; }

      // Threshold window: the live HU crop if on, otherwise contrast+bone.
      const minHU = huCropEnabled ? huCropMin : 150;
      const maxHU = huCropEnabled ? huCropMax : 3071;
      const { mask, count } = buildThresholdMask(
        scalar, { dx, dy, dz }, minHU, maxHU, clipEnabled ? clipBox : null,
      );
      if (count === 0) { setStlStatus('Nothing in the current window to export'); setStlBusy(false); return; }

      // Let the "Building surface…" paint before the synchronous marching cubes.
      await new Promise((r) => setTimeout(r, 20));
      const voxelToWorld = (i: number, j: number, k: number): [number, number, number] => {
        const w = imageData.indexToWorld([i, j, k]);
        return [w[0], w[1], w[2]];
      };
      const mesh = marchingCubesBinary(mask, { dx, dy, dz }, voxelToWorld);
      if (mesh.triangleCount === 0) { setStlStatus('Surface was empty'); setStlBusy(false); return; }

      const blob = meshToBinarySTL(mesh, `NeoDW ${minHU}-${maxHU}HU`);
      downloadBlob(blob, `neodw-mesh-${minHU}-${maxHU}HU.stl`);
      setStlStatus(`Exported ${mesh.triangleCount.toLocaleString()} triangles`);
    } catch (e) {
      console.warn('[STL] export failed:', e);
      setStlStatus('Export failed — see console');
    } finally {
      setStlBusy(false);
    }
  }, [volumeId, huCropEnabled, huCropMin, huCropMax, clipEnabled, clipBox]);

  // Stable per-series key so measurements persist and reload with the same study
  // (including on another machine). Prefer SeriesInstanceUID; fall back to volumeId.
  const seriesKey = useMemo(() => {
    try {
      const volume = getActiveVolume();
      const uid = volume?.metadata?.SeriesInstanceUID
        ?? volume?.imageIds?.[0]?.split('/').find((s: string) => /^\d+(\.\d+)+$/.test(s));
      return String(uid || volumeId);
    } catch {
      return volumeId;
    }
  }, [volumeId]);

  // Load persisted measurements for this series.
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(storageKey(seriesKey));
      setMeasurements(deserializeRecord(seriesKey, raw).measurements);
    } catch { setMeasurements([]); }
  }, [seriesKey]);

  // Persist on change (measurements only; annotations reuse the same record).
  const persistMeasurements = useCallback((next: Measurement[]) => {
    try {
      const raw = window.localStorage.getItem(storageKey(seriesKey));
      const record = deserializeRecord(seriesKey, raw);
      window.localStorage.setItem(
        storageKey(seriesKey),
        serializeRecord({ ...record, seriesKey, measurements: next }),
      );
    } catch { /* storage full / unavailable — keep in-memory */ }
  }, [seriesKey]);

  // Pick a 3D surface point under the cursor via ray-march first-hit (same
  // technique as region-grow seeding). Returns world coords or null.
  const pickSurfacePoint = useCallback((cx: number, cy: number): Vec3 | null => {
    const viewport = getViewport3d();
    const volume = getActiveVolume();
    if (!viewport || !volume?.imageData) return null;
    const imageData = volume.imageData;
    const vm = volume.voxelManager;
    const dims = imageData.getDimensions();
    const worldTarget = (viewport as any).canvasToWorld?.([cx, cy]) as number[] | undefined;
    if (!worldTarget) return null;
    const cam = viewport.getCamera();
    const viewRay = buildViewRay(cam as any, worldTarget as [number, number, number]);
    if (!viewRay) return null;
    const spacing = imageData.getSpacing();
    const step = Math.min(spacing[0], spacing[1], spacing[2]) * 0.5;
    const range = marchRangeAlongRay(
      viewRay.origin, viewRay.dir, imageData.getBounds(), cam as any, worldTarget as [number, number, number],
    );
    if (!range) return null;
    // Surface = first voxel above the current window's lower edge (or tissue).
    const surfMin = huCropEnabled ? huCropMin : -200;
    const surfMax = huCropEnabled ? huCropMax : 3071;
    const huAt = (t: number): number | null => {
      const w = addScaled(viewRay.origin, viewRay.dir, t);
      const ijk = imageData.worldToIndex(w);
      const i = Math.round(ijk[0]); const j = Math.round(ijk[1]); const k = Math.round(ijk[2]);
      if (i < 0 || i >= dims[0] || j < 0 || j >= dims[1] || k < 0 || k >= dims[2]) return null;
      const v = vm?.getAtIJK?.(i, j, k);
      return typeof v === 'number' ? v : null;
    };
    const tHit = firstHitT(range, step, huAt, surfMin, surfMax);
    if (tHit === null) return null;
    return addScaled(viewRay.origin, viewRay.dir, tHit) as Vec3;
  }, [volumeId, huCropEnabled, huCropMin, huCropMax]);

  const clearMeasurements = useCallback(() => {
    measurePendingRef.current = [];
    setMeasurements([]);
    persistMeasurements([]);
  }, [persistMeasurements]);

  // Overlay: draw all measurements + the in-progress pick, projecting each world
  // point to canvas every frame so markers track the camera. Also captures the
  // pick click while a measure mode is active. Mounted whenever there is
  // something to show or a mode is active.
  useEffect(() => {
    const active = measureMode !== 'off';
    if (!active && measurements.length === 0) {
      if (measureCanvasRef.current) { measureCanvasRef.current.remove(); measureCanvasRef.current = null; }
      return;
    }
    const viewport = getViewport3d();
    if (!viewport?.element) return;
    const el = viewport.element;

    let canvas = measureCanvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.style.cssText = `position:absolute;top:0;left:0;width:100%;height:100%;z-index:56;pointer-events:${active ? 'auto' : 'none'};cursor:${active ? 'crosshair' : 'default'};`;
      el.style.position = 'relative';
      el.appendChild(canvas);
      measureCanvasRef.current = canvas;
    }
    canvas.style.pointerEvents = active ? 'auto' : 'none';
    canvas.style.cursor = active ? 'crosshair' : 'default';

    const dpr = window.devicePixelRatio || 1;
    const ctx = canvas.getContext('2d')!;
    const toCanvas = (p: Vec3): [number, number] | null => {
      const c = (viewport as any).worldToCanvas?.(p);
      return c ? [c[0], c[1]] : null;
    };

    let raf = 0;
    const draw = () => {
      const w = el.clientWidth; const h = el.clientHeight;
      if (canvas!.width !== w * dpr || canvas!.height !== h * dpr) {
        canvas!.width = w * dpr; canvas!.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const drawPoints = (pts: Vec3[], color: string, valueText?: string) => {
        const cpts = pts.map(toCanvas);
        ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1.5;
        ctx.beginPath();
        let started = false;
        for (const c of cpts) {
          if (!c) { started = false; continue; }
          if (!started) { ctx.moveTo(c[0], c[1]); started = true; } else ctx.lineTo(c[0], c[1]);
        }
        ctx.stroke();
        for (const c of cpts) {
          if (!c) continue;
          ctx.beginPath(); ctx.arc(c[0], c[1], 3, 0, Math.PI * 2); ctx.fill();
        }
        if (valueText) {
          const last = cpts.filter(Boolean).pop() as [number, number] | undefined;
          if (last) {
            ctx.font = 'bold 12px -apple-system, sans-serif';
            ctx.fillStyle = '#000'; ctx.fillText(valueText, last[0] + 7, last[1] - 5);
            ctx.fillStyle = color; ctx.fillText(valueText, last[0] + 6, last[1] - 6);
          }
        }
      };

      for (const m of measurements) drawPoints(m.points, '#4fc3f7', formatMeasurement(m));
      if (measurePendingRef.current.length) drawPoints(measurePendingRef.current, '#ffb74d');

      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);

    const onClick = (e: MouseEvent) => {
      if (measureMode === 'off' || e.target !== canvas) return;
      e.preventDefault(); e.stopPropagation();
      const rect = canvas!.getBoundingClientRect();
      const pt = pickSurfacePoint(e.clientX - rect.left, e.clientY - rect.top);
      if (!pt) return;
      const pending = [...measurePendingRef.current, pt];
      const need = measureMode === 'distance' ? 2 : 3;
      if (pending.length >= need) {
        const value = computeValue(measureMode, pending);
        if (value !== null) {
          const m: Measurement = {
            id: `${seriesKey}:${measurements.length}:${pending.map((p) => p.map(Math.round).join('_')).join('|')}`,
            kind: measureMode, points: pending, value,
          };
          const next = [...measurements, m];
          setMeasurements(next);
          persistMeasurements(next);
        }
        measurePendingRef.current = [];
      } else {
        measurePendingRef.current = pending;
      }
    };
    canvas.addEventListener('click', onClick, true);

    return () => {
      cancelAnimationFrame(raf);
      canvas?.removeEventListener('click', onClick, true);
    };
  }, [measureMode, measurements, pickSurfacePoint, persistMeasurements, seriesKey]);

  const zoom3d = (factor: number) => {
    const viewport = getViewport3d();
    if (!viewport) return;
    const camera = viewport.getCamera();
    if (!camera.position || !camera.focalPoint) return;

    const direction = [
      camera.focalPoint[0] - camera.position[0],
      camera.focalPoint[1] - camera.position[1],
      camera.focalPoint[2] - camera.position[2],
    ];

    const newPosition: cornerstone.Types.Point3 = [
      camera.position[0] + direction[0] * factor,
      camera.position[1] + direction[1] * factor,
      camera.position[2] + direction[2] * factor,
    ];

    viewport.setCamera({ ...camera, position: newPosition });
    viewport.render();
  };

  // Frame the patient, not the acquisition box.
  //
  // resetCamera() fits the volume bounds, which on a CT are mostly air, table
  // and the reconstruction circle — the body ends up small and off-centre. This
  // measures where the tissue actually is and fits that instead, falling back
  // to the plain reset whenever the scan is unreadable or all air.
  const reset3d = useCallback(() => {
    const viewport = getViewport3d();
    if (!viewport) return;

    viewport.resetCamera();

    try {
      const volume = getActiveVolume();
      const imageData = volume?.imageData;
      if (!imageData || !volume?.imageIds?.length) {
        viewport.render();
        return;
      }

      const dimensions = imageData.getDimensions() as [number, number, number];
      const bounds = coarseContentBounds({
        dimensions,
        minHU: BODY_THRESHOLD_HU,
        readSlice: (k: number) => {
          const image = cornerstone.cache.getImage(volume.imageIds[k]) as any;
          return image?.voxelManager?.getScalarData?.() ?? null;
        },
      });
      if (!bounds) {
        viewport.render();
        return;
      }

      const low = imageData.indexToWorld(bounds.min) as [number, number, number];
      const high = imageData.indexToWorld(bounds.max) as [number, number, number];
      const centre = low.map((v, i) => (v + high[i]) / 2) as [number, number, number];
      const size = low.map((v, i) => Math.abs(high[i] - v)) as [number, number, number];

      const canvas = (viewport as any).canvas as HTMLCanvasElement | undefined;
      const aspect = canvas && canvas.height > 0 ? canvas.width / canvas.height : 1;

      const camera = viewport.getCamera();
      const offset = camera.position && camera.focalPoint
        ? (camera.position as number[]).map((p, i) => p - (camera.focalPoint as number[])[i])
        : [0, -1, 0];

      viewport.setCamera({
        ...camera,
        focalPoint: centre,
        position: centre.map((c, i) => c + offset[i]) as [number, number, number],
        parallelScale: parallelScaleForOrientedBounds({
          worldSize: size,
          // The camera looks from position toward the focal point.
          viewDirection: [-offset[0], -offset[1], -offset[2]],
          viewUp: (camera.viewUp as [number, number, number]) ?? [0, 0, 1],
          aspect,
        }),
      });
    } catch (e) {
      console.warn('[Reset3D] Content fit failed, using the plain reset:', e);
    }

    viewport.render();
  }, [getActiveVolume]);

  // ── C-arm angle display from 3D camera orientation ──
  const [cameraAngle, setCameraAngle] = useState<{ laoRao: string; cranCaud: string } | null>(null);

  const updateCameraAngle = useCallback(() => {
    const viewport = getViewport3d();
    if (!viewport) return;
    const cam = viewport.getCamera();
    if (!cam.position || !cam.focalPoint) return;

    const dx = cam.focalPoint[0] - cam.position[0];
    const dy = cam.focalPoint[1] - cam.position[1];
    const dz = cam.focalPoint[2] - cam.position[2];
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 0.001) return;

    const vx = dx / len;
    const vy = dy / len;
    const vz = dz / len;

    const laoRaoDeg = Math.round(Math.atan2(vx, -vy) * 180 / Math.PI);
    const laoRaoLabel = laoRaoDeg >= 0 ? `LAO ${Math.abs(laoRaoDeg)}°` : `RAO ${Math.abs(laoRaoDeg)}°`;

    const cranCaudDeg = Math.round(Math.asin(vz) * 180 / Math.PI);
    const cranCaudLabel = cranCaudDeg >= 0 ? `Cranial ${Math.abs(cranCaudDeg)}°` : `Caudal ${Math.abs(cranCaudDeg)}°`;

    setCameraAngle({ laoRao: laoRaoLabel, cranCaud: cranCaudLabel });
  }, []);

  useEffect(() => {
    const timer = setInterval(updateCameraAngle, 200);
    updateCameraAngle();
    return () => clearInterval(timer);
  }, [updateCameraAngle]);

  const setAngleView = useCallback((laoRaoDeg: number, cranCaudDeg: number) => {
    const viewport = getViewport3d();
    if (!viewport) return;
    const cam = viewport.getCamera();
    if (!cam.focalPoint) return;

    const alpha = laoRaoDeg * Math.PI / 180;
    const beta = cranCaudDeg * Math.PI / 180;
    const bx = Math.sin(alpha) * Math.cos(beta);
    const by = -Math.cos(alpha) * Math.cos(beta);
    const bz = Math.sin(beta);

    const dist = cam.position && cam.focalPoint
      ? Math.sqrt(
          (cam.position[0] - cam.focalPoint[0]) ** 2 +
          (cam.position[1] - cam.focalPoint[1]) ** 2 +
          (cam.position[2] - cam.focalPoint[2]) ** 2
        )
      : 1000;

    viewport.setCamera({
      ...cam,
      position: [
        cam.focalPoint[0] - bx * dist,
        cam.focalPoint[1] - by * dist,
        cam.focalPoint[2] - bz * dist,
      ] as cornerstone.Types.Point3,
      viewUp: [0, 0, 1] as cornerstone.Types.Point3,
    });
    viewport.render();
    updateCameraAngle();
  }, [updateCameraAngle]);

  // 3D anatomical orientation presets
  const setOrientationView = useCallback((orientation: 'anterior' | 'posterior' | 'left' | 'right' | 'superior' | 'inferior') => {
    const viewport = getViewport3d();
    if (!viewport) return;
    const cam = viewport.getCamera();
    if (!cam.focalPoint) return;

    const dist = cam.position && cam.focalPoint
      ? Math.sqrt((cam.position[0] - cam.focalPoint[0]) ** 2 + (cam.position[1] - cam.focalPoint[1]) ** 2 + (cam.position[2] - cam.focalPoint[2]) ** 2)
      : 1000;

    // LPS: +X=Left, +Y=Posterior, +Z=Superior
    let dir: [number, number, number];
    let up: [number, number, number] = [0, 0, 1]; // default: Z-up
    switch (orientation) {
      case 'anterior':  dir = [0, -1, 0]; break;     // look from anterior (−Y) toward posterior
      case 'posterior': dir = [0, 1, 0]; break;       // look from posterior (+Y) toward anterior
      case 'left':      dir = [1, 0, 0]; break;       // look from left (+X)
      case 'right':     dir = [-1, 0, 0]; break;      // look from right (−X)
      case 'superior':  dir = [0, 0, 1]; up = [0, -1, 0]; break;  // look from top
      case 'inferior':  dir = [0, 0, -1]; up = [0, 1, 0]; break;  // look from bottom
    }

    viewport.setCamera({
      ...cam,
      position: [cam.focalPoint[0] - dir[0] * dist, cam.focalPoint[1] - dir[1] * dist, cam.focalPoint[2] - dir[2] * dist] as cornerstone.Types.Point3,
      viewUp: up as cornerstone.Types.Point3,
    });
    viewport.render();
    updateCameraAngle();
  }, [updateCameraAngle]);

  // Slider helper
  const SliderRow = ({ label, value, min, max, step, unit, onChange }: {
    label: string; value: number; min: number; max: number; step: number; unit?: string;
    onChange: (v: number) => void;
  }) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 65, flexShrink: 0 }}>{label}</span>
      <input
        type="range" min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ flex: 1, height: 3 }}
      />
      <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 36, textAlign: 'right' }}>
        {value.toFixed(step < 1 ? 2 : 0)}{unit || ''}
      </span>
    </div>
  );

  return (
    <div className="render-mode" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
      {/* Preset row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
        <span className="render-mode-label">3D:</span>
        {PRESETS.map(p => (
          <button
            key={p.key}
            className={`render-mode-btn ${mode === p.key ? 'active' : ''}`}
            onClick={() => setRenderMode(p.key)}
            title={p.description}
          >
            {p.label}
          </button>
        ))}
        <div className="toolbar-divider" style={{ margin: '0 4px' }} />
        <button className="render-mode-btn" onClick={() => zoom3d(0.2)} title="Zoom In 3D">+</button>
        <button className="render-mode-btn" onClick={() => zoom3d(-0.2)} title="Zoom Out 3D">-</button>
        <button className="render-mode-btn" onClick={reset3d} title="Reset 3D View">↺</button>
        <div style={{ flex: 1 }} />
        <button
          className={`render-mode-btn ${panelExpanded ? 'active' : ''}`}
          onClick={() => setPanelExpanded(!panelExpanded)}
          title={panelExpanded ? 'Collapse the tool deck — give the volume the screen' : 'Expand the tool deck (scene, scalpel, isolate, crop, export)'}
          style={{ fontSize: '10px', padding: '2px 8px' }}
        >
          {panelExpanded ? 'Tools ▾' : 'Tools ▸'}
        </button>
      </div>

      {/* Noise smoothing row — 3D only, MPR keeps the raw voxels */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
        <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 50, flexShrink: 0 }}>Smooth:</span>
        {SMOOTHING_OPTIONS.map(o => (
          <button
            key={o.key}
            className={`render-mode-btn ${smoothing === o.key ? 'active' : ''}`}
            onClick={() => applySmoothing(o.key)}
            disabled={smoothingStatus !== null}
            title={`${o.description}${o.key === 'off' ? '' : ' — 3D only, MPR stays raw'}`}
            style={{ fontSize: '10px', padding: '2px 6px' }}
          >
            {o.label}
          </button>
        ))}
        {smoothingStatus && (
          <span style={{ fontSize: '10px', color: 'var(--text-muted)', marginLeft: 6 }}>
            {smoothingStatus}
          </span>
        )}
      </div>

      {/* Shading presets row (Cinematic + LAO / Global Illum + Sun Light) */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
        <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 50, flexShrink: 0 }}>Shading:</span>
        {(Object.keys(SHADING_PRESETS) as ShadingPreset[]).map(k => (
          <button
            key={k}
            className={`render-mode-btn ${shadingPreset === k ? 'active' : ''}`}
            onClick={() => applyShadingPreset(k)}
            title={SHADING_PRESETS[k].desc}
            style={{ fontSize: '10px', padding: '2px 6px' }}
          >
            {SHADING_PRESETS[k].label}
          </button>
        ))}
        <div className="toolbar-divider" style={{ margin: '0 2px' }} />
        <button
          className={`render-mode-btn ${lightDragMode ? 'active' : ''}`}
          onClick={() => setLightDragMode((v) => !v)}
          title="Drag on 3D view to change light direction (or hold Alt + drag anytime)"
          style={{ fontSize: '10px', padding: '2px 6px', color: lightDragMode || isDraggingLight ? '#ffd54f' : undefined }}
        >
          ☀ {sunEl}°/{sunAz}°
        </button>
        <div style={{ flex: 1 }} />
        <button
          className={`render-mode-btn ${showAdvanced ? 'active' : ''}`}
          onClick={() => setShowAdvanced(!showAdvanced)}
          title="Advanced shading, LAO, Volumetric Shadow & Light controls"
          style={{ fontSize: '10px', padding: '2px 6px' }}
        >
          ⚙
        </button>
      </div>

      {/* Advanced shading + volumetric lighting sliders (accessible even when tool deck is collapsed) */}
      {showAdvanced && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: '4px 0', borderTop: '1px solid var(--border)' }}>
          <SliderRow label="Ambient" value={ambient} min={0} max={1} step={0.01} onChange={(v) => handleShadingSlider('ambient', v)} />
          <SliderRow label="Diffuse" value={diffuse} min={0} max={1} step={0.01} onChange={(v) => handleShadingSlider('diffuse', v)} />
          <SliderRow label="Specular" value={specular} min={0} max={1} step={0.01} onChange={(v) => handleShadingSlider('specular', v)} />
          <SliderRow label="Shininess" value={specularPower} min={1} max={128} step={1} onChange={(v) => handleShadingSlider('specularPower', v)} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 65, flexShrink: 0 }}>Cavity AO</span>
            <button
              className={`render-mode-btn ${laoEnabled && vsb === 0 ? 'active' : ''}`}
              onClick={() => {
                const nextLao = !laoEnabled;
                setLaoEnabled(nextLao);
                const nextCfg = {
                  ...shadingStateRef.current,
                  lao: nextLao,
                  vsb: nextLao ? 0 : shadingStateRef.current.vsb,
                  ambient: nextLao && shadingStateRef.current.ambient < 0.05 ? 0.22 : shadingStateRef.current.ambient,
                };
                if (nextLao) {
                  setVsb(0);
                  if (ambient < 0.05) setAmbient(0.22);
                }
                applyShadingConfig(nextCfg);
              }}
              style={{ fontSize: '10px', padding: '1px 8px' }}
              title="VTK Local Ambient Occlusion (requires Vol Shadow = 0 and Ambient > 0)"
            >
              {laoEnabled && vsb === 0 ? 'LAO ON' : 'LAO OFF'}
            </button>
            <button
              className="render-mode-btn"
              onClick={() => {
                setSunEl(26);
                setSunAz(34);
                applySunLight(26, 34, true);
              }}
              style={{ fontSize: '10px', padding: '1px 6px', marginLeft: 'auto' }}
              title="Reset directional sun light to default (El 26° / Az 34°)"
            >
              Reset Sun
            </button>
          </div>
          {laoEnabled && vsb === 0 && (
            <SliderRow label="AO Rays" value={laoKernelSize} min={4} max={28} step={1} onChange={(v) => handleShadingSlider('laoKernelSize', v)} />
          )}
          <SliderRow label="Vol Shadow" value={vsb} min={0} max={0.95} step={0.05} onChange={(v) => handleShadingSlider('vsb', v)} />
          {vsb > 0 && (
            <SliderRow label="GI Reach" value={giReach} min={0.05} max={1} step={0.05} onChange={(v) => handleShadingSlider('giReach', v)} />
          )}
          <SliderRow label="Sun El" value={sunEl} min={-80} max={80} step={1} unit="°" onChange={(v) => { setSunEl(v); applySunLight(v, sunAz, true); }} />
          <SliderRow label="Sun Az" value={sunAz} min={-180} max={180} step={1} unit="°" onChange={(v) => { setSunAz(v); applySunLight(sunEl, v, true); }} />
          <SliderRow label="Quality" value={sampleQuality} min={0.25} max={2} step={0.05} onChange={handleSampleQuality} />
        </div>
      )}

      {panelExpanded && (<>

      {/* Scene presets + Tissue Visibility toggles */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 3, padding: '4px 0', borderTop: '1px solid var(--border)', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Scene:</span>
        {SCENE_PRESETS.map(sp => (
          <button
            key={sp.label}
            className="render-mode-btn"
            onClick={() => setScene(sp.vis)}
            title={sp.desc}
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600 }}
          >
            {sp.label}
          </button>
        ))}
        <div className="toolbar-divider" style={{ margin: '0 2px' }} />
        {TISSUE_LAYERS.map(layer => (
          <button
            key={layer.key}
            className={`render-mode-btn ${tissueVisibility[layer.key] ? 'active' : ''}`}
            onClick={() => toggleTissue(layer.key)}
            title={`${layer.label} — click to ${tissueVisibility[layer.key] ? 'hide' : 'show'}`}
            style={{
              fontSize: '10px',
              padding: '2px 8px',
              borderLeft: `3px solid ${layer.color}`,
              opacity: tissueVisibility[layer.key] ? 1 : 0.4,
            }}
          >
            {layer.label}
          </button>
        ))}
      </div>

      {/* DRR — X-ray fluoroscopy simulation (attenuation projection) */}
      <div style={{ padding: '4px 0', borderTop: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: drrEnabled ? 4 : 0, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>X-ray (DRR):</span>
          <button
            className={`render-mode-btn ${drrEnabled ? 'active' : ''}`}
            onClick={() => { const next = !drrEnabled; setDrrEnabled(next); applyDrr(next, drrExposure); }}
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600 }}
            title="Simulated X-ray fluoroscopy — attenuation projection (∫μ·dl). Rotate the 3D view for any angle."
          >
            {drrEnabled ? 'ON' : 'OFF'}
          </button>
        </div>
        {drrEnabled && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 52 }}>Exposure</span>
            <input type="range" min={0} max={1} step={0.01} value={drrExposure}
              onChange={(e) => { const v = Number(e.target.value); setDrrExposure(v); scheduleDrr(v); }}
              style={{ flex: 1, height: 3 }} />
            <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 30, textAlign: 'right' }}>{drrExposure.toFixed(2)}</span>
          </div>
        )}
      </div>

      {/* HU Window — KaloLumen-style live threshold isolation */}
      <div style={{ padding: '4px 0', borderTop: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: huCropEnabled ? 4 : 0, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>HU Window:</span>
          <button
            className={`render-mode-btn ${huCropEnabled ? 'active' : ''}`}
            onClick={() => { const next = !huCropEnabled; setHuCropEnabled(next); applyHuCrop(next, huCropMin, huCropMax, huGamma); }}
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600 }}
            title="Live HU threshold window — isolate structures and drag to update the 3D render in real time"
          >
            {huCropEnabled ? 'ON' : 'OFF'}
          </button>
          {/* Quick presets */}
          <button className="render-mode-btn" onClick={() => { setHuCropMin(100); setHuCropMax(500); setHuCropEnabled(true); applyHuCrop(true, 100, 500, huGamma); }}
            title="Heart only (contrast 100-500 HU)" style={{ fontSize: '10px', padding: '2px 6px' }}>Heart</button>
          <button className="render-mode-btn" onClick={() => { setHuCropMin(150); setHuCropMax(600); setHuCropEnabled(true); applyHuCrop(true, 150, 600, huGamma); }}
            title="Vessels (150-600 HU)" style={{ fontSize: '10px', padding: '2px 6px' }}>Vessels</button>
          <button className="render-mode-btn" onClick={() => { setHuCropMin(200); setHuCropMax(1500); setHuCropEnabled(true); applyHuCrop(true, 200, 1500, huGamma); }}
            title="Bone (200-1500 HU)" style={{ fontSize: '10px', padding: '2px 6px' }}>Bone</button>
          <button className="render-mode-btn" onClick={() => { setHuCropEnabled(false); applyHuCrop(false, 0, 0, huGamma); }}
            title="Reset — show all" style={{ fontSize: '10px', padding: '2px 6px' }}>Reset</button>
        </div>
        {huCropEnabled && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 42 }}>Lower</span>
              <input type="range" min={-1024} max={2000} value={huCropMin}
                onChange={(e) => { const v = Number(e.target.value); setHuCropMin(v); scheduleHuCrop(v, huCropMax, huGamma); }}
                style={{ flex: 1, height: 3 }} />
              <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 52, textAlign: 'right' }}>{huCropMin} HU</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 42 }}>Upper</span>
              <input type="range" min={-500} max={3071} value={huCropMax}
                onChange={(e) => { const v = Number(e.target.value); setHuCropMax(v); scheduleHuCrop(huCropMin, v, huGamma); }}
                style={{ flex: 1, height: 3 }} />
              <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 52, textAlign: 'right' }}>{huCropMax} HU</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 42 }}>Gamma</span>
              <input type="range" min={0.3} max={5} step={0.1} value={huGamma}
                onChange={(e) => { const v = Number(e.target.value); setHuGamma(v); scheduleHuCrop(huCropMin, huCropMax, v); }}
                style={{ flex: 1, height: 3 }} />
              <span style={{ fontSize: '10px', color: 'var(--text-muted)', width: 52, textAlign: 'right' }}>{huGamma.toFixed(1)}</span>
            </div>
          </div>
        )}
      </div>

      {/* Scalpel tool row — erase inside a drawn/rectangular region, or erase
          everything OUTSIDE a region to protect it. Depth scope is explicit:
          'front' stops at the air gap behind the frontmost structure, 'full'
          walks the whole ray (the old behaviour). */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '4px 0', borderTop: '1px solid var(--border)', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Scalpel:</span>
        <button
          className={`render-mode-btn ${scalpelMode === 'draw' ? 'active' : ''}`}
          onClick={() => setScalpelMode(scalpelMode === 'draw' ? 'off' : 'draw')}
          title="Erase the drawn region (freehand). Esc cancels. Depth: front structure only — switch to Full for the whole ray."
          style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600, color: scalpelMode === 'draw' ? '#ff3c3c' : undefined }}
        >
          {scalpelMode === 'draw' ? '[ Drawing… ]' : 'Erase'}
        </button>
        <button
          className={`render-mode-btn ${scalpelMode === 'rect' ? 'active' : ''}`}
          onClick={() => setScalpelMode(scalpelMode === 'rect' ? 'off' : 'rect')}
          title="Erase a rectangular region (drag a box). Esc cancels."
          style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600, color: scalpelMode === 'rect' ? '#ff3c3c' : undefined }}
        >
          {scalpelMode === 'rect' ? '[ Box… ]' : 'Rect'}
        </button>
        <button
          className={`render-mode-btn ${scalpelMode === 'protect' ? 'active' : ''}`}
          onClick={() => setScalpelMode(scalpelMode === 'protect' ? 'off' : 'protect')}
          title="Protect: draw the structure to KEEP — everything outside the drawn region is erased. Esc cancels."
          style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600, color: scalpelMode === 'protect' ? '#3ecf8e' : undefined }}
        >
          {scalpelMode === 'protect' ? '[ Protecting… ]' : 'Protect'}
        </button>
        <span className="toolbar-divider" style={{ margin: '0 2px' }} />
        <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Depth:</span>
        <button
          className={`render-mode-btn ${scalpelDepth === 'front' ? 'active' : ''}`}
          onClick={() => setScalpelDepth('front')}
          title="Front structure only: erase stops at the first air gap, so a rib is removed while the heart behind it is spared"
          style={{ fontSize: '10px', padding: '2px 6px' }}
        >
          Front
        </button>
        <button
          className={`render-mode-btn ${scalpelDepth === 'full' ? 'active' : ''}`}
          onClick={() => setScalpelDepth('full')}
          title="Full depth: erase along the entire ray — destructive behind the drawn region too (explicit choice)"
          style={{ fontSize: '10px', padding: '2px 6px' }}
        >
          Full
        </button>
        <span className="toolbar-divider" style={{ margin: '0 2px' }} />
        <button className="render-mode-btn" onClick={undoLastEdit}
          title="Undo the last erase operation (one step per operation)" style={{ fontSize: '10px', padding: '2px 8px' }}
          disabled={editDepth === 0}>Undo{editDepth > 0 ? ` (${editDepth})` : ''}</button>
        <button className="render-mode-btn" onClick={resetAllEdits}
          title="Reset all edits — restore the original volume" style={{ fontSize: '10px', padding: '2px 8px' }}
          disabled={!hasBaseline}>Reset all</button>
      </div>

      {/* Region Growing — seed-based 3D flood fill to isolate cardiac chambers */}
      <div style={{ padding: '4px 0', borderTop: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Isolate:</span>
          <button
            className={`render-mode-btn ${regionGrowMode === 'picking' ? 'active' : ''}`}
            onClick={() => {
              if (regionGrowMode === 'picking') { setRegionGrowMode('off'); setRegionGrowStatus(''); }
              else { setRegionGrowMode('picking'); setRegionGrowStatus('Click on 3D to place seed...'); }
            }}
            title="Click on the 3D volume to place a seed point, then region grow within HU range"
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600, color: regionGrowMode === 'picking' ? '#4fc3f7' : undefined }}
          >
            {regionGrowMode === 'picking' ? '[ Click to Seed... ]' : 'Seed'}
          </button>
          <button
            className="render-mode-btn"
            onClick={autoIsolate}
            title="Find the seed automatically — keeps the largest connected structure inside the HU range and erases the rest. Turn Crop on first: the aorta lies against the spine, so an unbounded grow follows the contrast onto the skeleton."
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600 }}
          >
            Auto
          </button>
          {/* Quick presets */}
          <button className="render-mode-btn" onClick={() => { setRegionGrowHuMin(200); setRegionGrowHuMax(500); }}
            title="Left atrium / ventricle — contrast blood pool (200-500 HU). Staying above 200 keeps the grow out of enhancing myocardium." style={{ fontSize: '10px', padding: '2px 6px' }}>LA</button>
          <button className="render-mode-btn" onClick={() => { setRegionGrowHuMin(250); setRegionGrowHuMax(600); }}
            title="Aorta / great vessels — brighter opacified lumen (250-600 HU)" style={{ fontSize: '10px', padding: '2px 6px' }}>Aorta</button>
          <button className="render-mode-btn" onClick={() => { setRegionGrowHuMin(500); setRegionGrowHuMax(2000); }}
            title="Bone only (500-2000 HU)" style={{ fontSize: '10px', padding: '2px 6px' }}>Bone</button>
          <button className="render-mode-btn" onClick={undoLastEdit}
            title="Undo — revert the last editing operation (scalpel + isolate share the history)" style={{ fontSize: '10px', padding: '2px 6px' }}
            disabled={editDepth === 0}>Undo</button>
        </div>
        {/* HU range sliders */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 3 }}>
          <span style={{ fontSize: '9px', color: 'var(--text-muted)', width: 24 }}>Min</span>
          <input type="range" min={-500} max={1500} value={regionGrowHuMin}
            onChange={(e) => setRegionGrowHuMin(Number(e.target.value))}
            style={{ flex: 1, height: 2 }} />
          <span style={{ fontSize: '9px', color: 'var(--text-muted)', width: 45, textAlign: 'right' }}>{regionGrowHuMin}</span>
          <span style={{ fontSize: '9px', color: 'var(--text-muted)', width: 24 }}>Max</span>
          <input type="range" min={0} max={3071} value={regionGrowHuMax}
            onChange={(e) => setRegionGrowHuMax(Number(e.target.value))}
            style={{ flex: 1, height: 2 }} />
          <span style={{ fontSize: '9px', color: 'var(--text-muted)', width: 45, textAlign: 'right' }}>{regionGrowHuMax}</span>
        </div>
        {regionGrowStatus && (
          <div style={{ fontSize: '10px', color: regionGrowStatus.includes('Isolated') ? '#4caf50' : 'var(--text-muted)', marginTop: 2, padding: '2px 4px' }}>
            {regionGrowStatus}
          </div>
        )}
      </div>

      {/* Crop — bounding box to hide chest wall / spine / ribs */}
      <div style={{ padding: '4px 0', borderTop: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: clipEnabled ? 4 : 0, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Crop:</span>
          <button
            className={`render-mode-btn ${clipEnabled ? 'active' : ''}`}
            onClick={() => { const next = !clipEnabled; setClipEnabled(next); applyClipBox(next, clipBox); }}
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600 }}
          >
            {clipEnabled ? 'ON' : 'OFF'}
          </button>
          <button className="render-mode-btn" onClick={() => {
            const b = { xMin: 15, xMax: 85, yMin: 5, yMax: 70, zMin: 25, zMax: 90 };
            setClipBox(b); setClipEnabled(true); applyClipBox(true, b);
          }} style={{ fontSize: '10px', padding: '2px 6px' }} title="Crop to center — remove chest wall">Center</button>
          <button className="render-mode-btn" onClick={() => {
            // LPS: Y+ = posterior (heart is anterior = low Y%), Z+ = superior (heart is upper chest = high Z%)
            const b = { xMin: 25, xMax: 80, yMin: 0, yMax: 55, zMin: 50, zMax: 90 };
            setClipBox(b); setClipEnabled(true); applyClipBox(true, b);
          }} style={{ fontSize: '10px', padding: '2px 6px' }} title="Isolate heart region (anterior, upper chest)">Heart</button>
          <button className="render-mode-btn" onClick={prepHeartWorkflow}
            title="One-click heart workflow: crop to the heart region + HU window 100–500 HU + front-depth scalpel. Then erase leftover ribs/sternum with Scalpel; Undo / Reset all are always available."
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600 }}
          >Heart Prep</button>
          <button className="render-mode-btn" onClick={() => {
            const b = { xMin: 0, xMax: 100, yMin: 0, yMax: 100, zMin: 0, zMax: 100 };
            setClipBox(b); setClipEnabled(false); applyClipBox(false, b);
            setHeartPrepStatus(null);
          }} style={{ fontSize: '10px', padding: '2px 6px' }}>Reset</button>
        </div>
        {heartPrepStatus && (
          <div style={{ fontSize: '10px', color: '#4caf50', marginTop: 2, padding: '2px 4px' }}>
            {heartPrepStatus}
          </div>
        )}
        {clipEnabled && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {/* Anatomical labels (LPS): +X = Left, +Y = Posterior, +Z = Superior.
                Min bound = the low-coordinate anatomical side, Max = the high side. */}
            {([
              { key: 'xMin', label: 'Right →' },
              { key: 'xMax', label: '→ Left' },
              { key: 'yMin', label: 'Ant →' },
              { key: 'yMax', label: '→ Post' },
              { key: 'zMin', label: 'Inf →' },
              { key: 'zMax', label: '→ Sup' },
            ] as const).map(({ key, label }) => (
              <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ fontSize: '9px', color: 'var(--text-muted)', width: 40, textAlign: 'right' }} title={key}>{label}</span>
                <input type="range" min={0} max={100} value={clipBox[key]}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    // Bounds must never invert (min > max would clip the whole
                    // volume away). Push the opposite bound instead of crossing.
                    const oppositeKey = { xMin: 'xMax', xMax: 'xMin', yMin: 'yMax', yMax: 'yMin', zMin: 'zMax', zMax: 'zMin' }[key] as keyof typeof clipBox;
                    const next = { ...clipBox, [key]: v };
                    next[oppositeKey] = key.endsWith('Min')
                      ? Math.max(next[oppositeKey], v)
                      : Math.min(next[oppositeKey], v);
                    setClipBox(next);
                    scheduleClipBox(next);
                  }}
                  style={{ flex: 1, height: 2 }} />
                <span style={{ fontSize: '9px', color: 'var(--text-muted)', width: 24 }}>{clipBox[key]}%</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Export STL — surface of the thresholded / cropped region */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '4px 0', borderTop: '1px solid var(--border)', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Mesh:</span>
        <button
          className="render-mode-btn"
          onClick={exportStl}
          disabled={stlBusy}
          title="Export the current HU window / cropped region as a binary STL surface (marching cubes)"
          style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600 }}
        >
          {stlBusy ? 'Exporting…' : 'Export STL'}
        </button>
        {stlStatus && (
          <span style={{ fontSize: '10px', color: stlStatus.startsWith('Exported') ? '#4caf50' : 'var(--text-muted)' }}>
            {stlStatus}
          </span>
        )}
      </div>

      {/* 3D surface measurement */}
      <div style={{ padding: '4px 0', borderTop: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Measure:</span>
          <button
            className={`render-mode-btn ${measureMode === 'distance' ? 'active' : ''}`}
            onClick={() => { measurePendingRef.current = []; setMeasureMode(measureMode === 'distance' ? 'off' : 'distance'); }}
            title="Click two points on the 3D surface to measure distance (mm)"
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600, color: measureMode === 'distance' ? '#4fc3f7' : undefined }}
          >
            {measureMode === 'distance' ? '[ Pick 2… ]' : 'Distance'}
          </button>
          <button
            className={`render-mode-btn ${measureMode === 'angle' ? 'active' : ''}`}
            onClick={() => { measurePendingRef.current = []; setMeasureMode(measureMode === 'angle' ? 'off' : 'angle'); }}
            title="Click three points (A, vertex, B) to measure angle (°)"
            style={{ fontSize: '10px', padding: '2px 8px', fontWeight: 600, color: measureMode === 'angle' ? '#4fc3f7' : undefined }}
          >
            {measureMode === 'angle' ? '[ Pick 3… ]' : 'Angle'}
          </button>
          <button className="render-mode-btn" onClick={clearMeasurements}
            title="Clear all measurements for this series" style={{ fontSize: '10px', padding: '2px 6px' }}
            disabled={measurements.length === 0}>Clear</button>
        </div>
        {measurements.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, marginTop: 3 }}>
            {measurements.map((m, i) => (
              <div key={m.id} style={{ fontSize: '10px', color: 'var(--text-muted)', display: 'flex', gap: 6 }}>
                <span style={{ color: '#4fc3f7' }}>{m.kind === 'distance' ? '↔' : '∠'}</span>
                <span>{formatMeasurement(m)}</span>
                <span style={{ opacity: 0.5 }}>#{i + 1}</span>
              </div>
            ))}
            <span style={{ fontSize: '9px', color: 'var(--text-muted)', opacity: 0.6 }}>Saved with this series</span>
          </div>
        )}
      </div>

      {/* C-arm angle display + quick angle views */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 0', borderTop: '1px solid var(--border)' }}>
        <span style={{ fontSize: '11px', color: 'var(--text-muted)', flexShrink: 0 }}>Angle:</span>
        {cameraAngle && (
          <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--accent)', flexShrink: 0 }}>
            {cameraAngle.laoRao} / {cameraAngle.cranCaud}
          </span>
        )}
        <div style={{ flex: 1 }} />
        <button className="render-mode-btn" onClick={() => setAngleView(0, 0)} title="AP view">AP</button>
        <button className="render-mode-btn" onClick={() => setAngleView(30, 0)} title="LAO 30°">LAO30</button>
        <button className="render-mode-btn" onClick={() => setAngleView(-30, 0)} title="RAO 30°">RAO30</button>
        <button className="render-mode-btn" onClick={() => setAngleView(0, 30)} title="Cranial 30°">Cr30</button>
        <button className="render-mode-btn" onClick={() => setAngleView(0, -30)} title="Caudal 30°">Ca30</button>
        <button className="render-mode-btn" onClick={() => setAngleView(90, 0)} title="Left lateral">LAT</button>
      </div>

      {/* 3D Orientation presets */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 3, padding: '4px 0', borderTop: '1px solid var(--border)', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '10px', color: 'var(--text-muted)', flexShrink: 0 }}>Orient:</span>
        <button className="render-mode-btn" onClick={() => setOrientationView('anterior')} title="Anterior view" style={{ fontSize: '10px', padding: '2px 6px' }}>Ant</button>
        <button className="render-mode-btn" onClick={() => setOrientationView('posterior')} title="Posterior view" style={{ fontSize: '10px', padding: '2px 6px' }}>Post</button>
        <button className="render-mode-btn" onClick={() => setOrientationView('left')} title="Left view" style={{ fontSize: '10px', padding: '2px 6px' }}>Left</button>
        <button className="render-mode-btn" onClick={() => setOrientationView('right')} title="Right view" style={{ fontSize: '10px', padding: '2px 6px' }}>Right</button>
        <button className="render-mode-btn" onClick={() => setOrientationView('superior')} title="Superior view" style={{ fontSize: '10px', padding: '2px 6px' }}>Sup</button>
        <button className="render-mode-btn" onClick={() => setOrientationView('inferior')} title="Inferior view" style={{ fontSize: '10px', padding: '2px 6px' }}>Inf</button>
      </div>

      </>)}
    </div>
  );
}
