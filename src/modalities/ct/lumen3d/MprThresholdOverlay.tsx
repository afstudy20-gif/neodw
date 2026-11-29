/**
 * KaloLumen-style 2D MPR Threshold Highlight overlay (`Thr Highlight`).
 *
 * When enabled in Lumen 3D split mode, paints translucent orange over pixels
 * in the live Axial / Coronal / Sagittal Cornerstone viewports whose HU falls
 * within the currently selected 3D layer's `[lowerHU, upperHU]` band, so the
 * clinician can see the exact anatomical boundary being converted to 3D.
 */
import { useEffect } from 'react';
import * as cornerstone from '@cornerstonejs/core';

interface Props {
  renderingEngineId: string;
  volumeId: string;
  enabled: boolean;
  lowerHU: number;
  upperHU: number;
  colorHex?: string;
}

const MPR_IDS = ['axial', 'sagittal', 'coronal'] as const;

export function MprThresholdOverlay({
  renderingEngineId,
  volumeId,
  enabled,
  lowerHU,
  upperHU,
  colorHex = 'rgba(255, 168, 76, 0.42)',
}: Props) {
  useEffect(() => {
    if (!enabled) return;

    const engine = cornerstone.getRenderingEngine(renderingEngineId);
    const volume = cornerstone.cache.getVolume(volumeId) as any;
    const imageData = volume?.imageData;
    const vm = volume?.voxelManager;
    if (!engine || !imageData || !vm) return;

    const dims: [number, number, number] = imageData.getDimensions();
    const [dx, dy, dz] = dims;
    const sliceStride = dx * dy;
    const scalar: ArrayLike<number> | null =
      vm.getCompleteScalarDataArray?.()
      ?? imageData.getPointData?.()?.getScalars?.()?.getData?.()
      ?? null;

    const lo = Math.min(lowerHU, upperHU);
    const hi = Math.max(lowerHU, upperHU);

    const canvases = new Map<string, HTMLCanvasElement>();
    const cleanups: Array<() => void> = [];
    const rafPending = new Map<string, number>();

    const renderOverlay = (vpId: string) => {
      const vp = engine.getViewport(vpId) as cornerstone.Types.IVolumeViewport | undefined;
      const canvas = canvases.get(vpId);
      if (!vp?.element || !canvas) return;

      const w = vp.element.clientWidth;
      const h = vp.element.clientHeight;
      if (w < 8 || h < 8) return;

      // Coarse 2px raster keeps MPR scrolling at 60 FPS while remaining visually sharp
      const step = 2;
      const cw = Math.ceil(w / step);
      const ch = Math.ceil(h / step);
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, cw, ch);

      // Map 3 corners of the viewport to index space once; affine interpolation inside loop
      const w00 = (vp as any).canvasToWorld?.([0, 0]);
      const w10 = (vp as any).canvasToWorld?.([w, 0]);
      const w01 = (vp as any).canvasToWorld?.([0, h]);
      if (!w00 || !w10 || !w01) return;

      const i00 = imageData.worldToIndex(w00);
      const i10 = imageData.worldToIndex(w10);
      const i01 = imageData.worldToIndex(w01);
      if (!i00 || !i10 || !i01) return;

      const duI = (i10[0] - i00[0]) / cw;
      const duJ = (i10[1] - i00[1]) / cw;
      const duK = (i10[2] - i00[2]) / cw;
      const dvI = (i01[0] - i00[0]) / ch;
      const dvJ = (i01[1] - i00[1]) / ch;
      const dvK = (i01[2] - i00[2]) / ch;

      const img = ctx.createImageData(cw, ch);
      const out = img.data;

      // Parse RGBA tint once
      const m = colorHex.match(/[\d.]+/g);
      const rCol = m ? Math.round(Number(m[0])) : 255;
      const gCol = m ? Math.round(Number(m[1])) : 168;
      const bCol = m ? Math.round(Number(m[2])) : 76;
      const aCol = m && m[3] !== undefined ? Math.round(Number(m[3]) * 255) : 108;

      for (let py = 0; py < ch; py++) {
        let fi = i00[0] + dvI * (py + 0.5) + duI * 0.5;
        let fj = i00[1] + dvJ * (py + 0.5) + duJ * 0.5;
        let fk = i00[2] + dvK * (py + 0.5) + duK * 0.5;
        let pOff = py * cw * 4;
        for (let px = 0; px < cw; px++) {
          const ii = Math.round(fi);
          const jj = Math.round(fj);
          const kk = Math.round(fk);
          if (ii >= 0 && ii < dx && jj >= 0 && jj < dy && kk >= 0 && kk < dz) {
            const hu = scalar ? scalar[kk * sliceStride + jj * dx + ii] : vm.getAtIJK(ii, jj, kk);
            if (hu >= lo && hu <= hi) {
              out[pOff] = rCol;
              out[pOff + 1] = gCol;
              out[pOff + 2] = bCol;
              out[pOff + 3] = aCol;
            }
          }
          fi += duI;
          fj += duJ;
          fk += duK;
          pOff += 4;
        }
      }
      ctx.putImageData(img, 0, 0);
    };

    const scheduleRender = (vpId: string) => {
      if (rafPending.has(vpId)) return;
      const id = requestAnimationFrame(() => {
        rafPending.delete(vpId);
        renderOverlay(vpId);
      });
      rafPending.set(vpId, id);
    };

    for (const vpId of MPR_IDS) {
      const vp = engine.getViewport(vpId) as cornerstone.Types.IVolumeViewport | undefined;
      if (!vp?.element) continue;
      const el = vp.element;

      const canvas = document.createElement('canvas');
      canvas.style.cssText =
        'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:12;image-rendering:pixelated;';
      el.style.position = 'relative';
      el.appendChild(canvas);
      canvases.set(vpId, canvas);

      const onEvent = () => scheduleRender(vpId);
      el.addEventListener(cornerstone.Enums.Events.CAMERA_MODIFIED, onEvent);
      el.addEventListener(cornerstone.Enums.Events.IMAGE_RENDERED, onEvent);
      const ro = new ResizeObserver(onEvent);
      ro.observe(el);

      cleanups.push(() => {
        el.removeEventListener(cornerstone.Enums.Events.CAMERA_MODIFIED, onEvent);
        el.removeEventListener(cornerstone.Enums.Events.IMAGE_RENDERED, onEvent);
        ro.disconnect();
        canvas.remove();
      });

      scheduleRender(vpId);
    }

    return () => {
      for (const id of rafPending.values()) cancelAnimationFrame(id);
      rafPending.clear();
      for (const fn of cleanups) fn();
    };
  }, [renderingEngineId, volumeId, enabled, lowerHU, upperHU, colorHex]);

  return null;
}
