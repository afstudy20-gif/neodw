/**
 * Types, clinical multi-layer presets, section-plane geometry, and column-major
 * 4×4 matrix math for the KaloLumen-style WebGL2 multi-layer surface renderer.
 */

export type LumenLayerId = 'contrast' | 'soft' | 'bone' | 'skin';

export interface LumenLayerConfig {
  id: LumenLayerId;
  label: string;
  enabled: boolean;
  lowerHU: number;
  upperHU: number;
  /** Linear-ish RGB color (0..1) */
  color: [number, number, number];
  /** Surface roughness (0.08 = glossy, 0.85 = matte) */
  roughness: number;
  /** Wet mucosal clearcoat specular strength (0..1) */
  wetness: number;
  /** Layer opacity (0.15..1.0); <0.99 renders as translucent overlay */
  opacity: number;
}

export interface SectionPlaneSlot {
  id: number;
  enabled: boolean;
  /** Which layer(s) this section plane cuts: 'all' or a specific layer id */
  target: 'all' | LumenLayerId;
  /** Unit normal in world (DICOM LPS) coordinates; points toward KEPT half-space */
  normal: [number, number, number];
  /** Signed distance offset in mm from the volume center along `normal` */
  offsetMm: number;
  /** Euler orientation helpers (degrees) for manual oblique adjustment */
  azimuthDeg: number;
  elevationDeg: number;
  /** Flip kept side */
  flip: boolean;
  /** Optional linked MPR viewport id ('axial' | 'coronal' | 'sagittal') for live sync */
  linkedMpr: 'none' | 'axial' | 'coronal' | 'sagittal';
}

export interface LumenPreset {
  key: 'cardiac' | 'vascular' | 'head' | 'bone';
  label: string;
  description: string;
  layers: LumenLayerConfig[];
}

export const LUMEN_PRESETS: LumenPreset[] = [
  {
    key: 'cardiac',
    label: 'Cardiac Lumen',
    description: 'Dual-layer contrast lumen (ivory) + myocardium/soft tissue (terracotta) for hollow chamber & coronary cutaway',
    layers: [
      {
        id: 'contrast',
        label: 'Contrast / Lumen',
        enabled: true,
        lowerHU: 185,
        upperHU: 950,
        color: [0.93, 0.91, 0.88],
        roughness: 0.28,
        wetness: 0.72,
        opacity: 1.0,
      },
      {
        id: 'soft',
        label: 'Myocardium / Soft',
        enabled: true,
        lowerHU: 45,
        upperHU: 175,
        color: [0.76, 0.36, 0.30],
        roughness: 0.44,
        wetness: 0.82,
        opacity: 1.0,
      },
      {
        id: 'bone',
        label: 'Bone / Calcium',
        enabled: false,
        lowerHU: 550,
        upperHU: 3071,
        color: [0.92, 0.88, 0.78],
        roughness: 0.48,
        wetness: 0.25,
        opacity: 1.0,
      },
      {
        id: 'skin',
        label: 'Skin / Outer',
        enabled: false,
        lowerHU: -250,
        upperHU: 40,
        color: [0.80, 0.74, 0.69],
        roughness: 0.68,
        wetness: 0.12,
        opacity: 1.0,
      },
    ],
  },
  {
    key: 'vascular',
    label: 'Vascular + Organs',
    description: 'Contrast vessels & skeleton + abdominal soft organs',
    layers: [
      {
        id: 'contrast',
        label: 'Contrast / Vessels',
        enabled: true,
        lowerHU: 150,
        upperHU: 1150,
        color: [0.94, 0.93, 0.90],
        roughness: 0.26,
        wetness: 0.68,
        opacity: 1.0,
      },
      {
        id: 'soft',
        label: 'Soft Organs',
        enabled: true,
        lowerHU: 35,
        upperHU: 140,
        color: [0.74, 0.38, 0.31],
        roughness: 0.46,
        wetness: 0.76,
        opacity: 1.0,
      },
      {
        id: 'bone',
        label: 'Bone',
        enabled: false,
        lowerHU: 450,
        upperHU: 3071,
        color: [0.91, 0.88, 0.80],
        roughness: 0.50,
        wetness: 0.22,
        opacity: 1.0,
      },
      {
        id: 'skin',
        label: 'Skin',
        enabled: false,
        lowerHU: -250,
        upperHU: 30,
        color: [0.80, 0.74, 0.69],
        roughness: 0.68,
        wetness: 0.10,
        opacity: 1.0,
      },
    ],
  },
  {
    key: 'head',
    label: 'Head / Dental + Skin',
    description: 'Skull & teeth cutaway inside pale outer skin layer',
    layers: [
      {
        id: 'contrast',
        label: 'Vessels / Enamel',
        enabled: false,
        lowerHU: 180,
        upperHU: 950,
        color: [0.95, 0.94, 0.90],
        roughness: 0.22,
        wetness: 0.65,
        opacity: 1.0,
      },
      {
        id: 'soft',
        label: 'Soft / Mucosa',
        enabled: false,
        lowerHU: 25,
        upperHU: 160,
        color: [0.76, 0.37, 0.33],
        roughness: 0.44,
        wetness: 0.75,
        opacity: 1.0,
      },
      {
        id: 'bone',
        label: 'Skull / Teeth',
        enabled: true,
        lowerHU: 280,
        upperHU: 3071,
        color: [0.92, 0.90, 0.84],
        roughness: 0.38,
        wetness: 0.32,
        opacity: 1.0,
      },
      {
        id: 'skin',
        label: 'Skin',
        enabled: true,
        lowerHU: -320,
        upperHU: 260,
        color: [0.81, 0.77, 0.73],
        roughness: 0.64,
        wetness: 0.14,
        opacity: 1.0,
      },
    ],
  },
  {
    key: 'bone',
    label: 'Bone & Calcium',
    description: 'High-detail cortical bone and calcifications',
    layers: [
      {
        id: 'contrast',
        label: 'Contrast',
        enabled: false,
        lowerHU: 180,
        upperHU: 600,
        color: [0.95, 0.38, 0.32],
        roughness: 0.30,
        wetness: 0.70,
        opacity: 1.0,
      },
      {
        id: 'soft',
        label: 'Soft Tissue',
        enabled: false,
        lowerHU: 40,
        upperHU: 150,
        color: [0.76, 0.36, 0.30],
        roughness: 0.45,
        wetness: 0.75,
        opacity: 1.0,
      },
      {
        id: 'bone',
        label: 'Bone / Calcium',
        enabled: true,
        lowerHU: 260,
        upperHU: 3071,
        color: [0.93, 0.90, 0.82],
        roughness: 0.42,
        wetness: 0.28,
        opacity: 1.0,
      },
      {
        id: 'skin',
        label: 'Skin',
        enabled: false,
        lowerHU: -250,
        upperHU: 40,
        color: [0.80, 0.74, 0.69],
        roughness: 0.68,
        wetness: 0.10,
        opacity: 1.0,
      },
    ],
  },
];

export function createDefaultSectionPlanes(): SectionPlaneSlot[] {
  return [
    {
      id: 0,
      enabled: false,
      target: 'soft',
      normal: [0, 1, 0], // Cut anterior half of soft tissue (keep posterior +Y)
      offsetMm: 0,
      azimuthDeg: 0,
      elevationDeg: 0,
      flip: false,
      linkedMpr: 'none',
    },
    {
      id: 1,
      enabled: false,
      target: 'contrast',
      normal: [0, 1, 0], // Independent cutaway for contrast lumen
      offsetMm: -15,
      azimuthDeg: 0,
      elevationDeg: 0,
      flip: false,
      linkedMpr: 'none',
    },
    {
      id: 2,
      enabled: false,
      target: 'all',
      normal: [0, 0, -1], // Axial cutaway (keep inferior -Z)
      offsetMm: 0,
      azimuthDeg: 0,
      elevationDeg: -90,
      flip: false,
      linkedMpr: 'none',
    },
    {
      id: 3,
      enabled: false,
      target: 'all',
      normal: [1, 0, 0], // Sagittal cutaway
      offsetMm: 0,
      azimuthDeg: 90,
      elevationDeg: 0,
      flip: false,
      linkedMpr: 'none',
    },
  ];
}

/** Convert Euler (azimuthDeg around Z, elevationDeg tilt) to unit world normal. */
export function anglesToPlaneNormal(azimuthDeg: number, elevationDeg: number): [number, number, number] {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const nx = Math.sin(az) * cosEl;
  const ny = Math.cos(az) * cosEl;
  const nz = Math.sin(el);
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Convert a `SectionPlaneSlot` + scene center into the 4-component plane equation
 * `[nx, ny, nz, d]` where fragments with `dot(worldPos, n) + d < 0` are clipped.
 */
export function sectionPlaneToEquation(
  slot: SectionPlaneSlot,
  center: [number, number, number],
): [number, number, number, number] {
  const sign = slot.flip ? -1 : 1;
  const len = Math.hypot(slot.normal[0], slot.normal[1], slot.normal[2]) || 1;
  const nx = (slot.normal[0] / len) * sign;
  const ny = (slot.normal[1] / len) * sign;
  const nz = (slot.normal[2] / len) * sign;
  // Point on plane = center + (slot.normal / len) * offsetMm
  const px = center[0] + (slot.normal[0] / len) * slot.offsetMm;
  const py = center[1] + (slot.normal[1] / len) * slot.offsetMm;
  const pz = center[2] + (slot.normal[2] / len) * slot.offsetMm;
  const d = -(nx * px + ny * py + nz * pz);
  return [nx, ny, nz, d];
}

/**
 * Convert a Cornerstone MPR viewport's camera (`viewPlaneNormal`, `focalPoint`)
 * into a 3D `SectionPlaneSlot` update positioned at that exact anatomical slice.
 */
export function mprCameraToSectionPlane(
  viewPlaneNormal: readonly number[],
  focalPoint: readonly number[],
  center: [number, number, number],
): { normal: [number, number, number]; offsetMm: number; azimuthDeg: number; elevationDeg: number } {
  const len = Math.hypot(viewPlaneNormal[0], viewPlaneNormal[1], viewPlaneNormal[2]) || 1;
  const nx = viewPlaneNormal[0] / len;
  const ny = viewPlaneNormal[1] / len;
  const nz = viewPlaneNormal[2] / len;
  const dx = focalPoint[0] - center[0];
  const dy = focalPoint[1] - center[1];
  const dz = focalPoint[2] - center[2];
  const offsetMm = dx * nx + dy * ny + dz * nz;
  const elevationDeg = Math.round((Math.asin(Math.max(-1, Math.min(1, nz))) * 180) / Math.PI);
  const azimuthDeg = Math.round((Math.atan2(nx, ny) * 180) / Math.PI);
  return { normal: [nx, ny, nz], offsetMm, azimuthDeg, elevationDeg };
}

/** Resolve up to 4 active clip plane equations applying to a given layer. */
export function resolveLayerClipPlanes(
  slots: SectionPlaneSlot[],
  layerId: LumenLayerId,
  center: [number, number, number],
): [number, number, number, number][] {
  const eqs: [number, number, number, number][] = [];
  for (const s of slots) {
    if (!s.enabled) continue;
    if (s.target !== 'all' && s.target !== layerId) continue;
    eqs.push(sectionPlaneToEquation(s, center));
    if (eqs.length >= 4) break;
  }
  return eqs;
}

// ── Minimal column-major Mat4 library (zero external deps) ──

export type Mat4 = Float32Array;

export function m4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
  return m;
}

export function m4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

export function m4Translate(tx: number, ty: number, tz: number): Mat4 {
  const m = m4Identity();
  m[12] = tx; m[13] = ty; m[14] = tz;
  return m;
}

export function m4Perspective(fovyRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovyRad / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / Math.max(aspect, 1e-4);
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

export function m4Ortho(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
): Mat4 {
  const lr = 1 / (left - right);
  const bt = 1 / (bottom - top);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = -2 * lr;
  m[5] = -2 * bt;
  m[10] = 2 * nf;
  m[12] = (left + right) * lr;
  m[13] = (top + bottom) * bt;
  m[14] = (far + near) * nf;
  m[15] = 1;
  return m;
}

export function m4LookAt(
  eye: [number, number, number],
  target: [number, number, number],
  up: [number, number, number],
): Mat4 {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len; zy /= len; zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz);
  if (len < 1e-5) {
    // Fallback up vector when eye-target is parallel to up
    const altUp: [number, number, number] = Math.abs(zz) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    xx = altUp[1] * zz - altUp[2] * zy;
    xy = altUp[2] * zx - altUp[0] * zz;
    xz = altUp[0] * zy - altUp[1] * zx;
    len = Math.hypot(xx, xy, xz) || 1;
  }
  xx /= len; xy /= len; xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float32Array(16);
  m[0] = xx; m[1] = yx; m[2] = zx; m[3] = 0;
  m[4] = xy; m[5] = yy; m[6] = zy; m[7] = 0;
  m[8] = xz; m[9] = yz; m[10] = zz; m[11] = 0;
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  m[15] = 1;
  return m;
}

export function m4RotateAxis(axis: [number, number, number], rad: number): Mat4 {
  const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const x = axis[0] / len;
  const y = axis[1] / len;
  const z = axis[2] / len;
  const s = Math.sin(rad);
  const c = Math.cos(rad);
  const t = 1 - c;
  const m = m4Identity();
  m[0] = x * x * t + c;     m[4] = x * y * t - z * s; m[8] = x * z * t + y * s;
  m[1] = y * x * t + z * s; m[5] = y * y * t + c;     m[9] = y * z * t - x * s;
  m[2] = z * x * t - y * s; m[6] = z * y * t + x * s; m[10] = z * z * t + c;
  return m;
}

export function m4Invert(m: Mat4): Mat4 {
  const out = new Float32Array(16);
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-12) return m4Identity();
  det = 1 / det;

  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

/** Transform a direction vector by the upper-left 3×3 transpose (inverse of pure rotation). */
export function transformDirByMat4Transpose(m: Mat4, v: [number, number, number]): [number, number, number] {
  const x = m[0] * v[0] + m[1] * v[1] + m[2] * v[2];
  const y = m[4] * v[0] + m[5] * v[1] + m[6] * v[2];
  const z = m[8] * v[0] + m[9] * v[1] + m[10] * v[2];
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}
