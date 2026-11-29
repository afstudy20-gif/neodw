import { useState, useCallback, useEffect, useRef } from 'react';
import * as cornerstone from '@cornerstonejs/core';
import { OrientationOverlay } from './OrientationOverlay';
import { centerViewportsOnCrosshairs } from '../core/toolManager';

type ViewportName = 'axial' | 'sagittal' | 'coronal' | '3d';

export type ViewportMode = 'standard' | 'tavi-crosshair' | 'tavi-oblique' | 'volume-3d' | 'lumen-3d' | 'hand-mr' | 'stack-2d';

// Labels per mode
const LABELS: Record<ViewportMode, Record<ViewportName, string>> = {
  standard: { axial: 'Axial', sagittal: 'Sagittal', coronal: 'Coronal', '3d': '3D Volume' },
  'tavi-crosshair': { axial: 'Axial', sagittal: 'Sagittal', coronal: 'Coronal', '3d': '3D Volume' },
  'tavi-oblique': { axial: 'Reference (Longitudinal)', sagittal: 'Sagittal', coronal: 'Working (Cross-section)', '3d': '3D Volume' },
  'volume-3d': { axial: 'Axial', sagittal: 'Sagittal', coronal: 'Coronal', '3d': '3D Volume' },
  'lumen-3d': { axial: 'Axial', sagittal: 'Sagittal', coronal: 'Coronal', '3d': '3D Volume' },
  'hand-mr': { axial: 'Axial', sagittal: 'Sagittal', coronal: 'Coronal', '3d': '3D Volume' },
  'stack-2d': { axial: '2D Viewer', sagittal: 'Sagittal', coronal: 'Coronal', '3d': '3D Volume' },
};

// Which viewports are visible per mode
const VISIBLE: Record<ViewportMode, Set<ViewportName>> = {
  standard: new Set(['axial', 'sagittal', 'coronal', '3d']),
  'tavi-crosshair': new Set(['axial', 'sagittal', 'coronal']),
  'tavi-oblique': new Set(['axial', 'sagittal', 'coronal']),
  'volume-3d': new Set(['3d']),
  'lumen-3d': new Set(['axial', 'coronal', 'sagittal']),
  'hand-mr': new Set(['axial', 'sagittal', 'coronal']),
  'stack-2d': new Set(['axial']),
};

interface Props {
  hide3d?: boolean;
  mode?: ViewportMode;
}

const RENDERING_ENGINE_ID = 'myRenderingEngine';

export function ViewportGrid({ hide3d, mode = 'standard' }: Props) {
  const [expanded, setExpanded] = useState<ViewportName | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);

  const toggle = useCallback((name: ViewportName) => {
    setExpanded((prev) => (prev === name ? null : name));
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(null);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [expanded]);

  useEffect(() => {
    // Explicitly resize Cornerstone canvases when layout changes
    const timer = setTimeout(() => {
      const engine = cornerstone.getRenderingEngine('myRenderingEngine');
      if (engine) {
        engine.resize(true, false);
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [expanded, hide3d, mode]);

  // Timing-independent fix for the 3D canvas backing-store race: instead of
  // guessing when the flex layout has settled (the fixed setTimeout above),
  // watch the grid container (and the #viewport-3d cell specifically) and
  // resize Cornerstone the moment they actually reach their final size. This
  // also self-corrects for window resizes and panel open/close for free.
  useEffect(() => {
    const container = gridRef.current;
    if (!container) return;

    const lastSizes = new WeakMap<Element, { width: number; height: number }>();
    const pendingTargets = new Set<Element>();
    let rafId: number | null = null;

    const flush = () => {
      rafId = null;
      let changed = false;
      for (const target of pendingTargets) {
        const { clientWidth, clientHeight } = target as HTMLElement;
        const last = lastSizes.get(target);
        if (!last || last.width !== clientWidth || last.height !== clientHeight) {
          lastSizes.set(target, { width: clientWidth, height: clientHeight });
          changed = true;
        }
      }
      pendingTargets.clear();
      if (!changed) return;
      const engine = cornerstone.getRenderingEngine(RENDERING_ENGINE_ID);
      engine?.resize(true, false);
    };

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) pendingTargets.add(entry.target);
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(flush);
    });

    observer.observe(container);
    const viewport3dEl = document.getElementById('viewport-3d');
    if (viewport3dEl && viewport3dEl !== container) observer.observe(viewport3dEl);

    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest('.viewport')) {
        e.preventDefault();
      }
    };
    document.addEventListener('contextmenu', handler);
    return () => document.removeEventListener('contextmenu', handler);
  }, []);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (e.button === 1) {
        const target = e.target as HTMLElement;
        if (target.closest('.viewport')) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('auxclick', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('auxclick', handler);
    };
  }, []);

  const visibleSet = VISIBLE[mode];
  const labels = LABELS[mode];

  const gridClass = mode === 'volume-3d'
    ? 'viewport-grid viewport-grid--3d-only'
    : mode === 'lumen-3d'
      ? 'viewport-grid viewport-grid--lumen-mpr'
      : mode === 'stack-2d'
        ? 'viewport-grid viewport-grid--single'
        : mode === 'tavi-oblique'
          ? 'viewport-grid viewport-grid--double-oblique'
          : mode === 'tavi-crosshair'
            ? 'viewport-grid viewport-grid--mpr-only'
            : mode === 'hand-mr'
              ? 'viewport-grid viewport-grid--mpr-only'
              : hide3d
                ? 'viewport-grid viewport-grid--mpr-only'
                : expanded
                  ? 'viewport-grid viewport-grid--fullscreen'
                  : 'viewport-grid';

  // Always render all 4 viewports so Cornerstone DOM elements persist across mode switches.
  // Visibility is controlled purely by CSS classes.
  // Map viewport name to Cornerstone viewport ID
  const allViewports: { id: string; name: ViewportName; csId: string }[] = [
    { id: 'viewport-axial', name: 'axial', csId: 'axial' },
    { id: 'viewport-sagittal', name: 'sagittal', csId: 'sagittal' },
    { id: 'viewport-coronal', name: 'coronal', csId: 'coronal' },
    { id: 'viewport-3d', name: '3d', csId: 'volume3d' },
  ];

  const zoomViewport = (csId: string, factor: number) => {
    const engine = cornerstone.getRenderingEngine(RENDERING_ENGINE_ID);
    if (!engine) return;
    const vp = engine.getViewport(csId);
    if (!vp) return;
    const cam = vp.getCamera();
    if (cam && typeof cam.parallelScale === 'number') {
      vp.setCamera({ ...cam, parallelScale: cam.parallelScale / factor });
      vp.render();
    }
  };

  const centerAll = () => {
    centerViewportsOnCrosshairs(RENDERING_ENGINE_ID);
  };

  return (
    <div className={gridClass} ref={gridRef}>
      {/* Stack 2D viewport — separate element for native slice viewing */}
      {mode === 'stack-2d' && (
        <div className="viewport-container">
          <div className="viewport-label">
            <span className="viewport-label-dot viewport-label-dot--axial" />
            2D VIEWER
          </div>
          <div id="viewport-stack2d" className="viewport" />
        </div>
      )}

      {/* MPR + 3D viewports */}
      {allViewports.map((vp) => {
        const isVisible = visibleSet.has(vp.name) && !(hide3d && vp.name === '3d');
        const isHidden = mode === 'stack-2d' || !isVisible || (expanded && expanded !== vp.name);
        return (
          <div
            key={vp.name}
            className={`viewport-container ${vp.name === '3d' ? 'viewport-container-3d' : ''} ${isHidden ? 'viewport-hidden' : ''} ${expanded === vp.name ? 'viewport-expanded' : ''}`}
          >
            <div className="viewport-label">
              <span className={`viewport-label-dot viewport-label-dot--${vp.name}`} />
              {labels[vp.name]}
            </div>
            {isVisible && mode !== 'stack-2d' && (
              <div className="viewport-zoom-btns">
                <button
                  className="viewport-zoom-btn"
                  onClick={() => zoomViewport(vp.csId, 1.25)}
                  title="Zoom in"
                >+</button>
                <button
                  className="viewport-zoom-btn"
                  onClick={() => zoomViewport(vp.csId, 1 / 1.25)}
                  title="Zoom out"
                >−</button>
                <button
                  className="viewport-zoom-btn"
                  onClick={centerAll}
                  title="Center crosshairs on volume center (all panels)"
                  style={{ fontSize: 12 }}
                >⊕</button>
              </div>
            )}
            <div id={vp.id} className="viewport" />
            {isVisible && mode !== 'stack-2d' && (
              <OrientationOverlay
                viewportId={vp.csId}
                renderingEngineId={RENDERING_ENGINE_ID}
                is3d={vp.name === '3d'}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
