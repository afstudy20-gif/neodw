/**
 * Quantitative Radiographic Biomarkers derived from FleXray 61-channel predictions.
 *
 * Turns 2D X-ray anatomical masks into objective clinical measurements:
 * 1. Cardiothoracic Ratio (CTR / Kardiyotorasik Oran) with MRD + MLD + internal thoracic span.
 * 2. Vertebral Column Indexing (C1–L5 centroids) & Automated Scoliosis Cobb Angle.
 * 3. Per-structure physical area (cm²), area fraction (%), and confidence summary.
 */

import {
  FLEXRAY_DEFAULT_THRESHOLD,
  FLEXRAY_LABELS,
  FLEXRAY_MIN_AREA_FRACTION,
  FLEXRAY_NUM_CLASSES,
  type FleXrayGroupId,
} from './manifest';
import {
  computeContentBox,
  modelGridToImagePx,
  type FleXrayPadGeometry,
} from './imaging';

export interface CtrMeasurement {
  /** Cardiothoracic ratio in (0, 1), e.g. 0.46 */
  ratio: number;
  /** Clinical interpretation */
  grade: 'normal' | 'borderline' | 'cardiomegaly';
  gradeLabelTr: string;
  /** Midline X in original image pixels */
  midlineX: number;
  /** Maximum Right Cardiac Diameter (image left, x < midline) in original image pixels */
  mrdPx: number;
  /** Maximum Left Cardiac Diameter (image right, x > midline) in original image pixels */
  mldPx: number;
  /** Total transverse cardiac diameter in original image pixels */
  heartWidthPx: number;
  /** Maximal internal thoracic diameter in original image pixels */
  thoraxWidthPx: number;
  /** Physical cardiac diameter in mm (if DICOM pixel spacing is available) */
  heartWidthMm: number | null;
  /** Physical thoracic diameter in mm (if DICOM pixel spacing is available) */
  thoraxWidthMm: number | null;
  /** Coordinates in original image pixels for viewport overlay rendering */
  overlay: {
    heartLeftX: number;
    heartLeftY: number;
    heartRightX: number;
    heartRightY: number;
    thoraxLeftX: number;
    thoraxRightX: number;
    thoraxY: number;
    midlineTopY: number;
    midlineBottomY: number;
  };
}

export interface VertebraLandmark {
  /** Channel index (30 = C1 .. 53 = L5) */
  channelIndex: number;
  /** Short clinical code, e.g. "C1", "T4", "L5" */
  shortCode: string;
  name: string;
  labelTr: string;
  color: string;
  /** Centroid in original image pixel coordinates [imgX, imgY] */
  centroidImgPx: [number, number];
  /** Estimated transverse width in original image pixels */
  widthImgPx: number;
  /** Endplate tilt angle in radians relative to horizontal (positive = tilted clockwise) */
  tiltRad: number;
  /** Mean probability inside mask */
  meanProbability: number;
}

export interface CobbAngleMeasurement {
  /** Maximum Cobb angle in degrees */
  angleDeg: number;
  /** Clinical severity classification */
  severity: 'normal' | 'mild' | 'moderate' | 'severe';
  severityLabelTr: string;
  superiorVertebra: VertebraLandmark;
  inferiorVertebra: VertebraLandmark;
  /** Line endpoints in original image pixels for superior and inferior endplates */
  superiorLineImgPx: [[number, number], [number, number]];
  inferiorLineImgPx: [[number, number], [number, number]];
}

export interface FleXrayStructureSummary {
  index: number;
  name: string;
  labelTr: string;
  labelEn: string;
  color: string;
  groupId: FleXrayGroupId;
  areaFraction: number;
  areaCm2: number | null;
  meanProbability: number;
  maxProbability: number;
  centroidImgPx: [number, number];
  bboxImgPx: [number, number, number, number];
}

export interface FleXrayQuantitativeReport {
  ctr: CtrMeasurement | null;
  vertebrae: VertebraLandmark[];
  cobb: CobbAngleMeasurement | null;
  structures: FleXrayStructureSummary[];
}

const HEART_CHANNEL = 60;
const LUNGS_CHANNEL = 59;
const RIB_FIRST_CHANNEL = 17; // rib_1
const RIB_LAST_CHANNEL = 28; // rib_12
const VERTEBRA_FIRST_CHANNEL = 30; // vertebra_c1
const VERTEBRA_LAST_CHANNEL = 53; // vertebra_l5

function shortVertebraCode(name: string): string {
  const m = /^vertebra_([ctl]\d+)$/i.exec(name);
  return m ? m[1].toUpperCase() : name.toUpperCase();
}

/**
 * Compute Cardiothoracic Ratio (CTR) from the `heart` (60) and `lungs` (59) / `rib_1..12` (17..28) channels.
 */
export function computeCardiothoracicRatio(
  probs: Float32Array,
  size: number,
  threshold: number,
  geometry: FleXrayPadGeometry,
  pixelSpacingMm?: readonly [number, number] | null,
): CtrMeasurement | null {
  const pixels = size * size;
  const { x0, y0, x1, y1, area } = computeContentBox(size, geometry);

  const heartOffset = HEART_CHANNEL * pixels;
  const lungsOffset = LUNGS_CHANNEL * pixels;

  let heartCount = 0;
  let heartMinX = size;
  let heartMaxX = -1;
  let heartLeftY = 0;
  let heartRightY = 0;
  let heartMinY = size;
  let heartMaxY = -1;

  for (let y = y0; y < y1; y += 1) {
    const row = heartOffset + y * size;
    for (let x = x0; x < x1; x += 1) {
      if (probs[row + x] >= threshold) {
        heartCount += 1;
        if (x < heartMinX) {
          heartMinX = x;
          heartLeftY = y;
        }
        if (x > heartMaxX) {
          heartMaxX = x;
          heartRightY = y;
        }
        if (y < heartMinY) heartMinY = y;
        if (y > heartMaxY) heartMaxY = y;
      }
    }
  }

  // Require heart to cover at least 0.5% of the visible content area and have a valid span
  if (heartCount / area < 0.005 || heartMaxX <= heartMinX) {
    return null;
  }

  // Find maximal horizontal span across lungs (or fallback to rib cage if lungs are under-segmented)
  let bestThoraxSpan = 0;
  let bestThoraxLeftX = -1;
  let bestThoraxRightX = -1;
  let bestThoraxY = Math.round((heartMinY + heartMaxY) / 2);

  for (let y = y0; y < y1; y += 1) {
    let rowMinX = size;
    let rowMaxX = -1;
    const lungRow = lungsOffset + y * size;
    for (let x = x0; x < x1; x += 1) {
      if (probs[lungRow + x] >= threshold) {
        if (x < rowMinX) rowMinX = x;
        if (x > rowMaxX) rowMaxX = x;
      }
    }
    const span = rowMaxX - rowMinX;
    if (span > bestThoraxSpan) {
      bestThoraxSpan = span;
      bestThoraxLeftX = rowMinX;
      bestThoraxRightX = rowMaxX;
      bestThoraxY = y;
    }
  }

  // Fallback to rib_1..rib_12 union if lungs were not present
  if (bestThoraxSpan <= heartMaxX - heartMinX) {
    for (let y = y0; y < y1; y += 1) {
      let rowMinX = size;
      let rowMaxX = -1;
      for (let x = x0; x < x1; x += 1) {
        let onRib = false;
        for (let r = RIB_FIRST_CHANNEL; r <= RIB_LAST_CHANNEL; r += 1) {
          if (probs[r * pixels + y * size + x] >= threshold) {
            onRib = true;
            break;
          }
        }
        if (onRib) {
          if (x < rowMinX) rowMinX = x;
          if (x > rowMaxX) rowMaxX = x;
        }
      }
      const span = rowMaxX - rowMinX;
      if (span > bestThoraxSpan) {
        bestThoraxSpan = span;
        bestThoraxLeftX = rowMinX;
        bestThoraxRightX = rowMaxX;
        bestThoraxY = y;
      }
    }
  }

  if (bestThoraxSpan <= 4 || bestThoraxRightX <= bestThoraxLeftX) {
    return null;
  }

  // Estimate midline X from thoracic vertebrae T4..T10 if available, else midpoint of thorax span
  let spineSumX = 0;
  let spineWeight = 0;
  let thoraxMinY = heartMinY;
  let thoraxMaxY = Math.max(heartMaxY, bestThoraxY);
  for (let c = 37; c <= 48; c += 1) {
    const vOffset = c * pixels;
    for (let y = y0; y < y1; y += 1) {
      const row = vOffset + y * size;
      for (let x = x0; x < x1; x += 1) {
        const p = probs[row + x];
        if (p >= threshold) {
          spineSumX += x * p;
          spineWeight += p;
          if (y < thoraxMinY) thoraxMinY = y;
          if (y > thoraxMaxY) thoraxMaxY = y;
        }
      }
    }
  }

  const midlineModelX =
    spineWeight > 0
      ? spineSumX / spineWeight
      : (bestThoraxLeftX + bestThoraxRightX) * 0.5;

  const heartLeftPt = modelGridToImagePx(heartMinX, heartLeftY, geometry, size);
  const heartRightPt = modelGridToImagePx(heartMaxX, heartRightY, geometry, size);
  const thoraxLeftPt = modelGridToImagePx(bestThoraxLeftX, bestThoraxY, geometry, size);
  const thoraxRightPt = modelGridToImagePx(bestThoraxRightX, bestThoraxY, geometry, size);
  const midlineTopPt = modelGridToImagePx(midlineModelX, thoraxMinY, geometry, size);
  const midlineBotPt = modelGridToImagePx(midlineModelX, thoraxMaxY, geometry, size);

  const midlineX = midlineTopPt.imgX;
  const mrdPx = Math.max(0, midlineX - heartLeftPt.imgX);
  const mldPx = Math.max(0, heartRightPt.imgX - midlineX);
  const heartWidthPx = Math.max(1e-3, heartRightPt.imgX - heartLeftPt.imgX);
  const thoraxWidthPx = Math.max(1e-3, thoraxRightPt.imgX - thoraxLeftPt.imgX);
  const ratio = heartWidthPx / thoraxWidthPx;

  if (!Number.isFinite(ratio) || ratio <= 0.1 || ratio >= 1.2) {
    return null;
  }

  const colSpacingMm =
    pixelSpacingMm && Number.isFinite(pixelSpacingMm[1]) && pixelSpacingMm[1] > 0
      ? pixelSpacingMm[1]
      : null;

  let grade: CtrMeasurement['grade'] = 'normal';
  let gradeLabelTr = 'Normal (≤ 0.50)';
  if (ratio > 0.55) {
    grade = 'cardiomegaly';
    gradeLabelTr = 'Kardiyomegali (> 0.55)';
  } else if (ratio > 0.5) {
    grade = 'borderline';
    gradeLabelTr = 'Sınırda / Hafif Artmış (0.50–0.55)';
  }

  return {
    ratio,
    grade,
    gradeLabelTr,
    midlineX,
    mrdPx,
    mldPx,
    heartWidthPx,
    thoraxWidthPx,
    heartWidthMm: colSpacingMm ? heartWidthPx * colSpacingMm : null,
    thoraxWidthMm: colSpacingMm ? thoraxWidthPx * colSpacingMm : null,
    overlay: {
      heartLeftX: heartLeftPt.imgX,
      heartLeftY: heartLeftPt.imgY,
      heartRightX: heartRightPt.imgX,
      heartRightY: heartRightPt.imgY,
      thoraxLeftX: thoraxLeftPt.imgX,
      thoraxRightX: thoraxRightPt.imgX,
      thoraxY: thoraxLeftPt.imgY,
      midlineTopY: midlineTopPt.imgY,
      midlineBottomY: midlineBotPt.imgY,
    },
  };
}

/**
 * Extract vertebral landmarks (C1..L5) and compute automated Scoliosis/Kyphosis Cobb Angle.
 */
export function computeVertebraeAndCobbAngle(
  probs: Float32Array,
  size: number,
  threshold: number,
  geometry: FleXrayPadGeometry,
): { vertebrae: VertebraLandmark[]; cobb: CobbAngleMeasurement | null } {
  const pixels = size * size;
  const { x0, y0, x1, y1, area } = computeContentBox(size, geometry);
  const minVertebraPixels = Math.max(4, Math.floor(area * 0.0003));

  const rawVertebrae: Array<{
    channelIndex: number;
    mx: number;
    my: number;
    pcaTiltRad: number;
    aspectRatio: number;
    widthModelPx: number;
    meanProb: number;
  }> = [];

  for (let c = VERTEBRA_FIRST_CHANNEL; c <= VERTEBRA_LAST_CHANNEL; c += 1) {
    const offset = c * pixels;
    let count = 0;
    let sumW = 0;
    let sumX = 0;
    let sumY = 0;
    let minX = size;
    let maxX = -1;

    for (let y = y0; y < y1; y += 1) {
      const row = offset + y * size;
      for (let x = x0; x < x1; x += 1) {
        const p = probs[row + x];
        if (p >= threshold) {
          count += 1;
          sumW += p;
          sumX += x * p;
          sumY += y * p;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
    }

    if (count < minVertebraPixels || sumW <= 0) continue;

    const mx = sumX / sumW;
    const my = sumY / sumW;

    // 2D weighted second moments for PCA orientation
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let y = y0; y < y1; y += 1) {
      const row = offset + y * size;
      for (let x = x0; x < x1; x += 1) {
        const p = probs[row + x];
        if (p >= threshold) {
          const dx = x - mx;
          const dy = y - my;
          sxx += p * dx * dx;
          syy += p * dy * dy;
          sxy += p * dx * dy;
        }
      }
    }
    sxx /= sumW;
    syy /= sumW;
    sxy /= sumW;

    const trace = sxx + syy;
    const det = sxx * syy - sxy * sxy;
    const disc = Math.sqrt(Math.max(0, trace * trace * 0.25 - det));
    const lambda1 = trace * 0.5 + disc;
    const lambda2 = Math.max(1e-6, trace * 0.5 - disc);
    const aspectRatio = Math.sqrt(lambda1 / lambda2);

    // Principal axis angle in [-pi/2, pi/2]
    let pcaAngle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    if (pcaAngle > Math.PI / 4) pcaAngle -= Math.PI / 2;
    if (pcaAngle < -Math.PI / 4) pcaAngle += Math.PI / 2;

    rawVertebrae.push({
      channelIndex: c,
      mx,
      my,
      pcaTiltRad: pcaAngle,
      aspectRatio,
      widthModelPx: Math.max(6, maxX - minX),
      meanProb: sumW / count,
    });
  }

  // Sort top-to-bottom along cranial-caudal axis
  rawVertebrae.sort((a, b) => a.my - b.my);

  const vertebrae: VertebraLandmark[] = rawVertebrae.map((v, idx) => {
    // Combine spinal-curve tangent normal tilt with individual vertebral PCA tilt when elongated
    let curveTiltRad = 0;
    if (rawVertebrae.length >= 3) {
      const prev = rawVertebrae[Math.max(0, idx - 1)];
      const next = rawVertebrae[Math.min(rawVertebrae.length - 1, idx + 1)];
      const dx = next.mx - prev.mx;
      const dy = next.my - prev.my;
      if (Math.hypot(dx, dy) > 1e-3) {
        // Spine vertical tangent has dx=0, dy>0. Lateral deviation dx gives endplate tilt atan2(-dx, dy).
        curveTiltRad = Math.atan2(-dx, Math.max(1e-3, dy));
      }
    }

    const tiltRad =
      Math.abs(curveTiltRad) >= Math.abs(v.pcaTiltRad)
        ? curveTiltRad
        : v.pcaTiltRad;
    const pt = modelGridToImagePx(v.mx, v.my, geometry, size);
    const widthImgPx = (v.widthModelPx / size) * geometry.side;
    const spec = FLEXRAY_LABELS[v.channelIndex];

    return {
      channelIndex: v.channelIndex,
      shortCode: shortVertebraCode(spec.name),
      name: spec.name,
      labelTr: spec.labelTr,
      color: spec.color ?? '#61A2E2',
      centroidImgPx: [pt.imgX, pt.imgY],
      widthImgPx,
      tiltRad,
      meanProbability: v.meanProb,
    };
  });

  if (vertebrae.length < 3) {
    return { vertebrae, cobb: null };
  }

  // Find pair (i < j) with maximal angular difference |tilt_i - tilt_j|
  let bestI = 0;
  let bestJ = vertebrae.length - 1;
  let maxDiffRad = -1;

  for (let i = 0; i < vertebrae.length - 1; i += 1) {
    for (let j = i + 1; j < vertebrae.length; j += 1) {
      const diff = Math.abs(vertebrae[i].tiltRad - vertebrae[j].tiltRad);
      if (diff > maxDiffRad) {
        maxDiffRad = diff;
        bestI = i;
        bestJ = j;
      }
    }
  }

  const sup = vertebrae[bestI];
  const inf = vertebrae[bestJ];
  const angleDeg = (maxDiffRad * 180) / Math.PI;

  const makeEndplateLine = (
    v: VertebraLandmark,
  ): [[number, number], [number, number]] => {
    const halfSpan = Math.max(18, v.widthImgPx * 0.85);
    const cos = Math.cos(v.tiltRad);
    const sin = Math.sin(v.tiltRad);
    const [cx, cy] = v.centroidImgPx;
    return [
      [cx - halfSpan * cos, cy - halfSpan * sin],
      [cx + halfSpan * cos, cy + halfSpan * sin],
    ];
  };

  let severity: CobbAngleMeasurement['severity'] = 'normal';
  let severityLabelTr = 'Normal (< 10°)';
  if (angleDeg >= 45) {
    severity = 'severe';
    severityLabelTr = 'İleri Skolyoz/Eğrilik (≥ 45°)';
  } else if (angleDeg >= 25) {
    severity = 'moderate';
    severityLabelTr = 'Orta Derece Eğrilik (25°–45°)';
  } else if (angleDeg >= 10) {
    severity = 'mild';
    severityLabelTr = 'Hafif Eğrilik (10°–25°)';
  }

  return {
    vertebrae,
    cobb: {
      angleDeg,
      severity,
      severityLabelTr,
      superiorVertebra: sup,
      inferiorVertebra: inf,
      superiorLineImgPx: makeEndplateLine(sup),
      inferiorLineImgPx: makeEndplateLine(inf),
    },
  };
}

/**
 * Compute per-structure summary statistics (area fraction, physical cm², confidence, centroid, bounding box).
 */
export function summarizeDetectedStructures(
  probs: Float32Array,
  size: number,
  threshold: number,
  geometry: FleXrayPadGeometry,
  options: {
    minAreaFraction?: number;
    pixelSpacingMm?: readonly [number, number] | null;
  } = {},
): FleXrayStructureSummary[] {
  const minAreaFraction = options.minAreaFraction ?? FLEXRAY_MIN_AREA_FRACTION;
  const pixels = size * size;
  const { x0, y0, x1, y1, area } = computeContentBox(size, geometry);

  // Area of one model pixel in original image pixels squared: ((geometry.side / size)^2)
  const imgPxPerModelPx = geometry.side / size;
  const modelPixelImgArea = imgPxPerModelPx * imgPxPerModelPx;
  const spacing = options.pixelSpacingMm;
  const hasSpacing =
    spacing != null &&
    Number.isFinite(spacing[0]) &&
    Number.isFinite(spacing[1]) &&
    spacing[0] > 0 &&
    spacing[1] > 0;
  const cm2PerModelPixel = hasSpacing
    ? (modelPixelImgArea * spacing[0] * spacing[1]) / 100.0
    : null;

  const summaries: FleXrayStructureSummary[] = [];

  for (let c = 1; c < FLEXRAY_NUM_CLASSES; c += 1) {
    const base = c * pixels;
    let count = 0;
    let sumProb = 0;
    let maxProb = 0;
    let sumX = 0;
    let sumY = 0;
    let minX = size;
    let minY = size;
    let maxX = -1;
    let maxY = -1;

    for (let y = y0; y < y1; y += 1) {
      const row = base + y * size;
      for (let x = x0; x < x1; x += 1) {
        const p = probs[row + x];
        if (p >= threshold) {
          count += 1;
          sumProb += p;
          if (p > maxProb) maxProb = p;
          sumX += x * p;
          sumY += y * p;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    const areaFraction = count / area;
    if (count === 0 || areaFraction < minAreaFraction) continue;

    const spec = FLEXRAY_LABELS[c];
    const centroidPt = modelGridToImagePx(sumX / sumProb, sumY / sumProb, geometry, size);
    const topLeftPt = modelGridToImagePx(minX, minY, geometry, size);
    const botRightPt = modelGridToImagePx(maxX, maxY, geometry, size);

    summaries.push({
      index: c,
      name: spec.name,
      labelTr: spec.labelTr,
      labelEn: spec.labelEn,
      color: spec.color ?? '#ffffff',
      groupId: spec.groupId,
      areaFraction,
      areaCm2: cm2PerModelPixel != null ? count * cm2PerModelPixel : null,
      meanProbability: sumProb / count,
      maxProbability: maxProb,
      centroidImgPx: [centroidPt.imgX, centroidPt.imgY],
      bboxImgPx: [topLeftPt.imgX, topLeftPt.imgY, botRightPt.imgX, botRightPt.imgY],
    });
  }

  return summaries;
}

/**
 * Compute full quantitative report (CTR, vertebrae C1-L5, Cobb angle, and structure table).
 */
export function buildFleXrayQuantitativeReport(
  probs: Float32Array,
  size: number,
  geometry: FleXrayPadGeometry,
  options: {
    threshold?: number;
    minAreaFraction?: number;
    pixelSpacingMm?: readonly [number, number] | null;
  } = {},
): FleXrayQuantitativeReport {
  const threshold = options.threshold ?? FLEXRAY_DEFAULT_THRESHOLD;
  const ctr = computeCardiothoracicRatio(
    probs,
    size,
    threshold,
    geometry,
    options.pixelSpacingMm,
  );
  const { vertebrae, cobb } = computeVertebraeAndCobbAngle(
    probs,
    size,
    threshold,
    geometry,
  );
  const structures = summarizeDetectedStructures(probs, size, threshold, geometry, {
    minAreaFraction: options.minAreaFraction,
    pixelSpacingMm: options.pixelSpacingMm,
  });

  return {
    ctr,
    vertebrae,
    cobb,
    structures,
  };
}
