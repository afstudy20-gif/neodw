import { describe, expect, it } from 'vitest';
import {
  anglesToPlaneNormal,
  createDefaultSectionPlanes,
  m4Invert,
  m4LookAt,
  m4Multiply,
  m4Perspective,
  mprCameraToSectionPlane,
  resolveLayerClipPlanes,
  sectionPlaneToEquation,
  transformDirByMat4Transpose,
} from './lumenTypes';
import { orientationPresetMatrix } from './LumenWebGL2Renderer';

describe('lumen3d geometry, section planes, and camera math', () => {
  it('computes per-layer clip equations accurately and respects layer targeting + flip', () => {
    const center: [number, number, number] = [10, 20, 30];
    const slots = createDefaultSectionPlanes();
    slots[0].enabled = true; // target: 'soft', normal [0, 1, 0], offset 0
    slots[0].offsetMm = 5;
    slots[1].enabled = true; // target: 'contrast', normal [0, 1, 0], offset -15
    slots[2].enabled = true; // target: 'all', normal [0, 0, -1], offset 0

    const softPlanes = resolveLayerClipPlanes(slots, 'soft', center);
    const contrastPlanes = resolveLayerClipPlanes(slots, 'contrast', center);
    const bonePlanes = resolveLayerClipPlanes(slots, 'bone', center);

    expect(softPlanes).toHaveLength(2);     // slot 0 + slot 2
    expect(contrastPlanes).toHaveLength(2); // slot 1 + slot 2
    expect(bonePlanes).toHaveLength(1);     // slot 2 only

    // Plane 0 sits at y = 20 + 5 = 25, keeping y >= 25
    const eq = sectionPlaneToEquation(slots[0], center);
    expect(eq[0] * 10 + eq[1] * 25 + eq[2] * 30 + eq[3]).toBeCloseTo(0, 6);
    expect(eq[0] * 10 + eq[1] * 30 + eq[2] * 30 + eq[3]).toBeGreaterThan(0); // kept
    expect(eq[0] * 10 + eq[1] * 20 + eq[2] * 30 + eq[3]).toBeLessThan(0);    // clipped

    // Flipping reverses kept/clipped half-spaces
    const flipped = sectionPlaneToEquation({ ...slots[0], flip: true }, center);
    expect(flipped[0] * 10 + flipped[1] * 30 + flipped[2] * 30 + flipped[3]).toBeLessThan(0);
    expect(flipped[0] * 10 + flipped[1] * 20 + flipped[2] * 30 + flipped[3]).toBeGreaterThan(0);
  });

  it('converts Cornerstone MPR camera slice (axial & oblique) into exact 3D section plane', () => {
    const center: [number, number, number] = [0, 0, 100];
    const res = mprCameraToSectionPlane([0, 0, 1], [12, -5, 132], center);
    expect(res.normal).toEqual([0, 0, 1]);
    expect(res.offsetMm).toBeCloseTo(32, 5);
    expect(res.elevationDeg).toBe(90);

    // Oblique plane: point at focalPoint must lie strictly on the resulting plane equation
    const obliqueFocal: [number, number, number] = [15, -10, 118];
    const oblique = mprCameraToSectionPlane([1, 1, 0], obliqueFocal, center);
    const eq = sectionPlaneToEquation(
      {
        id: 0,
        enabled: true,
        target: 'all',
        normal: oblique.normal,
        offsetMm: oblique.offsetMm,
        azimuthDeg: oblique.azimuthDeg,
        elevationDeg: oblique.elevationDeg,
        flip: false,
        linkedMpr: 'axial',
      },
      center,
    );
    const signedDist =
      eq[0] * obliqueFocal[0] + eq[1] * obliqueFocal[1] + eq[2] * obliqueFocal[2] + eq[3];
    expect(signedDist).toBeCloseTo(0, 5);
  });

  it('inverts perspective matrices cleanly for SSAO depth reconstruction', () => {
    const proj = m4Perspective((40 * Math.PI) / 180, 16 / 9, 1.0, 1000.0);
    const inv = m4Invert(proj);
    const prod = m4Multiply(proj, inv);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        expect(prod[c * 4 + r]).toBeCloseTo(r === c ? 1 : 0, 4);
      }
    }
  });

  it('produces unit normals for plane angles and valid orthonormal AP orientation', () => {
    const n = anglesToPlaneNormal(35, 22);
    expect(Math.hypot(n[0], n[1], n[2])).toBeCloseTo(1, 6);

    const ap = orientationPresetMatrix('anterior');
    // In DICOM LPS AP view: view +Z (toward viewer) maps to world -Y (Anterior)
    const worldTowardViewer = transformDirByMat4Transpose(ap, [0, 0, 1]);
    expect(worldTowardViewer[0]).toBeCloseTo(0, 5);
    expect(worldTowardViewer[1]).toBeCloseTo(-1, 5);
    expect(worldTowardViewer[2]).toBeCloseTo(0, 5);

    const look = m4LookAt([0, 0, 10], [0, 0, 0], [0, 1, 0]);
    expect(look[14]).toBeCloseTo(-10, 5);
  });
});
