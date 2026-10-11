/**
 * FleXray (MIT CSAIL / MGH / Harvard Medical School) model manifest,
 * 61-channel anatomical label schema (`all_structures_flexray_v4`),
 * color palette, and anatomical groupings for NeoDW client-side X-ray analysis.
 *
 * Reference: Butoi et al., "FleXray: Universal Clinical X-ray Segmentation"
 * (arXiv:2609.26756, https://flexray.csail.mit.edu/)
 * Code license: MIT | Pretrained weights license: CC-BY-NC-4.0
 */

export interface FleXrayModelSpec {
  id: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  precision: 'fp16';
  opset: number;
  inputName: string;
  outputName: string;
  inputShape: readonly [number, number, number, number];
  activation: 'sigmoid_baked';
  fluxrayProportion: number;
}

export interface FleXrayLabelSpec {
  index: number;
  name: string;
  labelTr: string;
  labelEn: string;
  color: string | null;
  groupId: FleXrayGroupId;
}

export type FleXrayGroupId =
  | 'soft-tissue'
  | 'chest-bones'
  | 'vertebrae'
  | 'pelvis'
  | 'hand-bones'
  | 'foot-bones'
  | 'peripheral-bones'
  | 'other-bones';

export interface FleXrayGroupSpec {
  id: FleXrayGroupId;
  nameTr: string;
  nameEn: string;
}

export interface FleXrayPreprocessingSpec {
  imageSize: readonly [number, number];
  colorMode: 'grayscale';
  padToSquare: boolean;
  scale: 'zero_one';
  normalization: {
    scheme: 'percentile_minmax' | 'standardize';
    eps: number;
    percentiles: readonly [number, number];
  };
}

export type FleXrayQualityMode = 'low' | 'normal' | 'high' | 'xhigh';

export const FLEXRAY_QUALITY_MODES: Record<
  FleXrayQualityMode,
  { ensemble: boolean; ttaSamples: number; labelTr: string; labelEn: string }
> = {
  low: {
    ensemble: false,
    ttaSamples: 1,
    labelTr: 'Hızlı (1× Tek Model)',
    labelEn: 'Low (1× Flagship)',
  },
  normal: {
    ensemble: false,
    ttaSamples: 8,
    labelTr: 'Normal (8× TTA)',
    labelEn: 'Normal (8× TTA)',
  },
  high: {
    ensemble: true,
    ttaSamples: 1,
    labelTr: 'Yüksek (5× Ensemble)',
    labelEn: 'High (5× Ensemble)',
  },
  xhigh: {
    ensemble: true,
    ttaSamples: 8,
    labelTr: 'Maksimum (5× Ensemble + 8× TTA)',
    labelEn: 'X-High (5× Ensemble + 8× TTA)',
  },
};

export const FLEXRAY_LABEL_GROUPS: readonly FleXrayGroupSpec[] = [
  { id: 'soft-tissue', nameTr: 'Yumuşak Doku & Organlar', nameEn: 'Soft Tissue' },
  { id: 'chest-bones', nameTr: 'Toraks Kemikleri', nameEn: 'Chest Bones' },
  { id: 'vertebrae', nameTr: 'Omurga (C1–L5)', nameEn: 'Vertebrae' },
  { id: 'pelvis', nameTr: 'Pelvis & Sakrum', nameEn: 'Pelvis' },
  { id: 'hand-bones', nameTr: 'El & Bilek Kemikleri', nameEn: 'Hand Bones' },
  { id: 'foot-bones', nameTr: 'Ayak Kemikleri', nameEn: 'Foot Bones' },
  { id: 'peripheral-bones', nameTr: 'Uzun Kemikler & Kafatası', nameEn: 'Peripheral Bones' },
  { id: 'other-bones', nameTr: 'Diğer Yapılar', nameEn: 'Other Structures' },
];

const HF_BASE_COMMIT = 'b3d892015a51848f675739107f697c8e7ea709f4';
const HF_RESOLVE = `https://huggingface.co/VictorButoi/flexray/resolve/${HF_BASE_COMMIT}`;

export const FLEXRAY_FLAGSHIP_MODEL: FleXrayModelSpec = {
  id: 'flexray-flux0375',
  url: `${HF_RESOLVE}/members/flux0375/onnx/flexray-flux0375-256-fp16.onnx`,
  sha256: 'b8eb8851121cc694f9b529f2cd46f4f1bda29fcbb0eada7b1512af0d57462f15',
  sizeBytes: 203297320,
  precision: 'fp16',
  opset: 18,
  inputName: 'input',
  outputName: 'probabilities',
  inputShape: [1, 1, 256, 256],
  activation: 'sigmoid_baked',
  fluxrayProportion: 0.375,
};

export const FLEXRAY_ENSEMBLE_MEMBERS: readonly FleXrayModelSpec[] = [
  {
    id: 'flexray-flux000',
    url: `${HF_RESOLVE}/members/flux000/onnx/flexray-flux000-256-fp16.onnx`,
    sha256: 'ff01dfae72efcb5201bb4c24bcf22fc6a05b5fd619de8a033c475267073aba3b',
    sizeBytes: 203297320,
    precision: 'fp16',
    opset: 18,
    inputName: 'input',
    outputName: 'probabilities',
    inputShape: [1, 1, 256, 256],
    activation: 'sigmoid_baked',
    fluxrayProportion: 0.0,
  },
  {
    id: 'flexray-flux025',
    url: `${HF_RESOLVE}/members/flux025/onnx/flexray-flux025-256-fp16.onnx`,
    sha256: 'bde735f1514fa252c3179cbb21bdad1f442eefc1cd8d53aa34845b49e27186f5',
    sizeBytes: 203297320,
    precision: 'fp16',
    opset: 18,
    inputName: 'input',
    outputName: 'probabilities',
    inputShape: [1, 1, 256, 256],
    activation: 'sigmoid_baked',
    fluxrayProportion: 0.25,
  },
  {
    id: 'flexray-flux050',
    url: `${HF_RESOLVE}/members/flux050/onnx/flexray-flux050-256-fp16.onnx`,
    sha256: 'b729e19adf45956f081d3ac6093ea5f64147289b4ae2bb4e52ae07aafc3b8505',
    sizeBytes: 203297320,
    precision: 'fp16',
    opset: 18,
    inputName: 'input',
    outputName: 'probabilities',
    inputShape: [1, 1, 256, 256],
    activation: 'sigmoid_baked',
    fluxrayProportion: 0.5,
  },
  {
    id: 'flexray-flux075',
    url: `${HF_RESOLVE}/members/flux075/onnx/flexray-flux075-256-fp16.onnx`,
    sha256: 'd94b18c53e5d47c65aaeede0155f9c4b557df1a2e7fd926b43dc992e21521c63',
    sizeBytes: 203297320,
    precision: 'fp16',
    opset: 18,
    inputName: 'input',
    outputName: 'probabilities',
    inputShape: [1, 1, 256, 256],
    activation: 'sigmoid_baked',
    fluxrayProportion: 0.75,
  },
];

export const FLEXRAY_PREPROCESSING: FleXrayPreprocessingSpec = {
  imageSize: [256, 256],
  colorMode: 'grayscale',
  padToSquare: true,
  scale: 'zero_one',
  normalization: {
    scheme: 'percentile_minmax',
    eps: 1e-8,
    percentiles: [0.5, 99.5],
  },
};

export const FLEXRAY_DEFAULT_THRESHOLD = 0.5;
export const FLEXRAY_MIN_AREA_FRACTION = 0.001; // 0.1% of visible content box

export function inferFleXrayGroup(name: string): FleXrayGroupId {
  if (['lungs', 'heart', 'liver', 'kidneys', 'spleen'].includes(name)) return 'soft-tissue';
  if (name.startsWith('rib_') || ['sternum', 'clavicles', 'scapulae'].includes(name)) return 'chest-bones';
  if (name.startsWith('vertebra_')) return 'vertebrae';
  if (['hips', 'sacrum'].includes(name)) return 'pelvis';
  if (['carpals', 'metacarpals', 'phalanges'].includes(name)) return 'hand-bones';
  if (['tarsals', 'metatarsals', 'toes'].includes(name)) return 'foot-bones';
  if (['skull', 'humeri', 'radii', 'ulnae', 'femurs', 'patellae', 'tibiae', 'fibulae'].includes(name)) {
    return 'peripheral-bones';
  }
  return 'other-bones';
}

const RAW_LABELS: ReadonlyArray<{
  index: number;
  name: string;
  labelTr: string;
  labelEn: string;
  color: string | null;
}> = [
  { index: 0, name: 'background', labelTr: 'Arka Plan', labelEn: 'Background', color: null },
  { index: 1, name: 'skull', labelTr: 'Kafatası', labelEn: 'Skull', color: '#8B4EC6' },
  { index: 2, name: 'scapulae', labelTr: 'Skapula (Kürek)', labelEn: 'Scapulae', color: '#00FF00' },
  { index: 3, name: 'clavicles', labelTr: 'Klavikula (Köprücük)', labelEn: 'Clavicles', color: '#0000FF' },
  { index: 4, name: 'humeri', labelTr: 'Humerus', labelEn: 'Humeri', color: '#FFFF00' },
  { index: 5, name: 'phalanges', labelTr: 'El Falanksları', labelEn: 'Phalanges', color: '#00FFFF' },
  { index: 6, name: 'metacarpals', labelTr: 'Metakarpaller', labelEn: 'Metacarpals', color: '#FF00FF' },
  { index: 7, name: 'carpals', labelTr: 'Karpaller (El Bileği)', labelEn: 'Carpals', color: '#FF6B6B' },
  { index: 8, name: 'radii', labelTr: 'Radius', labelEn: 'Radii', color: '#0000CD' },
  { index: 9, name: 'ulnae', labelTr: 'Ulna', labelEn: 'Ulnae', color: '#CD853F' },
  { index: 10, name: 'tibiae', labelTr: 'Tibia', labelEn: 'Tibiae', color: '#D2B48C' },
  { index: 11, name: 'femurs', labelTr: 'Femur', labelEn: 'Femurs', color: '#CC66A0' },
  { index: 12, name: 'patellae', labelTr: 'Patella', labelEn: 'Patellae', color: '#FF0000' },
  { index: 13, name: 'fibulae', labelTr: 'Fibula', labelEn: 'Fibulae', color: '#008B8B' },
  { index: 14, name: 'metatarsals', labelTr: 'Metatarsaller', labelEn: 'Metatarsals', color: '#2E8B57' },
  { index: 15, name: 'tarsals', labelTr: 'Tarsaller (Ayak Bileği)', labelEn: 'Tarsals', color: '#4D96FF' },
  { index: 16, name: 'toes', labelTr: 'Ayak Parmakları', labelEn: 'Toes', color: '#6A5ACD' },
  { index: 17, name: 'rib_1', labelTr: '1. Kaburga (Kosta)', labelEn: 'Rib 1', color: '#FFE0B2' },
  { index: 18, name: 'rib_2', labelTr: '2. Kaburga (Kosta)', labelEn: 'Rib 2', color: '#FFCC80' },
  { index: 19, name: 'rib_3', labelTr: '3. Kaburga (Kosta)', labelEn: 'Rib 3', color: '#FFB74D' },
  { index: 20, name: 'rib_4', labelTr: '4. Kaburga (Kosta)', labelEn: 'Rib 4', color: '#FFA726' },
  { index: 21, name: 'rib_5', labelTr: '5. Kaburga (Kosta)', labelEn: 'Rib 5', color: '#FF9800' },
  { index: 22, name: 'rib_6', labelTr: '6. Kaburga (Kosta)', labelEn: 'Rib 6', color: '#FB8C00' },
  { index: 23, name: 'rib_7', labelTr: '7. Kaburga (Kosta)', labelEn: 'Rib 7', color: '#F57C00' },
  { index: 24, name: 'rib_8', labelTr: '8. Kaburga (Kosta)', labelEn: 'Rib 8', color: '#EF6C00' },
  { index: 25, name: 'rib_9', labelTr: '9. Kaburga (Kosta)', labelEn: 'Rib 9', color: '#E65100' },
  { index: 26, name: 'rib_10', labelTr: '10. Kaburga (Kosta)', labelEn: 'Rib 10', color: '#BF360C' },
  { index: 27, name: 'rib_11', labelTr: '11. Kaburga (Kosta)', labelEn: 'Rib 11', color: '#991D0A' },
  { index: 28, name: 'rib_12', labelTr: '12. Kaburga (Kosta)', labelEn: 'Rib 12', color: '#7D0C08' },
  { index: 29, name: 'sternum', labelTr: 'Sternum (Göğüs Kemiği)', labelEn: 'Sternum', color: '#B5179E' },
  { index: 30, name: 'vertebra_c1', labelTr: 'Vertebra C1 (Atlas)', labelEn: 'Vertebra C1', color: '#BBDEFB' },
  { index: 31, name: 'vertebra_c2', labelTr: 'Vertebra C2 (Axis)', labelEn: 'Vertebra C2', color: '#A9D2F6' },
  { index: 32, name: 'vertebra_c3', labelTr: 'Vertebra C3', labelEn: 'Vertebra C3', color: '#97C6F1' },
  { index: 33, name: 'vertebra_c4', labelTr: 'Vertebra C4', labelEn: 'Vertebra C4', color: '#85BAEC' },
  { index: 34, name: 'vertebra_c5', labelTr: 'Vertebra C5', labelEn: 'Vertebra C5', color: '#73AEE7' },
  { index: 35, name: 'vertebra_c6', labelTr: 'Vertebra C6', labelEn: 'Vertebra C6', color: '#61A2E2' },
  { index: 36, name: 'vertebra_c7', labelTr: 'Vertebra C7', labelEn: 'Vertebra C7', color: '#4F96DD' },
  { index: 37, name: 'vertebra_t1', labelTr: 'Vertebra T1', labelEn: 'Vertebra T1', color: '#3D8AD8' },
  { index: 38, name: 'vertebra_t2', labelTr: 'Vertebra T2', labelEn: 'Vertebra T2', color: '#2B7ED3' },
  { index: 39, name: 'vertebra_t3', labelTr: 'Vertebra T3', labelEn: 'Vertebra T3', color: '#1976D2' },
  { index: 40, name: 'vertebra_t4', labelTr: 'Vertebra T4', labelEn: 'Vertebra T4', color: '#176DC4' },
  { index: 41, name: 'vertebra_t5', labelTr: 'Vertebra T5', labelEn: 'Vertebra T5', color: '#1565C0' },
  { index: 42, name: 'vertebra_t6', labelTr: 'Vertebra T6', labelEn: 'Vertebra T6', color: '#145DB2' },
  { index: 43, name: 'vertebra_t7', labelTr: 'Vertebra T7', labelEn: 'Vertebra T7', color: '#1255A4' },
  { index: 44, name: 'vertebra_t8', labelTr: 'Vertebra T8', labelEn: 'Vertebra T8', color: '#104D96' },
  { index: 45, name: 'vertebra_t9', labelTr: 'Vertebra T9', labelEn: 'Vertebra T9', color: '#0E4588' },
  { index: 46, name: 'vertebra_t10', labelTr: 'Vertebra T10', labelEn: 'Vertebra T10', color: '#0C3D7A' },
  { index: 47, name: 'vertebra_t11', labelTr: 'Vertebra T11', labelEn: 'Vertebra T11', color: '#0A356C' },
  { index: 48, name: 'vertebra_t12', labelTr: 'Vertebra T12', labelEn: 'Vertebra T12', color: '#082D5E' },
  { index: 49, name: 'vertebra_l1', labelTr: 'Vertebra L1', labelEn: 'Vertebra L1', color: '#6D28D9' },
  { index: 50, name: 'vertebra_l2', labelTr: 'Vertebra L2', labelEn: 'Vertebra L2', color: '#8B5CF6' },
  { index: 51, name: 'vertebra_l3', labelTr: 'Vertebra L3', labelEn: 'Vertebra L3', color: '#A855F7' },
  { index: 52, name: 'vertebra_l4', labelTr: 'Vertebra L4', labelEn: 'Vertebra L4', color: '#D946EF' },
  { index: 53, name: 'vertebra_l5', labelTr: 'Vertebra L5', labelEn: 'Vertebra L5', color: '#EC4899' },
  { index: 54, name: 'hips', labelTr: 'Pelvis (İliak/Kalça)', labelEn: 'Hips / Pelvis', color: '#90EE90' },
  { index: 55, name: 'sacrum', labelTr: 'Sakrum', labelEn: 'Sacrum', color: '#ADFF2F' },
  { index: 56, name: 'kidneys', labelTr: 'Böbrekler', labelEn: 'Kidneys', color: '#2A9D8F' },
  { index: 57, name: 'liver', labelTr: 'Karaciğer', labelEn: 'Liver', color: '#800000' },
  { index: 58, name: 'spleen', labelTr: 'Dalak', labelEn: 'Spleen', color: '#556B2F' },
  { index: 59, name: 'lungs', labelTr: 'Akciğerler', labelEn: 'Lungs', color: '#32CD32' },
  { index: 60, name: 'heart', labelTr: 'Kalp', labelEn: 'Heart', color: '#F4A460' },
];

export const FLEXRAY_LABELS: readonly FleXrayLabelSpec[] = RAW_LABELS.map((item) => ({
  ...item,
  groupId: inferFleXrayGroup(item.name),
}));

export const FLEXRAY_NUM_CLASSES = FLEXRAY_LABELS.length; // 61
