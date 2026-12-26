<img src="../../images/kinetik-mark.png" alt="Kinetik Mark" width="56" />

# `@maetek/kinetik-operator-app` (Tauri v2 Operator / Driver App)

Mobile- and tablet-first Tauri v2 fulfillment app wired to `crates/tauri-plugin-kinetik` for offline-resilient, idempotent state transitions and GPS telemetry streaming.

## Modes & Features

- **Demo Mode (default):** Runs an in-process MetroRide backend and spawns an initial `PreAuthHold` ride offer with a `Spawn Ride Offer` button to queue additional offers.
- **Live Server Mode:** Connects to `https://api.kinetik.build` (or `http://localhost:4000`) with operator Bearer token persistence (`kinetik_operator_token`), subscribing to live updates via `useOperatorEvents` (`session.created`, `session.transitioned`, `session.unavailable`, `tenant.snapshot`) with automatic 4s polling fallback when online.
- **Dispatch Queue & Active Trips:** Powered by `client.listSessions()`, showing incoming `PreAuthHold` offers and active `drv_42` trips with one-click select/resume.
- **Fulfillment Controls & Offline Sync:** `Accept Dispatch` (`OPERATOR_ASSIGNED` → `ASSIGN_OPERATOR` effect), `Start Trip`, `Cancel Dispatch` (free operator cancel policy), GPS ping/watch streaming, and FIFO offline tunnel queue (`crates/tauri-plugin-kinetik` with `build.rs`, `permissions/default.toml` / `"kinetik:default"`, `record_command_attempt`, and `get_queue_status`). `src/offline/queue.ts` adopts `createTauriOfflineQueueBridge`, `isTauriRuntime`, `createOfflineCommandQueue`, and `flushOfflineQueue` from `@maetek/kinetik-client` (exposing `tauriQueueBridge.getQueueStatus()` backed by `plugin:kinetik|get_queue_status`).

> **Local server and CORS:** `pnpm --filter @maetek/kinetik-example-rideshare start` (non-production) allows this app's dev origin (`http://localhost:1421`) by default. If you set `CORS_ORIGINS` on the server, serve the app from another host/port, or run the server with `NODE_ENV=production`, add the app's origin to `CORS_ORIGINS` or every request fails with "Failed to fetch".

## Commands

```bash
pnpm --filter @maetek/kinetik-operator-app dev         # Vite dev server (port 1421)
pnpm --filter @maetek/kinetik-operator-app build       # Production Vite bundle
pnpm --filter @maetek/kinetik-operator-app test        # Vitest + RTL tests
pnpm --filter @maetek/kinetik-operator-app tauri dev   # Launch Tauri v2 window
```
