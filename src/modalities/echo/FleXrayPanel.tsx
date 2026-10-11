import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as cornerstone from '@cornerstonejs/core';
import {
  FLEXRAY_LABEL_GROUPS,
  FLEXRAY_LABELS,
  FLEXRAY_NUM_CLASSES,
  FLEXRAY_PREPROCESSING,
  type FleXrayGroupId,
  type FleXrayLabelSpec,
  type FleXrayQualityMode,
} from '../../shared/ml/flexray/manifest';
import {
  grayscaleFromDicomPixels,
  imagePxToModelGrid,
  preprocessGrayscale,
  preprocessImageData,
  probeAtModelPixel,
  renderContourBuffer,
  renderOverlayMixBuffer,
  type FleXrayPadGeometry,
  type FleXrayPreprocessedResult,
} from '../../shared/ml/flexray/imaging';
import {
  defaultFleXrayEngine,
  type FleXrayBackend,
} from '../../shared/ml/flexray/engine';
import {
  buildFleXrayQuantitativeReport,
  computeCardiothoracicRatio,
  computeVertebraeAndCobbAngle,
  summarizeDetectedStructures,
} from '../../shared/ml/flexray/biomarkers';
import {
  downloadMultiSeg,
  resolveFleXraySnomedType,
  type MultiSegSegmentInput,
} from '../../shared/dicom/dicomSeg';

export interface FleXrayInferenceResult {
  probabilities: Float32Array;
  size: number;
  geometry: FleXrayPadGeometry;
  quality: FleXrayQualityMode;
  backend: FleXrayBackend;
  durationMs: number;
  numPasses: number;
}

export interface FleXrayProgress {
  stage: 'downloading' | 'running';
  message: string;
  percent: number;
}

export interface FleXraySharedState {
  result: FleXrayInferenceResult | null;
  quality: FleXrayQualityMode;
  threshold: number;
  opacity: number;
  renderMode: 'overlay' | 'contour' | 'both';
  showOverlay: boolean;
  wiperPercent: number;
  showCtrOverlay: boolean;
  showCobbOverlay: boolean;
  showVertebraLabels: boolean;
  probeEnabled: boolean;
  hiddenChannels: Set<number>;
  highlightedChannel: number | null;
  pixelSpacingMm: [number, number] | null;
}

function hexToRgb(hexColor: string): [number, number, number] {
  const clean = hexColor.replace('#', '');
  if (clean.length !== 6) return [97, 162, 226];
  return [
    parseInt(clean.slice(0, 2), 16) || 0,
    parseInt(clean.slice(2, 4), 16) || 0,
    parseInt(clean.slice(4, 6), 16) || 0,
  ];
}

function buildActiveChannelSet(
  hiddenChannels: ReadonlySet<number>,
  highlightedChannel: number | null,
): Set<number> {
  const active = new Set<number>();
  if (highlightedChannel !== null) {
    if (highlightedChannel >= 1 && highlightedChannel < FLEXRAY_NUM_CLASSES) {
      active.add(highlightedChannel);
    }
    return active;
  }
  for (let c = 1; c < FLEXRAY_NUM_CLASSES; c += 1) {
    if (!hiddenChannels.has(c)) {
      active.add(c);
    }
  }
  return active;
}

function extractViewportFramePreprocessed(
  vp: cornerstone.Types.IStackViewport | null,
  canvasEl: HTMLCanvasElement | null,
): {
  preprocessed: FleXrayPreprocessedResult;
  pixelSpacingMm: [number, number] | null;
} | null {
  let pixelSpacingMm: [number, number] | null = null;

  if (vp) {
    try {
      const imageId: string | undefined = (vp as any).getCurrentImageId?.();
      if (imageId) {
        const plane = cornerstone.metaData.get('imagePlaneModule', imageId) as any;
        if (
          plane &&
          Number.isFinite(plane.rowPixelSpacing) &&
          Number.isFinite(plane.columnPixelSpacing) &&
          plane.rowPixelSpacing > 0 &&
          plane.columnPixelSpacing > 0
        ) {
          pixelSpacingMm = [Number(plane.rowPixelSpacing), Number(plane.columnPixelSpacing)];
        }
      }

      const csImg: any =
        (vp as any).getCornerstoneImage?.() ??
        (imageId ? (cornerstone.cache as any)?.getImage?.(imageId) : null);

      if (csImg && !csImg.color && typeof csImg.getPixelData === 'function') {
        const rawPixels = csImg.getPixelData();
        const width = Number(csImg.columns ?? csImg.width ?? 0);
        const height = Number(csImg.rows ?? csImg.height ?? 0);
        if (rawPixels && width > 8 && height > 8 && rawPixels.length >= width * height) {
          if (!pixelSpacingMm) {
            const rSp = Number(csImg.rowPixelSpacing ?? 0);
            const cSp = Number(csImg.columnPixelSpacing ?? 0);
            if (rSp > 0 && cSp > 0) pixelSpacingMm = [rSp, cSp];
          }
          const gray = grayscaleFromDicomPixels(rawPixels, width, height, {
            invert: Boolean(csImg.invert),
          });
          return {
            preprocessed: preprocessGrayscale(gray, width, height, FLEXRAY_PREPROCESSING),
            pixelSpacingMm,
          };
        }
      }
    } catch {
      // Fallback to canvas below
    }
  }

  if (!canvasEl || canvasEl.width < 8 || canvasEl.height < 8) return null;
  const off = document.createElement('canvas');
  off.width = canvasEl.width;
  off.height = canvasEl.height;
  const ctx = off.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(canvasEl, 0, 0);
  const imgData = ctx.getImageData(0, 0, off.width, off.height);
  return {
    preprocessed: preprocessImageData(imgData, FLEXRAY_PREPROCESSING),
    pixelSpacingMm,
  };
}

function mapImagePxToCanvas(
  vp: cornerstone.Types.IStackViewport | null,
  imgX: number,
  imgY: number,
  fallbackRect: { left: number; top: number; width: number; height: number } | null,
  imgWidth: number,
  imgHeight: number,
): [number, number] | null {
  if (vp) {
    try {
      const img: any = (vp as any).getImageData?.();
      const origin = img?.origin ?? img?.imageData?.getOrigin?.();
      const spacing = img?.spacing ?? img?.imageData?.getSpacing?.();
      const direction = img?.direction ?? img?.imageData?.getDirection?.();
      if (origin && spacing) {
        let worldPt: [number, number, number];
        if (direction && direction.length >= 9) {
          const dx = imgX * spacing[0];
          const dy = imgY * spacing[1];
          worldPt = [
            origin[0] + direction[0] * dx + direction[3] * dy,
            origin[1] + direction[1] * dx + direction[4] * dy,
            origin[2] + direction[2] * dx + direction[5] * dy,
          ];
        } else {
          worldPt = [origin[0] + imgX * spacing[0], origin[1] + imgY * spacing[1], origin[2]];
        }
        const cp = vp.worldToCanvas(worldPt as any) as number[];
        if (cp && Number.isFinite(cp[0]) && Number.isFinite(cp[1])) {
          return [cp[0], cp[1]];
        }
      }
    } catch {
      // Fallback below
    }
  }
  if (!fallbackRect || imgWidth <= 0 || imgHeight <= 0) return null;
  return [
    fallbackRect.left + (imgX / imgWidth) * fallbackRect.width,
    fallbackRect.top + (imgY / imgHeight) * fallbackRect.height,
  ];
}

export interface FleXrayViewportOverlayProps {
  state: FleXraySharedState;
  onChangeWiper: (percent: number) => void;
  getViewport: () => cornerstone.Types.IStackViewport | null;
  viewportContainerRef: React.RefObject<HTMLDivElement | null>;
  overlayTick: number;
}

export const FleXrayViewportOverlay: React.FC<FleXrayViewportOverlayProps> = ({
  state,
  onChangeWiper,
  getViewport,
  viewportContainerRef,
  overlayTick,
}) => {
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{
    canvasX: number;
    canvasY: number;
    hits: ReturnType<typeof probeAtModelPixel>;
  } | null>(null);
  const draggingWiperRef = useRef(false);

  const {
    result,
    threshold,
    opacity,
    renderMode,
    showOverlay,
    wiperPercent,
    showCtrOverlay,
    showCobbOverlay,
    showVertebraLabels,
    probeEnabled,
    hiddenChannels,
    highlightedChannel,
    pixelSpacingMm,
  } = state;

  // Render the 256x256 RGBA segmentation overlay canvas whenever result/controls change
  useEffect(() => {
    const canvas = maskCanvasRef.current;
    if (!canvas || !result || !showOverlay) return;
    const size = result.size;
    if (canvas.width !== size) canvas.width = size;
    if (canvas.height !== size) canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const activeSet = buildActiveChannelSet(hiddenChannels, highlightedChannel);
    const imgData = ctx.createImageData(size, size);
    const fillAlpha = Math.round(Math.max(0, Math.min(1, opacity)) * 255);

    if (renderMode === 'overlay') {
      const mix = renderOverlayMixBuffer(result.probabilities, size, threshold, activeSet);
      for (let i = 3; i < mix.length; i += 4) {
        if (mix[i] > 0) mix[i] = fillAlpha;
      }
      imgData.data.set(mix);
    } else if (renderMode === 'contour') {
      const contour = renderContourBuffer(result.probabilities, size, threshold, activeSet);
      imgData.data.set(contour);
    } else {
      const mix = renderOverlayMixBuffer(result.probabilities, size, threshold, activeSet);
      const contour = renderContourBuffer(result.probabilities, size, threshold, activeSet);
      for (let i = 0; i < mix.length; i += 4) {
        if (contour[i + 3] > 0) {
          mix[i] = contour[i];
          mix[i + 1] = contour[i + 1];
          mix[i + 2] = contour[i + 2];
          mix[i + 3] = 255;
        } else if (mix[i + 3] > 0) {
          mix[i + 3] = fillAlpha;
        }
      }
      imgData.data.set(mix);
    }
    ctx.putImageData(imgData, 0, 0);
  }, [result, threshold, opacity, renderMode, showOverlay, hiddenChannels, highlightedChannel]);

  const ctr = useMemo(() => {
    if (!result) return null;
    return computeCardiothoracicRatio(
      result.probabilities,
      result.size,
      threshold,
      result.geometry,
      pixelSpacingMm,
    );
  }, [result, threshold, pixelSpacingMm]);

  const spineAnalysis = useMemo(() => {
    if (!result) return null;
    return computeVertebraeAndCobbAngle(
      result.probabilities,
      result.size,
      threshold,
      result.geometry,
    );
  }, [result, threshold]);

  // Compute image bounding box & padded square bounding box on the viewport canvas
  const layout = useMemo(() => {
    void overlayTick;
    if (!result) return null;
    const container = viewportContainerRef.current;
    if (!container) return null;
    const cw = container.clientWidth || 1;
    const ch = container.clientHeight || 1;
    const vp = getViewport();
    const { width: imgW, height: imgH, side, padLeft, padTop } = result.geometry;

    const tl = mapImagePxToCanvas(vp, 0, 0, null, imgW, imgH);
    const br = mapImagePxToCanvas(vp, imgW, imgH, null, imgW, imgH);

    let imgRect: { left: number; top: number; width: number; height: number };
    if (tl && br && Math.abs(br[0] - tl[0]) > 8 && Math.abs(br[1] - tl[1]) > 8) {
      imgRect = {
        left: Math.min(tl[0], br[0]),
        top: Math.min(tl[1], br[1]),
        width: Math.abs(br[0] - tl[0]),
        height: Math.abs(br[1] - tl[1]),
      };
    } else {
      const scale = Math.min(cw / Math.max(1, imgW), ch / Math.max(1, imgH));
      const rw = imgW * scale;
      const rh = imgH * scale;
      imgRect = {
        left: (cw - rw) * 0.5,
        top: (ch - rh) * 0.5,
        width: rw,
        height: rh,
      };
    }

    const scaleX = imgRect.width / Math.max(1, imgW);
    const scaleY = imgRect.height / Math.max(1, imgH);
    const squareRect = {
      left: imgRect.left - padLeft * scaleX,
      top: imgRect.top - padTop * scaleY,
      width: side * scaleX,
      height: side * scaleY,
    };

    return { cw, ch, imgRect, squareRect };
  }, [result, getViewport, viewportContainerRef, overlayTick]);

  // Hover anatomy probe + split wiper drag listener
  useEffect(() => {
    const container = viewportContainerRef.current;
    if (!container || !result || !layout) return;

    const onMove = (e: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;

      if (draggingWiperRef.current) {
        const relX = (cx - layout.imgRect.left) / Math.max(1, layout.imgRect.width);
        onChangeWiper(Math.round(Math.max(0, Math.min(100, relX * 100))));
        return;
      }

      if (!probeEnabled) {
        setHoverInfo(null);
        return;
      }

      const relImgX =
        ((cx - layout.imgRect.left) / Math.max(1, layout.imgRect.width)) * result.geometry.width;
      const relImgY =
        ((cy - layout.imgRect.top) / Math.max(1, layout.imgRect.height)) * result.geometry.height;

      const { mx, my, inBounds } = imagePxToModelGrid(
        relImgX,
        relImgY,
        result.geometry,
        result.size,
      );
      if (!inBounds) {
        setHoverInfo(null);
        return;
      }

      const activeSet = buildActiveChannelSet(hiddenChannels, null);
      const hits = probeAtModelPixel(
        result.probabilities,
        result.size,
        mx,
        my,
        threshold,
        activeSet,
      );

      if (hits.length > 0) {
        setHoverInfo({ canvasX: cx, canvasY: cy, hits: hits.slice(0, 6) });
      } else {
        setHoverInfo(null);
      }
    };

    const onUp = () => {
      draggingWiperRef.current = false;
    };

    const onLeave = () => {
      draggingWiperRef.current = false;
      setHoverInfo(null);
    };

    container.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    container.addEventListener('mouseleave', onLeave);
    return () => {
      container.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      container.removeEventListener('mouseleave', onLeave);
    };
  }, [result, layout, probeEnabled, threshold, hiddenChannels, onChangeWiper, viewportContainerRef]);

  if (!result || !layout) return null;

  const { cw, ch, imgRect, squareRect } = layout;
  const vp = getViewport();
  const imgW = result.geometry.width;
  const imgH = result.geometry.height;

  const toCanvas = (ix: number, iy: number): [number, number] => {
    return (
      mapImagePxToCanvas(vp, ix, iy, imgRect, imgW, imgH) ?? [
        imgRect.left + (ix / imgW) * imgRect.width,
        imgRect.top + (iy / imgH) * imgRect.height,
      ]
    );
  };

  // Clip-path for before/after split wiper inside the square mask canvas
  const wiperCanvasX = imgRect.left + (wiperPercent / 100) * imgRect.width;
  const clipRightPx = Math.max(0, squareRect.left + squareRect.width - wiperCanvasX);

  return (
    <div
      className="flexray-viewport-overlay"
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 14 }}
    >
      {showOverlay && (
        <canvas
          ref={maskCanvasRef}
          style={{
            position: 'absolute',
            left: squareRect.left,
            top: squareRect.top,
            width: squareRect.width,
            height: squareRect.height,
            clipPath: wiperPercent < 100 ? `inset(0 ${clipRightPx}px 0 0)` : undefined,
            imageRendering: 'auto',
            pointerEvents: 'none',
          }}
        />
      )}

      {/* Split-Wiper Divider Handle */}
      {showOverlay && wiperPercent < 100 && (
        <div
          style={{
            position: 'absolute',
            left: wiperCanvasX,
            top: imgRect.top,
            height: imgRect.height,
            width: 2,
            background: 'rgba(97, 162, 226, 0.95)',
            boxShadow: '0 0 8px rgba(0,0,0,0.8)',
            pointerEvents: 'auto',
            cursor: 'ew-resize',
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            draggingWiperRef.current = true;
          }}
          title="Önce / Sonra Karşılaştırma Perdesi (Sürükle)"
        >
          <div
            style={{
              position: 'absolute',
              top: '50%',
              left: -13,
              transform: 'translateY(-50%)',
              width: 28,
              height: 28,
              borderRadius: '50%',
              background: '#111827',
              border: '2px solid #61a2e2',
              color: '#fff',
              display: 'grid',
              placeItems: 'center',
              fontSize: 11,
              fontWeight: 700,
            }}
          >
            ⇄
          </div>
        </div>
      )}

      {/* Quantitative Biomarker Vector Overlays (CTR + Vertebral C1-L5 + Cobb Angle) */}
      <svg
        width={cw}
        height={ch}
        style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible' }}
      >
        {/* Cardiothoracic Ratio (CTR) Calipers */}
        {showCtrOverlay &&
          ctr &&
          (() => {
            const [midTopX, midTopY] = toCanvas(ctr.midlineX, ctr.overlay.midlineTopY);
            const [midBotX, midBotY] = toCanvas(ctr.midlineX, ctr.overlay.midlineBottomY);
            const [thLX, thLY] = toCanvas(ctr.overlay.thoraxLeftX, ctr.overlay.thoraxY);
            const [thRX, thRY] = toCanvas(ctr.overlay.thoraxRightX, ctr.overlay.thoraxY);
            const [hLX, hLY] = toCanvas(ctr.overlay.heartLeftX, ctr.overlay.heartLeftY);
            const [hMidLX, hMidLY] = toCanvas(ctr.midlineX, ctr.overlay.heartLeftY);
            const [hRX, hRY] = toCanvas(ctr.overlay.heartRightX, ctr.overlay.heartRightY);
            const [hMidRX, hMidRY] = toCanvas(ctr.midlineX, ctr.overlay.heartRightY);

            const ctrColor =
              ctr.grade === 'cardiomegaly'
                ? '#ff6b6b'
                : ctr.grade === 'borderline'
                ? '#ffd43b'
                : '#51cf66';

            return (
              <g key="ctr-overlay">
                <line
                  x1={midTopX}
                  y1={midTopY}
                  x2={midBotX}
                  y2={midBotY}
                  stroke="rgba(255,255,255,0.65)"
                  strokeWidth={1.5}
                  strokeDasharray="4 4"
                />
                <line
                  x1={thLX}
                  y1={thLY}
                  x2={thRX}
                  y2={thRY}
                  stroke="#38bdf8"
                  strokeWidth={2}
                  strokeDasharray="6 3"
                />
                <circle cx={thLX} cy={thLY} r={3.5} fill="#38bdf8" />
                <circle cx={thRX} cy={thRY} r={3.5} fill="#38bdf8" />
                <line x1={hLX} y1={hLY} x2={hMidLX} y2={hMidLY} stroke={ctrColor} strokeWidth={2.5} />
                <line x1={hMidRX} y1={hMidRY} x2={hRX} y2={hRY} stroke={ctrColor} strokeWidth={2.5} />
                <circle cx={hLX} cy={hLY} r={4} fill={ctrColor} />
                <circle cx={hRX} cy={hRY} r={4} fill={ctrColor} />
                <g
                  transform={`translate(${Math.min(cw - 165, Math.max(8, hMidRX + 10))}, ${Math.max(
                    24,
                    (hLY + hRY) * 0.5 - 12,
                  )})`}
                >
                  <rect
                    x={0}
                    y={-14}
                    width={154}
                    height={22}
                    rx={5}
                    fill="rgba(10, 14, 23, 0.88)"
                    stroke={ctrColor}
                    strokeWidth={1}
                  />
                  <text
                    x={7}
                    y={1}
                    fill={ctrColor}
                    fontSize={11}
                    fontWeight={700}
                    fontFamily="ui-monospace, monospace"
                  >
                    {`KTO (CTR): ${(ctr.ratio * 100).toFixed(1)}%`}
                  </text>
                </g>
              </g>
            );
          })()}

        {/* Vertebral C1-L5 Landmarks */}
        {spineAnalysis &&
          showVertebraLabels &&
          spineAnalysis.vertebrae.map((v) => {
            const [vx, vy] = toCanvas(v.centroidImgPx[0], v.centroidImgPx[1]);
            return (
              <g key={v.name}>
                <circle cx={vx} cy={vy} r={2.5} fill={v.color} stroke="#000" strokeWidth={0.8} />
                <text
                  x={vx + 6}
                  y={vy + 3}
                  fill="#e2e8f0"
                  fontSize={9.5}
                  fontWeight={700}
                  fontFamily="ui-monospace, monospace"
                  style={{ textShadow: '0 1px 3px #000, 0 0 4px #000' }}
                >
                  {v.shortCode}
                </text>
              </g>
            );
          })}

        {/* Cobb Angle Endplate Lines */}
        {spineAnalysis?.cobb &&
          showCobbOverlay &&
          (() => {
            const cobb = spineAnalysis.cobb;
            const [s1, s2] = cobb.superiorLineImgPx;
            const [i1, i2] = cobb.inferiorLineImgPx;
            const [cs1x, cs1y] = toCanvas(s1[0], s1[1]);
            const [cs2x, cs2y] = toCanvas(s2[0], s2[1]);
            const [ci1x, ci1y] = toCanvas(i1[0], i1[1]);
            const [ci2x, ci2y] = toCanvas(i2[0], i2[1]);

            const cobbColor =
              cobb.severity === 'severe'
                ? '#ff6b6b'
                : cobb.severity === 'moderate'
                ? '#ffa94d'
                : cobb.severity === 'mild'
                ? '#ffd43b'
                : '#63e6be';

            const midX = (cs1x + cs2x + ci1x + ci2x) * 0.25;
            const midY = (cs1y + cs2y + ci1y + ci2y) * 0.25;

            return (
              <g key="cobb-overlay">
                <line x1={cs1x} y1={cs1y} x2={cs2x} y2={cs2y} stroke={cobbColor} strokeWidth={2.2} />
                <line x1={ci1x} y1={ci1y} x2={ci2x} y2={ci2y} stroke={cobbColor} strokeWidth={2.2} />
                <g transform={`translate(${Math.max(8, midX - 155)}, ${midY - 10})`}>
                  <rect
                    x={0}
                    y={-14}
                    width={145}
                    height={22}
                    rx={5}
                    fill="rgba(10, 14, 23, 0.88)"
                    stroke={cobbColor}
                    strokeWidth={1}
                  />
                  <text
                    x={7}
                    y={1}
                    fill={cobbColor}
                    fontSize={11}
                    fontWeight={700}
                    fontFamily="ui-monospace, monospace"
                  >
                    {`Cobb (${cobb.superiorVertebra.shortCode}–${cobb.inferiorVertebra.shortCode}): ${cobb.angleDeg.toFixed(1)}°`}
                  </text>
                </g>
              </g>
            );
          })()}
      </svg>

      {/* Live Multi-Label Anatomy Hover Probe HUD */}
      {hoverInfo && hoverInfo.hits.length > 0 && (
        <div
          className="flexray-probe-hud"
          style={{
            position: 'absolute',
            top: 10,
            right: 10,
            background: 'rgba(10, 14, 23, 0.90)',
            border: '1px solid rgba(97, 162, 226, 0.45)',
            borderRadius: 8,
            padding: '8px 10px',
            color: '#f8fafc',
            fontSize: 11.5,
            minWidth: 195,
            boxShadow: '0 6px 18px rgba(0,0,0,0.5)',
            pointerEvents: 'none',
          }}
        >
          <div
            style={{
              fontSize: 10,
              textTransform: 'uppercase',
              letterSpacing: '0.06em',
              color: '#94a3b8',
              marginBottom: 4,
              fontWeight: 700,
            }}
          >
            Anatomik Süperpozisyon ({hoverInfo.hits.length} yapı)
          </div>
          {hoverInfo.hits.map((h) => (
            <div
              key={h.index}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '2px 0',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 2,
                    background: h.color,
                    display: 'inline-block',
                    flexShrink: 0,
                  }}
                />
                <span>{h.labelTr}</span>
              </span>
              <span
                style={{ fontFamily: 'ui-monospace, monospace', color: '#38bdf8', fontWeight: 600 }}
              >
                {(h.probability * 100).toFixed(0)}%
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export interface FleXrayPanelProps {
  state: FleXraySharedState;
  setState: React.Dispatch<React.SetStateAction<FleXraySharedState>>;
  getViewport: () => cornerstone.Types.IStackViewport | null;
  getViewportCanvas: () => HTMLCanvasElement | null;
  activeSeries: {
    seriesInstanceUID: string;
    seriesDescription: string;
    studyDescription: string;
    patientName: string;
    modality: string;
    imageIds: string[];
  } | null;
  frameIndex: number;
}

export const FleXrayPanel: React.FC<FleXrayPanelProps> = ({
  state,
  setState,
  getViewport,
  getViewportCanvas,
  activeSeries,
  frameIndex,
}) => {
  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState<FleXrayProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localModelName, setLocalModelName] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    'soft-tissue': true,
    'chest-bones': true,
  });

  const abortRef = useRef<AbortController | null>(null);
  const localFileInputRef = useRef<HTMLInputElement | null>(null);

  const groupedSpecs = useMemo(() => {
    const map = new Map<FleXrayGroupId, FleXrayLabelSpec[]>();
    for (const g of FLEXRAY_LABEL_GROUPS) {
      map.set(g.id, []);
    }
    for (let c = 1; c < FLEXRAY_LABELS.length; c += 1) {
      const spec = FLEXRAY_LABELS[c];
      const arr = map.get(spec.groupId);
      if (arr) arr.push(spec);
    }
    return map;
  }, []);

  const report = useMemo(() => {
    if (!state.result) return null;
    return buildFleXrayQuantitativeReport(
      state.result.probabilities,
      state.result.size,
      state.result.geometry,
      {
        threshold: state.threshold,
        pixelSpacingMm: state.pixelSpacingMm,
      },
    );
  }, [state.result, state.threshold, state.pixelSpacingMm]);

  const detectedByChannel = useMemo(() => {
    const map = new Map<
      number,
      { areaFraction: number; areaCm2: number | null; meanProbability: number }
    >();
    if (!state.result) return map;
    const list = summarizeDetectedStructures(
      state.result.probabilities,
      state.result.size,
      state.threshold,
      state.result.geometry,
      { pixelSpacingMm: state.pixelSpacingMm },
    );
    for (const item of list) {
      map.set(item.index, {
        areaFraction: item.areaFraction,
        areaCm2: item.areaCm2,
        meanProbability: item.meanProbability,
      });
    }
    return map;
  }, [state.result, state.threshold, state.pixelSpacingMm]);

  const runSegmentation = useCallback(async () => {
    const vp = getViewport();
    const canvas = getViewportCanvas();
    const extracted = extractViewportFramePreprocessed(vp, canvas);
    if (!extracted) {
      setError('Aktif X-Ray görüntüsü bulunamadı. Lütfen önce bir DICOM/X-Ray serisi açın.');
      return;
    }

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    setIsRunning(true);
    setError(null);
    setProgress({ stage: 'downloading', message: 'FleXray hazırlanıyor...', percent: 5 });

    const t0 = performance.now();
    try {
      const pred = await defaultFleXrayEngine.predict(extracted.preprocessed, state.quality, {
        signal: ac.signal,
        onStage: (stage, detail, progress01) => {
          setProgress({
            stage,
            message: detail,
            percent: Math.round(Math.max(0, Math.min(1, progress01)) * 100),
          });
        },
      });
      const durationMs = Math.max(1, Math.round(performance.now() - t0));
      setState((prev) => ({
        ...prev,
        result: {
          probabilities: pred.probabilities,
          size: FLEXRAY_PREPROCESSING.imageSize[0],
          geometry: extracted.preprocessed.geometry,
          quality: state.quality,
          backend: pred.backend,
          durationMs,
          numPasses: pred.numPasses,
        },
        showOverlay: true,
        pixelSpacingMm: extracted.pixelSpacingMm,
      }));
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        setError(err?.message || 'FleXray segmentasyon hatası.');
      }
    } finally {
      setIsRunning(false);
      setProgress(null);
    }
  }, [getViewport, getViewportCanvas, state.quality, setState]);

  const handleUploadLocalOnnx = useCallback(async (file: File) => {
    try {
      setError(null);
      const loaded = await defaultFleXrayEngine.loadLocalModelFile(file);
      setLocalModelName(loaded.fileName);
    } catch (err: any) {
      setError(err?.message || 'Yerel ONNX modeli yüklenemedi.');
    }
  }, []);

  const toggleChannelVisibility = useCallback(
    (channelIndex: number) => {
      setState((prev) => {
        const next = new Set(prev.hiddenChannels);
        if (next.has(channelIndex)) next.delete(channelIndex);
        else next.add(channelIndex);
        return { ...prev, hiddenChannels: next };
      });
    },
    [setState],
  );

  const toggleGroupVisibility = useCallback(
    (group: FleXrayGroupId, visible: boolean) => {
      const specs = groupedSpecs.get(group) ?? [];
      setState((prev) => {
        const next = new Set(prev.hiddenChannels);
        for (const s of specs) {
          if (visible) next.delete(s.index);
          else next.add(s.index);
        }
        return { ...prev, hiddenChannels: next };
      });
    },
    [groupedSpecs, setState],
  );

  const exportCompositePng = useCallback(() => {
    const vpCanvas = getViewportCanvas();
    const res = state.result;
    if (!vpCanvas || !res) return;

    const out = document.createElement('canvas');
    out.width = vpCanvas.width;
    out.height = vpCanvas.height;
    const ctx = out.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(vpCanvas, 0, 0);

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = res.size;
    maskCanvas.height = res.size;
    const mctx = maskCanvas.getContext('2d');
    if (mctx) {
      const activeSet = buildActiveChannelSet(state.hiddenChannels, null);
      const mix = renderOverlayMixBuffer(res.probabilities, res.size, state.threshold, activeSet);
      const fillAlpha = Math.round(Math.max(0, Math.min(1, state.opacity)) * 255);
      for (let i = 3; i < mix.length; i += 4) {
        if (mix[i] > 0) mix[i] = fillAlpha;
      }
      const imgData = mctx.createImageData(res.size, res.size);
      imgData.data.set(mix);
      mctx.putImageData(imgData, 0, 0);
      const { padLeft, padTop, width, height, side } = res.geometry;
      const sx = (padLeft / side) * res.size;
      const sy = (padTop / side) * res.size;
      const sw = (width / side) * res.size;
      const sh = (height / side) * res.size;
      ctx.drawImage(maskCanvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
    }

    const url = out.toDataURL('image/png');
    const a = document.createElement('a');
    const base = (activeSeries?.seriesDescription || 'xray').replace(/[^a-zA-Z0-9_-]/g, '_');
    a.download = `${base}_FleXray_frame${frameIndex + 1}.png`;
    a.href = url;
    a.click();
  }, [
    getViewportCanvas,
    state.result,
    state.threshold,
    state.opacity,
    state.hiddenChannels,
    activeSeries,
    frameIndex,
  ]);

  const exportMultiSegmentDicomSeg = useCallback(() => {
    const res = state.result;
    if (!res) return;
    const size = res.size;
    const pixels = size * size;
    const segments: MultiSegSegmentInput[] = [];

    for (let c = 1; c < FLEXRAY_NUM_CLASSES; c += 1) {
      if (state.hiddenChannels.has(c)) continue;
      if (!detectedByChannel.has(c)) continue;

      const spec = FLEXRAY_LABELS[c];
      const mask = new Uint8Array(pixels);
      const offset = c * pixels;
      let any = false;
      for (let i = 0; i < pixels; i += 1) {
        if (res.probabilities[offset + i] >= state.threshold) {
          mask[i] = 1;
          any = true;
        }
      }
      if (!any) continue;

      segments.push({
        label: spec.name,
        description: `${spec.labelTr} (${spec.labelEn})`,
        mask,
        segmentColor: hexToRgb(spec.color ?? '#61A2E2'),
        typeCode: resolveFleXraySnomedType(spec.name),
      });
    }

    if (segments.length === 0) {
      setError('Dışa aktarılacak aktif anatomik segment bulunamadı.');
      return;
    }

    const vp = getViewport();
    const imageId = (vp as any)?.getCurrentImageId?.() ?? activeSeries?.imageIds?.[frameIndex];
    const sopCommon = imageId ? (cornerstone.metaData.get('sopCommonModule', imageId) as any) : null;
    const generalSeries = imageId
      ? (cornerstone.metaData.get('generalSeriesModule', imageId) as any)
      : null;

    const base = (activeSeries?.seriesDescription || 'xray').replace(/[^a-zA-Z0-9_-]/g, '_');
    downloadMultiSeg(
      {
        rows: size,
        columns: size,
        slices: 1,
        pixelSpacing: state.pixelSpacingMm ?? [1.0, 1.0],
        sliceThickness: 1.0,
        imagePositionPatient: [0, 0, 0],
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        source: {
          studyInstanceUid: generalSeries?.studyInstanceUID || '1.2.826.0.1.3680043.10.54321.1',
          seriesInstanceUid:
            activeSeries?.seriesInstanceUID || '1.2.826.0.1.3680043.10.54321.2',
          sopInstanceUids: [sopCommon?.sopInstanceUID || '1.2.826.0.1.3680043.10.54321.3'],
          sopClassUid: sopCommon?.sopClassUID || '1.2.840.10008.5.1.4.1.1.1',
          patientName: activeSeries?.patientName || 'ANON',
        },
        seriesDescription: `FleXray 60-Structure AI Segmentation (${segments.length} structures)`,
        algorithmName: `MIT CSAIL FleXray v4 (${res.quality})`,
        algorithmVersion: '4.0',
        segments,
      },
      `${base}_FleXray_${segments.length}seg.dcm`,
    );
  }, [
    state.result,
    state.hiddenChannels,
    state.threshold,
    state.pixelSpacingMm,
    detectedByChannel,
    getViewport,
    activeSeries,
    frameIndex,
  ]);

  const exportJsonReport = useCallback(() => {
    if (!report || !state.result) return;
    const payload = {
      model: 'MIT CSAIL FleXray v4',
      quality: state.result.quality,
      backend: state.result.backend,
      durationMs: state.result.durationMs,
      numPasses: state.result.numPasses,
      threshold: state.threshold,
      detectedCount: report.structures.length,
      ...report,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const base = (activeSeries?.seriesDescription || 'xray').replace(/[^a-zA-Z0-9_-]/g, '_');
    a.download = `${base}_FleXray_report.json`;
    a.href = url;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [report, state.result, state.threshold, activeSeries]);

  const detectedCount = report?.structures.length ?? 0;

  return (
    <section className="echo-measure-section flexray-panel">
      <div className="flexray-header-row">
        <h3>FleXray AI — 60 Yapı &amp; Biyobelirteç</h3>
        <span className="flexray-badge">MIT CSAIL v4</span>
      </div>

      {/* Quality Mode & Run Controls */}
      <div className="echo-sub-label">Çıkarım Kalitesi (Ensemble / TTA)</div>
      <div className="echo-tool-grid cols-4">
        {(['low', 'normal', 'high', 'xhigh'] as FleXrayQualityMode[]).map((q) => (
          <button
            key={q}
            className={`echo-tool-btn ${state.quality === q ? 'active' : ''}`}
            disabled={isRunning}
            onClick={() => setState((prev) => ({ ...prev, quality: q }))}
            title={
              q === 'low'
                ? 'Hızlı: Tek model (flux0375), TTA kapalı (1 geçiş)'
                : q === 'normal'
                ? 'Standart: Tek model + 8× TTA'
                : q === 'high'
                ? 'Yüksek: 5-model ensemble (5 geçiş)'
                : 'Maksimum: 5-model ensemble + 8× TTA (40 geçiş)'
            }
          >
            {q.toUpperCase()}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        <button
          className="echo-tool-btn flexray-run-btn"
          style={{ flex: 1 }}
          disabled={!activeSeries || isRunning}
          onClick={() => void runSegmentation()}
        >
          {isRunning ? 'Çalışıyor...' : '⚡ FleXray ile Segmentle'}
        </button>
        {isRunning && (
          <button
            className="echo-tool-btn"
            onClick={() => abortRef.current?.abort()}
            title="İptal Et"
          >
            ✕
          </button>
        )}
        <button
          className="echo-tool-btn"
          onClick={() => localFileInputRef.current?.click()}
          title="Çevrimdışı kullanım için yerel .onnx ağırlık dosyası seçin"
        >
          📂 .onnx
        </button>
        <input
          ref={localFileInputRef}
          type="file"
          accept=".onnx"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleUploadLocalOnnx(f);
            e.target.value = '';
          }}
        />
      </div>

      {localModelName && (
        <div className="flexray-meta-note">
          ✓ Yerel ONNX yüklendi: <b>{localModelName}</b>
        </div>
      )}

      {progress && (
        <div className="flexray-progress-box">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 10.5,
              marginBottom: 4,
            }}
          >
            <span>{progress.message}</span>
            <span>{progress.percent}%</span>
          </div>
          <div className="flexray-progress-track">
            <div className="flexray-progress-fill" style={{ width: `${progress.percent}%` }} />
          </div>
        </div>
      )}

      {error && <div className="flexray-error-box">{error}</div>}

      {/* Interactive Overlay & Biomarker Controls once segmented */}
      {state.result && report && (
        <>
          <div className="flexray-meta-note" style={{ marginTop: 6 }}>
            <b>{detectedCount} / 60</b> anatomik yapı saptandı ·{' '}
            <b>{state.result.backend.toUpperCase()}</b> ·{' '}
            {(state.result.durationMs / 1000).toFixed(2)} sn
          </div>

          <div className="echo-tool-grid cols-4" style={{ marginTop: 6 }}>
            <button
              className={`echo-tool-btn ${state.showOverlay ? 'active' : ''}`}
              onClick={() => setState((p) => ({ ...p, showOverlay: !p.showOverlay }))}
            >
              Maske
            </button>
            <button
              className={`echo-tool-btn ${
                state.renderMode === 'contour' || state.renderMode === 'both' ? 'active' : ''
              }`}
              onClick={() =>
                setState((p) => ({
                  ...p,
                  renderMode:
                    p.renderMode === 'overlay'
                      ? 'both'
                      : p.renderMode === 'both'
                      ? 'contour'
                      : 'overlay',
                }))
              }
              title="Görünüm modu: Dolgu / Dolgu+Kontur / Sadece Kontur"
            >
              {state.renderMode === 'overlay'
                ? 'Dolgu'
                : state.renderMode === 'both'
                ? 'Dolgu+Sınır'
                : 'Sınır'}
            </button>
            <button
              className={`echo-tool-btn ${state.showCtrOverlay ? 'active' : ''}`}
              onClick={() => setState((p) => ({ ...p, showCtrOverlay: !p.showCtrOverlay }))}
              title="Kardiyotorasik Oran (CTR) kaliperlerini göster/gizle"
            >
              KTO (CTR)
            </button>
            <button
              className={`echo-tool-btn ${state.showCobbOverlay ? 'active' : ''}`}
              onClick={() =>
                setState((p) => ({
                  ...p,
                  showCobbOverlay: !p.showCobbOverlay,
                  showVertebraLabels: !p.showCobbOverlay,
                }))
              }
              title="Omurga C1-L5 indeksleme ve Skolyoz Cobb açısını göster/gizle"
            >
              Cobb / C-T-L
            </button>
          </div>

          {/* Sliders: Opacity, Threshold, Split-Wiper */}
          <div className="flexray-slider-group">
            <label>
              <span>Opaklık ({Math.round(state.opacity * 100)}%)</span>
              <input
                type="range"
                min={0.1}
                max={0.95}
                step={0.05}
                value={state.opacity}
                onChange={(e) => setState((p) => ({ ...p, opacity: Number(e.target.value) }))}
              />
            </label>
            <label>
              <span>Olasılık Eşiği ({state.threshold.toFixed(2)})</span>
              <input
                type="range"
                min={0.15}
                max={0.85}
                step={0.05}
                value={state.threshold}
                onChange={(e) => setState((p) => ({ ...p, threshold: Number(e.target.value) }))}
              />
            </label>
            <label>
              <span>Önce / Sonra Perdesi (%{state.wiperPercent})</span>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={state.wiperPercent}
                onChange={(e) => setState((p) => ({ ...p, wiperPercent: Number(e.target.value) }))}
              />
            </label>
          </div>

          {/* Quantitative Radiographic Biomarker Cards */}
          <div className="flexray-biomarker-cards">
            {report.ctr && (
              <div className={`flexray-bio-card grade-${report.ctr.grade}`}>
                <div className="flexray-bio-title">Kardiyotorasik Oran (CTR)</div>
                <div className="flexray-bio-val">{(report.ctr.ratio * 100).toFixed(1)}%</div>
                <div className="flexray-bio-sub">{report.ctr.gradeLabelTr}</div>
                <div className="flexray-bio-detail">
                  Kalp:{' '}
                  {report.ctr.heartWidthMm
                    ? `${report.ctr.heartWidthMm.toFixed(1)} mm`
                    : `${Math.round(report.ctr.heartWidthPx)} px`}{' '}
                  · Toraks:{' '}
                  {report.ctr.thoraxWidthMm
                    ? `${report.ctr.thoraxWidthMm.toFixed(1)} mm`
                    : `${Math.round(report.ctr.thoraxWidthPx)} px`}
                </div>
              </div>
            )}

            {report.cobb && (
              <div className={`flexray-bio-card severity-${report.cobb.severity}`}>
                <div className="flexray-bio-title">
                  Omurga Cobb Açısı ({report.cobb.superiorVertebra.shortCode}–
                  {report.cobb.inferiorVertebra.shortCode})
                </div>
                <div className="flexray-bio-val">{report.cobb.angleDeg.toFixed(1)}°</div>
                <div className="flexray-bio-sub">{report.cobb.severityLabelTr}</div>
                <div className="flexray-bio-detail">
                  {report.vertebrae.length} vertebra indekslendi ({report.vertebrae[0]?.shortCode}
                  ..{report.vertebrae[report.vertebrae.length - 1]?.shortCode})
                </div>
              </div>
            )}
          </div>

          {/* Collapsible 8-Group 60-Structure Anatomical Tree */}
          <div
            className="echo-sub-label"
            style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
          >
            <span>Anatomik Yapılar ({detectedCount})</span>
            <span style={{ display: 'flex', gap: 6 }}>
              <button
                className="flexray-link-btn"
                onClick={() =>
                  setState((p) => ({
                    ...p,
                    hiddenChannels: new Set(),
                    highlightedChannel: null,
                  }))
                }
              >
                Tümü Açık
              </button>
              <button
                className="flexray-link-btn"
                onClick={() => {
                  const all = new Set<number>();
                  for (let c = 1; c < FLEXRAY_NUM_CLASSES; c += 1) all.add(c);
                  setState((p) => ({ ...p, hiddenChannels: all, highlightedChannel: null }));
                }}
              >
                Gizle
              </button>
            </span>
          </div>

          <div className="flexray-groups-list">
            {FLEXRAY_LABEL_GROUPS.map((groupSpec) => {
              const specs = groupedSpecs.get(groupSpec.id) ?? [];
              const activeSpecs = specs.filter((s: FleXrayLabelSpec) =>
                detectedByChannel.has(s.index),
              );
              if (activeSpecs.length === 0) return null;

              const isExpanded = Boolean(expandedGroups[groupSpec.id]);
              const anyVisible = activeSpecs.some(
                (s: FleXrayLabelSpec) => !state.hiddenChannels.has(s.index),
              );

              return (
                <div key={groupSpec.id} className="flexray-group-item">
                  <div className="flexray-group-header">
                    <input
                      type="checkbox"
                      checked={anyVisible}
                      onChange={(e) => toggleGroupVisibility(groupSpec.id, e.target.checked)}
                      title="Grubu göster/gizle"
                    />
                    <button
                      className="flexray-group-toggle"
                      onClick={() =>
                        setExpandedGroups((prev) => ({
                          ...prev,
                          [groupSpec.id]: !prev[groupSpec.id],
                        }))
                      }
                    >
                      <span>{groupSpec.nameTr}</span>
                      <span className="flexray-group-count">
                        {activeSpecs.length}/{specs.length} {isExpanded ? '▾' : '▸'}
                      </span>
                    </button>
                  </div>

                  {isExpanded && (
                    <div className="flexray-group-children">
                      {activeSpecs.map((spec: FleXrayLabelSpec) => {
                        const stats = detectedByChannel.get(spec.index)!;
                        const visible = !state.hiddenChannels.has(spec.index);
                        const isPinned = state.highlightedChannel === spec.index;
                        return (
                          <div
                            key={spec.index}
                            className={`flexray-struct-row ${isPinned ? 'pinned' : ''}`}
                            onMouseEnter={() =>
                              setState((p) => ({ ...p, highlightedChannel: spec.index }))
                            }
                            onMouseLeave={() =>
                              setState((p) => ({ ...p, highlightedChannel: null }))
                            }
                          >
                            <input
                              type="checkbox"
                              checked={visible}
                              onChange={() => toggleChannelVisibility(spec.index)}
                            />
                            <span
                              className="flexray-color-dot"
                              style={{ background: spec.color ?? '#61a2e2' }}
                            />
                            <span className="flexray-struct-name" title={spec.labelEn}>
                              {spec.labelTr}
                            </span>
                            <span className="flexray-struct-metric">
                              {stats.areaCm2 != null
                                ? `${stats.areaCm2.toFixed(1)} cm²`
                                : `%${(stats.areaFraction * 100).toFixed(1)}`}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Export Actions */}
          <div className="echo-sub-label">Dışa Aktar (PACS / Rapor)</div>
          <div className="echo-tool-grid cols-3">
            <button
              className="echo-tool-btn"
              onClick={exportCompositePng}
              title="Röntgen + FleXray anatomik katmanlarını PNG olarak indir"
            >
              🖼 PNG
            </button>
            <button
              className="echo-tool-btn"
              onClick={exportMultiSegmentDicomSeg}
              title="Çok-segmentli örtüşen DICOM Segmentation (.dcm) indir"
            >
              🏥 DICOM SEG
            </button>
            <button
              className="echo-tool-btn"
              onClick={exportJsonReport}
              title="KTO, Cobb açısı ve 60 yapı alan raporunu JSON olarak indir"
            >
              📊 JSON
            </button>
          </div>
        </>
      )}
    </section>
  );
};
