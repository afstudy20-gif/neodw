/**
 * True when the bundle was produced by `vite build --mode desktop` for the
 * offline Electron shell (see desktop/). The shell serves the app from a
 * private `app://` origin with no network access, so web-only features
 * (service worker registration, geo lookups) are skipped.
 */
export const IS_DESKTOP_BUILD: boolean = import.meta.env.MODE === 'desktop';
