/**
 * Browser origins allowed by default when the server runs outside production and
 * `CORS_ORIGINS` is not set: the Vite dev servers of the reference customer (:1420),
 * operator (:1421) and Studio (:1422) apps — which are also the `tauri dev` webview origins —
 * plus the origins used by packaged Tauri v2 webviews (`tauri://localhost` on macOS, Linux and
 * iOS; `http://tauri.localhost` on Windows and Android).
 */
export const LOCAL_DEV_CORS_ORIGINS: readonly string[] = Object.freeze([
  'http://localhost:1420',
  'http://localhost:1421',
  'http://localhost:1422',
  'http://127.0.0.1:1420',
  'http://127.0.0.1:1421',
  'http://127.0.0.1:1422',
  'tauri://localhost',
  'http://tauri.localhost',
]);

/** Splits a comma-separated `CORS_ORIGINS` value; `undefined` when it names no origin. */
export function parseCorsOrigins(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const origins = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : undefined;
}

export interface ResolveCorsOriginsInput {
  /** Raw value of the `CORS_ORIGINS` environment variable. */
  corsOriginsEnv: string | undefined;
  /** `true` when `NODE_ENV === 'production'`. */
  isProduction: boolean;
}

/**
 * Resolves the allowed browser origins for the MetroRide server.
 *
 * - `CORS_ORIGINS` set: exactly those origins, in every environment.
 * - Unset in production: `undefined` (no browser origin is allowed).
 * - Unset outside production: {@link LOCAL_DEV_CORS_ORIGINS}, so the reference apps'
 *   `localhost:4000` preset works without extra configuration.
 */
export function resolveCorsOrigins(input: ResolveCorsOriginsInput): string[] | undefined {
  const configured = parseCorsOrigins(input.corsOriginsEnv);
  if (configured) {
    return configured;
  }
  return input.isProduction ? undefined : [...LOCAL_DEV_CORS_ORIGINS];
}
