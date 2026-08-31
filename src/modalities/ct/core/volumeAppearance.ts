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
    interpolationType: property.getInterpolationType?.() ?? null,
    clippingPlanes: actor?.getMapper?.()?.getClippingPlanes?.() ?? [],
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
  if (appearance.interpolationType !== null) {
    property.setInterpolationType?.(appearance.interpolationType);
  }

  const mapper = actor?.getMapper?.();
  if (mapper?.removeAllClippingPlanes) {
    mapper.removeAllClippingPlanes();
    for (const plane of appearance.clippingPlanes) mapper.addClippingPlane?.(plane);
  }

  property.modified?.();
}
