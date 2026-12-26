# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Kinetik is a schema-driven commerce and fulfillment framework (ride-share, bookings, delivery, retail) published as `@maetek/kinetik-*` npm packages, with Tauri v2 reference apps. It is a pnpm + Turborepo monorepo using Biome, Vitest and Changesets; CI runs Node 22.

## Commands

```bash
pnpm install
pnpm build          # tsup (packages) / vite (apps) through Turborepo
pnpm typecheck      # source and test tsconfigs
pnpm lint           # biome check: lint, formatting and import order
pnpm format         # biome format --write (does not fix lint or import order)
pnpm test

# One package / one file / one test
pnpm --filter @maetek/kinetik-server test
pnpm --filter @maetek/kinetik-server exec vitest run tests/inventory.test.ts -t "name substring"

# Rust
cargo test --manifest-path crates/tauri-plugin-kinetik/Cargo.toml
cargo check --manifest-path apps/<app>/src-tauri/Cargo.toml   # not covered by ci.yml

# Run things
pnpm --filter @maetek/kinetik-example-rideshare demo    # in-process two-sided walkthrough
pnpm --filter @maetek/kinetik-example-rideshare start   # API on :4000 (run from dist, build first)
pnpm --filter @maetek/kinetik-<customer-app|operator-app|studio-app|web> dev   # :1420-:1423
pnpm --filter @maetek/kinetik-<customer-app|operator-app|studio-app> tauri dev
```

**Vitest resolves workspace `@maetek/kinetik-*` packages directly from `src/` via `vitest.aliases.ts`,** so single-package `pnpm --filter <pkg> test` never executes stale `dist/` artifacts. `typecheck`, `build`, `start`, and `demo` still use built `dist/` outputs; run `pnpm --filter <pkg>... build` after editing a dependency before running `typecheck`, `start`, or `demo` directly. Root `pnpm test` and `pnpm typecheck` build upstream packages first.

Tests need no external services: Postgres tests run on in-process PGlite, and server tests use the memory adapters (`packages/server/tests/harness.ts`).

## Architecture

Dependencies flow in one direction:

- `core`: zero-IO domain engine (Zod schemas, pricing, workflow state machine) and the `StorageAdapter`, `PaymentAdapter` and `EventBusAdapter` contracts in `src/adapters/contracts.ts`.
- `adapter-memory`, `adapter-postgres`, `payment-stripe`, `eventbus-redis`: implementations of those contracts.
- `server`: Hono app over Web-standard Request/Response. All routes are in `src/kinetik.ts`; adapters and auth are injected through `createKinetikServer(config)`.
- `client` (fetch + SSE, plus `createTauriOfflineQueueBridge` and `isTauriRuntime` for `tauri-plugin-kinetik` with corrupt-file recovery and `get_queue_status`) → `react` (headless hooks) → `ui` (commerce components and `Kinetik.*` primitives that adapt to web, desktop or mobile, styled by `tokens`).
- `cli`: validation, simulation, scaffolding and the `kinetik mcp` server. It imports `@maetek/kinetik-ui/archetypes`, which must stay free of React.
- `examples/rideshare-reference` (MetroRide): both the production API deployed at `api.kinetik.build` and the in-process backend for the apps' Demo Mode. Changing it affects both.

Library packages do not read `process.env`; configuration is passed in. Only the example server reads environment variables.

### Core is pure

Timestamps and IDs are passed in as arguments. The workflow engine does not perform side effects: `transitionSession` returns the next session plus `effectsToExecute`, ordered as exit effects, transition effects, enter effects. The server runs them.

Pricing runs in fixed phases: `eligibility` → `base_rate` → `modifiers` → `fees_and_taxes`. Money is always integer minor units (`amountMinor`), and line items must sum exactly to `totalMinor`.

### Transitions and payment safety

`packages/server/src/services/transition-runner.ts` is what prevents double charges. Read it before changing sessions, effects or payments:

1. Claim the session with `compareAndSaveSession` (a compare-and-swap on `revision`), journaling the work as `pendingTransition`.
2. Run effects through `effect-executor.ts`, with idempotency keys derived from the journal.
3. Commit with another compare-and-swap.

Consequences:

- Error types carry meaning. A `KinetikError` means the effect definitely did not happen. `PAYMENT_INDETERMINATE`, or any error that is not a `KinetikError`, means the outcome is unknown, and the transition stays pending until the same event is retried.
- `PATCH /v1/admin/sessions/:sessionId/metadata` answers `409 SESSION_TRANSITION_IN_PROGRESS` (`details.event`) while a transition is unfinished (a tag bumps `revision` and would make the commit lose after its effects ran). A transition whose claim loses the CAS only to a tag or telemetry write (`transitionRelevantFingerprint` equal, no `pendingTransition`) is re-evaluated and re-claimed up to twice (`isClaimTimeSessionConflict`, `MAX_CLAIM_RETRIES`) before any effect runs; other conflicts stay `409 SESSION_CONFLICT`. The tag publishes `session.metadata_updated` (`{ metadata, changedKeys, mode, actorId, actorRole }`; event bus only, not in session history or the audit record).
- Interrupted transitions resume via a client retry, a payment webhook, `kinetik.sweep()` / `POST /v1/admin/sweep`, or the opt-in `startSweeper()` timer (no background timer runs unless explicitly configured and started).
- An effect type that cannot be undone must be listed in `EXTERNAL_EFFECTS`. `APPLY_CANCELLATION_POLICY` is in `EXTERNAL_EFFECTS` (writes `cancellationFeeMinor`, supports `onEarlyNoShow?: 'release' | 'reject'` throwing `422 NO_SHOW_WAIT_NOT_ELAPSED` before releasing the hold, plus opt-in `waitTimeSource?: 'server' | 'client_bounded'` and `maxClockDriftSeconds?: number` defaulting to `'server'` / `60`); `UNASSIGN_OPERATOR` is not (it clears `session.operatorId`, `session.context.operatorId`, and isolated telemetry via `clearSessionTelemetry` and nullable `pendingTransition.outcome.operatorId`). `flushOfflineQueue` never retries a transition refused with `422 NO_SHOW_WAIT_NOT_ELAPSED`: it always drops that one step, reports it in `dropped`, and neither cascade-drops later queued transitions nor defers telemetry for the session (the app re-queues only on a new operator tap).
- `validateWorkflowGraph(workflow, { rules?: 'publish' | 'structural' })` enforces 10 structural rules plus 1 publish-time rule (`REFUND_PAYLOAD_AMOUNT_KEY`; default `'publish'`, used on publish and in the CLI), while stored workflow versions are re-checked structurally only via `validateStoredWorkflow` / `StoredCheckoutWorkflowSchema` (`createCheckoutSession`) so a later rule never stops sessions on an already-published version (`auditWorkflowPublishRules` lists what a stored version would fail today). It validates strict per-effect `params` schemas for the 12 closed built-in effects (leaving `EMIT_DISPATCH_EVENT`, `SEND_NOTIFICATION`, and `CUSTOM` open), checking `APPLY_CANCELLATION_POLICY.params.referenceState` exists in `workflow.states`, and rejecting `REFUND_PAYMENT` transitions whose `payloadSchema` declares any `number`/`integer` property (or a legacy `AMBIGUOUS_REFUND_PAYLOAD_KEYS` name) without `refundAmountMinor` (`REFUND_PAYLOAD_AMOUNT_KEY`, preserved through Zod v4 `superRefine`; at runtime a back-office payload with any numeric value and no `refundAmountMinor` is rejected with `422 INVALID_TRANSITION_PAYLOAD`, and refund transitions always accept `refundAmountMinor` even when the pinned `payloadSchema` omits it). Workflow guards receive pure elapsed-time facts (`session.elapsedInStateSeconds`, `session.elapsedSinceCreatedSeconds`, `timing`) when callers pass `timestamp`.
- During `EXTERNAL_EFFECTS`, payment ledger checkpoints are mirrored onto `session.context` before each subsequent step. `COLLECT_PAYMENT_SHORTFALL` supports `onRequiresAction: 'wait' | 'record_shortfall'` and `requiresActionTimeoutSeconds` (default `900` s when `onFailure: 'record_shortfall'`), cancelling timed-out actions under a CAS lease before verifying provider status.
- `compareAndSaveSession`, `claimIdempotencyRecord` and `applyReservation` must be atomic across processes in every storage adapter. When `maxActiveSessionsPerOperator` is configured, `ASSIGN_OPERATOR` transitions journal `claimingOperatorId` and enforce the cap atomically via `operatorClaim` (Postgres uses `pg_advisory_xact_lock` + partial indexes), rejecting overflow with `409 OPERATOR_AT_CAPACITY`. Optional mutually exclusive `operatorCapacityExcludeStates` / `operatorCapacityIncludeStates` filter counted states (evaluating committed `operatorId` against `currentState` and pending `claimingOperatorId` against `pendingTransition.outcome.currentState ?? currentState`).
- Offline commands preserve optional `clientTimestamp` alongside the authoritative server receipt `timestamp` on transition history and telemetry entries. Future skew beyond `maxClientTimestampFutureSkewSeconds` (default `300`) follows `clientTimestampFuturePolicy` (`'flag' | 'reject'`, default `'flag'` setting `clientTimestampSkewed: true`).
- Live telemetry writes use optional `StorageAdapter.saveSessionTelemetry?` (backed by `kinetik_session_telemetry` in Postgres with `FOR SHARE` row locking and monotonic `WHERE EXCLUDED.updated_at >= kinetik_session_telemetry.updated_at`, `SaveSessionTelemetryOptions.requireAssignedOperator` defaulting to `true` or `false` in `tenant_wide` mode, `SanitizeSessionTelemetryOptions.allowUnassignedOperator`, `clearSessionTelemetry` on operator change/unassignment, stale operator SSE suppression across operator/rider streams, and shared `mergeLatestTelemetry` in `core`) so GPS pings never bump `session.revision` or cause `409 SESSION_CONFLICT` on concurrent transitions.

### Versioned definitions

Stored workflow and ruleset versions are immutable. Sessions finish on the workflow version they started with, and final quotes use the ruleset version the customer was quoted under. Adapters decide what to store with `planWorkflowVersion` and `planRuleSetVersion`, and optional `StorageAdapter.publishDefinitions?` (`POST /v1/admin/definitions/publish`, `admin` role only) commits products, a ruleset, and a workflow atomically in a single Postgres transaction (or snapshot-restore in Memory). Products carry a `version` integer for optimistic concurrency (`planProductVersion`, `If-Match`/`ETag`, `VERSION_CONFLICT`) without session pinning. Server-authored audit metadata (`createdAt`/`createdBy` on workflows and rulesets, `updatedAt`/`updatedBy` on products) is stripped during `planVersion()` equality checks.

### Trust model

- Everything is tenant-scoped. Customers get a `404` for other customers' sessions and quotes. By default (`operatorSessionAccess: 'assigned_only'`), operators only access sessions assigned to their `userId` (`session.operatorId`) or unassigned claimable sessions offering an `operator`-permitted `ASSIGN_OPERATOR` transition (live telemetry requires assignment; back-office `ASSIGN_OPERATOR` reassigns when `allowReassign !== false`). `GET /v1/operator/events/stream` emits redacted `session.unavailable` frames on claim loss, replacement, or unassignment (when `authorizeSession` is configured, it checks a reconstructed pre-transition view). `GET /v1/checkout/sessions/:sessionId/stream` re-checks access via a serialized FIFO queue when `authorizeSession` or `assigned_only` operator mode applies and closes the stream immediately on revocation without forwarding the revoking transition or rival telemetry. All viewers of one ride on an instance share one bus subscription and one session read per event (`subscribeSessionShared`). Every SSE stream ends at `KinetikAuthContext.expiresAt` (JWKS verifier: `exp` + clock tolerance; multi-IdP passes it through) or when `revalidateStreamAuth` (with `streamAuthRecheckSeconds`; both required) returns `false` or throws, after a final `stream.auth_expired` frame (`reason: 'expired' | 'revoked'`, no SSE `id`, never on the event bus). For `action: 'event'` on `POST /v1/checkout/sessions/:sessionId/events`, `authorizeSession` also receives `event` and the raw, unvalidated `payload` (not on `payment/confirm`); the route parses the body before loading the session.
- `KinetikAuthRole = WorkflowActorRole | 'auditor'` in `@maetek/kinetik-server` adds a read-only `'auditor'` role (`WorkflowActorRoleSchema` in `core` stays `customer | operator | system | admin`). `requireAdminRead` grants `admin` and `auditor` access to admin GET routes (including `GET /v1/admin/reports/sessions` and `GET /v1/admin/reconciliation`); `isAuditReadRole` also includes `system` for `GET /v1/admin/events/stream` and session/quote reads. `requireNotAuditor` blocks mutations and `availableTransitions` returns `[]` for auditors. `GET /v1/operator/reports/sessions` exposes self-scoped totals (`operator` callers are pinned to `auth.userId` and receive `403 FORBIDDEN` on `customerId` or mismatched `operatorId`). Session reports include `tipMinor`, support `groupBy: 'operatorId' | 'productId' | 'status' | 'state' | 'day'` with `?timeZone=` accepting IANA identifiers (leading ASCII letter; numeric offsets rejected with `400 INVALID_QUERY` for Memory/Postgres parity), and filter via `metadata.<k>` / `excludeMetadata.<k>` (max 20 entries; `session.metadata` is back-office-writable via `POST /v1/checkout/sessions`, `PATCH /v1/admin/sessions/:sessionId/metadata` (`admin` only), or the server-side `resolveSessionMetadata` hook, visible on session reads/snapshots, and must not hold secrets or sensitive internal notes).
- `publicCatalog: true | { defaultTenantId }` (default off) lets requests without an `Authorization` header read an allow-listed product (`toPublicProduct`; `workflow` and `inventory` are `null`) from `GET /v1/catalog/products/:slug`; tenant from `X-Kinetik-Tenant`, `?tenantId=`, `publicCatalog.defaultTenantId`, then `publicEstimates.defaultTenantId`, else `400 MISSING_TENANT`. A request with an `Authorization` header is authenticated as usual (`401` on a bad credential). Add new public product fields to the allow-list deliberately.
- Customers cannot supply pricing facts (`metrics`, `environment`, `customer`); those come from `resolvePricingContext` and stored customer attributes. `allowClientPricingContext` is for simulators and tests only.
- `RESERVED_CONTEXT_KEYS` in `core/src/workflow/schema.ts` lists context fields only the server may write (including `cancellationFeeMinor`, `cancellationFeeBasis` and `operatorId`). Add any new server-managed payment or inventory field there.
- A payment `clientSecret` goes only to the customer who owns the session, and is never stored or logged. Non-card Stripe errors are sanitized with raw provider errors attached on a non-enumerable `cause` forwarded to `onError`.

## Changes that span files

- **Storage & event-bus contracts:** update `core/src/adapters/contracts.ts` and both the memory and Postgres adapters (plus `eventbus-redis` for `EventBusAdapter` changes such as `listTenantEventsAfter?` `Last-Event-ID` replay with bounded memory retention and optional Redis Streams `xadd`/`xrange`). Postgres tables are defined in both `schema.ts` (Drizzle) and `migrations.ts` (idempotent bootstrap SQL, with no separate migration tool, including `kinetik_sessions.created_at`, its `(tenant_id, created_at DESC, id DESC)` index, and `kinetik_session_telemetry`); exact 1:1 parity (tables, columns, nullability, primary keys, and indexes) is enforced by `packages/adapter-postgres/tests/postgres-adapter.test.ts`, and `StorageAdapter.checkHealth?()` / `server.checkHealth()` / `GET /v1/health` verify all 14 tables via search_path-aware `to_regclass` and every Drizzle-schema column on existing tables (`503 STORAGE_UNHEALTHY` with `details.missingTables` / `details.missingColumns` as `"table.column"`). `healthCheckTimeoutMs` (default `2000`, `0` disables) turns a hung storage check into `503`; `GET /v1/health/live` (no auth) never touches storage and always answers `200`.
- **API endpoint:** usually touches `server/src/kinetik.ts`, `client`, a `react` hook, and the endpoint table in `docs/DEVELOPERS_GUIDE.md`.
- **Docs:** `docs/DEVELOPERS_GUIDE.md` is the source of truth for the web docs portal; run `pnpm --filter @maetek/kinetik-web generate:docs` (`node apps/web/scripts/generate-docs.mjs`) to regenerate `apps/web/src/data/generated-docs.ts` and `apps/web/public/llms.txt`. `packages/cli/tests/docs-snippets.test.ts` typechecks all fenced `ts`/`tsx` guide blocks against live workspace `src/` entrypoints. `docs/PROJECT_PLAN.md` tracks phase status.
- **Published packages:** add a changeset with `pnpm changeset`.

## Deployment

Pushing to `main` triggers `.github/workflows/deploy.yml` only **after `CI` passes** (`workflow_run`), and only deploys when it touches `packages/**`, `apps/web/**`, `apps/studio-app/**`, `examples/rideshare-reference/**`, `deploy/**`, `.github/workflows/deploy.yml`, or `pnpm-lock.yaml`. Manual runs via `workflow_dispatch` bypass the path filter. npm releases are triggered manually via `.github/workflows/release.yml`, which runs `build`, `typecheck`, `lint`, `test`, and `tauri-plugin-kinetik` `cargo test` before publishing; `desktop-v*` tags build the Tauri installers. Rollback steps are in `deploy/README.md`.

## Further reading

`docs/DEVELOPERS_GUIDE.md` is the detailed reference for the API, trust model, 3-D Secure, inventory and adapters. `docs/AGENT_FIRST_ARCHITECTURE.md` covers tokens, adaptive primitives and layout archetypes.
