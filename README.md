# NeoDW

Browser-based DICOM workstation. Runs entirely client-side. No server upload, no PHI leaves the tab.

**Live:** https://neodw.drtr.uk/

## Modalities

| Modality | Capabilities |
|---|---|
| **Coronary CTA** | MPR (axial/sagittal/coronal), crosshairs, centerline picking, stretched view, auto stenosis detection, CT-FFR (research), CAC scoring, Auto Coronary (beta: aorta detection + ostium-anchored vessel tracing) |
| **CT** | General CT MPR, 3D volume rendering, TAVI workflow, Left Atrium / LAA / Aorta / LV-ADAS segmentation modules, Hand MR module |
| **Angio (XA)** | Multi-frame cine playback, QCA measurements, W/L presets, series transport |
| **Echo** | Ultrasound cine (including GE Vivid private reverse-engineered decoder), Doppler region parsing, calibration-aware length tool |

## Features

- **Fully local processing** — DICOM files parsed in-browser (`dicom-parser` + `cornerstonejs`). Nothing uploaded.
- **Parallel file parsing** — bounded-concurrency I/O pool scaled to `navigator.hardwareConcurrency`.
- **Volume dedup** — phase separation by AcquisitionTime / AcquisitionNumber, uniform-spacing filter for clean MPR on multi-phase/step-and-shoot CCTA.
- **Cine transport** — play/pause, FPS control, PNG snapshot, WebM video export, DICOM series export.
- **Auto Coronary pipeline** — ascending aorta tracking via axial blob detection → root identification → HU-gradient vessel tracing from ostia.
- **Theme-aware UI** — light/dark modes via `color-mix(oklch)` tokens.
- **i18n** — English / Turkish.

## Tech Stack

- React 18 + TypeScript + Vite
- [Cornerstone3D](https://www.cornerstonejs.org/) for volume rendering and tools
- [dicom-parser](https://github.com/cornerstonejs/dicomParser) + `@cornerstonejs/dicom-image-loader`
- VTK.js (via Cornerstone) for 3D volume visualization

## Development

```bash
npm install
npm run dev        # http://127.0.0.1:5180
npm run typecheck  # TypeScript only
npm run test       # unit tests (vitest)
npm run build      # typecheck + production bundle
npm run preview    # serve build locally
```

### Offline desktop app (Windows / macOS)

An Electron shell in [`desktop/`](desktop/) runs the same bundle without a server or network, served from a private `app://` origin with COOP/COEP so `SharedArrayBuffer` keeps working.

```bash
npm run desktop:install    # once: Electron + electron-builder
npm run desktop:start      # build dist-desktop/ and open the app
npm run desktop:dist:win   # Windows NSIS installer + portable .exe (x64), cross-builds from macOS
```

CI: `.github/workflows/desktop-windows.yml` (manual or `desktop-v*` tag) builds the Windows artifacts on `windows-latest`. User guide (Turkish): [`docs/WINDOWS_KURULUM.md`](docs/WINDOWS_KURULUM.md).

### Cross-origin isolation

`SharedArrayBuffer` (faster multi-threaded WASM in Cornerstone) needs a cross-origin isolated page (`Cross-Origin-Opener-Policy: same-origin` plus a `Cross-Origin-Embedder-Policy`).

| Environment | COOP / COEP | Effect |
|---|---|---|
| **Vite dev** (`vite.config.ts`) | `same-origin` + `require-corp` | Full `SharedArrayBuffer`; best for local volume debugging |
| **Production** (`nginx.conf`, Netlify, Vercel) | `same-origin` + `credentialless` | `SharedArrayBuffer` available; multi-threaded WASM volume decode |

Production uses `credentialless` (not `require-corp`) so no-credentials subresources without a `Cross-Origin-Resource-Policy` header still load. Two changes were made to land this safely:

- Fonts are self-hosted via `@fontsource/inter` and `@fontsource/jetbrains-mono` (imported in `src/main.tsx`), so the page no longer depends on `fonts.googleapis.com` / `fonts.gstatic.com`.
- The third-party MapMyVisitors widget on the Welcome page was removed; the in-app `<WorldMap>` SVG (rendered from `ipapi.co` + `abacus.jasoncameron.dev` data) covers the same use case without a script-tag embed.

If you add a new third-party embed, verify it sends `Cross-Origin-Resource-Policy: cross-origin` (or runs as a no-credentials subresource that `credentialless` is happy to load) before merging.

### Debugging DICOM files

When a user reports a file NeoDW won't load, [`scripts/dcm-debug.sh`](scripts/dcm-debug.sh) runs the dcm4che CLI utilities (`dcmdump` + `dcmvalidate` + `dcm2dcm`) to dump the header, validate against the IOD, and re-encode to Explicit-VR Little-Endian. If the re-encoded file loads but the original doesn't, the bug is in the codec / pixel decode path — not the parser.

Install dcm4che (Java 17+ required) from https://sourceforge.net/projects/dcm4che/files/dcm4che3/ and add its `bin/` directory to `PATH`. Usage:

```bash
./scripts/dcm-debug.sh path/to/problem.dcm
```

## Disclaimer

Research scaffold. Not a medical device. Not for clinical decision-making. No regulatory clearance (FDA / CE / etc.). All measurements are advisory.
