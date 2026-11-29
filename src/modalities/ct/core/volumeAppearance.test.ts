import { describe, expect, it } from 'vitest';
import {
  EDGE_ENHANCING_GRADIENT_OPACITY,
  captureVolumeAppearance,
  clampSunAngles,
  restoreVolumeAppearance,
  sunAnglesToLightPosition,
} from './volumeAppearance';

function makeMockActor() {
  const opacityNodes: [number, number][] = [[-1024, 0], [200, 0.5], [600, 0.8]];
  const colorNodes: [number, number, number, number][] = [[-1024, 0, 0, 0], [300, 1, 0.9, 0.85]];
  const state = {
    useGradientOpacity: true,
    gradMinVal: 8,
    gradMinOp: 0.08,
    gradMaxVal: 65,
    gradMaxOp: 1.0,
    shade: true,
    ambient: 0.22,
    diffuse: 0.78,
    specular: 0.65,
    specularPower: 64,
    vsb: 0.45,
    giReach: 0.6,
    anisotropy: 0.25,
    lao: true,
    laoSize: 16,
    laoRadius: 6,
    vsDistFactor: 3.0,
    interp: 1,
    modifiedCalls: 0,
    planes: [{ id: 'p1' }] as unknown[],
  };

  const opacityFn = {
    getSize: () => opacityNodes.length,
    getNodeValue: (i: number, out: number[]) => {
      out[0] = opacityNodes[i][0];
      out[1] = opacityNodes[i][1];
    },
    removeAllPoints: () => { opacityNodes.length = 0; },
    addPoint: (v: number, o: number) => { opacityNodes.push([v, o]); },
  };
  const colorFn = {
    getSize: () => colorNodes.length,
    getNodeValue: (i: number, out: number[]) => {
      out[0] = colorNodes[i][0];
      out[1] = colorNodes[i][1];
      out[2] = colorNodes[i][2];
      out[3] = colorNodes[i][3];
    },
    removeAllPoints: () => { colorNodes.length = 0; },
    addRGBPoint: (v: number, r: number, g: number, b: number) => { colorNodes.push([v, r, g, b]); },
  };

  const property = {
    getScalarOpacity: () => opacityFn,
    getRGBTransferFunction: () => colorFn,
    getUseGradientOpacity: () => state.useGradientOpacity,
    getGradientOpacityMinimumValue: () => state.gradMinVal,
    getGradientOpacityMinimumOpacity: () => state.gradMinOp,
    getGradientOpacityMaximumValue: () => state.gradMaxVal,
    getGradientOpacityMaximumOpacity: () => state.gradMaxOp,
    getShade: () => state.shade,
    getAmbient: () => state.ambient,
    getDiffuse: () => state.diffuse,
    getSpecular: () => state.specular,
    getSpecularPower: () => state.specularPower,
    getVolumetricScatteringBlending: () => state.vsb,
    getGlobalIlluminationReach: () => state.giReach,
    getAnisotropy: () => state.anisotropy,
    getLocalAmbientOcclusion: () => state.lao,
    getLAOKernelSize: () => state.laoSize,
    getLAOKernelRadius: () => state.laoRadius,
    getInterpolationType: () => state.interp,
    setUseGradientOpacity: (_i: number, v: boolean) => { state.useGradientOpacity = v; },
    setGradientOpacityMinimumValue: (_i: number, v: number) => { state.gradMinVal = v; },
    setGradientOpacityMinimumOpacity: (_i: number, v: number) => { state.gradMinOp = v; },
    setGradientOpacityMaximumValue: (_i: number, v: number) => { state.gradMaxVal = v; },
    setGradientOpacityMaximumOpacity: (_i: number, v: number) => { state.gradMaxOp = v; },
    setShade: (v: boolean) => { state.shade = v; },
    setAmbient: (v: number) => { state.ambient = v; },
    setDiffuse: (v: number) => { state.diffuse = v; },
    setSpecular: (v: number) => { state.specular = v; },
    setSpecularPower: (v: number) => { state.specularPower = v; },
    setVolumetricScatteringBlending: (v: number) => { state.vsb = v; },
    setGlobalIlluminationReach: (v: number) => { state.giReach = v; },
    setAnisotropy: (v: number) => { state.anisotropy = v; },
    setLocalAmbientOcclusion: (v: boolean) => { state.lao = v; },
    setLAOKernelSize: (v: number) => { state.laoSize = v; },
    setLAOKernelRadius: (v: number) => { state.laoRadius = v; },
    setInterpolationType: (v: number) => { state.interp = v; },
    modified: () => { state.modifiedCalls += 1; },
  };

  const mapper = {
    getClippingPlanes: () => [...state.planes],
    removeAllClippingPlanes: () => { state.planes = []; },
    addClippingPlane: (p: unknown) => { state.planes.push(p); },
    getVolumeShadowSamplingDistFactor: () => state.vsDistFactor,
    setVolumeShadowSamplingDistFactor: (v: number) => { state.vsDistFactor = v; },
  };

  return {
    actor: {
      getProperty: () => property,
      getMapper: () => mapper,
    },
    state,
    opacityNodes,
    colorNodes,
  };
}

describe('volumeAppearance', () => {
  it('captures and restores LAO, volumetric scattering, gradient opacity, and shadow sampling', () => {
    const src = makeMockActor();
    const snap = captureVolumeAppearance(src.actor);
    expect(snap).not.toBeNull();
    expect(snap?.volumetricScatteringBlending).toBeCloseTo(0.45);
    expect(snap?.globalIlluminationReach).toBeCloseTo(0.6);
    expect(snap?.anisotropy).toBeCloseTo(0.25);
    expect(snap?.localAmbientOcclusion).toBe(true);
    expect(snap?.laoKernelSize).toBe(16);
    expect(snap?.laoKernelRadius).toBe(6);
    expect(snap?.volumeShadowSamplingDistFactor).toBeCloseTo(3.0);

    const dst = makeMockActor();
    dst.state.vsb = 0;
    dst.state.giReach = 0;
    dst.state.anisotropy = 0;
    dst.state.lao = false;
    dst.state.laoSize = 5;
    dst.state.laoRadius = 2;
    dst.state.vsDistFactor = 5.0;
    dst.state.planes = [];

    restoreVolumeAppearance(dst.actor, snap);
    expect(dst.state.vsb).toBeCloseTo(0.45);
    expect(dst.state.giReach).toBeCloseTo(0.6);
    expect(dst.state.anisotropy).toBeCloseTo(0.25);
    expect(dst.state.lao).toBe(true);
    expect(dst.state.laoSize).toBe(16);
    expect(dst.state.laoRadius).toBe(6);
    expect(dst.state.vsDistFactor).toBeCloseTo(3.0);
    expect(dst.state.planes).toHaveLength(1);
    expect(dst.state.modifiedCalls).toBe(1);
  });

  it('clamps and wraps sun elevation/azimuth angles and produces unit vectors', () => {
    expect(clampSunAngles(120, 200)).toEqual({ elevation: 89, azimuth: -160 });
    expect(clampSunAngles(-100, -190)).toEqual({ elevation: -89, azimuth: 170 });

    const [x0, y0, z0] = sunAnglesToLightPosition(0, 0);
    expect(x0).toBeCloseTo(0);
    expect(y0).toBeCloseTo(0);
    expect(z0).toBeCloseTo(1);

    const [x, y, z] = sunAnglesToLightPosition(28, 35);
    const len = Math.hypot(x, y, z);
    expect(len).toBeCloseTo(1, 6);
    expect(x).toBeGreaterThan(0);
    expect(y).toBeGreaterThan(0);
    expect(z).toBeGreaterThan(0);
  });

  it('formats gradient opacity as the 4-value ramp expected by Cornerstone applyPreset', () => {
    const parts = EDGE_ENHANCING_GRADIENT_OPACITY.split(' ').map(Number);
    expect(parts[0]).toBe(4);
    expect(parts).toHaveLength(5);
    expect(parts[2]).toBeLessThan(parts[4]);
  });
});
