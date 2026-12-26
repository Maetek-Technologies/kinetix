# Kinetik Project Plan & Progress Tracker

This document tracks implementation progress across the **Kinetik (`@maetek/kinetik-*`)** monorepo — covering both the backend NPM framework and the Tauri v2 client ecosystem.

## Source-of-Truth Architecture Docs

- [kinetik_backend_npm_framework_context.md](./kinetik_backend_npm_framework_context.md) — Monorepo, `@maetek/kinetik-core`, adapter contracts, `@maetek/kinetik-server`, and npm publishing standards.
- [kinetik_tauri_v2_client_ui_sdk_context.md](./kinetik_tauri_v2_client_ui_sdk_context.md) — `@maetek/kinetik-react`, `@maetek/kinetik-ui`, Tauri v2 native capabilities, offline queue, and reference apps.
- [AGENT_FIRST_ARCHITECTURE.md](./AGENT_FIRST_ARCHITECTURE.md) — Phase 6+ Agent-First Platform Blueprint (brand architecture, `@maetek/kinetik-tokens`, adaptive UI primitives, layout archetype contracts, `@maetek/kinetik-cli`, and `kinetik mcp`).

## Status Legend

- `[x]` Completed & verified
- `[-]` In progress
- `[ ]` Planned

---

## Backend & NPM Framework Track

### [x] Milestone 1: Monorepo Scaffold & `@maetek/kinetik-core` Foundation
- [x] Initialize `pnpm` workspaces, Turborepo v2 (`turbo.json`), strict `tsconfig.base.json`, Biome (`biome.json`), and `@changesets/cli` (public scoped `@maetek/kinetik-*`).
- [x] Scaffold `packages/core` (`@maetek/kinetik-core`) with dual ESM + CJS `tsup` builds, `.d.ts`/`.d.cts` declarations, `sideEffects: false`, `types: []`, and `zod` as the sole runtime dependency.
- [x] Implement money rounding primitives (`half_even`, `half_up`, `floor`, `ceil`), geospatial helpers (haversine, ray-casting polygon, radius), and recursive JSON Schema validator.
- [x] Implement `Product` schemas & validators (`physical`, `on_demand_service`, `time_slot_resource`, `digital`) plus runtime input validation.
- [x] Implement deterministic 4-phase pricing & rules engine (`eligibility` → `base_rate` → `modifiers` → `fees_and_taxes`) with itemized quote traces and prototype-pollution guards.
- [x] Implement declarative checkout workflow state machine with 8-rule structural graph validation, actor authorization, guards, payload schemas, idempotency replay, and ordered effect emission.
- [x] Build MetroRide tenant fixture (Standard/XL tiers, geofence, 1.35x peak surge, 5-stage flow) + linear retail & time-slot fixtures and unit tests (28/28 passing).

### [x] Milestone 2: Adapter Contracts, `@maetek/kinetik-adapter-memory`, and `@maetek/kinetik-server`
- [x] Define pure adapter contracts in `@maetek/kinetik-core` (`StorageAdapter`, `PaymentAdapter`, `EventBusAdapter`, `StoredQuote`, `IdempotencyRecord`, `PaymentIntentRecord`, `KinetikStreamEvent`).
- [x] Build `@maetek/kinetik-adapter-memory` with tenant-isolated deep-cloned storage, simulated payment holds/captures/releases/refunds (with idempotency & failure hooks), and isolated per-session pub/sub event bus (5/5 tests passing).
- [x] Build `@maetek/kinetik-server` on Hono (Web-Standard `Request`/`Response`/`ReadableStream`, `types: []`) with auth & `X-Kinetik-Tenant` middleware, admin config routes, catalog lookup, quote evaluation, session lifecycle, `Idempotency-Key` replay, live telemetry ingest, SSE streaming, and sequential side-effect execution.
- [x] Verify end-to-end MetroRide 5-stage lifecycle, cancellation hold release, expired quote rejection, live SSE event frames, and linear retail immediate capture (3/3 E2E tests passing).

### [x] Milestone 3: `@maetek/kinetik-client` SDK & `examples/rideshare-reference`
- [x] Scaffold `packages/client` (`@maetek/kinetik-client`) with dual ESM/CJS builds, `types: []`, `lib: ["ES2022", "DOM"]`, and zero Node-only runtime dependencies (Tauri v2 WebView ready).
- [x] Implement `KinetikClientError`, typed `/v1/*` request/response contracts, and `KinetikClient` (`health`, `admin.*`, `getProduct`, `createQuote`, `createSession`, `getSession`, `dispatchEvent`, `publishTelemetry`, `subscribeSession`) with automatic UUID `Idempotency-Key` generation.
- [x] Implement Web-Standard `fetch` SSE parser and auto-reconnecting subscription helper with exponential backoff and `Last-Event-ID` propagation.
- [x] Add `@maetek/kinetik-client` unit & integration tests covering full HTTP lifecycle against `@maetek/kinetik-server`, idempotency replay, and simulated SSE stream drop/reconnect (4/4 tests passing).
- [x] Scaffold `examples/rideshare-reference` (`@maetek/kinetik-example-rideshare`) with MetroRide Standard & XL configs, `createMetroRideApp()`, runnable Node server (`@hono/node-server`), and runnable two-sided `demo` script (`riderClient` + `driverClient`).
- [x] Add integration test verifying both Standard & XL two-sided flows in `examples/rideshare-reference` (1/1 test passing; demo ran end-to-end capturing `$47.78` with 10 SSE events).

### [x] Milestone 4: Production Adapters
- [x] Scaffold `packages/adapter-postgres` (`@maetek/kinetik-adapter-postgres`) with Drizzle ORM + PostgreSQL schema migrations, tenant row scoping, PostGIS geofence query helpers, and idempotency table constraints.
- [x] Scaffold `packages/payment-stripe` (`@maetek/kinetik-payment-stripe`) implementing `PaymentAdapter` over Stripe PaymentIntents (manual-capture pre-auth holds, adjusted final capture with auto `incrementAuthorization`, cancellation release, partial/full refunds, webhook signature verification helper).
- [x] Add contract test suite reusable across `adapter-memory` and `adapter-postgres` backed by real in-process PostgreSQL (PGlite) plus `@maetek/kinetik-server` integration tests (7/7 new tests passing).

---

## Client SDK & Tauri v2 Ecosystem Track

### [x] Client Milestone 1: `@maetek/kinetik-react` & `@maetek/kinetik-ui`
- [x] Scaffold `packages/react` and `packages/ui` with `tsup`, dual ESM/CJS exports, `peerDependencies` (`react`, `react-dom`), and Vitest + React Testing Library.
- [x] Implement `<KinetikProvider />`, `useProduct`, `useQuote` (debounced live breakdowns + rejection extraction), and `useCheckoutSession` (SSE auto-reconnect + idempotency key dispatch + optimistic transition lock) (3/3 tests passing).
- [x] Implement `<DynamicProductConfigurator />`, `<QuoteReceiptCard />`, and `<CheckoutOrchestrator />` with `customStepComponents` overrides and minor-unit currency formatting (4/4 tests passing).

### [x] Client Milestone 2: Tauri v2 Customer App (`apps/customer-app`)
- [x] Initialize Tauri v2 app (`src-tauri/`, `Cargo.toml`, `build.rs`, `tauri.conf.json`, RGBA icon) targeting macOS/Windows/Linux/iOS/Android (`cargo check` passing cleanly).
- [x] Scope `src-tauri/capabilities/` cleanly (`default.json`, `mobile.json`, `desktop.json`) and wrap plugins behind `PlatformBridge` (`location`, `vault`, `payments` with web fallbacks).
- [x] Build responsive Ride-Share storefront (mobile stacked bottom-sheet + desktop split-pane) with `RouteCanvas`, Demo Mode embedded MetroRide server, Driver Simulator bar, and Live Server Mode wired to `@maetek/kinetik-react` & `@maetek/kinetik-ui` (2/2 tests passing).

### [x] Client Milestone 3: Tauri v2 Operator App (`apps/operator-app`) & Offline Queue
- [x] Scaffold `crates/tauri-plugin-kinetik` (atomic JSON-persisted FIFO Rust command queue for idempotent offline transitions & telemetry replay; `cargo test` passing).
- [x] Scaffold `apps/operator-app` (React 19 + Vite 6 + Tauri v2 shell linked to `tauri-plugin-kinetik`; `cargo check` passing cleanly) with watch geolocation, dispatch offer alerts, tunnel offline simulation, and auto-flush reconciliation (2/2 tests passing).

### [x] Client Milestone 4: Kinetik Studio Desktop App (`apps/studio-app`)
- [x] Build Tauri v2 desktop & web studio (`build.kinetik.studio`, `cargo check` passing cleanly) allowing tenants to visually author `ProductDefinition`, `CommerceRule`, and `CheckoutWorkflow` JSON configs.
- [x] Integrate real-time local quote sandbox powered by `@maetek/kinetik-core`, live SVG workflow graph validator (`validateWorkflowGraph`), embedded `<CheckoutOrchestrator />` mobile simulator, JSON export, and server publish (`localhost:4000` & `https://api.kinetik.build`) (4/4 tests passing).

---

## Launch, Web Presence & Distribution Track (`kinetik.build`)

### [x] Phase 5: `@maetek/kinetik-*` Release, Enhancements & `kinetik.build` Distribution
- [x] **CI/CD & Packaging Metadata** — Added `.github/workflows/ci.yml` (JS + Rust checks), `.github/workflows/release.yml` (Changesets npm publish), `examples/rideshare-reference/Dockerfile` for `api.kinetik.build`, and standardized `homepage`/`repository`/`bugs` (`https://kinetik.build`) across all 8 `@maetek/kinetik-*` packages.
- [x] **Namespace Migration (`@maetek/kinetik-*`)** — Renamed all 8 publishable packages and 5 workspace apps/examples under the `@maetek` npm scope and verified `0.1.0` release packaging.
- [x] **Tauri v2 Bundle Identifiers** — Aligned all three Tauri apps under reverse-domain `build.kinetik.*` (`build.kinetik.customer`, `build.kinetik.operator`, `build.kinetik.studio`).
- [x] **`apps/web` (`kinetik.build` Landing, Live Playground & Docs Portal)** — Built React 19 + Vite 6 static site with `public/CNAME`, copyable install bar, browser-side `@maetek/kinetik-core` pricing playground, and searchable documentation (2/2 tests passing).
- [x] **First Public npm Release (`0.1.0`) — Priority 1** — Merged PR #1 + 4 payment audit fixes, pushed to `main`, and published all 8 `@maetek/kinetik-*@0.1.0` packages via [Release Run #51233755464](https://github.com/Maetek-Technologies/kinetik/actions/runs/51233755464) (with git tags).
- [x] **Post-Release Engineering Enhancements (Item 3) — Priority 2** — Added `@maetek/kinetik-eventbus-redis` (distributed multi-instance SSE fan-out for `ioredis` & `node-redis`) and `.github/workflows/tauri-release.yml` (tag-triggered cross-platform Tauri v2 desktop builds).
- [x] **Live DNS & Hosting Deployment (`kinetik.build`)** — Deployed `kinetik.build` (`www`, `docs`), `studio.kinetik.build`, and locked-down PostgreSQL-backed `api.kinetik.build` on `maetek-vps-1` via Traefik 2.11 + Cloudflare DNS/SSL (`Full strict`), GHCR images, and `.github/workflows/deploy.yml` auto-deploy.

---

## Agent-First Platform Evolution Track

### [x] Phase 6: Agent-First Architecture ([Blueprint](./AGENT_FIRST_ARCHITECTURE.md))
- [x] **6A — `@maetek/kinetik-tokens`** — Canonical brand marks (connector-node master mark + Web `#00C6FF`, Desktop `#0052FF`, Mobile `#FF5500`, Agent `#7B2CBF` sub-marks), W3C JSON/TS semantic tokens (`color.*`, `spacing.*`, `typography.*`, `density.*`, `touch.minTarget`), CSS/TS/ANSI/SVG emitters, and SwiftUI/Compose outputs.
- [x] **6B — `@maetek/kinetik-ui` v0.2 Adaptive Primitives & Layout Archetypes** — `<KinetikTargetProvider target="web" | "desktop" | "mobile">`, runtime-adaptive primitives (`Kinetik.Page`, `Kinetik.DataGrid`, `Kinetik.Action`, `Kinetik.Sheet`, `Kinetik.StatusBanner`), and Zod layout archetype contracts (`@maetek/kinetik-ui/archetypes`, zero React) mapped to `studio-app` (Desktop), `customer-app`/`operator-app` (Mobile), and `web` (Web).
- [x] **6C — `@maetek/kinetik-cli` & `kinetik mcp`** — `kinetik.config.json` schema, scaffolding CLI (`kinetik init`, `kinetik generate screen <name> --targets web,desktop,mobile`), machine-readable `--json` commands (`validate --json`, `simulate --json`, `tokens build`), built-in stdio `kinetik mcp` server (7 tools, 3 resources), and bundled Agent Skill (`skill/SKILL.md`).

---

## Post-Launch Evolution Track

### [-] Phase 7: Post-Launch Polish, Desktop Releases & Ecosystem Expansion
- [x] **7.1 — Refresh `kinetik.build` & Adopt Phase 6 Tokens/Adaptive Primitives Across Reference Apps** — Showcase all 11 `@maetek/kinetik-*` packages, brand sub-marks, interactive `web`/`desktop`/`mobile` `Kinetik.*` preview, and `kinetik mcp` quickstart on `apps/web`, and wire `@maetek/kinetik-tokens/tokens.css` + `<KinetikTargetProvider>` into `apps/web`, `apps/studio-app`, `apps/customer-app`, and `apps/operator-app`.
- [x] **7.2A — Core Session Listing, Cancellation Policy & Optional Stripe Mode** — Add tenant- and actor-scoped `listSessions` across `core`, `adapter-memory`, `adapter-postgres`, `server`, `client`, and `react` (`useCheckoutSessions`), enforce MetroRide's 120s free-window / `$5.00` cancellation fee policy, and support optional Stripe test mode in `examples/rideshare-reference/src/server.ts`.
- [x] **7.2B — Two-Sided Live Rideshare Apps** — Wire Live Server Mode + Dispatch Queue into `apps/operator-app`, and add interactive map pin selection + Trip History / receipt deltas into `apps/customer-app` so two clients run a live ride against `https://api.kinetik.build`.
- [x] **7.2C — Customer Profiles, Saved Addresses & Multi-IdP Identity Linking** — Add IdP-agnostic `Customer` & `CustomerIdentity` schemas, `kinetik_customers` / `kinetik_customer_identities` tables, Web Crypto `createOidcJwksVerifier` + `createMultiIdpAuth` (JIT provisioning, automatic pricing hydration, `paymentCustomerId` forwarding), `/v1/customers/me` & `/v1/admin/customers` APIs, `client.getMe()`/`updateMe()`, `useCustomer()`, and demo customer saved places in `apps/customer-app`.
- [x] **7.3 — Production Ops Polish on `maetek-vps-1`** — Register `kinetik.build`, `studio.kinetik.build`, and `api.kinetik.build/v1/health` in Uptime Kuma; add `www.kinetik.build → kinetik.build` permanent 301 redirect middleware in Traefik + smoke check in `deploy.yml`.
- [x] **7.3B — MetroRide Test-1 Remediation (PR #7, 48/48 Findings)** — Six-sub-plan hardening release (`@maetek/kinetik-core@0.5.0`, `adapter-memory@0.5.0`, `adapter-postgres@0.5.0`, `payment-stripe@0.4.0`, `eventbus-redis@0.2.0`, `server@0.5.0`, `client@0.5.0`, `react@0.4.0`, `tokens@0.2.0`, `ui@0.4.0`, `cli@0.3.0`): security upgrades (`drizzle-orm`/`zod`), `ASSIGN_OPERATOR` & default `assigned_only` operator isolation, `valueFromFact`, strict payload filtering, sanitized 500s, OIDC `exp` enforcement, anonymous `POST /v1/quotes/estimate`, `COLLECT_PAYMENT_SHORTFALL` & multi-intent ledger, safe Stripe/Memory defaults (`502 PAYMENT_CONFIGURATION_ERROR`), `ensureCustomer`, post-commit events, declarative timeouts & `sweepTenant()`/`startSweeper()`, `subscribeTenant` & SSE keep-alive/watchdog, `latestTelemetry` & `GET /v1/quotes/:quoteId`, optimistic concurrency (`If-Match`/`ETag`) & version history, portable cursor pagination & customer search, Tauri v2 `build.rs`/permissions/`record_command_attempt`, reusable offline sync in `@maetek/kinetik-client`, React reconnect sync, WCAG AA contrast + dark CSS vars + `styles.css` + mobile/desktop sheet & DataGrid fixes, CLI `--strict`/`requiredCustomEffects`, 13-tool MCP server (4 read-only live tools), and `docs-snippets.test.ts` CI typecheck gate.
- [x] **7.3C — MetroRide Test-2 Remediation (PR #10, published as `0.6.0` / `0.5.0` / `0.4.1` / `0.4.0` / `0.3.0` / `0.2.1`)** — Added built-in `UNASSIGN_OPERATOR` and `APPLY_CANCELLATION_POLICY` (`noShowFeeMinor`/`noShowWaitSeconds`, `cancellationFeeMinor`), back-office reassignment, atomic `maxActiveSessionsPerOperator` enforcement (Postgres `pg_advisory_xact_lock` + partial indexes, `409 OPERATOR_AT_CAPACITY`), 3DS shortfall checkpoint mirroring & 900s default CAS-leased timeout, `GET /v1/operator/events/stream` with redacted `session.unavailable`, `Last-Event-ID` replay (`MemoryEventBusAdapter` + optional Redis Streams `xadd`/`xrange`) with compact `tenant.snapshot`, read-only `'auditor'` role & `GET /v1/admin/reports/sessions`, `clientTimestamp` preservation, server-authored version metadata (`createdAt`/`createdBy`, `updatedAt`/`updatedBy`), `kinetik_sessions.created_at` & reporting filters/`summarizeSessions`/`quoteSummary`/`useCheckoutSessions` paging, sanitized non-card Stripe errors with non-enumerable `cause`, transient proxy-error offline classification & telemetry-only drops, `tauri-plugin-kinetik` corrupt-queue recovery/`get_queue_status` + `createTauriOfflineQueueBridge`/`isTauriRuntime`, `:not([data-kinetik-component])` token scoping, `KinetikTargetProvider` `brand` prop & native `<dialog>` `Kinetik.Sheet`, `DynamicProductConfigurator` batching, simulator `ASSIGN_OPERATOR`/`UNASSIGN_OPERATOR` & `OnDemandServiceSchema` cross-validation, compact `kinetik_live_list_sessions`, `GET /v1/admin/reconciliation` preview, `MCP_LIVE_API_UNREACHABLE` redacted diagnostics, exhaustive `KINETIK_UI_TAXONOMY`, Studio multi-product workspaces / `expectedVersion` publish / admin actor / timeouts / stubbed custom effects, and CI-gated `.github/workflows/release.yml`.
- [x] **7.3D — MetroRide Test-3 Remediation (23/23 Findings `#83`–`#105`, changeset pending release)** — Fixed ungrouped Postgres `summarizeSessions` (`#90`), removed `CheckoutOrchestrator` `'pm_default_card'` fallback (`#97`), fixed mobile `Kinetik.Sheet` `dialog:modal` `top`/`maxWidth`/`maxHeight` (`#99`), added `operatorCapacityExcludeStates`/`operatorCapacityIncludeStates` (`#85`), added live session SSE re-authorization/revocation, replacement/unassignment `session.unavailable`, `authorizeSession` pre-transition check, and non-retryable Kinetik `403`/`404` SSE close (`#91`, `#92`, `#93`), isolated monotonic session telemetry via `saveSessionTelemetry?` + `kinetik_session_telemetry` + shared `mergeLatestTelemetry` (`#104`), added `quoteSummary.metrics` & stream snapshot hydration (`#98`), added strict built-in effect `params` & `referenceState` validation (`#84`), added pure elapsed-time guard facts & `onEarlyNoShow?: 'release' | 'reject'` (`422 NO_SHOW_WAIT_NOT_ELAPSED`) (`#86`), added `maxClientTimestampFutureSkewSeconds`/`clientTimestampFuturePolicy` (`#94`), added `tipMinor` & `GET /v1/operator/reports/sessions` / `client.getOperatorSessionReport()` (`#95`), added back-office-writable `session.metadata`, `metadata.<k>`/`excludeMetadata.<k>` filters & `status`/`state`/`day` `groupBy` (`#101`), returned `flushedCommands` from `flushOfflineQueue` & documented `getQueueStatus()` startup check (`#105`, `#100`), gated workflow simulation on `quote.eligible` & omitted `quote.trace` on workflow failures (`#87`, `#88`), added `useOperatorEvents`/`useTenantEvents`, wired `operator-app` live SSE, added `OPERATOR_UNASSIGNED` & default `maxActiveSessionsPerOperator: 1` to `rideshare-reference` (`#96`), added Studio pre-flight version checks & non-destructive conflict diff/Rebase UI (`#103`), aligned `RedisPublisherLike.xrange` with `ioredis@5.11.1` & upgraded `@hono/node-server@2.2.0` + `vitest@4.1.12` (`#89`, `#83`), and documented rolling upgrades & rollback order (`#102`).
- [x] **7.3E — MetroRide Test-4 Remediation (`#106`–`#126`, changeset ready)** — Added `clearSessionTelemetry`, `requireAssignedOperator`/`allowUnassignedOperator` telemetry guards, Postgres `FOR SHARE` row locking, and stale operator SSE suppression (`#113`); added `REFUND_PAYLOAD_AMOUNT_KEY` graph validation & `422 INVALID_TRANSITION_PAYLOAD` runtime guard for ambiguous refund payload amount keys without `refundAmountMinor` (`#121`); added `waitTimeSource?: 'server' | 'client_bounded'` / `maxClockDriftSeconds` on `APPLY_CANCELLATION_POLICY` and non-cascading `422 NO_SHOW_WAIT_NOT_ELAPSED` retry/drop in `flushOfflineQueue` (`#114`); added `PATCH /v1/admin/sessions/:sessionId/metadata`, `client.admin.updateSessionMetadata`, and `resolveSessionMetadata` (`#117`); added IANA `?timeZone=` support on session reports rejecting numeric offsets with `400 INVALID_QUERY` (`#118`); added `StorageAdapter.checkHealth?()`, `server.checkHealth()`, and `GET /v1/health` `503 STORAGE_UNHEALTHY` (`details.missingTables`) checking all 14 Postgres tables (`#124`); added `POST /v1/admin/definitions/publish` (`publishDefinitions`) with sequential `404` fallback in Studio (`#126`) and 3-way rebase tracking `baseWorkspace` in `STUDIO_STORAGE_KEY` (`#125`); forwarded canonicalized `metadata`/`excludeMetadata` in `useCheckoutSessions` and added `reconnect()` + post-`refetch()` stream reopening in `useCheckoutSession` (`#120`, `#123`); updated `CheckoutOrchestrator` to show `"Total"` (`totalPrefix`) until capture and styled `Kinetik.Page`/`Kinetik.DataGrid` buttons & headers (`#119`, `#122`); and updated CLI/MCP (`init` namespace inference, `generate screen` `domain.screensDir`, Zod v4 `superRefine` error code preservation, early no-show simulation checks, chaos multi-intent ledgers, and compact passing `kinetik_check_rule_invariants` with `lineItemCount`/`includeLineItems`) (`#106`–`#111`).
- [x] **7.3F — MetroRide Test-5 Remediation (`#127`–`#153`, rest of `#103`/`#121`/`#122`/`#124`, changesets ready)** — Inverted the refund guard to refuse any numeric payload without `refundAmountMinor` (`#135`) and split workflow validation into structural and publish-time rules so stored versions keep working (`validateStoredWorkflow`, `auditWorkflowPublishRules`, `server.auditStoredDefinitions`) (`#138`); `flushOfflineQueue` drops and reports a refused no-show without retrying or holding back telemetry (`#137`, `#142`); `cancellationFeeBasis` marks fees resting on phone time (`#136`); `operatorMetricsApplied` + `OPERATOR_METRICS_PAYLOAD_KEYS` validate warning (`#127`); metadata `PATCH` answers `409 SESSION_TRANSITION_IN_PROGRESS`, bounded claim re-try, and `session.metadata_updated` (`#139`, `#141`); SSE streams close with `stream.auth_expired` (`expiresAt`, `revalidateStreamAuth`) (`#153`); shared per-ride subscription with one session read per event (`#140`); `authorizeSession` receives `event`/`payload` (`#143`); `healthCheckTimeoutMs`, `GET /v1/health/live`, and `details.missingColumns` (`#149`, `#124`); opt-in `publicCatalog` (`#145`); `useCheckoutSessions` refresh keeps loaded pages (`#147`); Studio rule-level RuleSet merge (`#148`); `hideSubmit`/`formId`, `selectedRowKey`, styled `StatusBanner` action (`#144`, `#146`, `#122`); CLI/MCP chaos timestamps and input errors, `init` folders and `notes`, `UNKNOWN_COMPONENT`, `INVALID_SCENARIO`, allowed effect params in errors (`#128`, `#129`, `#133`, `#134`, `#151`, `#152`); reference server local CORS default (`#150`); guide corrections (`#130`–`#132`). Not done: a durable record of tag changes (`#141`) and refusing steps after a state timeout (`#132`, documented instead).
- [ ] **7.4 — Ship First Desktop Installers (`desktop-v0.1.0`)** — Trigger `.github/workflows/tauri-release.yml` for macOS, Windows, and Linux bundles (`studio-app`, `customer-app`, `operator-app`) and link GitHub Release downloads on `kinetik.build`.
- [ ] **7.5 — Second Domain Vertical Reference App** — Dogfood `kinetik generate screen`, `validate --json`, and `simulate --json` to build a second vertical (Time-Slot Booking or Physical Retail with Inventory Holds & 3-D Secure).

---

## Verification Gates

| Milestone | Build | Typecheck | Lint | Tests | Pack Dry-Run |
| --- | --- | --- | --- | --- | --- |
| Milestone 1 (`@maetek/kinetik-core`) | Pass | Pass | Pass | 28/28 | Pass |
| Milestone 2 (`@maetek/kinetik-core`, `@maetek/kinetik-adapter-memory`, `@maetek/kinetik-server`) | Pass | Pass | Pass | 36/36 | Pass (3/3) |
| Milestone 3 (`@maetek/kinetik-client`, `examples/rideshare-reference`) | Pass (5/5) | Pass (5/5) | Pass | 41/41 | Pass (4/4) |
| Milestone 4 (`@maetek/kinetik-adapter-postgres`, `@maetek/kinetik-payment-stripe`) | Pass (7/7) | Pass (7/7) | Pass | 48/48 | Pass (6/6) |
| Client Milestone 1 (`@maetek/kinetik-react`, `@maetek/kinetik-ui`) | Pass (9/9) | Pass (9/9) | Pass | 55/55 | Pass (8/8) |
| Client Milestone 2 (`apps/customer-app` + Tauri v2 Rust) | Pass (10/10 + `cargo check`) | Pass (10/10) | Pass | 57/57 | N/A (app) |
| Client Milestone 3 (`crates/tauri-plugin-kinetik`, `apps/operator-app`) | Pass (11/11 + `cargo check`) | Pass (11/11) | Pass | 59/59 + Rust tests | N/A (app/crate) |
| Client Milestone 4 (`apps/studio-app` + Tauri v2 Rust) | Pass (12/12 + `cargo check`) | Pass (12/12) | Pass | 63/63 + Rust tests | N/A (app) |
| Phase 5 Prep (`apps/web`, CI/CD, Dockerfile, `build.kinetik.*`) | Pass (13/13 + `cargo check`) | Pass (13/13) | Pass | 65/65 + Rust tests | Ready (8/8 metadata complete) |
| Item 3 (`@maetek/kinetik-eventbus-redis`, `tauri-release.yml`) | Pass (14/14) | Pass (14/14) | Pass | 103/103 + Rust tests | Pass (`eventbus-redis@0.1.0`) |
| `0.2.1` Release (PR #6 ruleset versioning + Kinetik branding) | Pass (14/14) | Pass (14/14) | Pass | 155/155 + Rust tests | Published (`0.2.1` / `0.1.2`) |
| Phase 6A (`@maetek/kinetik-tokens`) | Pass (15/15) | Pass (15/15) | Pass | 160/160 | Pass (`tokens@0.1.0`, 11 files) |
| Phase 6B (`@maetek/kinetik-ui` adaptive primitives & archetypes) | Pass (15/15) | Pass (15/15) | Pass | 177/177 | Pass (`ui@0.2.1`, 15 files, zero-React `./archetypes`) |
| npm Release (`tokens@0.1.0` + `ui@0.3.0`) | Pass (15/15) | Pass (15/15) | Pass | 177/177 | Published (Release Run `#51386611939`) |
| Phase 6C (`@maetek/kinetik-cli`, `kinetik mcp`) | Pass (16/16) | Pass (16/16) | Pass | 186/186 | Pass (`cli@0.1.0`, 12 files, live smoke test OK) |
| Live Deployment (`kinetik.build`, `studio.kinetik.build`, `api.kinetik.build`) | Pass (16/16) | Pass (16/16) | Pass | 189/189 | Deployed to `maetek-vps-1` via GHCR + Traefik |
| Phase 7.1 (`kinetik.build` refresh & app token adoption) | Pass (16/16) | Pass (16/16) | Pass | 190/190 | Auto-deployed to `kinetik.build` & `studio.kinetik.build` |
| Phase 7.2A (`listSessions`, cancel fee policy, optional Stripe) | Pass (16/16) | Pass (16/16) | Pass | 193/193 | Auto-deployed to `api.kinetik.build` |
| Phase 7.2B (Two-sided live `operator-app` & `customer-app`) | Pass (16/16) | Pass (16/16) | Pass | 196/196 | App-only update (CI verified) |
| Phase 7.2C (Customer profiles & multi-IdP OIDC/JWKS auth) | Pass (16/16) | Pass (16/16) | Pass | 204/204 | Auto-deploys `kinetik.build` & `api.kinetik.build` |
| Phase 7.3 (Ops polish: Uptime Kuma + `www` 301 redirect) | N/A (infra) | N/A (infra) | Pass | N/A (infra) | Live smoke-checked on `maetek-vps-1` |
| Phase 7.3B (PR #7 — 48/48 MetroRide Test-1 remediation) | Pass (16/16 + `cargo check`) | Pass (26/26) | Pass (293 files) | 395+ passed + Rust 3/3 | Published (`0.5.0`/`0.4.0`/`0.3.0`/`0.2.0`, Run `#51729086288`) |
| Phase 7.3C (PR #10 — MetroRide Test-2 remediation) | Pass (16/16) | Pass (26/26) | Pass | Pass | Published (`0.6.0`/`0.5.0`/`0.4.1`/`0.4.0`/`0.3.0`/`0.2.1`, `e34b129`) |
| Phase 7.3D (MetroRide Test-3 remediation, `#83`–`#105`, Vitest 4.1.12) | Pass (16/16) | Pass (26/26) | Pass (303 files, 0 errors) | 574 passed / 2 skipped live Stripe + `docs-snippets` 2/2 + Rust 6/6 | Changeset ready (pending PR/release) |
| Phase 7.3E (MetroRide Test-4 remediation, `#106`–`#126`) | Pass (16/16) | Pass (26/26) | Pass (307 files, 0 errors) | 646 passed / 2 skipped live Stripe + `docs-snippets` 2/2 + PGlite 54/54 + Rust 6/6 | Changeset ready (`.changeset/rideshare-test-4-remediation.md`) |
| Phase 7.3F (MetroRide Test-5 remediation, `#127`–`#153`) | Pass (16/16) | Pass (26/26) | Pass (0 errors) | 722 passed / 2 skipped live Stripe + `docs-snippets` 2/2 + PGlite 56/56 (Rust not re-run, no Rust changes) | Changesets ready (`.changeset/rideshare-test-5-*.md`) |
