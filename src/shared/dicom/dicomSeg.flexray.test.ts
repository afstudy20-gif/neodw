import { describe, expect, it } from 'vitest';
import {
  buildMultiSegmentDicomSeg,
  resolveFleXraySnomedType,
  type MultiSegInput,
} from './dicomSeg';

describe('Multi-Segment Overlapping DICOM SEG (FleXray 60-Structure Export)', () => {
  it('resolves SNOMED-CT codes for organs, ribs, and vertebrae', () => {
    expect(resolveFleXraySnomedType('heart')).toEqual({
      code: '80891009',
      designator: 'SCT',
      meaning: 'Heart',
    });
    expect(resolveFleXraySnomedType('lungs')).toEqual({
      code: '39607008',
      designator: 'SCT',
      meaning: 'Lung',
    });
    expect(resolveFleXraySnomedType('rib_5')).toEqual({
      code: '113197003',
      designator: 'SCT',
      meaning: 'Rib',
    });
    expect(resolveFleXraySnomedType('vertebrae_T12')).toEqual({
      code: '91609006',
      designator: 'SCT',
      meaning: 'Vertebra',
    });
  });

  it('builds a valid Part-10 DICOM SEG with overlapping binary masks (Heart + Lungs + Rib)', () => {
    const rows = 8;
    const columns = 8;
    const slices = 1;

    const heartMask = new Uint8Array(64);
    const lungsMask = new Uint8Array(64);
    const ribMask = new Uint8Array(64);

    // Overlapping pixels at (3, 3) and (3, 4) across all three structures
    heartMask[3 * 8 + 3] = 1;
    heartMask[3 * 8 + 4] = 1;
    lungsMask[3 * 8 + 3] = 1;
    lungsMask[2 * 8 + 2] = 1;
    ribMask[3 * 8 + 3] = 1;

    const input: MultiSegInput = {
      rows,
      columns,
      slices,
      pixelSpacing: [0.5, 0.5],
      sliceThickness: 1.0,
      imagePositionPatient: [0, 0, 0],
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
      source: {
        studyInstanceUid: '1.2.840.10008.999.1',
        seriesInstanceUid: '1.2.840.10008.999.2',
        sopInstanceUids: ['1.2.840.10008.999.3'],
        sopClassUid: '1.2.840.10008.5.1.4.1.1.1', // DX Image Storage
        patientName: 'FLEXRAY^TEST',
        patientId: 'FXR-001',
      },
      segments: [
        { label: 'heart', description: 'Kalp (Heart)', mask: heartMask, segmentColor: [219, 108, 121] },
        { label: 'lungs', description: 'Akciğerler (Lungs)', mask: lungsMask, segmentColor: [110, 184, 212] },
        { label: 'rib_4', description: '4. Kaburga (Rib 4)', mask: ribMask, segmentColor: [226, 200, 146] },
      ],
    };

    const result = buildMultiSegmentDicomSeg(input);
    expect(result.bytes.byteLength).toBeGreaterThan(256);
    expect(result.segSopInstanceUid.length).toBeGreaterThan(10);
    expect(result.segSeriesInstanceUid.length).toBeGreaterThan(10);

    // Verify Part-10 DICM magic at offset 128..131
    const magic = String.fromCharCode(
      result.bytes[128],
      result.bytes[129],
      result.bytes[130],
      result.bytes[131],
    );
    expect(magic).toBe('DICM');
  });
});
