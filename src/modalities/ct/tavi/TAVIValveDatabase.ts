/**
 * TAVR prosthesis sizing database.
 *
 * Sizing ranges are derived from manufacturer IFU charts:
 * - Edwards Sapien 3 / Sapien 3 Ultra (balloon-expandable)
 * - Medtronic Evolut FX / Evolut PRO+ (self-expanding)
 * - Boston Scientific ACURATE neo2 (self-expanding)
 * - Abbott Navitor (self-expanding)
 * - Meril Myval (balloon-expandable)
 *
 * Each entry maps an annular measurement range to a valve size.
 * The "recommended" flag indicates the best-fit size; adjacent sizes
 * are listed as alternatives when the patient sits at a boundary.
 *
 * ⚠ CLINICAL SAFETY: the numeric ranges below are nominal/typical values
 * assembled from manufacturer literature and TAVI sizing references. IFU
 * revisions differ by region (US/CE). They MUST be independently verified
 * against the current, region-specific manufacturer Instructions-For-Use
 * before any clinical use. Research use only — not for clinical decisions.
 */

export interface ValveSize {
  /** Nominal valve label size in mm */
  size: number;
  /** Minimum annular perimeter-derived diameter (mm) */
  perimeterDiameterMin: number;
  /** Maximum annular perimeter-derived diameter (mm) */
  perimeterDiameterMax: number;
  /** Minimum annular area (mm²) */
  areaMin: number;
  /** Maximum annular area (mm²) */
  areaMax: number;
  /** Minimum perimeter (mm) */
  perimeterMin: number;
  /** Maximum perimeter (mm) */
  perimeterMax: number;
  /** Delivery-system access data. The former single `sheathOuterDiameterMm`
   *  conflated nominal Fr, capsule OD and minimum-vessel requirements; those
   *  are now separate fields (see DeliverySystemSpec). */
  delivery?: DeliverySystemSpec;
  /**
   * Where this row's annular band comes from. 'interpolated' rows were
   * mathematically constructed (not read off an IFU chart) and are excluded
   * from automatic recommendations. Defaults to 'manufacturer-literature'.
   */
  sizingSource?: 'manufacturer-literature' | 'interpolated';
  /** Sourced frame geometry for this size (drawing/reporting reference).
   *  Absent = no verified figure; the renderer's approximation applies and
   *  must be labelled as such. Never derive a missing size from another
   *  device or generation. */
  frameGeometry?: FrameGeometrySpec;
}

/**
 * Delivery-system access characteristics. The manufacturer's nominal French
 * size, the capsule/profile OUTER diameter and the recommended minimum vessel
 * diameter are DIFFERENT concepts and must not substitute for each other:
 * SFAR is computed from the outer diameter ONLY, and a minimum-vessel figure
 * is a requirement, not an OD.
 */
export interface DeliverySystemSpec {
  /** Manufacturer-quoted nominal sheath size, French. null = not sourced. */
  nominalFr: number | null;
  /** Capsule / delivery-profile outer diameter (mm) — the only field valid
   *  for SFAR. null = not sourced. */
  capsuleOuterDiameterMm: number | null;
  /** Manufacturer minimum access-vessel diameter requirement (mm). NOT an
   *  outer diameter; never feed it into SFAR in place of the OD. */
  minVesselDiameterMm: number | null;
  /** True when the sheath expands transiently during device passage;
   *  null = not sourced. */
  dynamicExpansion: boolean | null;
  /** Source note / URL + check date. null = legacy figure of unknown origin;
   *  treat as unverified. */
  source: string | null;
}

/** Sourced frame dimension record for one nominal size. */
export interface FrameGeometrySpec {
  /** Expanded frame height (mm) from the cited manufacturer document. */
  frameHeightMm: number;
  /** Document/URL + check date the value was read from. */
  source: string;
  verification: IFUVerificationStatus;
}

/** Verification state of a family's sizing table against the current IFU. */
export type IFUVerificationStatus = 'verified' | 'unverified';

/** Commercial availability. Discontinued devices never enter new-implant
 *  recommendations; they are retained for historical case review and ViV. */
export type CommercialStatus = 'active' | 'discontinued';

/** Traceability record for a family's sizing table. */
export interface ValveSizingProvenance {
  /** IFU region the table is meant to reflect ('nominal' = mixed literature). */
  region: 'US' | 'CE' | 'nominal';
  /** IFU document revision the table was checked against, if any. */
  ifuVersion: string | null;
  /** Human-readable source description. */
  source: string;
  /** ISO date of the last verification pass, null = never verified. */
  lastCheckedDate: string | null;
  verification: IFUVerificationStatus;
}

export interface ValveFamily {
  /** Stable machine identity ('sapien-3', 'myval-original', …). Display names
   *  can change with vendor branding; sessions and future geometry catalogs
   *  key on this id, never on `name`. */
  id: string;
  name: string;
  manufacturer: string;
  type: 'balloon-expandable' | 'self-expanding';
  commercialStatus: CommercialStatus;
  /** Shown when the family is excluded from recommendations. */
  statusNote?: string;
  provenance: ValveSizingProvenance;
  sizes: ValveSize[];
}

/** Shared provenance for the tables below: assembled from manufacturer
 *  literature and TAVI sizing references, not yet independently verified
 *  against a current, region-specific IFU revision. */
const UNVERIFIED_LITERATURE_PROVENANCE: ValveSizingProvenance = {
  region: 'nominal',
  ifuVersion: null,
  source: 'Manufacturer literature and published TAVI sizing references (see file header)',
  lastCheckedDate: null,
  verification: 'unverified',
};

/** Legacy delivery figure of unknown origin, kept only as an unsourced
 *  capsule-OD placeholder until the model/region-specific values are
 *  verified. `source: null` marks it unverified. */
const legacyDelivery = (capsuleOuterDiameterMm: number): DeliverySystemSpec => ({
  nominalFr: null,
  capsuleOuterDiameterMm,
  minVesselDiameterMm: null,
  dynamicExpansion: null,
  source: null,
});

/** SAPIEN 3 frame heights read from the Edwards SAPIEN 3 TAVR Coronary Access
 *  brochure (indexed table text; full PDF re-verification pending, see docs/
 *  TAVI_uc_kapak_duzeltme_raporu_2026-09-18.md E1). Applies to SAPIEN 3 only —
 *  NOT auto-copied to Ultra / Ultra RESILIA. */
const SAPIEN3_FRAME_SOURCE =
  'Edwards SAPIEN 3 TAVR Coronary Access Brochure (E1), indexed text checked 2026-09-18; re-verify against document image before numeric use';
const sapien3FrameGeometry = (frameHeightMm: number): FrameGeometrySpec => ({
  frameHeightMm,
  source: SAPIEN3_FRAME_SOURCE,
  verification: 'unverified',
});

// Edwards SAPIEN 3 Ultra. Ultra RESILIA is a SEPARATE product generation and
// is NOT represented by this entry; add it as its own family id when its
// region/IFU data is sourced.
const sapien3Ultra: ValveFamily = {
  id: 'sapien-3-ultra',
  name: 'Sapien 3 Ultra',
  manufacturer: 'Edwards Lifesciences',
  type: 'balloon-expandable',
  commercialStatus: 'active',
  provenance: UNVERIFIED_LITERATURE_PROVENANCE,
  sizes: [
    { size: 20, perimeterDiameterMin: 18.0, perimeterDiameterMax: 20.5, areaMin: 254, areaMax: 330, perimeterMin: 56.5, perimeterMax: 64.4, delivery: legacyDelivery(6.0) },
    { size: 23, perimeterDiameterMin: 20.5, perimeterDiameterMax: 23.5, areaMin: 330, areaMax: 434, perimeterMin: 64.4, perimeterMax: 73.9, delivery: legacyDelivery(6.0) },
    { size: 26, perimeterDiameterMin: 23.5, perimeterDiameterMax: 26.5, areaMin: 434, areaMax: 552, perimeterMin: 73.9, perimeterMax: 83.3, delivery: legacyDelivery(6.0) },
    { size: 29, perimeterDiameterMin: 26.5, perimeterDiameterMax: 29.5, areaMin: 552, areaMax: 683, perimeterMin: 83.3, perimeterMax: 92.7, delivery: legacyDelivery(6.7) },
  ],
};

// Medtronic Evolut FX
const evolutFX: ValveFamily = {
  id: 'evolut-fx',
  name: 'Evolut FX',
  manufacturer: 'Medtronic',
  type: 'self-expanding',
  commercialStatus: 'active',
  provenance: UNVERIFIED_LITERATURE_PROVENANCE,
  sizes: [
    { size: 23, perimeterDiameterMin: 18.0, perimeterDiameterMax: 20.0, areaMin: 254, areaMax: 314, perimeterMin: 56.5, perimeterMax: 62.8, delivery: legacyDelivery(6.0) },
    { size: 26, perimeterDiameterMin: 20.0, perimeterDiameterMax: 23.0, areaMin: 314, areaMax: 415, perimeterMin: 62.8, perimeterMax: 72.3, delivery: legacyDelivery(6.0) },
    { size: 29, perimeterDiameterMin: 23.0, perimeterDiameterMax: 26.0, areaMin: 415, areaMax: 531, perimeterMin: 72.3, perimeterMax: 81.7, delivery: legacyDelivery(6.0) },
    // D-EVOLUTFX-34: capsule OD 7.33 mm, 18 Fr equivalent per the Medtronic
    // Canada Evolut FX ordering page (M1). FX-specific; NOT copied to PRO+.
    { size: 34, perimeterDiameterMin: 26.0, perimeterDiameterMax: 30.0, areaMin: 531, areaMax: 707, perimeterMin: 81.7, perimeterMax: 94.2,
      delivery: {
        nominalFr: 18,
        capsuleOuterDiameterMm: 7.33,
        minVesselDiameterMm: null,
        dynamicExpansion: null,
        source: 'Medtronic Canada, Evolut FX ordering/delivery information (D-EVOLUTFX-34), checked 2026-09-18',
      } },
  ],
};

// Edwards SAPIEN 3 (non-Ultra), balloon-expandable. Frame heights carry the
// sourced E1 table (15.5/18.0/20.0/22.5 mm); the old shared 13 + 0.55·(size−20)
// formula under-drew every size by 2.5–4.6 mm.
const sapien3: ValveFamily = {
  id: 'sapien-3',
  name: 'Sapien 3',
  manufacturer: 'Edwards Lifesciences',
  type: 'balloon-expandable',
  commercialStatus: 'active',
  provenance: UNVERIFIED_LITERATURE_PROVENANCE,
  sizes: [
    { size: 20, perimeterDiameterMin: 18.6, perimeterDiameterMax: 20.9, areaMin: 273, areaMax: 345, perimeterMin: 58.6, perimeterMax: 65.8, delivery: legacyDelivery(6.0), frameGeometry: sapien3FrameGeometry(15.5) },
    { size: 23, perimeterDiameterMin: 20.7, perimeterDiameterMax: 23.4, areaMin: 338, areaMax: 430, perimeterMin: 65.2, perimeterMax: 73.5, delivery: legacyDelivery(6.0), frameGeometry: sapien3FrameGeometry(18.0) },
    { size: 26, perimeterDiameterMin: 23.4, perimeterDiameterMax: 26.3, areaMin: 430, areaMax: 546, perimeterMin: 73.5, perimeterMax: 82.8, delivery: legacyDelivery(6.0), frameGeometry: sapien3FrameGeometry(20.0) },
    { size: 29, perimeterDiameterMin: 26.2, perimeterDiameterMax: 29.5, areaMin: 540, areaMax: 683, perimeterMin: 82.4, perimeterMax: 92.7, delivery: legacyDelivery(6.7), frameGeometry: sapien3FrameGeometry(22.5) },
  ],
};

// Medtronic Evolut PRO+, self-expanding. Delivery figures deliberately NOT
// copied from the FX entry (different delivery system generation).
const evolutProPlus: ValveFamily = {
  id: 'evolut-pro-plus',
  name: 'Evolut PRO+',
  manufacturer: 'Medtronic',
  type: 'self-expanding',
  commercialStatus: 'active',
  provenance: UNVERIFIED_LITERATURE_PROVENANCE,
  sizes: [
    { size: 23, perimeterDiameterMin: 18.0, perimeterDiameterMax: 20.0, areaMin: 254, areaMax: 314, perimeterMin: 56.5, perimeterMax: 62.8, delivery: legacyDelivery(6.0) },
    { size: 26, perimeterDiameterMin: 20.0, perimeterDiameterMax: 23.0, areaMin: 314, areaMax: 415, perimeterMin: 62.8, perimeterMax: 72.3, delivery: legacyDelivery(6.0) },
    { size: 29, perimeterDiameterMin: 23.0, perimeterDiameterMax: 26.0, areaMin: 415, areaMax: 531, perimeterMin: 72.3, perimeterMax: 81.7, delivery: legacyDelivery(6.0) },
    { size: 34, perimeterDiameterMin: 26.0, perimeterDiameterMax: 30.0, areaMin: 531, areaMax: 707, perimeterMin: 81.7, perimeterMax: 94.2, delivery: legacyDelivery(6.7) },
  ],
};

// Boston Scientific ACURATE neo2, self-expanding (labels S/M/L → 23/25/27).
// Boston Scientific announced discontinuation of worldwide ACURATE sales in
// 2025; the family is kept for historical case review and ViV lookup but is
// excluded from new-implant recommendations.
const acurateNeo2: ValveFamily = {
  id: 'acurate-neo2',
  name: 'ACURATE neo2',
  manufacturer: 'Boston Scientific',
  type: 'self-expanding',
  commercialStatus: 'discontinued',
  statusNote: 'Worldwide sales discontinued by the manufacturer (2025). Retained for historical case review only.',
  provenance: UNVERIFIED_LITERATURE_PROVENANCE,
  sizes: [
    { size: 23, perimeterDiameterMin: 21.0, perimeterDiameterMax: 23.0, areaMin: 346, areaMax: 415, perimeterMin: 66.0, perimeterMax: 72.3, delivery: legacyDelivery(6.0) },
    { size: 25, perimeterDiameterMin: 23.0, perimeterDiameterMax: 25.0, areaMin: 415, areaMax: 491, perimeterMin: 72.3, perimeterMax: 78.5, delivery: legacyDelivery(6.0) },
    { size: 27, perimeterDiameterMin: 25.0, perimeterDiameterMax: 27.0, areaMin: 491, areaMax: 573, perimeterMin: 78.5, perimeterMax: 84.8, delivery: legacyDelivery(6.5) },
  ],
};

// Abbott Navitor, self-expanding
const navitor: ValveFamily = {
  id: 'navitor',
  name: 'Navitor',
  manufacturer: 'Abbott',
  type: 'self-expanding',
  commercialStatus: 'active',
  provenance: UNVERIFIED_LITERATURE_PROVENANCE,
  sizes: [
    { size: 23, perimeterDiameterMin: 19.0, perimeterDiameterMax: 21.0, areaMin: 284, areaMax: 346, perimeterMin: 59.7, perimeterMax: 66.0, delivery: legacyDelivery(6.0) },
    { size: 25, perimeterDiameterMin: 21.0, perimeterDiameterMax: 23.0, areaMin: 346, areaMax: 415, perimeterMin: 66.0, perimeterMax: 72.3, delivery: legacyDelivery(6.0) },
    { size: 27, perimeterDiameterMin: 23.0, perimeterDiameterMax: 25.0, areaMin: 415, areaMax: 491, perimeterMin: 72.3, perimeterMax: 78.5, delivery: legacyDelivery(6.5) },
    { size: 29, perimeterDiameterMin: 25.0, perimeterDiameterMax: 27.0, areaMin: 491, areaMax: 573, perimeterMin: 78.5, perimeterMax: 84.8, delivery: legacyDelivery(6.5) },
  ],
};

// Meril Myval — ORIGINAL hybrid-honeycomb generation only. Myval Octacor is a
// distinct two-row octagonal-cell design and is NOT represented by this entry;
// add it as `myval-octacor` with its own sourced data when in scope. Myval's
// distinguishing feature is its fine size matrix: conventional (20/23/26/29),
// intermediate (21.5/24.5/27.5) and extra-large (30.5/32) sizes. The annular
// bands below are contiguous 1.5 mm perimeter-diameter steps with
// area/perimeter kept internally consistent (perimeter = π·d, area = π·d²/4).
// ⚠ These intermediate bands are interpolated — verify against the current
// Meril Navigator / IFU matrix before clinical use (see file-level note).
const myval: ValveFamily = {
  id: 'myval-original',
  name: 'Myval',
  manufacturer: 'Meril Life Sciences',
  type: 'balloon-expandable',
  commercialStatus: 'active',
  statusNote: 'Sizing bands are interpolated, not read from the Meril Navigator/IFU matrix; excluded from automatic recommendations until verified.',
  provenance: {
    region: 'nominal',
    ifuVersion: null,
    source: 'Interpolated contiguous 1.5 mm perimeter-diameter bands (constructed, not IFU-derived)',
    lastCheckedDate: null,
    verification: 'unverified',
  },
  sizes: [
    { size: 20.0, perimeterDiameterMin: 18.0, perimeterDiameterMax: 19.5, areaMin: 254, areaMax: 299, perimeterMin: 56.5, perimeterMax: 61.3, delivery: legacyDelivery(6.0), sizingSource: 'interpolated' },
    { size: 21.5, perimeterDiameterMin: 19.5, perimeterDiameterMax: 21.0, areaMin: 299, areaMax: 346, perimeterMin: 61.3, perimeterMax: 66.0, delivery: legacyDelivery(6.0), sizingSource: 'interpolated' },
    { size: 23.0, perimeterDiameterMin: 21.0, perimeterDiameterMax: 22.5, areaMin: 346, areaMax: 398, perimeterMin: 66.0, perimeterMax: 70.7, delivery: legacyDelivery(6.0), sizingSource: 'interpolated' },
    { size: 24.5, perimeterDiameterMin: 22.5, perimeterDiameterMax: 24.0, areaMin: 398, areaMax: 452, perimeterMin: 70.7, perimeterMax: 75.4, delivery: legacyDelivery(6.0), sizingSource: 'interpolated' },
    { size: 26.0, perimeterDiameterMin: 24.0, perimeterDiameterMax: 25.5, areaMin: 452, areaMax: 511, perimeterMin: 75.4, perimeterMax: 80.1, delivery: legacyDelivery(6.5), sizingSource: 'interpolated' },
    { size: 27.5, perimeterDiameterMin: 25.5, perimeterDiameterMax: 27.0, areaMin: 511, areaMax: 573, perimeterMin: 80.1, perimeterMax: 84.8, delivery: legacyDelivery(6.5), sizingSource: 'interpolated' },
    { size: 29.0, perimeterDiameterMin: 27.0, perimeterDiameterMax: 28.5, areaMin: 573, areaMax: 638, perimeterMin: 84.8, perimeterMax: 89.5, delivery: legacyDelivery(6.5), sizingSource: 'interpolated' },
    { size: 30.5, perimeterDiameterMin: 28.5, perimeterDiameterMax: 30.0, areaMin: 638, areaMax: 707, perimeterMin: 89.5, perimeterMax: 94.2, delivery: legacyDelivery(6.5), sizingSource: 'interpolated' },
    { size: 32.0, perimeterDiameterMin: 30.0, perimeterDiameterMax: 31.5, areaMin: 707, areaMax: 779, perimeterMin: 94.2, perimeterMax: 99.0, delivery: legacyDelivery(6.5), sizingSource: 'interpolated' },
  ],
};

export const VALVE_FAMILIES: ValveFamily[] = [
  sapien3,
  sapien3Ultra,
  evolutFX,
  evolutProPlus,
  acurateNeo2,
  navitor,
  myval,
];

/**
 * Resolve a user selection (family name + nominal size) back to its family and
 * size entries in VALVE_FAMILIES. Returns null when the selection no longer
 * matches the database (e.g. after a vendor rename / IFU revision). Used by the
 * virtual deployment view and device-type-aware risk scoring.
 */
export function resolveSelectedValve(
  familyName: string,
  sizeMm: number,
): { family: ValveFamily; size: ValveSize } | null {
  const family = VALVE_FAMILIES.find((f) => f.name === familyName);
  if (!family) return null;
  // Match on exact nominal size label. Myval uses 0.5mm increments, so a small
  // epsilon guards against float compare noise.
  const size = family.sizes.find(
    (s) => Math.abs(s.size - sizeMm) < 0.01,
  );
  if (!size) return null;
  return { family, size };
}

export type ValveFitStatus =
  /** Measurement sits inside a verified-usable band; primarySize is set. */
  | 'in-range'
  /** Below the family's smallest band; no suitable size exists. */
  | 'undersized'
  /** Above the family's largest band; no suitable size exists. */
  | 'oversized'
  /** Inside the family's overall span but in a gap between usable bands. */
  | 'out-of-range'
  /** Perimeter/area input non-finite or non-positive. */
  | 'invalid-measurement'
  /** Family excluded: manufacturer discontinued the device. */
  | 'excluded-discontinued'
  /** Family excluded: sizing rows are interpolated/unverified. */
  | 'excluded-unverified';

export interface ValveSizeRecommendation {
  family: ValveFamily;
  /** Set ONLY for 'in-range'. Out-of-range measurements no longer clamp to the
   *  nearest size; "no suitable size" is a result, not a fallback pick. */
  primarySize: ValveSize | null;
  /** Adjacent size, listed only when the measurement also satisfies that
   *  size's own IFU band (shared boundary). Never an unvetted neighbour. */
  alternativeSize: ValveSize | null;
  fitStatus: ValveFitStatus;
  /** Confidence of the sizing basis. 'experimental' = the family's sizing
   *  table is not verified against a current region-specific IFU; a pick from
   *  such a table is a research visualization aid and must never be presented
   *  as a verified device recommendation. UI, report text and exports carry
   *  this state unchanged. */
  sizingConfidence: 'ifu-verified' | 'experimental';
  /** Why the family produced no recommendation (exclusions / no-fit). */
  exclusionReason?: string;
  /** Cover index: (prosthesis_diameter - annulus_diameter) / prosthesis_diameter × 100 */
  coverIndex?: number;
  /**
   * Headline oversizing percentage, computed by the metric the manufacturer
   * sizes the device with: AREA for balloon-expandable (Edwards/Meril),
   * PERIMETER for self-expanding (Medtronic/Abbott/Boston). Mixing the two
   * inflates self-expanding oversizing roughly twofold (area scales with d²).
   */
  oversizingPct?: number;
  /** Which metric `oversizingPct` was computed from. */
  oversizingMetric?: 'area' | 'perimeter';
  /** Sizing warning message */
  sizingWarning?: string;
}

/**
 * Given annular measurements, recommend valve sizes for each family.
 *
 * Sizing criterion follows the manufacturer: balloon-expandable valves
 * (Edwards Sapien, Meril Myval) are sized by annular AREA; self-expanding
 * valves (Medtronic Evolut, Abbott Navitor, Boston ACURATE) by annular
 * PERIMETER. Oversizing is likewise reported in the matching metric — the two
 * are NOT interchangeable (area scales with diameter², so an area figure
 * roughly doubles the equivalent perimeter oversizing).
 */
export function recommendValveSizes(
  perimeterMm: number,
  areaMm2: number,
): ValveSizeRecommendation[] {
  const perimDiameter = perimeterMm / Math.PI;
  const invalidInput =
    !Number.isFinite(perimeterMm) || !Number.isFinite(areaMm2) ||
    perimeterMm <= 0 || areaMm2 <= 0;

  return VALVE_FAMILIES.map((family): ValveSizeRecommendation => {
    // Family-level IFU verification → per-recommendation confidence state.
    // 'experimental' rides along every result from this family so no consumer
    // can present an unverified pick as a verified recommendation.
    const sizingConfidence: 'ifu-verified' | 'experimental' =
      family.provenance.verification === 'verified' ? 'ifu-verified' : 'experimental';

    if (invalidInput) {
      return {
        family, primarySize: null, alternativeSize: null, sizingConfidence,
        fitStatus: 'invalid-measurement',
        exclusionReason: 'Annulus perimeter/area is missing or not a valid positive number.',
      };
    }
    if (family.commercialStatus !== 'active') {
      return {
        family, primarySize: null, alternativeSize: null, sizingConfidence,
        fitStatus: 'excluded-discontinued',
        exclusionReason: family.statusNote ?? 'Device no longer commercially available.',
      };
    }

    const sizedByArea = family.type === 'balloon-expandable';
    const value = sizedByArea ? areaMm2 : perimDiameter;
    const lo = (vs: ValveSize) => (sizedByArea ? vs.areaMin : vs.perimeterDiameterMin);
    const hi = (vs: ValveSize) => (sizedByArea ? vs.areaMax : vs.perimeterDiameterMax);

    // Interpolated (non-IFU) rows never enter automatic recommendations.
    const usableSizes = family.sizes.filter((vs) => vs.sizingSource !== 'interpolated');
    if (usableSizes.length === 0) {
      return {
        family, primarySize: null, alternativeSize: null, sizingConfidence,
        fitStatus: 'excluded-unverified',
        exclusionReason: family.statusNote ?? 'Sizing table not verified against the manufacturer IFU.',
      };
    }

    let primarySize: ValveSize | null = null;
    let alternativeSize: ValveSize | null = null;
    let fitStatus: ValveFitStatus = 'out-of-range';
    let exclusionReason: string | undefined;

    for (const vs of usableSizes) {
      if (value >= lo(vs) && value <= hi(vs)) {
        primarySize = vs;
        fitStatus = 'in-range';
        break;
      }
    }

    // No clamping outside the family range: out-of-range means NO suitable
    // size, not the nearest one.
    if (!primarySize) {
      const smallest = usableSizes[0];
      const largest = usableSizes[usableSizes.length - 1];
      const metric = sizedByArea ? 'area' : 'perimeter-derived diameter';
      if (value < lo(smallest)) {
        fitStatus = 'undersized';
        exclusionReason = `Annulus ${metric} below the smallest ${family.name} band; no suitable size.`;
      } else if (value > hi(largest)) {
        fitStatus = 'oversized';
        exclusionReason = `Annulus ${metric} above the largest ${family.name} band; no suitable size.`;
      } else {
        fitStatus = 'out-of-range';
        exclusionReason = `Annulus ${metric} falls between ${family.name} bands; no suitable size.`;
      }
    }

    // Alternative (adjacent size): offered only when the measurement ALSO
    // satisfies that size's own band (i.e. sits exactly on the shared
    // boundary). An adjacent size whose band the measurement fails is not a
    // valid alternative.
    if (primarySize) {
      const idx = usableSizes.indexOf(primarySize);
      const neighbour = value > (lo(primarySize) + hi(primarySize)) / 2
        ? usableSizes[idx + 1]
        : usableSizes[idx - 1];
      if (neighbour && value >= lo(neighbour) && value <= hi(neighbour)) {
        alternativeSize = neighbour;
      }
    }

    // Cover index + modality-appropriate oversizing.
    let coverIndex: number | undefined;
    let oversizingPct: number | undefined;
    let oversizingMetric: 'area' | 'perimeter' | undefined;
    let sizingWarning: string | undefined;

    if (primarySize) {
      // Cover index = (nominal device diameter − annulus perimeter-diameter) / device × 100.
      coverIndex = ((primarySize.size - perimDiameter) / primarySize.size) * 100;

      // Nominal device geometry from its label diameter.
      const areaOversizing = (Math.PI * (primarySize.size / 2) ** 2 / areaMm2 - 1) * 100;
      const perimeterOversizing = (Math.PI * primarySize.size / perimeterMm - 1) * 100;
      oversizingMetric = sizedByArea ? 'area' : 'perimeter';
      oversizingPct = sizedByArea ? areaOversizing : perimeterOversizing;

      // Warnings — dangerous directions only; "ideal" oversizing differs by
      // device family (e.g. Evolut targets ~20% perimeter, ACURATE far less),
      // so we do not flag merely-low oversizing.
      if (coverIndex < 0) {
        sizingWarning = `Undersized: cover index ${coverIndex.toFixed(1)}% (negative). Embolization / PVL risk.`;
      } else if (sizedByArea && areaOversizing > 20) {
        sizingWarning = `Area oversizing ${areaOversizing.toFixed(0)}% (>20%). Annular rupture risk; consider a self-expanding alternative.`;
      } else if (!sizedByArea && perimeterOversizing > 30) {
        sizingWarning = `Perimeter oversizing ${perimeterOversizing.toFixed(0)}% (>30%). Excess oversizing — rupture / conduction risk.`;
      }
    }

    return { family, primarySize, alternativeSize, fitStatus, sizingConfidence, exclusionReason, coverIndex, oversizingPct, oversizingMetric, sizingWarning };
  });
}

/**
 * Risk thresholds based on TAVR literature and the procedural manual.
 *
 * 'unknown' means the underlying structure was NOT measured; an unmeasured
 * structure is never treated as normal and never yields 'low'.
 */
export type TAVRRiskLevel = 'low' | 'moderate' | 'high' | 'unknown';

export interface TAVRRiskAssessment {
  coronaryObstructionRisk: TAVRRiskLevel;
  coronaryObstructionNote: string;
  /** Per-side classification; 'unknown' when that ostium height is missing. */
  leftCoronaryObstructionRisk: TAVRRiskLevel;
  rightCoronaryObstructionRisk: TAVRRiskLevel;
  conductionDisturbanceRisk: TAVRRiskLevel;
  conductionDisturbanceNote: string;
  annularRuptureRisk: TAVRRiskLevel;
  annularRuptureNote: string;
}

/**
 * BAV (Bicuspid Aortic Valve) detection helper.
 * Returns warning if annulus eccentricity suggests BAV anatomy.
 */
export function assessBAVRisk(eccentricity: number, minDiameterMm: number, maxDiameterMm: number): {
  isSuspectedBAV: boolean;
  bavWarning: string;
} {
  // BAV typically shows high eccentricity (>0.25) and large min/max diameter ratio
  const ratio = maxDiameterMm / Math.max(minDiameterMm, 1);
  if (eccentricity > 0.25 || ratio > 1.3) {
    return {
      isSuspectedBAV: true,
      bavWarning: `High eccentricity (${eccentricity.toFixed(2)}, ratio ${ratio.toFixed(2)}) — consider bicuspid aortic valve (BAV). BAV requires specialized sizing: use intercommissural distance, evaluate raphe position, and consider self-expanding valve platform.`,
    };
  }
  return { isSuspectedBAV: false, bavWarning: '' };
}

/**
 * Compute pacemaker risk score (0-10 scale) based on multiple factors.
 * Higher score = higher risk of needing permanent pacemaker post-TAVR.
 *
 * Rule-based composite, NOT a validated event-probability model. `null` /
 * `undefined` inputs mean "not recorded"; they contribute 0 points but are
 * reported in `missingInputs` so an incomplete dataset is never silently
 * scored as favorable.
 */
export function computePacemakerRiskScore(params: {
  membranousSeptumLengthMm?: number | null;
  /** Planned implant depth from the deployment simulation; a plan input,
   *  distinct from the measured membranous septum length. */
  implantDepthMm?: number | null;
  /** null/undefined = no prosthesis selected (device type unknown). */
  isSelfExpanding?: boolean | null;
  /** null/undefined = ECG status not recorded. */
  hasPreExistingRBBB?: boolean | null;
}): { score: number; factors: string[]; missingInputs: string[] } {
  let score = 0;
  const factors: string[] = [];
  const missingInputs: string[] = [];

  if (params.membranousSeptumLengthMm != null) {
    if (params.membranousSeptumLengthMm < 2) { score += 4; factors.push('Very short MS (<2mm)'); }
    else if (params.membranousSeptumLengthMm < 4) { score += 3; factors.push('Short MS (<4mm)'); }
    else if (params.membranousSeptumLengthMm < 6) { score += 1; factors.push('Borderline MS (4-6mm)'); }
  } else {
    missingInputs.push('Membranous septum not measured');
  }

  if (params.implantDepthMm != null) {
    // Deeper implant = higher risk (>6mm considered deep)
    if (params.implantDepthMm > 8) { score += 3; factors.push('Deep implant (>8mm)'); }
    else if (params.implantDepthMm > 6) { score += 2; factors.push('Moderate depth (6-8mm)'); }
  } else {
    missingInputs.push('Planned implant depth not set');
  }

  if (params.isSelfExpanding == null) {
    missingInputs.push('Prosthesis not selected (device type unknown)');
  } else if (params.isSelfExpanding) {
    score += 1; factors.push('Self-expanding valve');
  }

  if (params.hasPreExistingRBBB == null) {
    missingInputs.push('ECG / RBBB status not recorded');
  } else if (params.hasPreExistingRBBB) {
    score += 2; factors.push('Pre-existing RBBB');
  }

  return { score: Math.min(score, 10), factors, missingInputs };
}

export function assessTAVRRisks(params: {
  leftCoronaryHeightMm?: number | null;
  rightCoronaryHeightMm?: number | null;
  membranousSeptumLengthMm?: number | null;
  annulusCalcificationGrade: number;
  cuspCalcificationGrade: number;
  sinusWidthMm?: number | null;
  perimeterDerivedDiameterMm?: number | null;
}): TAVRRiskAssessment {
  // Combined coronary + SOV assessment
  const hasNarrowSOV = params.sinusWidthMm != null && params.sinusWidthMm < 30;

  // Per-side coronary obstruction classification. A missing ostium height is
  // 'unknown'; it is never substituted with a tall sentinel value, so an
  // unmeasured coronary can never read as low risk.
  const sideRisk = (heightMm: number | null | undefined): TAVRRiskLevel => {
    if (heightMm == null || !Number.isFinite(heightMm)) return 'unknown';
    if (heightMm < 10) return 'high';
    if (heightMm < 12 || (heightMm < 14 && hasNarrowSOV)) return 'moderate';
    return 'low';
  };
  const leftRisk = sideRisk(params.leftCoronaryHeightMm);
  const rightRisk = sideRisk(params.rightCoronaryHeightMm);

  const order: Record<TAVRRiskLevel, number> = { low: 0, moderate: 1, high: 2, unknown: -1 };
  const measuredRisks = [leftRisk, rightRisk].filter((r) => r !== 'unknown');
  const worstMeasured = measuredRisks.length > 0
    ? measuredRisks.reduce((a, b) => (order[b] > order[a] ? b : a))
    : null;

  const sideLabel = (side: 'LCO' | 'RCO', h: number | null | undefined, r: TAVRRiskLevel) =>
    r === 'unknown' ? `${side} not measured; risk unknown` : `${side} ${h!.toFixed(1)}mm (${r})`;

  let coronaryRisk: TAVRRiskLevel;
  let coronaryNote: string;
  const sovSuffix = hasNarrowSOV ? ` | narrow SOV (${params.sinusWidthMm!.toFixed(0)}mm)` : '';
  const sideSummary =
    `${sideLabel('LCO', params.leftCoronaryHeightMm, leftRisk)}; ` +
    `${sideLabel('RCO', params.rightCoronaryHeightMm, rightRisk)}${sovSuffix}`;

  if (worstMeasured == null) {
    coronaryRisk = 'unknown';
    coronaryNote = 'Neither coronary ostium height measured; obstruction risk cannot be assessed.';
  } else {
    coronaryRisk = worstMeasured;
    if (worstMeasured === 'high') {
      coronaryNote = `${sideSummary}; high risk of coronary obstruction. Consider BASILICA or coronary protection strategy.`;
    } else if (worstMeasured === 'moderate') {
      coronaryNote = `${sideSummary}; evaluate leaflet length and calcification for obstruction risk.`;
    } else {
      coronaryNote = `${sideSummary}; measured coronary heights adequate.`;
    }
    if (leftRisk === 'unknown' || rightRisk === 'unknown') {
      coronaryNote += ' One ostium is unmeasured; this assessment covers the measured side only.';
    }
  }

  // Conduction disturbance risk (based on membranous septum length). An
  // unmeasured septum yields 'unknown', not 'low'.
  let conductionRisk: TAVRRiskLevel = 'unknown';
  let conductionNote = 'Membranous septum not measured; conduction risk cannot be assessed.';

  if (params.membranousSeptumLengthMm != null) {
    conductionRisk = 'low';
    if (params.membranousSeptumLengthMm < 4) {
      conductionRisk = 'high';
      conductionNote = `Short membranous septum (${params.membranousSeptumLengthMm.toFixed(1)}mm <4mm) — high risk of post-procedural heart block. Consider temporary pacemaker standby.`;
    } else if (params.membranousSeptumLengthMm < 6) {
      conductionRisk = 'moderate';
      conductionNote = `Membranous septum ${params.membranousSeptumLengthMm.toFixed(1)}mm — moderate conduction risk. Monitor post-implant.`;
    } else {
      conductionNote = `Membranous septum ${params.membranousSeptumLengthMm.toFixed(1)}mm — low conduction risk.`;
    }
  }

  // Annular rupture risk
  let ruptureRisk: TAVRRiskLevel = 'low';
  let ruptureNote = 'Standard risk profile';

  if (params.annulusCalcificationGrade >= 3) {
    ruptureRisk = 'high';
    ruptureNote = 'Severe annular calcification — elevated risk of annular rupture with balloon-expandable valves. Consider self-expanding platform.';
  } else if (params.annulusCalcificationGrade >= 2 && params.cuspCalcificationGrade >= 2) {
    ruptureRisk = 'moderate';
    ruptureNote = 'Moderate annular + cusp calcification — careful sizing and gradual balloon inflation recommended.';
  }

  return {
    coronaryObstructionRisk: coronaryRisk,
    coronaryObstructionNote: coronaryNote,
    leftCoronaryObstructionRisk: leftRisk,
    rightCoronaryObstructionRisk: rightRisk,
    conductionDisturbanceRisk: conductionRisk,
    conductionDisturbanceNote: conductionNote,
    annularRuptureRisk: ruptureRisk,
    annularRuptureNote: ruptureNote,
  };
}

/**
 * Sheath-to-femoral-artery ratio (SFAR) cutoff. SFAR > 1.05 is the validated
 * threshold associated with increased major vascular complications in TAVR.
 */
export const SFAR_THRESHOLD = 1.05;

export interface SheathFitAssessment {
  sheathOuterDiameterMm: number;
  minLumenDiameterMm: number;
  /** marginMm = minLumenDiameterMm - sheathOuterDiameterMm */
  marginMm: number;
  /** SFAR = sheathOD / minLumen (dimensionless) */
  sfar: number;
  feasibility: 'feasible' | 'borderline' | 'unfavorable';
  note: string;
}

/**
 * Assess ilio-femoral access feasibility for a given sheath OD vs the minimum
 * lumen diameter along the access path. SFAR and absolute margin are both used;
 * heavy calcification escalates a borderline-by-SFAR case to unfavorable.
 *
 * `sheathOuterDiameterMm` MUST be a capsule/delivery-profile OUTER diameter
 * (DeliverySystemSpec.capsuleOuterDiameterMm). Never pass a nominal French
 * conversion or a manufacturer minimum-vessel requirement here; those are
 * different concepts and invalidate the SFAR threshold.
 */
export function assessSheathFit(
  minLumenDiameterMm: number,
  sheathOuterDiameterMm: number,
  hasModerateOrSevereCalcification: boolean
): SheathFitAssessment {
  const marginMm = minLumenDiameterMm - sheathOuterDiameterMm;
  const sfar = minLumenDiameterMm > 0 ? sheathOuterDiameterMm / minLumenDiameterMm : Infinity;

  let feasibility: 'feasible' | 'borderline' | 'unfavorable';
  let note: string;

  // SFAR > 1.05 is the validated cutoff. (A lumen narrower than the sheath
  // always yields SFAR > 1, but SFAR up to 1.05 is still considered borderline
  // rather than outright unfavorable, so we gate on SFAR only here.)
  if (sfar > SFAR_THRESHOLD) {
    feasibility = 'unfavorable';
    note = `Unfavorable access — SFAR ${sfar.toFixed(2)} (min lumen ${minLumenDiameterMm.toFixed(1)} mm vs sheath ${sheathOuterDiameterMm.toFixed(1)} mm). High vascular-complication risk; consider alternative access.`;
  } else if (sfar > 1.0 || marginMm < 1.0) {
    if (hasModerateOrSevereCalcification && sfar > 1.0) {
      feasibility = 'unfavorable';
      note = `Borderline SFAR ${sfar.toFixed(2)} with moderate/severe calcification — escalated to unfavorable. Consider alternative access.`;
    } else {
      feasibility = 'borderline';
      note = `Borderline access — SFAR ${sfar.toFixed(2)}, margin ${marginMm.toFixed(1)} mm. Heavy calcification or tortuosity raises complication risk.`;
    }
  } else {
    feasibility = 'feasible';
    note = `Feasible — SFAR ${sfar.toFixed(2)}, margin ${marginMm.toFixed(1)} mm.`;
  }

  return { sheathOuterDiameterMm, minLumenDiameterMm, marginMm, sfar, feasibility, note };
}
