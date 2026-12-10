/**
 * Post-deployment metrics for the virtual valve simulation.
 *
 * These are advisory geometric/rule-based indicators — NOT finite-element
 * predictions. They answer the questions an operator asks when eyeballing a
 * 3mensio-style deployment preview:
 *   1. How much does the frame cover / oversize the annulus? (cover index)
 *   2. Where does the outflow rim sit relative to the coronary ostia?
 *      (geometric height check; NOT a clinical obstruction classification)
 *   3. Given annular eccentricity + calcium + oversizing, is PVL likely?
 *
 * All inputs come from the already-captured TAVI session; nothing here
 * re-derives anatomy. Research use only — see TAVIValveDatabase disclaimer.
 */

import type { ValveFamily, ValveSize } from './TAVIValveDatabase';

/**
 * Purely geometric relation between the frame outflow rim and the coronary
 * ostium along the annular axis. This is NOT a clinical coronary-obstruction
 * classification: true obstruction risk depends on VTC (virtual valve-to-
 * coronary distance), cusp height, leaflet length/calcium and sinus
 * dimensions; none of which enter this height difference. A rim above the
 * ostium is a geometric observation to investigate, not a risk verdict, and
 * must never be presented as if it were a VTC measurement.
 */
export type CoronaryRimRelation =
  | 'rim-below-ostium'      // clearance ≥ 3 mm
  | 'rim-near-ostium'       // 0 ≤ clearance < 3 mm
  | 'rim-at-or-above-ostium'; // clearance < 0

export interface DeploymentCoronaryCheck {
  side: 'left' | 'right';
  /** Coronary ostium height above the annular plane, mm. */
  ostiumHeightMm: number;
  /** Height of the frame outflow-ring CENTRE projected onto the annular
   *  plane, mm. With a tilted deployment axis this differs from the rim
   *  extremes below. */
  frameOutflowHeightMm: number;
  /** Highest point of the outflow rim above the annular plane, mm. Equals
   *  frameOutflowHeightMm when the deployment axis matches the plane normal. */
  frameOutflowMaxRimHeightMm: number;
  /** Vertical height difference ostium − highest rim point, mm (both
   *  projected onto the annular plane). Positive = ostium above the rim;
   *  negative = rim above the ostium. Geometry only. */
  clearanceMm: number;
  /** Geometric rim–ostium relation. See CoronaryRimRelation; not a risk. */
  relation: CoronaryRimRelation;
  /** Human-readable framing of the geometric finding. */
  note: string;
}

export interface PVLIndicator {
  /** 0–100 ordinal PVL risk score (higher = more likely). Rule-based, not
   *  validated against outcomes. */
  score: number;
  /** 'low' | 'moderate' | 'high' band derived from score thresholds. */
  band: 'low' | 'moderate' | 'high';
  /** Human-readable factors that contributed. */
  factors: string[];
}

export interface DeploymentResult {
  /** Cover index: (prosthesis − annulus) / prosthesis × 100, %.
   *  Manufacturer sizing metric (area for BE, perimeter-diameter for SE). */
  coverIndexPct: number;
  /** Oversizing in the manufacturer sizing metric, %. */
  oversizingPct: number;
  /** Which metric oversizing was computed in. */
  oversizingMetric: 'area' | 'perimeter';
  /** Per-side geometric rim–ostium checks (see CoronaryRimRelation). */
  coronary: DeploymentCoronaryCheck[];
  /** Sides whose ostium height was not measured; geometry not assessable.
   *  Surfaced explicitly so a missing measurement is never read as "safe". */
  unmeasuredCoronarySides: ('left' | 'right')[];
  /** Rule-based paravalvular-leak indicator. */
  pvl: PVLIndicator;
}

/**
 * Compute the full deployment result for a selected prosthesis placed against a
 * measured annulus.
 *
 * @param family    Selected valve family (determines sizing metric + frame type)
 * @param size      Selected nominal size
 * @param annulus   Measured annulus geometry { perimeterMm, areaMm2, min/max diam }
 * @param frameOutflow  Outflow-ring heights PROJECTED onto the annular plane:
 *                      centre and min/max rim extremes (mm). Compute with
 *                      `projectedRingHeightRangeMm` so a tilted deployment
 *                      axis and the ostium heights share one reference plane.
 * @param coronaryHeights        LCA/RCA ostium heights above annulus (mm)
 * @param calciumGrades          Annular + aggregate cusp calcification grades (0–3)
 */
export function computeDeploymentResult(params: {
  family: ValveFamily;
  size: ValveSize;
  annulus: { perimeterMm: number; areaMm2: number; minimumDiameterMm: number; maximumDiameterMm: number };
  frameOutflow: { centerHeightMm: number; minRimHeightMm: number; maxRimHeightMm: number };
  coronaryHeights: { left?: number | null; right?: number | null };
  calciumGrades: { annulus: number; cusp: number };
}): DeploymentResult {
  const { family, size, annulus, frameOutflow, coronaryHeights, calciumGrades } = params;

  const sizedByArea = family.type === 'balloon-expandable';
  const perimDiameter = annulus.perimeterMm / Math.PI;

  const coverIndexPct = ((size.size - perimDiameter) / size.size) * 100;
  const areaOversizing = (Math.PI * (size.size / 2) ** 2 / annulus.areaMm2 - 1) * 100;
  const perimeterOversizing = (Math.PI * size.size / annulus.perimeterMm - 1) * 100;
  const oversizingMetric: 'area' | 'perimeter' = sizedByArea ? 'area' : 'perimeter';
  const oversizingPct = sizedByArea ? areaOversizing : perimeterOversizing;

  // Rim–ostium geometry: where the frame outflow rim sits relative to each
  // ostium, both projected onto the SAME annular reference plane. With a
  // tilted deployment axis the rim spans a height range; the clearance is
  // computed against the HIGHEST rim point (worst case) rather than reducing
  // the ring to a single height. This is a height difference only; clinical
  // obstruction assessment (VTC, cusp height, leaflet calcium) is separate.
  const coronary: DeploymentCoronaryCheck[] = [];
  const unmeasuredCoronarySides: ('left' | 'right')[] = [];
  (['left', 'right'] as const).forEach((side) => {
    const ostiumHeightMm = side === 'left' ? coronaryHeights.left : coronaryHeights.right;
    if (ostiumHeightMm == null) {
      unmeasuredCoronarySides.push(side);
      return;
    }
    const clearanceMm = ostiumHeightMm - frameOutflow.maxRimHeightMm;
    let relation: CoronaryRimRelation = 'rim-below-ostium';
    let note = 'Frame rim sits below the ostium (geometric check only).';
    if (clearanceMm < 0) {
      relation = 'rim-at-or-above-ostium';
      note = 'Frame rim reaches above the ostium; geometric overlap. Assess true obstruction risk separately (VTC, cusp height, leaflet calcium, sinus width).';
    } else if (clearanceMm < 3) {
      relation = 'rim-near-ostium';
      note = 'Frame rim within 3 mm of the ostium; verify with dedicated obstruction workup.';
    }
    coronary.push({
      side,
      ostiumHeightMm,
      frameOutflowHeightMm: frameOutflow.centerHeightMm,
      frameOutflowMaxRimHeightMm: frameOutflow.maxRimHeightMm,
      clearanceMm,
      relation,
      note,
    });
  });

  // PVL indicator — rule-based composite. Inputs that raise PVL risk:
  //  - undersizing / negative cover index (poor seal)
  //  - high annular eccentricity (gaps on the minor axis)
  //  - heavy annular or cusp calcium (prevents circumferential apposition)
  const factors: string[] = [];
  let score = 0;
  if (coverIndexPct < 0) {
    score += 35;
    factors.push(`Undersized frame (CI ${coverIndexPct.toFixed(0)}%) — poor circumferential seal`);
  } else if (coverIndexPct < 5) {
    score += 15;
    factors.push(`Borderline cover index (${coverIndexPct.toFixed(0)}%)`);
  }

  const ecc = annulus.maximumDiameterMm > 0
    ? 1 - annulus.minimumDiameterMm / annulus.maximumDiameterMm
    : 0;
  if (ecc > 0.35) {
    score += 25;
    factors.push(`Highly elliptical annulus (ecc ${ecc.toFixed(2)}) — minor-axis gap risk`);
  } else if (ecc > 0.25) {
    score += 12;
    factors.push(`Moderate eccentricity (${ecc.toFixed(2)})`);
  }

  if (calciumGrades.annulus >= 3) {
    score += 25;
    factors.push('Severe annular calcification');
  } else if (calciumGrades.annulus >= 2) {
    score += 12;
    factors.push('Moderate annular calcification');
  }
  if (calciumGrades.cusp >= 2) {
    score += 8;
    factors.push('Moderate–severe cusp calcification');
  }

  score = Math.min(100, score);
  const band: 'low' | 'moderate' | 'high' = score >= 45 ? 'high' : score >= 20 ? 'moderate' : 'low';
  if (factors.length === 0) factors.push('No dominant PVL risk factor');

  return {
    coverIndexPct,
    oversizingPct,
    oversizingMetric,
    coronary,
    unmeasuredCoronarySides,
    pvl: { score, band, factors },
  };
}
