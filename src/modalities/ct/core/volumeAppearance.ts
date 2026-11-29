/**
 * Snapshot / restore of a VTK volume actor's look.
 *
 * Swapping the volume a viewport renders (raw ↔ smoothed) rebuilds the actor
 * from the preset defaults, which would throw away everything the user has set
 * up: tissue toggles, the HU window, DRR, the crop box. Capturing the transfer
 * functions before the swap and replaying them afterwards keeps the swap
 * invisible — the only thing that changes is which voxels are being sampled.
 */

export interface GradientOpacityRamp {
  minimumValue: number;
  minimumOpacity: number;
  maximumValue: number;
  maximumOpacity: number;
}

/**
 * Edge-enhancing gradient opacity string for Cornerstone `applyPreset`:
 * `4 <minGrad> <minOp> <maxGrad> <maxOp>`.
 * Suppresses low-gradient CT speckle haze inside homogeneous blood/air (<8 HU)
 * while keeping endocardial, vascular, and cortical boundaries crisp (>=65 HU).
 */
export const EDGE_ENHANCING_GRADIENT_OPACITY = '4 8 0.08 65 1.0';

export interface SunAngles {
  elevation: number;
  azimuth: number;
}

/** Clamp elevation to [-89, 89] deg and wrap azimuth into [-180, 180] deg. */
export function clampSunAngles(elevation: number, azimuth: number): SunAngles {
  const el = Math.max(-89, Math.min(89, Number.isFinite(elevation) ? elevation : 25));
  let az = Number.isFinite(azimuth) ? azimuth : 32;
  az = ((((az + 180) % 360) + 360) % 360) - 180;
  return { elevation: el, azimuth: az };
}

/**
 * Unit camera-space light position matching VTK `vtkLight.setDirectionAngle(el, az)`:
 * camera looks from +Z toward origin (0,0,0) with +X right and +Y up.
 */
export function sunAnglesToLightPosition(elevation: number, azimuth: number): [number, number, number] {
  const { elevation: el, azimuth: az } = clampSunAngles(elevation, azimuth);
  const elRad = (el * Math.PI) / 180;
  const azRad = (az * Math.PI) / 180;
  return [
    Math.cos(elRad) * Math.sin(azRad),
    Math.sin(elRad),
    Math.cos(elRad) * Math.cos(azRad),
  ];
}

export interface VolumeAppearance {
  /** Scalar opacity control points as `[value, opacity]`. */
  opacityPoints: [number, number][];
  /** Colour control points as `[value, r, g, b]`. */
  colorPoints: [number, number, number, number][];
  useGradientOpacity: boolean;
  gradientOpacity: GradientOpacityRamp | null;
  shade: boolean;
  ambient: number;
  diffuse: number;
  specular: number;
  specularPower: number;
  volumetricScatteringBlending: number;
  globalIlluminationReach: number;
  anisotropy: number;
  localAmbientOcclusion: boolean;
  laoKernelSize: number;
  laoKernelRadius: number;
  volumeShadowSamplingDistFactor: number | null;
  interpolationType: number | null;
  /** Crop planes, carried over as the same vtkPlane instances. */
  clippingPlanes: unknown[];
}

type AnyActor = {
  getProperty?: () => any;
  getMapper?: () => any;
};

/** Read a vtkPiecewiseFunction into plain `[value, opacity]` pairs. */
function readPiecewise(fn: any): [number, number][] {
  const points: [number, number][] = [];
  if (!fn?.getSize || !fn?.getNodeValue) return points;
  const node: number[] = [0, 0, 0, 0];
  for (let i = 0; i < fn.getSize(); i++) {
    fn.getNodeValue(i, node);
    points.push([node[0], node[1]]);
  }
  return points;
}

/** Read a vtkColorTransferFunction into plain `[value, r, g, b]` tuples. */
function readColor(fn: any): [number, number, number, number][] {
  const points: [number, number, number, number][] = [];
  if (!fn?.getSize || !fn?.getNodeValue) return points;
  const node: number[] = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < fn.getSize(); i++) {
    fn.getNodeValue(i, node);
    points.push([node[0], node[1], node[2], node[3]]);
  }
  return points;
}

export function captureVolumeAppearance(actor: AnyActor | undefined | null): VolumeAppearance | null {
  const property = actor?.getProperty?.();
  if (!property) return null;

  const opacityPoints = readPiecewise(property.getScalarOpacity?.(0));
  const colorPoints = readColor(property.getRGBTransferFunction?.(0));
  if (!opacityPoints.length && !colorPoints.length) return null;

  const useGradientOpacity = property.getUseGradientOpacity?.(0) ?? false;

  const mapper = actor?.getMapper?.();
  return {
    opacityPoints,
    colorPoints,
    useGradientOpacity,
    gradientOpacity: useGradientOpacity
      ? {
          minimumValue: property.getGradientOpacityMinimumValue?.(0) ?? 0,
          minimumOpacity: property.getGradientOpacityMinimumOpacity?.(0) ?? 0,
          maximumValue: property.getGradientOpacityMaximumValue?.(0) ?? 255,
          maximumOpacity: property.getGradientOpacityMaximumOpacity?.(0) ?? 1,
        }
      : null,
    shade: property.getShade?.() ?? true,
    ambient: property.getAmbient?.() ?? 0.1,
    diffuse: property.getDiffuse?.() ?? 0.9,
    specular: property.getSpecular?.() ?? 0.2,
    specularPower: property.getSpecularPower?.() ?? 10,
    volumetricScatteringBlending: property.getVolumetricScatteringBlending?.() ?? 0,
    globalIlluminationReach: property.getGlobalIlluminationReach?.() ?? 0,
    anisotropy: property.getAnisotropy?.() ?? 0,
    localAmbientOcclusion: property.getLocalAmbientOcclusion?.() ?? false,
    laoKernelSize: property.getLAOKernelSize?.() ?? 15,
    laoKernelRadius: property.getLAOKernelRadius?.() ?? 7,
    volumeShadowSamplingDistFactor: mapper?.getVolumeShadowSamplingDistFactor?.() ?? null,
    interpolationType: property.getInterpolationType?.() ?? null,
    clippingPlanes: mapper?.getClippingPlanes?.() ?? [],
  };
}

export function restoreVolumeAppearance(
  actor: AnyActor | undefined | null,
  appearance: VolumeAppearance | null
): void {
  const property = actor?.getProperty?.();
  if (!property || !appearance) return;

  const opacityFn = property.getScalarOpacity?.(0);
  if (opacityFn?.removeAllPoints && appearance.opacityPoints.length) {
    opacityFn.removeAllPoints();
    for (const [value, opacity] of appearance.opacityPoints) opacityFn.addPoint(value, opacity);
  }

  const colorFn = property.getRGBTransferFunction?.(0);
  if (colorFn?.removeAllPoints && appearance.colorPoints.length) {
    colorFn.removeAllPoints();
    for (const [value, r, g, b] of appearance.colorPoints) colorFn.addRGBPoint(value, r, g, b);
  }

  property.setUseGradientOpacity?.(0, appearance.useGradientOpacity);
  if (appearance.gradientOpacity) {
    const { minimumValue, minimumOpacity, maximumValue, maximumOpacity } = appearance.gradientOpacity;
    property.setGradientOpacityMinimumValue?.(0, minimumValue);
    property.setGradientOpacityMinimumOpacity?.(0, minimumOpacity);
    property.setGradientOpacityMaximumValue?.(0, maximumValue);
    property.setGradientOpacityMaximumOpacity?.(0, maximumOpacity);
  }

  property.setShade?.(appearance.shade);
  property.setAmbient?.(appearance.ambient);
  property.setDiffuse?.(appearance.diffuse);
  property.setSpecular?.(appearance.specular);
  property.setSpecularPower?.(appearance.specularPower);
  property.setVolumetricScatteringBlending?.(appearance.volumetricScatteringBlending);
  property.setGlobalIlluminationReach?.(appearance.globalIlluminationReach);
  property.setAnisotropy?.(appearance.anisotropy);
  property.setLocalAmbientOcclusion?.(appearance.localAmbientOcclusion);
  property.setLAOKernelSize?.(appearance.laoKernelSize);
  property.setLAOKernelRadius?.(appearance.laoKernelRadius);
  if (appearance.interpolationType !== null) {
    property.setInterpolationType?.(appearance.interpolationType);
  }

  const mapper = actor?.getMapper?.();
  if (appearance.volumeShadowSamplingDistFactor !== null) {
    mapper?.setVolumeShadowSamplingDistFactor?.(appearance.volumeShadowSamplingDistFactor);
  }
  if (mapper?.removeAllClippingPlanes) {
    mapper.removeAllClippingPlanes();
    for (const plane of appearance.clippingPlanes) mapper.addClippingPlane?.(plane);
  }

  property.modified?.();
}
