<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./images/kinetik-logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./images/kinetik-logo-light.png" />
    <img alt="Kinetik Logo" src="./images/kinetik.jpeg" width="220" />
  </picture>
</p>

# Kinetik

**The order-to-fulfillment framework.** Checkout for when the price isn't final yet.

Kinetik is an open-source TypeScript framework for apps where the sale is only the start, such as rides, deliveries and bookings. It quotes by rules, holds the payment, tracks the work, and charges the final amount.

**Website & Domain:** [`kinetik.build`](https://kinetik.build) · Docs (`docs.kinetik.build`) · Studio (`studio.kinetik.build`) · Demo API (`api.kinetik.build`)  
**Documentation:** Read the **[Developer's Guide](./docs/DEVELOPERS_GUIDE.md)** · Track progress in **[docs/PROJECT_PLAN.md](./docs/PROJECT_PLAN.md)**.

- **Pricing you can explain.** Rules run in a fixed order and produce an itemized quote showing what changed the price.
- **Workflows with clear roles.** Define each step from quote to receipt, and who can trigger it: customer, operator, admin or system — plus a read-only `auditor` role for tenant-wide reporting and audit reads.
- **Payments that recover.** Interrupted steps resume through a retry, a webhook, `kinetik.sweep()`, or an opt-in `startSweeper()` loop. Cases that are unsafe to resume are left for review.
- **Your stack.** It runs in your app, with adapters for PostgreSQL, Stripe and Redis. In-memory adapters let you start without any accounts.

**Not the right fit?** For a standard online store, use Shopify or Medusa. For one fixed price and one charge, Stripe alone is enough.

Kinetik is pre-1.0, so APIs may change between releases.

| Part | What it is |
| --- | --- |
| **Kinetik Framework** | The `@maetek/kinetik-*` npm packages |
| **[Kinetik Studio](https://studio.kinetik.build)** | A visual editor for products, pricing rules and workflows |
| **Kinetik CLI** | Scaffolding, validation, simulation and an MCP server for coding agents |

## Workspace Structure

```text
kinetik/
├── package.json                 # Root workspace config (pnpm + Turborepo + Biome + Changesets)
├── pnpm-workspace.yaml
├── turbo.json
├── tsconfig.base.json
├── biome.json
├── .changeset/                  # Changesets config for public @maetek/kinetik-* npm releases
├── kinetik.config.json          # Declarative workspace manifest for @maetek/kinetik-cli
├── deploy/                      # Dockerfiles, Nginx SPA config, Traefik Compose stack & runbook
├── images/                      # Canonical brand logo & transparent marks (kinetik.jpeg, kinetik-mark.png)
├── docs/                        # Architecture docs & PROJECT_PLAN.md progress tracker
├── packages/
│   ├── core/                    # @maetek/kinetik-core — Zero-IO domain engine & adapter contracts
│   ├── adapter-memory/          # @maetek/kinetik-adapter-memory — In-memory storage, payment & event bus
│   ├── adapter-postgres/        # @maetek/kinetik-adapter-postgres — Drizzle ORM + Postgres/PostGIS adapter
│   ├── payment-stripe/          # @maetek/kinetik-payment-stripe — Stripe PaymentIntents adapter
│   ├── eventbus-redis/          # @maetek/kinetik-eventbus-redis — Redis Pub/Sub SSE event bus
│   ├── server/                  # @maetek/kinetik-server — Web-Standard Hono HTTP & SSE server
│   ├── client/                  # @maetek/kinetik-client — Isomorphic fetch + SSE SDK for Tauri v2 & web
│   ├── react/                   # @maetek/kinetik-react — Headless React provider & hooks
│   ├── ui/                      # @maetek/kinetik-ui — Adaptive Kinetik.* primitives, commerce UI & archetypes
│   ├── tokens/                  # @maetek/kinetik-tokens — W3C design tokens, brand marks & emitters
│   └── cli/                     # @maetek/kinetik-cli — Scaffolding CLI, --json tools & kinetik mcp server
├── crates/
│   └── tauri-plugin-kinetik/    # Shared Tauri v2 Rust plugin (persistent offline command queue)
├── apps/
│   ├── customer-app/            # @maetek/kinetik-customer-app — Tauri v2 Rider app (build.kinetik.customer)
│   ├── operator-app/            # @maetek/kinetik-operator-app — Tauri v2 Driver app (build.kinetik.operator)
│   ├── studio-app/              # @maetek/kinetik-studio-app — Tauri v2 & web Studio (build.kinetik.studio)
│   └── web/                     # @maetek/kinetik-web — kinetik.build landing, playground & docs portal
└── examples/
    └── rideshare-reference/     # Runnable MetroRide two-sided server & demo script
```

### Packages & Examples

| Package | Status | Role |
| --- | --- | --- |
| [`@maetek/kinetik-core`](./packages/core) | **Implemented** | Zero-IO domain schemas (Zod), customer & multi-IdP identity schemas, deterministic pricing & rules engine, checkout state machine engine (strict built-in effect `params` & `referenceState` validation, `REFUND_PAYLOAD_AMOUNT_KEY` graph validation preserved through Zod v4 `superRefine`, pure elapsed-time guard facts, `APPLY_CANCELLATION_POLICY` with `waitTimeSource`/`maxClockDriftSeconds` & `UNASSIGN_OPERATOR`, `clientTimestampSkewed`, `SessionQuoteSummary.metrics`, back-office-writable `session.metadata`), reporting/replay contracts (`tipMinor`, `metadata`/`excludeMetadata`, `status`/`state`/`day` `groupBy`, IANA `timeZone`), and adapter contracts (`saveSessionTelemetry?`, `clearSessionTelemetry?`, `checkHealth?`, `publishDefinitions?`, `mergeLatestTelemetry`, `operatorClaim` state filters). |
| [`@maetek/kinetik-adapter-memory`](./packages/adapter-memory) | **Implemented** | Zero-setup in-memory storage (state-filtered `operatorClaim`, isolated monotonic `saveSessionTelemetry` + `clearSessionTelemetry`, `checkHealth`, atomic snapshot-rollback `publishDefinitions`, `tipMinor`, `metadata`/`excludeMetadata` filters, `status`/`state`/`day` `groupBy` with IANA `timeZone`), simulated payment provider, and per-session/tenant pub/sub event bus with bounded `Last-Event-ID` replay. |
| [`@maetek/kinetik-server`](./packages/server) | **Implemented** | Hono-based Web-Standard HTTP/SSE server orchestrating core engines, `GET /v1/health` (`503 STORAGE_UNHEALTHY` with missing tables/columns and `healthCheckTimeoutMs`) + `GET /v1/health/live`, multi-IdP OIDC/JWKS auth, read-only `auditor` role, customer profiles, atomic `POST /v1/admin/definitions/publish` (`admin` only), `PATCH /v1/admin/sessions/:sessionId/metadata` (`admin` only) + `resolveSessionMetadata`, idempotent transitions, state-filtered atomic operator concurrency caps, `422 INVALID_TRANSITION_PAYLOAD` guard on any numeric refund payload without `refundAmountMinor`, structural-only validation of stored workflow versions (`auditStoredDefinitions`), `409 SESSION_TRANSITION_IN_PROGRESS` on metadata tags during a transition + `session.metadata_updated`, opt-in `publicCatalog`, SSE `stream.auth_expired` on sign-in expiry (`revalidateStreamAuth`), `cancellationFeeBasis`, `waitTimeSource`/`maxClockDriftSeconds` anti-spoof checks, shared per-tenant SSE hub with lazy single-fetch `getSession`, live SSE re-authorization & revocation, operator & admin SSE streams with `Last-Event-ID` replay and redacted `session.unavailable`, admin & operator session reports (`tipMinor`, metadata filters, `status`/`state`/`day` `groupBy`, IANA `?timeZone=`), `onEarlyNoShow`, `clientTimestampFuturePolicy`, isolated telemetry writes with clear on driver change/unassignment & `onError` on persistence failure, `quoteSummary.metrics` snapshot hydration, and pluggable adapters. |
| [`@maetek/kinetik-client`](./packages/client) | **Implemented** | Typed fetch + keep-alive SSE SDK (`estimateQuote`, `getQuote`, `getMe`, `updateMe`, `ensurePaymentCustomer`, `admin.*` including `publishDefinitions` & `updateSessionMetadata`, `getOperatorSessionReport`, IANA `timeZone` on report queries, cursor-paginated `listSessions` with metadata filters, `subscribeOperatorEvents`, `subscribeTenantEvents`, `dispatchEvent`, `createOfflineCommandQueue`/`flushOfflineQueue` returning `flushedCommands` and dropping (never retrying) only the step refused with `422 NO_SHOW_WAIT_NOT_ELAPSED`, `createTauriOfflineQueueBridge`, `isTauriRuntime`) with automatic UUID `Idempotency-Key` headers and non-retryable Kinetik `403`/`404` SSE close for Tauri v2 and web apps. |
| [`examples/rideshare-reference`](./examples/rideshare-reference) | **Implemented** | Runnable MetroRide reference server (PostgreSQL + locked-down prod auth, optional OIDC/JWKS, seeded demo customer, `ASSIGN_OPERATOR` & `OPERATOR_UNASSIGNED` (`UNASSIGN_OPERATOR`), default `maxActiveSessionsPerOperator: 1`, 300s `DISPATCH_TIMEOUT`, `COLLECT_PAYMENT_SHORTFALL`, terminal `REFUND`, 120s/\$5 cancel policy, optional Stripe mode, `@hono/node-server` 2.x & `SWEEPER_INTERVAL_MS`) and two-sided demo script. |
| [`@maetek/kinetik-adapter-postgres`](./packages/adapter-postgres) | **Implemented** | Drizzle ORM + PostgreSQL storage adapter with composite tenant keys, isolated `FOR SHARE` row-locked monotonic `kinetik_session_telemetry` table + `clearSessionTelemetry`, `checkHealth` (verifying all 14 tables), atomic single-transaction `publishDefinitions`, customer & identity tables, keyset cursor pagination (`updatedAt`/`createdAt`), ungrouped & grouped reporting aggregates (`tipMinor`, metadata filters, `status`/`state`/`day` `groupBy` with IANA `timeZone`), state-filtered atomic operator concurrency locks, substring search, version history, idempotent migrations, and PostGIS helpers. |
| [`@maetek/kinetik-payment-stripe`](./packages/payment-stripe) | **Implemented** | Stripe PaymentIntents adapter (manual/auto capture, `ensureCustomer`, `paymentCustomerId` forwarding, opt-in incremental auth & overcapture, shortfall fallback, releases, refunds, sanitized non-card errors, webhooks). |
| [`@maetek/kinetik-eventbus-redis`](./packages/eventbus-redis) | **Implemented** | Redis Pub/Sub `EventBusAdapter` with session & tenant (`subscribeTenant`) channels and optional Redis Streams (`XADD`/`XRANGE`) `Last-Event-ID` replay for horizontally scaled multi-instance SSE fan-out (`ioredis` & `node-redis`). |
| [`@maetek/kinetik-react`](./packages/react) | **Implemented** | Headless React provider and hooks (`useCustomer`, `useProduct`, `useQuote`, `useCheckoutSession` with snapshot `quoteSummary` hydration, `reconnect()`, and auto-reopen after `refetch()`, paginated `useCheckoutSessions` with canonicalized `metadata`/`excludeMetadata` forwarding, `useOperatorEvents`, `useTenantEvents`). |
| [`@maetek/kinetik-ui`](./packages/ui) | **Implemented** | `<KinetikTargetProvider>` (with `brand` override), WCAG-verified adaptive `Kinetik.*` primitives (including mobile `Kinetik.Sheet` `dialog:modal` positioning fix, secondary button token styles, and inherited header fonts on `Kinetik.Page`/`Kinetik.DataGrid`), commerce components (`CheckoutOrchestrator` with no `'pm_default_card'` fallback and `"Total"` / `labels.totalPrefix` before capture), optional `@maetek/kinetik-ui/styles.css`, and zero-React `@maetek/kinetik-ui/archetypes` contracts. |
| [`@maetek/kinetik-tokens`](./packages/tokens) | **Implemented** | Zero-dependency W3C design tokens (`brandForegroundHex`, `computeContrastRatio`), connector-node brand SVG marks, ANSI badges, and CSS/SwiftUI/Compose emitters. |
| [`@maetek/kinetik-cli`](./packages/cli) | **Implemented** | Agent-first scaffolding CLI (`init` with `package.json` `namespace` inference, `tokens build`, `generate screen` with `--screens-dir`/`domain.screensDir` routing, `validate --strict --json`, `simulate --json` with early no-show wait checks & chaos two-part charge ledger invariant, `replay`, `reconcile`), 13-tool stdio `kinetik mcp` server (9 design-time incl. compact passing `kinetik_check_rule_invariants` with `includeLineItems?`/`lineItemCount` + 4 read-only live), and bundled Agent Skill. |
| [`@maetek/kinetik-customer-app`](./apps/customer-app) | **Implemented** | Tauri v2 desktop/mobile Customer & Rider app with Live Server Mode, interactive map pins, Saved Places (`useCustomer`), Trip History, receipt deltas, and Demo Mode. |
| [`@maetek/kinetik-operator-app`](./apps/operator-app) | **Implemented** | Tauri v2 Operator & Driver app with Live Server Mode (`useOperatorEvents` SSE stream + polling fallback), Dispatch Queue (`listSessions`), free cancel, watch GPS, tunnel offline queue (`tauri-plugin-kinetik`), and auto-flush. |
| [`@maetek/kinetik-studio-app`](./apps/studio-app) | **Implemented** | Tauri v2 desktop & web authoring Studio (`studio.kinetik.build`) with multi-product workspaces, atomic `POST /v1/admin/definitions/publish` (with `404` fallback), pre-flight `expectedVersion` conflict diffs & baseline Rebase (`baseWorkspace`) that merges RuleSets by rule and asks only on true conflicts, local Rule Sandbox, Workflow Graph editor (timeouts & stubbed custom effects), and Mobile Simulator (admin actor support). |
| [`@maetek/kinetik-web`](./apps/web) | **Implemented** | Official `kinetik.build` landing page, live `@maetek/kinetik-core` pricing playground, and searchable docs portal. |
| [`tauri-plugin-kinetik`](./crates/tauri-plugin-kinetik) | **Implemented** | Shared Rust Tauri v2 plugin providing an atomic JSON-persisted, idempotent FIFO offline command queue with corrupt-file recovery and `get_queue_status`. |

## Common Commands

```bash
pnpm install       # Install workspace dependencies
pnpm build         # Build all packages via Turborepo (dual ESM + CJS + .d.ts)
pnpm typecheck     # Strict TypeScript type checking across source and tests
pnpm lint          # Lint & format check via Biome
pnpm format        # Format codebase via Biome
pnpm test          # Run Vitest unit & integration test suites across all packages
pnpm --filter @maetek/kinetik-example-rideshare demo   # Run two-sided MetroRide walkthrough
npx @maetek/kinetik-cli validate --json                # Validate config, products, rulesets, workflows & screens
npx @maetek/kinetik-cli mcp                            # Start built-in stdio MCP server for AI agents
```

## Versioning & Publishing

This monorepo uses [`@changesets/cli`](https://github.com/changesets/changesets) configured for public scoped npm releases (`@maetek/kinetik-*`):

```bash
pnpm changeset         # Record a semver bump & changelog entry
pnpm version-packages  # Apply bumps and update CHANGELOG files
pnpm release           # Build all packages and publish to npm
```
