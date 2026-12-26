# @maetek/kinetik-eventbus-redis

## 0.3.3

### Patch Changes

- Updated dependencies [692d28f]
  - @maetek/kinetik-core@0.9.0

## 0.3.2

### Patch Changes

- Updated dependencies [fcd38d5]
  - @maetek/kinetik-core@0.8.0

## 0.3.1

### Patch Changes

- b18297e: Remediate rideshare-test-3 findings across workflow validation, adapters, live SSE authorization, telemetry isolation, reporting, client/React/UI SDKs, and CLI simulation:

  > **Upgrade & Migration Notes**
  >
  > - **Strict built-in effect `params` validation (`#84`):** `validateWorkflow()` and `createCheckoutSession()` now strictly validate built-in workflow effect `params` (rejecting unknown or misspelled keys with `INVALID_EFFECT_PARAMS`) and verify `APPLY_CANCELLATION_POLICY.params.referenceState` exists in `states` (`UNKNOWN_EFFECT_REFERENCE_STATE`). Audit any pre-existing stored workflows for unknown or misspelled effect `params` keys before upgrading.
  > - **`CheckoutOrchestrator` payment method requirement (`#97`):** `CheckoutOrchestrator` no longer falls back to `'pm_default_card'`; payment actions remain disabled until apps supply `defaultPaymentMethodId`, `renderPaymentMethod`, or `showPaymentMethodInput`.
  > - **Rolling upgrade & rollback order (`#102`):** Apply additive database migrations (`bootstrapKinetikSchema`), replace **all** `@maetek/kinetik-server` instances with the new release, and only then publish workflows, rulesets, or products using new effect types or parameters. Before rolling servers back, publish a compatible latest definition version first.
  > - **PostgreSQL schema addition (`#104`):** `bootstrapKinetikSchema(db)` idempotently creates the additive `kinetik_session_telemetry` table so telemetry writes stay isolated from `kinetik_sessions.revision`.

  - **Core (`@maetek/kinetik-core`):** Add strict built-in workflow effect `params` schemas and `APPLY_CANCELLATION_POLICY.params.referenceState` validation; expose pure elapsed-time facts (`session.elapsedInStateSeconds`, `session.elapsedSinceCreatedSeconds`, `timing`) in workflow guards; add `clientTimestampSkewed` on `TransitionHistoryEntry` and `SessionTelemetrySnapshot`; add `SessionQuoteSummary.metrics`; add back-office-writable `SessionMetadata` (`admin`/`system` only; `403 FORBIDDEN` for `customer`/`operator`, visible on session reads/snapshots to authorized viewers; must not store secrets, fraud flags, or sensitive internal notes; `metadata` / `excludeMetadata` filter contracts, max 20 entries) and `status` / `state` / `day` `groupBy` options; add `tipMinor` to `SessionCurrencyTotals`; add `excludeStates` / `includeStates` to `CompareAndSaveSessionOptions.operatorClaim`; and add optional `StorageAdapter.saveSessionTelemetry?`.
  - **Storage & event-bus adapters (`@maetek/kinetik-adapter-memory`, `@maetek/kinetik-adapter-postgres`, `@maetek/kinetik-eventbus-redis`):** Implement isolated `saveSessionTelemetry` (`kinetik_session_telemetry` in Postgres), `operatorClaim` state `includeStates`/`excludeStates` filters, `metadata`/`excludeMetadata` session filtering, `tipMinor` and `status`/`state`/`day` `groupBy` in `summarizeSessions` (omitting constant `GROUP BY` for ungrouped Postgres reports), and align `RedisPublisherLike.xrange` with `ioredis` v5/v6.
  - **Server (`@maetek/kinetik-server`):** Add `operatorCapacityExcludeStates` / `operatorCapacityIncludeStates`, `maxClientTimestampFutureSkewSeconds` (default `300`) and `clientTimestampFuturePolicy` (`'flag' | 'reject'`), `onEarlyNoShow?: 'release' | 'reject'` (`422 NO_SHOW_WAIT_NOT_ELAPSED`) on `APPLY_CANCELLATION_POLICY`, live SSE re-authorization with closed-stream revocation and pre-transition `authorizeSession` checks for `session.unavailable`, isolated `saveSessionTelemetry?` persistence, `quoteSummary.metrics` and stream snapshot hydration, back-office-writable `metadata` on `POST /v1/checkout/sessions` (`admin`/`system` only; `403 FORBIDDEN` for `customer`/`operator`, visible on session reads/snapshots to authorized viewers — do not store secrets, fraud flags, or sensitive internal notes) and `metadata.<k>`/`excludeMetadata.<k>` filters, `GET /v1/operator/reports/sessions`, and `tipMinor` / `status`/`state`/`day` `groupBy` reporting.
  - **Client & React (`@maetek/kinetik-client`, `@maetek/kinetik-react`):** Add `client.getOperatorSessionReport`, `metadata` on `createSession`, `metadata`/`excludeMetadata` filters on `listSessions`/`getSessionReport`, non-retryable `403`/`404` SSE termination, and `flushedCommands` on `FlushResult`; add `useOperatorEvents` and `useTenantEvents` hooks and hydrate `quoteSummary` (including `metrics`) from `session.snapshot` in `useCheckoutSession`.
  - **UI (`@maetek/kinetik-ui`):** Remove `'pm_default_card'` fallback in `CheckoutOrchestrator` (adding `labels.missingPaymentMethod`) and override browser `dialog:modal` `top` and `maxWidth` styles on mobile `Kinetik.Sheet`.
  - **CLI (`@maetek/kinetik-cli`):** Block `simulate` workflow execution on ineligible quotes and omit pricing traces on workflow simulation failures.

- Updated dependencies [b18297e]
  - @maetek/kinetik-core@0.7.0

## 0.3.0

### Minor Changes

- 4ac99ac: Remediate rideshare-test-2 findings across domain schemas, storage and event-bus adapters, server APIs, client/React/UI SDKs, design tokens, and CLI/MCP:

  - **Core (`@maetek/kinetik-core`):** Add `UNASSIGN_OPERATOR` and `APPLY_CANCELLATION_POLICY` effect types, `noShowFeeMinor`/`noShowWaitSeconds` on `CancellationPolicySchema`, `cancellationFeeMinor` in `RESERVED_CONTEXT_KEYS`, `ClientTimestampSchema` on history/telemetry entries, server-authored audit fields (`createdAt`/`createdBy` on workflows/rulesets and `updatedAt`/`updatedBy` on products, ignored during version equality checks), `SessionQuoteSummary`, expanded `ListSessionsOptions` (with `sortBy`, `states`, `productId`, and date bounds), `summarizeSessions` reporting contracts, `CompareAndSaveSessionOptions.operatorClaim`, `EventBusAdapter.listTenantEventsAfter?`, and `OnDemandServiceSchema` input cross-validation.
  - **Storage & event-bus adapters (`@maetek/kinetik-adapter-memory`, `@maetek/kinetik-adapter-postgres`, `@maetek/kinetik-eventbus-redis`):** Implement bounded per-tenant event retention and `Last-Event-ID` replay (`MemoryEventBusAdapter` and optional Redis Streams `xadd`/`xrange` in `RedisEventBusAdapter`), atomic `operatorClaim` enforcement (with PostgreSQL partial indexes and two-argument `pg_advisory_xact_lock(hashtext(tenantId), hashtext(operatorId))`), `kinetik_sessions.created_at` backfill and keyset index, `sortBy: 'createdAt'`, `summarizeSessions`, batch `getQuotesByIds`, and `captured` idempotency / `requires_action` cleanup in `MemoryPaymentAdapter.releaseHold`.
  - **Stripe (`@maetek/kinetik-payment-stripe`):** Sanitize non-card Stripe errors and `verifyWebhookEvent` (`WEBHOOK_SIGNATURE_INVALID`) while preserving raw provider errors on a non-enumerable `cause`.
  - **Server (`@maetek/kinetik-server`):** Add read-only `'auditor'` role (`KinetikAuthRole`, `isAuditReadRole`, excluded from `createMultiIdpAuth` customer provisioning), `maxActiveSessionsPerOperator` (validated positive integer; `INVALID_CONFIG` otherwise), `UNASSIGN_OPERATOR`, `APPLY_CANCELLATION_POLICY`, `GET /v1/operator/events/stream`, `Last-Event-ID` replay with compact `tenant.snapshot` fallback, `GET /v1/admin/reports/sessions`, `clientTimestamp` preservation, server-authored version metadata, `quoteSummary` hydration, 3-D Secure shortfall ledger mirroring and 900s default fallback timeout under CAS lease, and `onError` forwarding for operational payment failures and `WEBHOOK_SIGNATURE_INVALID` with `cause`.
  - **Client & React (`@maetek/kinetik-client`, `@maetek/kinetik-react`):** Export `createTauriOfflineQueueBridge`, `isTauriRuntime`, `QueueStatus`, and `QueueRecoveryNotice`; add `subscribeOperatorEvents` and `admin.getSessionReport`; forward `clientTimestamp` in `flushOfflineQueue`; treat non-Kinetik proxy errors as transient and scope permanent session drops to `transition` commands; expand `useCheckoutSessions` with filters, `sortBy`, cursor pagination, and `loadMore`; clear stale quotes synchronously in `useQuote`.
  - **Tokens & UI (`@maetek/kinetik-tokens`, `@maetek/kinetik-ui`):** Scope target CSS presets with `:not([data-kinetik-component])` for brand inheritance; add `KinetikTargetProvider` `brand` prop, `Kinetik.Page` sidebar labels/CSS var, controlled `DynamicProductConfigurator` `values` with synchronous batching, subtotal-before-fees ordering in `QuoteReceiptCard`, native `<dialog>` modal handling and `closeLabel` in `Kinetik.Sheet`, `queuedLabel`/nowrap badge in `Kinetik.StatusBanner`, and customer-ready defaults in `CheckoutOrchestrator`.
  - **CLI & MCP (`@maetek/kinetik-cli`):** Support `ASSIGN_OPERATOR`/`UNASSIGN_OPERATOR` and `serviceTiers` input validation in `simulate`, switch `kinetik_live_reconcile_preview` to `GET /v1/admin/reconciliation`, return compact summaries by default in `kinetik_live_list_sessions`, add `MCP_LIVE_API_UNREACHABLE` diagnostics with redacted URLs, and tighten `KINETIK_UI_TAXONOMY` exhaustiveness.

### Patch Changes

- Updated dependencies [4ac99ac]
  - @maetek/kinetik-core@0.6.0

## 0.2.0

### Minor Changes

- 531761d: Harden trust boundaries, payment holds, multi-intent shortfalls & refunds, declarative state timeouts, SSE streaming, storage concurrency, offline sync, adaptive UI, and CLI/MCP live inspection across all 11 `@maetek/kinetik-*` packages:

  - **Trust, auth & workflow guards (`core`, `server`, `client`, `react`):**
    - First-class `ASSIGN_OPERATOR` workflow effect supporting race-safe CAS operator self-claim (`actor.id`) and back-office central dispatch (`payload.operatorId`), top-level `CheckoutSession.operatorId`, and fact-to-fact `valueFromFact` conditions for pricing rules and workflow guards.
    - Anonymous stateless price previews via `POST /v1/quotes/estimate`, `client.estimateQuote()`, and `useQuote(..., { estimateOnly: true })`.
    - Sanitized `500` HTTP error envelopes with optional `onError` server logging hook, role-aware transition error selection, and patched `drizzle-orm` / `zod` dependencies.
  - **Multi-intent payment ledger, shortfalls, terminal transitions & recalculation (`core`, `payment-stripe`, `adapter-memory`, `server`, `client`):**
    - Reserved `context.paymentIntents` ledger (`hold` | `direct` | `shortfall`), `COLLECT_PAYMENT_SHORTFALL` effect (`onFailure: 'fail' | 'record_shortfall'`), and multi-charge `REFUND_PAYMENT` (LIFO shortfall-first with mid-effect CAS checkpointing).
    - Terminal-to-terminal post-completion workflow transitions (e.g., `Paid -> Refunded`), `PaymentAdapter.ensureCustomer()` + `/v1/customers/me/payment-customer`, preserved `context.finalMetrics` across repeated `RECALCULATE_FINAL_QUOTE` runs (`skipEligibility: true` by default), and `200 OK` on concurrent payment webhooks during leased transitions.
  - **Declarative state timeouts, post-commit events, tenant streams & SSE watchdog (`core`, `adapter-memory`, `adapter-postgres`, `eventbus-redis`, `server`, `client`, `react`):**
    - Declarative `WorkflowStateNode.timeout` (`afterSeconds`, `event`, `payload`), `stateEnteredAt` / `stateTimeoutAt` session deadlines, and unified CAS-safe `kinetik.sweep()` / `POST /v1/admin/sweep` / `kinetik.startSweeper()`.
    - Post-CAS-commit stream event emission, tenant-wide `EventBusAdapter.subscribeTenant()` + `GET /v1/admin/events/stream` (`client.subscribeTenantEvents()`), `: keep-alive` SSE heartbeats + client idle-watchdog auto-reconnect, persisted `latestTelemetry` in snapshots, and `GET /v1/quotes/:quoteId` + session quote summaries.
  - **Optimistic concurrency, version history & cursor pagination (`core`, `adapter-memory`, `adapter-postgres`, `server`, `client`):**
    - `expectedVersion` / `If-Match` / `ETag` optimistic concurrency on products (`Product.version`), rulesets, and workflows (`409 VERSION_CONFLICT`), immutable `GET /v1/admin/{rulesets,workflows}/:id/versions[/:version]` endpoints, and base64url keyset cursor pagination on sessions and customers (plus escaped customer `query` search).
  - **Offline sync SDK, React stream recovery & adaptive UI (`client`, `react`, `tokens`, `ui`):**
    - Reusable `createOfflineCommandQueue` and `flushOfflineQueue` in `@maetek/kinetik-client` classifying permanent (`400`/`403`/`404`/`409`/`422`) vs. transient failures.
    - `useCheckoutSession` full-view reload on SSE reconnect snapshot drift and automatic stream-error clearing.
    - WCAG AA `--kinetik-color-brand-foreground` and dark-theme CSS variables in `@maetek/kinetik-tokens` / `KinetikTargetProvider`, `DynamicProductConfigurator` custom field renderers (without `{ lat: 0, lng: 0 }` coordinate defaults), `CheckoutOrchestrator` `pendingPayment` prop + humanized labels, `@maetek/kinetik-ui/styles.css`, mobile safe-area/fixed bottom `Kinetik.Sheet`, non-modal desktop inspector ARIA, and `Kinetik.DataGrid` keyboard focus management.
  - **CLI validation & 13-tool MCP server (`cli`):**
    - Config-relative directory resolution and empty-folder warnings (`--strict`) in `kinetik validate`, static `requiredCustomEffects` reporting (`MISSING_CUSTOM_EFFECT_NAME` / `UNKNOWN_CUSTOM_EFFECT`), `*Path` file inputs and compact trace defaults on MCP tools, and 4 read-only live inspection MCP tools (`kinetik_live_list_sessions`, `kinetik_live_get_session`, `kinetik_live_get_session_audit`, `kinetik_live_reconcile_preview`).

  ### Breaking Default & Contract Changes

  - **Operator session isolation (`#8`):** `KinetikServerConfig.operatorSessionAccess` now defaults to `'assigned_only'`. Operators can only read/list/transition sessions assigned to their `userId` (`session.operatorId`) or unassigned sessions in a state offering an `operator`-permitted `ASSIGN_OPERATOR` transition (returning `404 SESSION_NOT_FOUND` otherwise). Opt into legacy behavior explicitly with `operatorSessionAccess: 'tenant_wide'`.
  - **OIDC token expiration required (`#11`):** `createOidcJwksVerifier` now rejects JWTs missing a finite numeric `exp` claim by default (`requireExpiration: true`).
  - **Safe-by-default Stripe hold options (`#16`) & memory payment parity (`#30`):** `StripePaymentAdapter` and `MemoryPaymentAdapter` now default `autoIncrementAuthorization` and `allowOvercapture` to `false` and `onExceededHold` to `'capture_authorized'` so captures exceeding an authorized hold succeed up to the held amount and record `shortfallMinor` for `COLLECT_PAYMENT_SHORTFALL` on standard non-IC+ Stripe accounts.
  - **Fail-fast custom effects (`#18`):** Executing a `CUSTOM` workflow effect without a registered handler in `customEffectHandlers` now fails definitively with `500 MISSING_CUSTOM_EFFECT_HANDLER` instead of silently skipping.
  - **Strict context & payload hygiene (`#20`):** `'paymentCustomerId'`, `'paymentIntents'`, and `'operatorId'` are now server-reserved keys in `RESERVED_CONTEXT_KEYS`. Non-empty `initialContext` from `customer` or `operator` callers is rejected (`422 INVALID_INITIAL_CONTEXT`) unless permitted by `CheckoutWorkflow.initialContextSchema`, and transition payloads validate with `additionalProperties: false` by default when `payloadSchema.properties` is declared, merging only declared properties into `session.context`.
  - **Back-office role restriction (`#25`):** Trusted back-office privileges (client-supplied quote `metrics`/`environment`/`customer` overrides, creating sessions for arbitrary `customerId`, and payload `amountMinor` / `refundAmountMinor` overrides) are now restricted strictly to `admin` and `system` (no longer `operator`).
  - **Optimistic definition concurrency (`#43`) & adapter contracts:** `POST /v1/admin/{products,rulesets,workflows}` now rejects stale `version` submissions whose content differs from an existing `latest.version >= body.version` with `409 VERSION_CONFLICT` unless `If-Match` / `expectedVersion` matches or `allowAutoIncrement: true` is passed. Custom `StorageAdapter` and `EventBusAdapter` implementations must implement the new version-history, cursor-pagination (`listSessionsPage`, `listCustomersPage`), and `subscribeTenant` methods; `version` and `operatorId` live inside `definition`/`payload` JSONB, and PostgreSQL deployments should run `bootstrapKinetikSchema` to add `kinetik_sessions.state_timeout_at` plus `kinetik_sessions_timeout_idx`, `kinetik_sessions_tenant_updated_id_idx`, and `kinetik_customers_tenant_updated_id_idx`.

### Patch Changes

- Updated dependencies [531761d]
  - @maetek/kinetik-core@0.5.0

## 0.1.5

### Patch Changes

- Updated dependencies
  - @maetek/kinetik-core@0.4.0

## 0.1.4

### Patch Changes

- Updated dependencies
  - @maetek/kinetik-core@0.3.1

## 0.1.3

### Patch Changes

- Updated dependencies
  - @maetek/kinetik-core@0.3.0

## 0.1.2

### Patch Changes

- 071cd13: Pin pricing ruleset versions on quotes (`RECALCULATE_FINAL_QUOTE` now evaluates with the quoted ruleset version) and standardize Kinetik naming and brand assets across packages.
- Updated dependencies [071cd13]
  - @maetek/kinetik-core@0.2.1

## 0.1.1

### Patch Changes

- Updated dependencies [9bc9ce9]
- Updated dependencies [86c73ff]
- Updated dependencies [d193aa7]
  - @maetek/kinetik-core@0.2.0
