import { describe, it, expect } from 'vitest';
import {
  VALVE_FAMILIES,
  recommendValveSizes,
  assessBAVRisk,
  assessTAVRRisks,
  computePacemakerRiskScore,
} from './TAVIValveDatabase';

describe('VALVE_FAMILIES integrity', () => {
  it('contains all 7 expected families with non-empty size lists', () => {
    expect(VALVE_FAMILIES).toHaveLength(7);
    const names = VALVE_FAMILIES.map((f) => f.name).sort();
    expect(names).toEqual(
      ['ACURATE neo2', 'Evolut FX', 'Evolut PRO+', 'Myval', 'Navitor', 'Sapien 3', 'Sapien 3 Ultra'].sort(),
    );
    for (const f of VALVE_FAMILIES) {
      expect(f.sizes.length).toBeGreaterThan(0);
      expect(['balloon-expandable', 'self-expanding']).toContain(f.type);
    }
  });

  it('gives every family a unique stable machine id, distinct from the display name', () => {
    const ids = VALVE_FAMILIES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    // Myval entry represents the ORIGINAL generation only, keyed as such.
    expect(VALVE_FAMILIES.find((f) => f.name === 'Myval')?.id).toBe('myval-original');
    // Octacor is a distinct design and must not share the original's identity.
    expect(ids).not.toContain('myval');
  });

  it('carries the sourced SAPIEN 3 frame-height table (E1) — not the old shared formula', () => {
    const s3 = VALVE_FAMILIES.find((f) => f.id === 'sapien-3')!;
    const expected: Record<number, number> = { 20: 15.5, 23: 18.0, 26: 20.0, 29: 22.5 };
    for (const s of s3.sizes) {
      expect(s.frameGeometry?.frameHeightMm).toBeCloseTo(expected[s.size], 6);
      expect(s.frameGeometry?.source).toMatch(/Coronary Access/i);
      // Old formula 13 + (size − 20) × 0.55 under-drew every size.
      expect(s.frameGeometry!.frameHeightMm).toBeGreaterThan(13 + (s.size - 20) * 0.55);
    }
    // NOT auto-copied to Ultra: no sourced Ultra table exists yet.
    const ultra = VALVE_FAMILIES.find((f) => f.id === 'sapien-3-ultra')!;
    expect(ultra.sizes.every((s) => s.frameGeometry === undefined)).toBe(true);
  });

  it('records the Evolut FX 34 capsule OD (7.33 mm, 18 Fr) without copying it to PRO+', () => {
    const fx34 = VALVE_FAMILIES.find((f) => f.id === 'evolut-fx')!.sizes.find((s) => s.size === 34)!;
    expect(fx34.delivery?.capsuleOuterDiameterMm).toBeCloseTo(7.33, 6);
    expect(fx34.delivery?.nominalFr).toBe(18);
    expect(fx34.delivery?.source).toMatch(/Medtronic Canada/i);
    const pro34 = VALVE_FAMILIES.find((f) => f.id === 'evolut-pro-plus')!.sizes.find((s) => s.size === 34)!;
    expect(pro34.delivery?.capsuleOuterDiameterMm).not.toBeCloseTo(7.33, 6);
    expect(pro34.delivery?.source).toBeNull(); // legacy, unsourced
  });

  it('separates delivery concepts: unsourced legacy figures carry no Fr / min-vessel claims', () => {
    for (const f of VALVE_FAMILIES) {
      for (const s of f.sizes) {
        if (!s.delivery || s.delivery.source != null) continue;
        expect(s.delivery.nominalFr).toBeNull();
        expect(s.delivery.minVesselDiameterMm).toBeNull();
        expect(s.delivery.dynamicExpansion).toBeNull();
      }
    }
  });

  it('keeps perimeter-derived diameter consistent with perimeter (d = P/π) for every size', () => {
    for (const f of VALVE_FAMILIES) {
      for (const s of f.sizes) {
        expect(Math.abs(s.perimeterDiameterMin - s.perimeterMin / Math.PI)).toBeLessThan(0.15);
        expect(Math.abs(s.perimeterDiameterMax - s.perimeterMax / Math.PI)).toBeLessThan(0.15);
        expect(s.perimeterDiameterMax).toBeGreaterThan(s.perimeterDiameterMin);
        expect(s.areaMax).toBeGreaterThan(s.areaMin);
      }
    }
  });
});

describe('recommendValveSizes', () => {
  it('picks the in-range size for a mid-range annulus (Sapien 3 26mm)', () => {
    // perimeter 78mm → d ≈ 24.8mm, inside Sapien 3 26mm range (23.4–26.3)
    const recs = recommendValveSizes(78, 480);
    const s3 = recs.find((r) => r.family.name === 'Sapien 3');
    expect(s3?.fitStatus).toBe('in-range');
    expect(s3?.primarySize?.size).toBe(26);
  });

  it('returns an in-range pick for every active, non-interpolated family at a typical 72mm perimeter', () => {
    const recs = recommendValveSizes(72, 410); // d ≈ 22.9mm
    expect(recs).toHaveLength(7);
    for (const r of recs) {
      if (r.family.name === 'ACURATE neo2' || r.family.name === 'Myval') continue;
      expect(r.fitStatus).toBe('in-range');
      expect(r.primarySize).not.toBeNull();
    }
  });

  it('excludes a discontinued device from new-implant recommendations', () => {
    const recs = recommendValveSizes(72, 410);
    const ac = recs.find((r) => r.family.name === 'ACURATE neo2')!;
    expect(ac.family.commercialStatus).toBe('discontinued');
    expect(ac.fitStatus).toBe('excluded-discontinued');
    expect(ac.primarySize).toBeNull();
    expect(ac.exclusionReason).toMatch(/discontinued/i);
  });

  it('excludes interpolated (non-IFU) sizing rows from automatic recommendation', () => {
    const recs = recommendValveSizes(72, 410);
    const my = recs.find((r) => r.family.name === 'Myval')!;
    expect(my.family.sizes.every((s) => s.sizingSource === 'interpolated')).toBe(true);
    expect(my.fitStatus).toBe('excluded-unverified');
    expect(my.primarySize).toBeNull();
  });

  it('marks every recommendation from an unverified table as experimental (UI/report state)', () => {
    const recs = recommendValveSizes(72, 410);
    for (const r of recs) {
      if (r.family.provenance.verification === 'verified') {
        expect(r.sizingConfidence).toBe('ifu-verified');
      } else {
        expect(r.sizingConfidence).toBe('experimental');
      }
    }
    // Currently no family is IFU-verified, so no pick may present as verified.
    expect(recs.every((r) => r.sizingConfidence === 'experimental')).toBe(true);
  });

  it('records IFU provenance on every family (traceability)', () => {
    for (const f of VALVE_FAMILIES) {
      expect(f.provenance.verification).toMatch(/^(verified|unverified)$/);
      expect(f.provenance.source.length).toBeGreaterThan(0);
      expect(['active', 'discontinued']).toContain(f.commercialStatus);
    }
  });

  it('returns NO size (not a clamped pick) below the smallest and above the largest band', () => {
    const tiny = recommendValveSizes(40, 130); // d ≈ 12.7mm
    const s3 = tiny.find((r) => r.family.name === 'Sapien 3')!;
    expect(s3.fitStatus).toBe('undersized');
    expect(s3.primarySize).toBeNull();
    expect(s3.alternativeSize).toBeNull();
    expect(s3.exclusionReason).toMatch(/no suitable size/i);

    const huge = recommendValveSizes(120, 1100); // d ≈ 38mm
    const s3b = huge.find((r) => r.family.name === 'Sapien 3')!;
    expect(s3b.fitStatus).toBe('oversized');
    expect(s3b.primarySize).toBeNull();
  });

  it('rejects zero / non-finite measurements as invalid instead of sizing them', () => {
    for (const [p, a] of [[0, 0], [NaN, 400], [72, Infinity], [-5, 400]] as const) {
      const recs = recommendValveSizes(p, a);
      expect(recs.every((r) => r.fitStatus === 'invalid-measurement' && r.primarySize === null)).toBe(true);
    }
  });

  it('offers an adjacent alternative only when the measurement also satisfies that band (shared boundary)', () => {
    // Sapien 3: 23mm area band 338–430, 26mm band 430–546. Area exactly 430 sits on both.
    const boundary = recommendValveSizes(75, 430);
    const s3 = boundary.find((r) => r.family.name === 'Sapien 3')!;
    expect(s3.fitStatus).toBe('in-range');
    expect(s3.primarySize?.size).toBe(23);
    expect(s3.alternativeSize?.size).toBe(26);

    // Area 480 is inside the 26mm band only → no unvetted neighbour offered.
    const mid = recommendValveSizes(78, 480);
    const s3m = mid.find((r) => r.family.name === 'Sapien 3')!;
    expect(s3m.primarySize?.size).toBe(26);
    expect(s3m.alternativeSize).toBeNull();
  });

  it('reports PERIMETER-based oversizing for self-expanding valves and does not warn inside the band', () => {
    // Evolut PRO+ 23mm nominal perimeter π·23 ≈ 72.3mm. Annulus perimeter
    // 56.6mm sits at the bottom of the 23mm band (d ≈ 18.0mm) → perimeter
    // oversizing ≈ 28%, below the 30% excess threshold.
    const recs = recommendValveSizes(56.6, 255);
    const ep = recs.find((r) => r.family.name === 'Evolut PRO+')!;
    expect(ep.fitStatus).toBe('in-range');
    expect(ep.primarySize?.size).toBe(23);
    expect(ep.oversizingMetric).toBe('perimeter');
    expect(ep.oversizingPct!).toBeGreaterThan(25);
    expect(ep.oversizingPct!).toBeLessThan(30);
    expect(ep.sizingWarning).toBeUndefined();
  });

  it('does NOT false-alarm a normally-oversized self-expanding pick (perimeter vs area)', () => {
    // Perimeter 76.2mm, area 459.7mm² → Evolut 29; perimeter oversizing ≈ 20%
    // (the literature target). The old area-based math flagged ~44% — regression guard.
    const recs = recommendValveSizes(76.2, 459.7);
    const ev = recs.find((r) => r.family.name === 'Evolut FX')!;
    expect(ev.primarySize?.size).toBe(29);
    expect(ev.oversizingMetric).toBe('perimeter');
    expect(ev.oversizingPct!).toBeLessThan(25);
    expect(ev.sizingWarning).toBeUndefined();
  });

  it('suggests a self-expanding alternative for an over-oversized balloon-expandable pick', () => {
    // Sapien 3 Ultra 23mm (nominal area ≈ 415mm²), band 330–434. Area 335 →
    // ~24% area oversizing (>20%) while still inside the IFU band.
    const recs = recommendValveSizes(66, 335);
    const s3 = recs.find((r) => r.family.name === 'Sapien 3 Ultra')!;
    expect(s3.fitStatus).toBe('in-range');
    expect(s3.primarySize?.size).toBe(23);
    expect(s3.sizingWarning).toMatch(/self-expanding alternative/i);
  });

  it('produces a negative cover index (embolization warning) when the annulus exceeds the valve', () => {
    // perimeter 92.3 → d ≈ 29.4mm, just over the Sapien 3 29mm nominal but
    // still inside the 29mm area band (540–683) → in-range with negative CI.
    const recs = recommendValveSizes(92.3, 680);
    const s3 = recs.find((r) => r.family.name === 'Sapien 3')!;
    expect(s3.primarySize?.size).toBe(29);
    expect(s3.coverIndex!).toBeLessThan(0);
    expect(s3.sizingWarning).toMatch(/embolization|PVL/i);
  });
});

describe('assessBAVRisk', () => {
  it('flags suspected BAV for high eccentricity', () => {
    expect(assessBAVRisk(0.3, 20, 28).isSuspectedBAV).toBe(true);
  });
  it('flags suspected BAV for a high max/min ratio even at low eccentricity', () => {
    expect(assessBAVRisk(0.1, 20, 28).isSuspectedBAV).toBe(true); // ratio 1.4 > 1.3
  });
  it('does not flag a near-circular annulus', () => {
    expect(assessBAVRisk(0.1, 24, 25).isSuspectedBAV).toBe(false);
  });
});

describe('computePacemakerRiskScore', () => {
  it('scores a very short membranous septum highly', () => {
    const r = computePacemakerRiskScore({ membranousSeptumLengthMm: 1.5, isSelfExpanding: true });
    expect(r.score).toBeGreaterThanOrEqual(5); // +4 MS + 1 SE
    expect(r.factors.join(' ')).toMatch(/MS/);
  });
  it('caps the score at 10', () => {
    const r = computePacemakerRiskScore({
      membranousSeptumLengthMm: 1,
      implantDepthMm: 10,
      isSelfExpanding: true,
      hasPreExistingRBBB: true,
    });
    expect(r.score).toBe(10);
  });
  it('returns a low score for favorable anatomy', () => {
    const r = computePacemakerRiskScore({ membranousSeptumLengthMm: 8, isSelfExpanding: false, implantDepthMm: 3, hasPreExistingRBBB: false });
    expect(r.score).toBe(0);
    expect(r.missingInputs).toEqual([]);
  });
  it('reports missing device type / ECG / septum instead of scoring them as favorable', () => {
    const r = computePacemakerRiskScore({});
    expect(r.score).toBe(0);
    expect(r.missingInputs.join(' ')).toMatch(/septum/i);
    expect(r.missingInputs.join(' ')).toMatch(/device type unknown/i);
    expect(r.missingInputs.join(' ')).toMatch(/RBBB/i);
  });
});

describe('assessTAVRRisks; missing data never reads as low risk', () => {
  const base = { annulusCalcificationGrade: 0, cuspCalcificationGrade: 0 };

  it('both ostia unmeasured → coronary risk unknown, not low', () => {
    const r = assessTAVRRisks({ ...base });
    expect(r.coronaryObstructionRisk).toBe('unknown');
    expect(r.leftCoronaryObstructionRisk).toBe('unknown');
    expect(r.rightCoronaryObstructionRisk).toBe('unknown');
    expect(r.coronaryObstructionNote).toMatch(/cannot be assessed/i);
  });

  it('one ostium unmeasured → per-side uncertainty is visible', () => {
    const r = assessTAVRRisks({ ...base, leftCoronaryHeightMm: 15 });
    expect(r.leftCoronaryObstructionRisk).toBe('low');
    expect(r.rightCoronaryObstructionRisk).toBe('unknown');
    expect(r.coronaryObstructionNote).toMatch(/RCO not measured/i);
    expect(r.coronaryObstructionNote).toMatch(/measured side only/i);
  });

  it('both measured → worst side drives the overall level', () => {
    const r = assessTAVRRisks({ ...base, leftCoronaryHeightMm: 9, rightCoronaryHeightMm: 16 });
    expect(r.coronaryObstructionRisk).toBe('high');
    expect(r.leftCoronaryObstructionRisk).toBe('high');
    expect(r.rightCoronaryObstructionRisk).toBe('low');
  });

  it('membranous septum unmeasured → conduction risk unknown, not low', () => {
    const r = assessTAVRRisks({ ...base });
    expect(r.conductionDisturbanceRisk).toBe('unknown');
    const m = assessTAVRRisks({ ...base, membranousSeptumLengthMm: 8 });
    expect(m.conductionDisturbanceRisk).toBe('low');
  });
});
