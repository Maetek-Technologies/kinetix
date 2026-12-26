<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../images/kinetik-logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../images/kinetik-logo-light.png" />
    <img alt="Kinetik Logo" src="../images/kinetik.jpeg" width="180" />
  </picture>
</p>

# Kinetik Developer's Guide

Welcome to **Kinetik** (`@maetek/kinetik-*`) — a modular, schema-driven commerce and fulfillment framework built for **commerce in motion**: ride-sharing, on-demand delivery, time-slotted bookings, rentals, and traditional retail.

- **Website:** [kinetik.build](https://kinetik.build)
- **Docs Portal:** `docs.kinetik.build` (`apps/web`)
- **Authoring Studio:** `studio.kinetik.build` (`apps/studio-app`)
- **Reference Demo API:** `api.kinetik.build` (`examples/rideshare-reference`)
- **Repository:** [github.com/Maetek-Technologies/kinetik](https://github.com/Maetek-Technologies/kinetik)
- **Roadmap & Progress:** [PROJECT_PLAN.md](./PROJECT_PLAN.md)

---

## Table of Contents

1. [Overview & Architecture](#1-overview--architecture)
2. [5-Minute Quickstart](#2-5-minute-quickstart)
3. [Domain Modeling with `@maetek/kinetik-core`](#3-domain-modeling-with-maetekkinetik-core)
4. [Building a Backend with `@maetek/kinetik-server`](#4-building-a-backend-with-maetekkinetik-server)
5. [Production & Custom Adapters](#5-production--custom-adapters)
6. [Frontend & Tauri v2 Client Development](#6-frontend--tauri-v2-client-development)
7. [Recipes](#7-recipes)
8. [Local Apps, Studio & Reference Demo](#8-local-apps-studio--reference-demo)
9. [Contributing, Testing & Releasing](#9-contributing-testing--releasing)

---

## 1. Overview & Architecture

Traditional e-commerce platforms assume static SKUs and linear one-step carts. Kinetik separates commerce into three composable, schema-driven primitives:

1. **Configurable Products (`Product`):** Static physical goods, ephemeral on-demand services, time-slotted resources, or digital entitlements with tenant-defined JSON Schema `inputSchema`s.
2. **Deterministic Rules & Pricing Engine (`RuleSet`):** A pure, stateless 4-phase pipeline (`eligibility` → `base_rate` → `modifiers` → `fees_and_taxes`) producing integer minor-unit quotes with an auditable execution trace.
3. **Stateful Checkout Workflows (`CheckoutWorkflow`):** Declarative directed state graphs supporting both linear retail flows (`Cart → Pay → Receipt`) and multi-stage service fulfillment (`Quote → PreAuthHold → DispatchMatch → InProgressMetering → FinalCaptureAndTip`).

Because `@maetek/kinetik-core` has zero Node-only or I/O dependencies (only `zod`), it runs identically inside Node.js, Bun, Cloudflare Workers, browsers, and Tauri v2 WebViews.

```mermaid
flowchart LR
  subgraph Clients["Clients (Web & Tauri v2)"]
    CUST["@maetek/kinetik-customer-app\n(build.kinetik.customer)"]
    OP["@maetek/kinetik-operator-app\n(build.kinetik.operator)"]
    STUDIO["@maetek/kinetik-studio-app\n(build.kinetik.studio)"]
    PLUGIN["tauri-plugin-kinetik\n(Rust Offline Queue)"]
    OP --> PLUGIN
  end

  subgraph SDKs["Client SDKs"]
    UI["@maetek/kinetik-ui"]
    REACT["@maetek/kinetik-react"]
    CLIENT["@maetek/kinetik-client\n(fetch + SSE)"]
    UI --> REACT --> CLIENT
  end

  subgraph Backend["Backend (@maetek/kinetik-server)"]
    SRV["Kinetik Hono App\n(REST + SSE + Effects)"]
    CORE["@maetek/kinetik-core\n(Schemas, Pricing, State Machine)"]
    SRV --> CORE
  end

  subgraph Adapters["Pluggable Adapters"]
    MEM["@maetek/kinetik-adapter-memory"]
    PG["@maetek/kinetik-adapter-postgres\n(Drizzle + PostGIS)"]
    STRIPE["@maetek/kinetik-payment-stripe\n(PaymentIntents)"]
  end

  Clients --> SDKs
  CLIENT -- "HTTP / SSE + Idempotency-Key" --> SRV
  STUDIO -. "Local Preview" .-> CORE
  SRV --> MEM
  SRV --> PG
  SRV --> STRIPE
```

### Packages, Crates & Apps

| Name | Location | Role |
| --- | --- | --- |
| `@maetek/kinetik-core` | `packages/core` | Zero-IO domain schemas (Zod), pricing & rules engine, checkout state machine, money/geo primitives, and adapter contracts. |
| `@maetek/kinetik-adapter-memory` | `packages/adapter-memory` | Zero-setup in-memory storage, simulated payment provider, and per-session pub/sub event bus. |
| `@maetek/kinetik-adapter-postgres` | `packages/adapter-postgres` | Drizzle ORM + PostgreSQL storage adapter, idempotent schema bootstrap, and PostGIS SQL helpers. |
| `@maetek/kinetik-payment-stripe` | `packages/payment-stripe` | Stripe PaymentIntents adapter (manual holds with opt-in incremental auth & overcapture, shortfall fallback, releases, refunds, webhooks). |
| `@maetek/kinetik-eventbus-redis` | `packages/eventbus-redis` | Redis Pub/Sub `EventBusAdapter` for horizontally scaled multi-instance SSE fan-out (`ioredis` & `node-redis`). |
| `@maetek/kinetik-server` | `packages/server` | Web-Standard Hono HTTP/SSE server, multi-IdP OIDC/JWKS auth, customer profiles, idempotency replay, and declarative side-effect executor. |
| `@maetek/kinetik-client` | `packages/client` | Isomorphic `fetch` + auto-reconnecting SSE SDK with customer self-service, admin APIs, and automatic UUID `Idempotency-Key` generation. |
| `@maetek/kinetik-react` | `packages/react` | Headless React provider and hooks (`useCustomer`, `useProduct`, `useQuote`, `useCheckoutSession`, `useCheckoutSessions`, `useOperatorEvents`, `useTenantEvents`). |
| `@maetek/kinetik-ui` | `packages/ui` | `<KinetikTargetProvider>`, adaptive `Kinetik.*` primitives, commerce components (`DynamicProductConfigurator`, `QuoteReceiptCard`, `CheckoutOrchestrator`), and zero-React `@maetek/kinetik-ui/archetypes`. |
| `@maetek/kinetik-tokens` | `packages/tokens` | Zero-dependency W3C design tokens, brand SVG marks, ANSI badges, and CSS/SwiftUI/Compose emitters. |
| `@maetek/kinetik-cli` | `packages/cli` | Agent-first scaffolding CLI (`init`, `tokens build`, `generate screen`, `validate --json`, `simulate --json`), stdio `kinetik mcp` server, and bundled Agent Skill. |
| `tauri-plugin-kinetik` | `crates/tauri-plugin-kinetik` | Shared Rust Tauri v2 plugin providing an atomic JSON-persisted, idempotent FIFO offline command queue. |
| `@maetek/kinetik-customer-app` | `apps/customer-app` | Responsive Tauri v2 Rider/Customer app (`build.kinetik.customer`) with Live Server Mode, interactive map pins, Saved Places (`useCustomer`), Trip History, receipt deltas, and Demo Mode. |
| `@maetek/kinetik-operator-app` | `apps/operator-app` | Mobile-first Tauri v2 Driver/Operator app (`build.kinetik.operator`) with Live Server Mode, Dispatch Queue (`listSessions`), watch GPS, and tunnel offline sync. |
| `@maetek/kinetik-studio-app` | `apps/studio-app` | Desktop/web authoring Studio (`build.kinetik.studio` / `studio.kinetik.build`) with builders, sandbox, graph validator, and simulator. |
| `@maetek/kinetik-web` | `apps/web` | Official `kinetik.build` landing page, live `@maetek/kinetik-core` playground, adaptive preview, and searchable docs portal. |
| `@maetek/kinetik-example-rideshare` | `examples/rideshare-reference` | Runnable MetroRide reference server (PostgreSQL, locked-down prod auth, 120s/\$5 cancel policy, optional Stripe mode) and two-sided demo script. |

---

## 2. 5-Minute Quickstart

### Install Packages

```bash
pnpm add @maetek/kinetik-core @maetek/kinetik-server @maetek/kinetik-adapter-memory @maetek/kinetik-client @hono/node-server
```

### Boot a Kinetik Server

```ts
import { serve } from '@hono/node-server';
import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import { createKinetikServer } from '@maetek/kinetik-server';

const storage = new MemoryStorageAdapter();
const payments = new MemoryPaymentAdapter();
const eventBus = new MemoryEventBusAdapter();

const kinetik = createKinetikServer({
  storage,
  payments,
  eventBus,
  cors: true, // Enables browser/Studio preflight requests before auth middleware
  auth: {
    verifyRequest: async (request) => {
      const token = request.headers.get('Authorization')?.replace('Bearer ', '');
      if (!token) return null;
      if (token === 'admin_token') {
        return { userId: 'usr_admin', role: 'admin', tenantId: 'tnt_demo' };
      }
      if (token === 'customer_token') {
        return { userId: 'usr_cust_1', role: 'customer', tenantId: 'tnt_demo' };
      }
      return null;
    },
  },
});

// Node.js 22: start an HTTP listener with @hono/node-server
// (Bun/Deno/Cloudflare Workers can export { port: 4000, fetch: kinetik.fetch } directly)
serve({ fetch: kinetik.fetch, port: 4000 }, (info) => {
  console.log(`Kinetik listening on http://localhost:${info.port}`);
});
```

### Seed a Product, Quote & Complete Checkout via `@maetek/kinetik-client`

```ts
import { createKinetikClient } from '@maetek/kinetik-client';

const admin = createKinetikClient({
  baseUrl: 'http://localhost:4000',
  tenantId: 'tnt_demo',
  getAuthToken: () => 'admin_token',
});

await admin.admin.upsertProduct({
  id: 'prod_pass',
  tenantId: 'tnt_demo',
  slug: 'day-pass',
  name: 'Coworking Day Pass',
  version: 1,
  archetype: 'digital',
  baseCurrency: 'USD',
  defaultRuleSetId: 'rs_pass',
  defaultWorkflowId: 'wf_pass',
  active: true,
  inputSchema: {
    type: 'object',
    required: ['email'],
    properties: { email: { type: 'string', format: 'email', title: 'Email' } },
  },
  fulfillmentConfig: { deliveryMethod: 'api_entitlement' },
});

await admin.admin.upsertRuleSet({
  id: 'rs_pass',
  tenantId: 'tnt_demo',
  name: 'Day Pass Pricing',
  version: 1,
  currency: 'USD',
  roundingMode: 'half_even',
  rules: [
    {
      id: 'base_pass',
      name: 'Flat day pass rate',
      phase: 'base_rate',
      priority: 1,
      enabled: true,
      conditions: {},
      actions: [{ type: 'add_fixed', code: 'PASS', label: 'Day pass', amountMinor: 2500 }],
    },
  ],
});

await admin.admin.upsertWorkflow({
  id: 'wf_pass',
  tenantId: 'tnt_demo',
  name: 'Direct Checkout',
  version: 1,
  initialState: 'Pay',
  states: {
    Pay: {
      id: 'Pay',
      label: 'Payment',
      terminal: false,
      uiStepSchema: { stepType: 'payment_authorization', title: 'Complete Purchase' },
      transitions: [
        {
          event: 'SUBMIT_PAYMENT',
          target: 'Receipt',
          allowedActors: ['customer'],
          payloadSchema: {
            type: 'object',
            required: ['paymentMethodId'],
            properties: { paymentMethodId: { type: 'string', minLength: 1 } },
          },
          effects: [{ type: 'CAPTURE_PAYMENT' }],
        },
      ],
    },
    Receipt: {
      id: 'Receipt',
      label: 'Receipt',
      terminal: true,
      uiStepSchema: { stepType: 'receipt', title: 'Order Confirmed' },
      transitions: [],
    },
  },
});

const customer = createKinetikClient({
  baseUrl: 'http://localhost:4000',
  tenantId: 'tnt_demo',
  getAuthToken: () => 'customer_token',
});

const { quote } = await customer.createQuote({
  productSlug: 'day-pass',
  inputs: { email: 'dev@kinetik.build' },
});
const { session } = await customer.createSession({ quoteId: quote.id });
const done = await customer.dispatchEvent(session.id, {
  event: 'SUBMIT_PAYMENT',
  payload: { paymentMethodId: 'pm_card_visa' },
});

console.log(done.toState, done.session.context.capturedAmountMinor); // 'Receipt', 2500
```

---

## 3. Domain Modeling with `@maetek/kinetik-core`

### A. Product Archetypes & Custom JSON Schemas

`ProductSchema` is a Zod discriminated union on `archetype`:

| Archetype | Fulfillment Config Highlights | Runtime Input Checks (`validateProductInputs`) |
| --- | --- | --- |
| `'physical'` | `requiresShipping`, `inventoryTracking`, `sku?`, `weightGrams?`, `dimensionsCm?` | Validates against `product.inputSchema` |
| `'on_demand_service'` | `requiresOperatorMatch`, `requiresOriginDestination`, `supportsLiveMetering`, `serviceTiers?`, `cancellationPolicy?` (`freeWindowSeconds`, `feeMinor`, `noShowFeeMinor?`, `noShowWaitSeconds?`) | Validates `origin`/`destination` `GeoPoint`s when required + valid `vehicleTier`/`serviceTier` |
| `'time_slot_resource'` | `slotDurationMinutes`, `minBookingSlots`, `maxBookingSlots?`, `capacityPerSlot`, `timezone?` | Validates `slotCount` within `[minBookingSlots, maxBookingSlots]` |
| `'digital'` | `deliveryMethod` (`download` \| `license_key` \| `api_entitlement` \| `email`), `maxDownloads?` | Validates against `product.inputSchema` |

`OnDemandServiceSchema` also enforces schema consistency at definition time: `requiresOriginDestination: true` requires `origin` and `destination` in `inputSchema.properties`, and non-empty `serviceTiers` requires `vehicleTier` or `serviceTier` in `inputSchema.properties`.

`inputSchema` supports JSON Schema properties including `type`, `title`, `description`, `default`, `properties`, `required`, `additionalProperties`, `enum`, `minimum`/`maximum`, `minLength`/`maxLength`, `pattern`, `items`, `minItems`/`maxItems`, `format` (`date-time`, `date`, `email`, `uri`, `coordinates`), and UI hint `'x-kinetik-widget'` (`map_pin`, `tier_select`, `stepper`, etc.).

```ts
import { safeValidateProduct, validateProduct, validateProductInputs } from '@maetek/kinetik-core';

const parsed = safeValidateProduct(rawDefinition);
if (!parsed.success) {
  console.error(parsed.error.issues);
}

const product = validateProduct(rawDefinition);
const inputCheck = validateProductInputs(product, {
  origin: { lat: 37.7749, lng: -122.4194 },
  destination: { lat: 37.7897, lng: -122.4014 },
  vehicleTier: 'standard',
  passengerCount: 2,
});
```

### B. Deterministic Pricing & Rules Engine

`evaluatePricing(product, cartContext, environmentContext, ruleSet)` runs rules strictly in phase order, sorting enabled rules by ascending `priority` (with definition order as deterministic tie-breaker):

1. **`eligibility`** — Evaluates every enabled eligibility rule to gather all rejection reasons. Only `'reject'` actions are permitted in this phase. If any rule rejects, phases 2–4 are skipped and `eligible: false` is returned.
2. **`base_rate`** — Establishes base charges (`add_fixed`, `add_per_unit`).
3. **`modifiers`** — Applies dynamic adjustments (`multiply_subtotal`, `add_percentage`, `enforce_minimum`, `enforce_maximum`, discounts).
4. **`fees_and_taxes`** — Applies booking fees and percentage taxes. `add_percentage` with `basis: 'subtotal'` (default) always computes against the pre-fee subtotal (`base_rate + modifiers`), preventing fees from accidentally compounding into taxes.

#### Supported Condition Operators
`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `between`, `exists`, `within_polygon`, `within_radius_km` — composable via `all`, `any`, and `not` groups. `between` takes `[min, max]` and includes both ends; `env.hourOfDay` is a whole hour (`0`–`23`), so `between [7, 9]` also matches 9:00–9:59 (use `[7, 8]` to stop at 9:00). Use `valueFromFact` to compare one fact against another at runtime (for example, `{ fact: 'actor.id', operator: 'eq', valueFromFact: 'session.operatorId' }`). Fact paths (e.g., `inputs.origin`, `metrics.distanceMiles`, `env.hourOfDay`) automatically block `__proto__`, `constructor`, and `prototype`.

#### Supported Actions
- `reject`: `{ type: 'reject', code, message }` (eligibility phase only)
- `add_fixed`: `{ type: 'add_fixed', code, label, amountMinor }`
- `add_per_unit`: `{ type: 'add_per_unit', code, label, fact, rateMinor, minUnits?, maxUnits?, roundingMode? }`
- `multiply_subtotal`: `{ type: 'multiply_subtotal', code, label, factor, roundingMode? }`
- `add_percentage`: `{ type: 'add_percentage', code, label, rate, basis?: 'subtotal' | 'base_rate', roundingMode? }`
- `enforce_minimum`: `{ type: 'enforce_minimum', code, label, minAmountMinor }`
- `enforce_maximum`: `{ type: 'enforce_maximum', code, label, maxAmountMinor }`

#### Money & Rounding Guarantees
- All amounts are **integer minor units** (e.g., USD cents: `$23.68` = `2368`) paired with uppercase ISO 4217 currency codes.
- Rounding policies: `'half_even'` (default banker's rounding), `'half_up'` (half away from zero), `'floor'`, `'ceil'`. IEEE 754 representation dust is normalized before rounding (`roundMinorUnits`).
- Exact invariants on every eligible `QuoteResult`:
  - `sum(lineItems.amountMinor) === totalMinor`
  - `phaseTotals.base_rate + phaseTotals.modifiers === subtotalMinor`
  - `subtotalMinor + phaseTotals.fees_and_taxes === totalMinor`

### C. Checkout Workflow State Machines

`validateWorkflow(workflow)` / `validateWorkflowGraph(workflow)` enforces **10 structural rules** (1–10) and **1 publish-time rule** (11):
1. `initialState` exists in `states`.
2. Every key in `states` matches its node `id`.
3. Every transition `target` exists in `states`.
4. At least one `terminal: true` state exists.
5. Terminal states may only declare transitions to other `terminal: true` states (e.g. `FinalCaptureAndTip → REFUND → Refunded`); targeting a non-terminal state fails with `TERMINAL_TO_NON_TERMINAL`.
6. Non-terminal states have at least one outgoing transition.
7. Every state is reachable from `initialState` (forward BFS).
8. Every non-terminal state can reach at least one terminal state (reverse BFS — prevents inescapable loops).
9. Built-in workflow effect `params` match their strict schemas across `onEnterEffects`, `onExitEffects`, and `transitions` (unknown or misspelled keys fail with `INVALID_EFFECT_PARAMS`; the message lists the params that effect accepts, see [Built-in effect params](#built-in-effect-params)).
10. `APPLY_CANCELLATION_POLICY.params.referenceState`, when provided, exists in `states` (fails with `UNKNOWN_EFFECT_REFERENCE_STATE`).
11. *Publish-time rule.* A transition invoking `REFUND_PAYMENT` (directly or via target `onEnterEffects`) may only declare a `number`/`integer` property in its `payloadSchema` if it also declares `refundAmountMinor`; otherwise it fails with `REFUND_PAYLOAD_AMOUNT_KEY`, because any other number is ignored and the whole charge would be refunded. (The legacy names `amountMinor`, `amount`, `refundAmount`, `refundMinor` are flagged whatever their type.)

Zod v4 `CheckoutWorkflowSchema.superRefine` preserves these workflow graph error codes on `ZodError.issues`.

**Stored versions are checked against the structural rules only.** Publish-time rules run when a workflow is published (`POST /v1/admin/workflows`, `POST /v1/admin/definitions/publish`) and in `kinetik validate`. A workflow version already in storage is re-checked with rules 1–10 only (`validateStoredWorkflow`, `StoredCheckoutWorkflowSchema`, or `validateWorkflowGraph(workflow, { rules: 'structural' })`), so a rule added in a later release never stops sessions on a version that was valid when it was published. A refund transition always accepts `refundAmountMinor` in its payload, even when the pinned `payloadSchema` does not list it. `auditWorkflowPublishRules(workflow)` returns what a stored version would fail if it were published today:

```ts
import { auditWorkflowPublishRules, type CheckoutWorkflow } from '@maetek/kinetik-core';

export function reportLegacyWorkflow(stored: CheckoutWorkflow): void {
  for (const issue of auditWorkflowPublishRules(stored)) {
    console.warn(`${stored.id} v${stored.version}: [${issue.code}] ${issue.path}`);
  }
}
```

On a running server, `server.auditStoredDefinitions(tenantId)` runs the same check over every stored workflow version of a tenant and returns one `{ kind: 'workflow', id, version, issues }` entry (`StoredDefinitionAuditEntry`, `issues` as `{ code, path, message }`) per version that would fail today. It only reads and never blocks traffic; run it after an upgrade to find definitions worth republishing.

> **Upgrading from 0.7.0:** workflows stored under 0.7.0 whose refund transitions declare `amountMinor`, `amount`, `refundAmount` or `refundMinor` keep working, and rides already under way finish on them. A partial refund on such a workflow must send `refundAmountMinor`; a payload with any other number is refused with `422 INVALID_TRANSITION_PAYLOAD` (send no numbers for a full refund). Publishing a new version requires fixing the `payloadSchema`.

#### Built-in effect params

Every param is optional. Anything not listed fails rule 9. `getBuiltInEffectParamKeys(type)` from `@maetek/kinetik-core` returns the same list (`undefined` for the open effect types).

| Effect | Accepted `params` |
| --- | --- |
| `CREATE_PAYMENT_HOLD` | `holdBufferPercent` (number, `0`–`500`), `autoProvisionCustomer` (boolean) |
| `CAPTURE_PAYMENT` | `autoProvisionCustomer` (boolean) |
| `COLLECT_PAYMENT_SHORTFALL` | `onFailure` (`'fail'` \| `'record_shortfall'`), `onRequiresAction` (`'wait'` \| `'record_shortfall'`), `requiresActionTimeoutSeconds` (number > 0), `autoProvisionCustomer` (boolean) |
| `RELEASE_PAYMENT_HOLD` | `reason` (string) |
| `APPLY_CANCELLATION_POLICY` | `mode` (`'cancel'` \| `'no_show'`), `chargeActors` (actor roles), `referenceState` (state id), `freeWindowSeconds`, `feeMinor`, `noShowFeeMinor`, `noShowWaitSeconds` (integers ≥ 0), `onEarlyNoShow` (`'release'` \| `'reject'`), `waitTimeSource` (`'server'` \| `'client_bounded'`), `maxClockDriftSeconds` (integer, `0`–`300`), `reason` (string) |
| `REFUND_PAYMENT` | `amountMinor` (integer > 0), `reason` (string) |
| `ASSIGN_OPERATOR` | `operatorId` (string), `allowReassign` (boolean) |
| `UNASSIGN_OPERATOR` | none |
| `RECALCULATE_FINAL_QUOTE` | `allowOperatorMetrics` (boolean), `enforceEligibility` (boolean), `metadata` (object) |
| `RESERVE_INVENTORY` | `ttlSeconds` (integer ≥ 0), `slotStart` (string) |
| `RELEASE_INVENTORY` | none |
| `COMMIT_INVENTORY` | none |

`EMIT_DISPATCH_EVENT`, `SEND_NOTIFICATION` and `CUSTOM` are open: their `params` are not checked.

States can declare declarative timeouts via `timeout: { afterSeconds, event, payload? }` (validated against the graph and dispatched as `system:timeout` by `kinetik.sweep()` / `POST /v1/admin/sweep`). Workflows can also declare `initialContextSchema` to validate caller-supplied `initialContext`, and transitions support optional human-readable `label` values.

A timeout fires only when a sweep runs: `kinetik.sweep()`, `POST /v1/admin/sweep`, or the `startSweeper()` timer. Until then the session stays in that state and a late event is still accepted. To refuse late steps no matter when the sweep runs, put a guard on the transition:

```ts
import type { WorkflowTransition } from '@maetek/kinetik-core';

// The state declares timeout: { afterSeconds: 900, event: 'EXPIRE' }.
export const arriveInTime: WorkflowTransition = {
  event: 'ARRIVE',
  target: 'DriverArrived',
  allowedActors: ['operator'],
  // After 15 minutes in the state this is refused with 422 GUARD_FAILED, sweep or no sweep.
  guard: { all: [{ fact: 'session.elapsedInStateSeconds', operator: 'lt', value: 900 }] },
};
```

When transitioning via `transitionSession(workflow, session, request)`:
- Replayed `idempotencyKey`s return immediately with `replayed: true` and `effectsToExecute: []`.
- Enforces non-terminal state (except terminal-to-terminal transitions), legal event name, actor role (`customer` | `operator` | `system` | `admin`), strict JSON Schema `payloadSchema` (`additionalProperties: false` by default), and `ConditionGroup` `guard`. Guards can reference pure elapsed-time facts: `session.elapsedInStateSeconds`, `session.elapsedSinceCreatedSeconds`, and `timing` (`timing.now`, `timing.stateEnteredAt`, `timing.elapsedInStateSeconds`, `timing.elapsedSinceCreatedSeconds`).
- Emits ordered side effects: `fromNode.onExitEffects`, then `transition.effects`, then `targetNode.onEnterEffects`.
- Tracks `session.operatorId` (mutated solely by `ASSIGN_OPERATOR` and cleared by `UNASSIGN_OPERATOR`, never copied from event payloads), optional `clientTimestamp` (`ClientTimestampSchema`, ISO-8601 with timezone offset, plus `clientTimestampSkewed: true` when flagged for future skew) alongside authoritative server receipt `timestamp` on `TransitionHistoryEntry` and `SessionTelemetrySnapshot`, optional back-office-writable `session.metadata` (`SessionMetadataSchema`, primitive `string | number | boolean` tags; writable via `POST /v1/checkout/sessions` by `admin`/`system`, via `PATCH /v1/admin/sessions/:sessionId/metadata` by `admin` only, or server-computed via `resolveSessionMetadata`, with `403` for `customer`/`operator`, visible on session reads/snapshots to authorized viewers — MUST NOT be used to store secrets, fraud flags, or sensitive internal notes), and best-effort `session.latestTelemetry` (cleared on operator change or unassignment via `clearSessionTelemetry` and guarded against stale writes via `SaveSessionTelemetryOptions.requireAssignedOperator` / `SanitizeSessionTelemetryOptions.allowUnassignedOperator`).
- Supports server-authored `createdAt`/`createdBy` on `RuleSet` and `CheckoutWorkflow` definitions (`updatedAt`/`updatedBy` on `Product`).

### D. Geospatial & Money Helpers

- `roundMinorUnits(value, mode?)`, `multiplyMinorUnits(amountMinor, factor, mode?)`
- `haversineDistanceKm(a, b)`, `haversineDistanceMiles(a, b)`
- `isPointInPolygon(point, polygon)` (ray-casting with vertex/edge boundary inclusion)
- `isPointWithinRadiusKm(point, center, radiusKm)`

---

## 4. Building a Backend with `@maetek/kinetik-server`

`createKinetikServer(config)` (or `new Kinetik(config)`) builds a Web-Standard Hono application with zero implicit `process.env` reads.

### Configuration Options

```ts
export interface KinetikServerConfig {
  storage: StorageAdapter;
  payments: PaymentAdapter;
  eventBus: EventBusAdapter;
  auth: {
    verifyRequest: (
      request: Request,
    ) => Promise<KinetikAuthContext | null> | KinetikAuthContext | null;
  };
  cors?:
    | boolean
    | {
        origins?: '*' | readonly string[];
        exposeHeaders?: readonly string[]; // Default exposes ETag, X-Idempotency-Replayed
      };
  publicEstimates?: boolean | { defaultTenantId?: string }; // Default: true (POST /v1/quotes/estimate)
  publicCatalog?: boolean | { defaultTenantId?: string }; // Default: false (reduced GET /v1/catalog/products/:slug without credentials)
  now?: () => string;                     // Injectable ISO clock for tests
  generateId?: (prefix: string) => string; // Injectable ID generator
  defaultQuoteTtlSeconds?: number;        // Default: 900 (15 minutes)
  customEffectHandlers?: Record<string, CustomEffectHandler>;
  resolvePricingContext?: PricingContextResolver; // Computes metrics, environment & customer facts
  resolveFinalMetrics?: (request: {
    tenantId: string;
    session: unknown;
    currentMetrics: Record<string, unknown>;
    timestamp: string;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  resolveSessionMetadata?: (request: {
    tenantId: string;
    auth: KinetikAuthContext;
    product: unknown;
    quote?: unknown;
    workflow: unknown;
    initialContext?: Record<string, unknown>;
    requestedMetadata?: Record<string, string | number | boolean>;
  }) =>
    | Promise<Record<string, string | number | boolean> | undefined>
    | Record<string, string | number | boolean>
    | undefined; // Server-side default session metadata tags (caller metadata overrides hook defaults)
  allowClientPricingContext?: boolean;    // Simulators and tests only. Default: false
  operatorSessionAccess?: 'assigned_only' | 'tenant_wide'; // Default: 'assigned_only'
  maxActiveSessionsPerOperator?: number;  // Optional positive-integer atomic active-session cap on ASSIGN_OPERATOR (INVALID_CONFIG otherwise; 409 OPERATOR_AT_CAPACITY on overflow)
  operatorCapacityExcludeStates?: readonly string[]; // Optional states excluded from capacity checks (mutually exclusive with operatorCapacityIncludeStates)
  operatorCapacityIncludeStates?: readonly string[]; // Optional allowlist of states counted toward capacity checks
  authorizeSession?: (
    request: SessionAuthorizationRequest,
  ) => boolean | Promise<boolean>;         // Narrows session access (and live SSE streams) further; sees `event` + raw `payload` on POST .../events
  revalidateStreamAuth?: (auth: KinetikAuthContext) => boolean | Promise<boolean>; // false or a throw closes the SSE stream (reason 'revoked'); needs streamAuthRecheckSeconds
  streamAuthRecheckSeconds?: number;      // Seconds between revalidateStreamAuth calls per open stream (positive; INVALID_CONFIG otherwise). No timer unless both are set
  healthCheckTimeoutMs?: number;          // Default: 2000 (0 waits indefinitely). Limit for storage.checkHealth() behind GET /v1/health and server.checkHealth()
  transitionLeaseSeconds?: number;        // Default: 120
  inventoryReservationTtlSeconds?: number; // Default: 900
  sseKeepAliveMs?: number;                // Default: 15_000 (0 disables)
  maxClientTimestampFutureSkewSeconds?: number; // Max future clock skew for clientTimestamp in seconds (Default: 300)
  clientTimestampFuturePolicy?: 'flag' | 'reject'; // 'flag' (default, sets clientTimestampSkewed: true) or 'reject' (400 VALIDATION_ERROR)
  sweeper?: {
    intervalMs: number;
    tenantIds: readonly string[];
    onSweepError?: (error: unknown, tenantId: string) => void;
  };
  onError?: (
    error: unknown,
    context: { method: string; path: string; tenantId?: string },
  ) => void | Promise<void>;              // Invoked before sending sanitized 500 JSON, operational payment failures, or WEBHOOK_SIGNATURE_INVALID (raw cause attached)
}
```

### Trust Model

- **Customers own their sessions.** A customer can only use sessions and quotes created for them; others return `404`. By default (`operatorSessionAccess: 'assigned_only'`), operators can only access sessions assigned to their `userId` (`session.operatorId`) or unassigned sessions in a state offering an `operator`-permitted `ASSIGN_OPERATOR` transition (live telemetry additionally requires assignment: `requireAssignedOperator: true` and `allowUnassignedOperator: false`); set `operatorSessionAccess: 'tenant_wide'` to opt into tenant-wide operator access (`requireAssignedOperator: false`, `allowUnassignedOperator: true`), and use `authorizeSession` to narrow session access further. Live session SSE (`GET /v1/checkout/sessions/:sessionId/stream`) and operator SSE (`GET /v1/operator/events/stream`) re-run `authorizeSession` and built-in access checks on incoming events (failing closed on error, closing open session streams on revocation, suppressing stale operator telemetry SSE events across both operator and rider streams, and evaluating `authorizeSession` against a reconstructed pre-transition session view before emitting `session.unavailable` on replacement or unassignment). When `ASSIGN_OPERATOR` changes or `UNASSIGN_OPERATOR` clears `session.operatorId`, `clearSessionTelemetry` removes stale isolated telemetry.
- **Auditors are strictly read-only.** `KinetikAuthRole` extends `WorkflowActorRole` with `'auditor'`. `isAuditReadRole(role)` matches `'admin' | 'system' | 'auditor'` (used for `GET /v1/admin/events/stream` and `GET /v1/quotes/:quoteId`), `/v1/admin/*` read routes allow `'admin'` and `'auditor'`, and `isBackOfficeRole(role)` (`admin` | `system`) never includes `'auditor'`. `createMultiIdpAuth` skips customer lookup and auto-provisioning for `'auditor'` identities even if `customerId` is set. Mutations fail with `403 ADMIN_REQUIRED` (admin routes) or `403 READ_ONLY_ROLE` (other mutation routes), and `GET /v1/checkout/sessions/:sessionId` returns `availableTransitions: []`.
- **Customers cannot set prices.** They are limited to the product's default ruleset and workflow, and cannot extend the quote TTL. `metrics`, `environment` and `customer` facts come from `resolvePricingContext`. Without a resolver, sending them returns `403 UNTRUSTED_PRICING_INPUT`. Product `inputs` and `metadata` are still customer-controlled, so do not base a discount on them alone. To tag customer-created or quoteless sessions server-side on `POST /v1/checkout/sessions`, configure `resolveSessionMetadata` (back-office caller-supplied `metadata` overrides hook defaults on key conflict).
- **Payment fields are server-managed.** `RESERVED_CONTEXT_KEYS` from `@maetek/kinetik-core` (such as `finalChargeMinor` and `paymentIntentId`) are rejected in event payloads and `initialContext`.
- **`authorizeSession` can judge the event.** For `action: 'event'` on `POST /v1/checkout/sessions/:sessionId/events` the request also carries `event` and `payload`. The payload is exactly what the caller sent, not yet validated against the transition's `payloadSchema`, so check types before using it. This lets you refuse, for example, an `ASSIGN_OPERATOR` to an unapproved driver id. A denial answers `404 SESSION_NOT_FOUND`, like every `authorizeSession` denial. `payment/confirm` (also `action: 'event'`) passes neither field. The events route reads the body before it loads the session, so a malformed body on an unknown session answers `400`, not `404`.
- **Streams end with the credential.** `KinetikAuthContext.expiresAt` is an optional ISO-8601 instant after which the credential is no longer accepted (unparsable values are ignored). `createOidcJwksVerifier` sets it to the token's `exp` plus `clockToleranceSeconds`, the instant at which it starts refusing requests; `createMultiIdpAuth` passes it through; a custom `verifyRequest` may set it. At that instant every SSE stream opened with the credential (the ride stream and the admin and operator tenant streams) sends a final `stream.auth_expired` frame (`data: { reason: 'expired', expiresAt }`) and closes. To also end streams of users who signed out or lost a role, set both `revalidateStreamAuth` and `streamAuthRecheckSeconds`: a `false` result or a throw closes the stream with `data: { reason: 'revoked' }`. The frame has no SSE `id:` line, so it never becomes a `Last-Event-ID`, and it is never published on the event bus. `@maetek/kinetik-client` subscriptions reconnect and call `getAuthToken` again.
- **The public catalog is opt-in.** With `publicCatalog: true` (or `{ defaultTenantId }`; default off), a `GET /v1/catalog/products/:slug` request without an `Authorization` header gets a reduced product: `id`, `tenantId`, `slug`, `name`, `description`, `archetype`, `baseCurrency`, `inputSchema`, and a trimmed `fulfillmentConfig` (`requiresOriginDestination` and service-tier `code`/`label`/`capacity`; slot duration, booking limits and `timezone`; `requiresShipping`; or `deliveryMethod`). `workflow` and `inventory` are `null`, and ruleset and workflow references, `metadata`, SKUs, slot capacity, cancellation terms and audit fields are left out. The tenant comes from `X-Kinetik-Tenant`, then `?tenantId=`, then `publicCatalog.defaultTenantId`, then `publicEstimates.defaultTenantId`; otherwise the answer is `400 MISSING_TENANT`. A request that carries an `Authorization` header is authenticated as usual: full response, or `401` for a bad or expired credential.

```ts
const kinetik = createKinetikServer({
  storage,
  payments,
  eventBus,
  auth,
  resolvePricingContext: async ({ inputs, timestamp }) => ({
    metrics: await routing.estimate(inputs.origin, inputs.destination),
    environment: { hourOfDay: cityHour(timestamp), geofences },
  }),
});
```

### Workflow & Ruleset Versions

A checkout finishes on the workflow version it started with (`session.workflowVersion`). `RECALCULATE_FINAL_QUOTE` uses the ruleset version the customer was quoted under (`quote.ruleSetVersion`). Publishing a change only affects new checkouts and new quotes.

- **Changed content gets a new version**, and admin definition saves (`POST /v1/admin/products`, `POST /v1/admin/rulesets`, `POST /v1/admin/workflows`) return `ETag: "<version>"` and enforce optimistic concurrency via `If-Match: "<expectedVersion>"` (or `"0"` for create-only) / `expectedVersion` (returning `409 VERSION_CONFLICT` on stale updates unless `allowAutoIncrement: true`). To publish products, a ruleset, and a workflow together without partial state on conflict, use `POST /v1/admin/definitions/publish` (`client.admin.publishDefinitions`), backed by a single transaction in Postgres (`StorageAdapter.publishDefinitions?`) and snapshot-restore rollback in memory.
- **Publishing the same content again changes nothing**, so you can seed products, workflows, and rulesets every time your server starts.
- **Audit metadata is server-authored.** Ruleset and workflow versions record server-assigned `createdAt` and `createdBy` (and products record `updatedAt`/`updatedBy`). Client-supplied values for those fields are stripped on save, and version comparison ignores audit metadata so identical republishes do not create new versions.
- **Historical versions remain inspectable** via `GET /v1/admin/rulesets/:ruleSetId/versions[/:version]` and `GET /v1/admin/workflows/:workflowId/versions[/:version]`. To undo a change, publish the old definition again so it becomes the newest version.
- **A fix does not reach checkouts that have already started.** They follow their pinned `workflowVersion` and `ruleSetVersion` until they end.
- **Product versions use optimistic concurrency without session pinning.** `Product.version` protects concurrent admin edits, while pricing conditions on `product` fields read the latest product record. Conditions on time and place do not move: `RECALCULATE_FINAL_QUOTE` reuses the environment stored with the quote (`hourOfDay`, `dayOfWeek`, `demandRatio`, `region`, `geofences`) and only sets `timestamp` to the time of recalculation, so a ride quoted at 16:55 and finished at 17:20 is still priced with `hourOfDay: 16`.

#### Rolling Upgrades & Definition Compatibility

Because workflows and rulesets are validated on the server and pinned per session/quote, follow this order when deploying releases that introduce new workflow effect types, parameters, condition operators, or schema fields:

1. **Apply additive database migrations first.** Run `bootstrapKinetikSchema(db)` (or equivalent additive DDL) while older server instances are still running — all schema additions are backward-compatible.
2. **Replace all `@maetek/kinetik-server` instances next.** Roll out the new server release across every replica and verify no older replicas remain in rotation.
3. **Publish new workflows, rulesets, and products last.** Only after all running servers support the new definition schema should you publish definitions using the new features; otherwise older replicas will reject new bookings with `"Invalid checkout workflow definition"`.
4. **Rollback order:** Before rolling server instances back to an earlier release, publish a compatible workflow/ruleset version as latest so older replicas can validate new sessions (note that any in-flight sessions pinned to versions using newer effects must finish before older code can process them).

### Resuming Interrupted Payments Safely

Before running effects, the server claims the session with a compare-and-swap write and journals the transition. Concurrent requests get `409`. If a transition is interrupted:

- **Certain failure** (for example a declined card) with nothing else done: the session returns to its previous state and accepts any event.
- **Unknown outcome** (timeout, provider error, crash) or a failure after an earlier payment effect succeeded: the session only accepts a retry of the same event, which continues from the unfinished effect. Other events return `409 TRANSITION_PENDING`. After a crash, the retry is possible once `transitionLeaseSeconds` has passed.

State timeouts do not fire by themselves: without a sweep, a session stays in its state past `afterSeconds` and still accepts events (see the guard example under [Checkout Workflow State Machines](#c-checkout-workflow-state-machines)). To recover stuck transitions and fire due declarative state timeouts (`system:timeout`) across a tenant, run `kinetik.sweep(tenantId)` / `POST /v1/admin/sweep` (or configure periodic `sweeper` with `kinetik.startSweeper()`), or run reconciliation alone via `kinetik.reconcile(tenantId, { dryRun: false })`, `POST /v1/admin/reconciliation/run` (`GET /v1/admin/reconciliation` for a dry-run report), or `kinetik reconcile --url <api> --token <admin>`. Payment webhooks also resume unfinished transitions. Because provider idempotency keys expire (Stripe keeps them for at least 24 hours), the reconciler only auto-resumes pending transitions younger than `maxAutoResumeAgeHours` (default `20` hours) and flags older ones as `requires_manual_reconciliation`. It also reports active payment holds approaching expiry (`holdWarningHours`, default `120` hours) and captured sessions with a positive `paymentShortfallMinor`.

Back-office tags and position pings do not get in the way of a transition. `PATCH /v1/admin/sessions/:sessionId/metadata` answers `409 SESSION_TRANSITION_IN_PROGRESS` (`details.event`) while the session has an unfinished transition, including one waiting on 3-D Secure; retry the tag once the transition has finished. In the other direction, a transition whose claim loses the compare-and-swap only to a tag or a position ping (the session is otherwise identical and has no pending transition) is evaluated and claimed again, up to twice, before any effect runs. Any other conflict still answers `409 SESSION_CONFLICT`.

Custom effect handlers can run more than once for the same `ctx.idempotencyKey` and should be idempotent. Throw a `KinetikError` when the effect certainly did not happen; any other error counts as an unknown outcome.

### Customer Authentication (3-D Secure)

When a card needs authentication, the event (or session creation) returns `402 PAYMENT_ACTION_REQUIRED`. The session stays in its previous state and `GET /v1/checkout/sessions/:sessionId` returns a `pendingPayment`. Only the customer who owns the session gets its `clientSecret`. Never log or store it.

```ts
import { KinetikClientError } from '@maetek/kinetik-client';

try {
  await client.dispatchEvent(sessionId, { event: 'PAY', payload: { paymentMethodId } });
} catch (error) {
  if (!(error instanceof KinetikClientError) || error.code !== 'PAYMENT_ACTION_REQUIRED') throw error;

  const { pendingPayment } = await client.getSession(sessionId);
  if (pendingPayment?.clientSecret) {
    const result = await stripe.handleNextAction({ clientSecret: pendingPayment.clientSecret });
    // Confirm after a failure too, so that the customer can pay another way.
    const { session } = await client.confirmPayment(sessionId);
    if (result.error) showError(result.error.message);
  }
}
```

In React, `useCheckoutSession` returns `pendingPayment` and `confirmPayment()`. `<CheckoutOrchestrator>` shows a "Verify payment" button that calls its `onPaymentAction` prop:

```tsx
<CheckoutOrchestrator
  sessionId={sessionId}
  onPaymentAction={async ({ clientSecret }) => {
    const { error } = await stripe.handleNextAction({ clientSecret });
    if (error) throw new Error(error.message);
  }}
/>
```

- **Failed authentication** returns `402 PAYMENT_FAILED` from `confirmPayment`, and the session accepts a new payment. If the webhook arrived first, `confirmPayment` succeeds with the session still in its previous state, so check `session.currentState`.
- **Another event, or another card,** cancels the waiting payment first. If that payment has already gone through, the server returns `409 TRANSITION_PENDING`; call `confirmPayment`.
- **Payments started by an operator** can need authentication too. The customer's app sees a `payment.updated` event with status `requires_action`.
- **Waiting payments do not expire.** The session keeps its price and stays open until the customer finishes, cancels, or the provider cancels the payment.

#### Webhooks

Set these up in production. Without them, a customer who authenticates and then closes the app has paid, but the session does not advance until someone calls `confirmPayment`.

1. In Stripe, add the endpoint `https://<your-server>/v1/webhooks/payments` with the events `payment_intent.amount_capturable_updated`, `payment_intent.succeeded`, `payment_intent.payment_failed` and `payment_intent.canceled`.
2. Pass its signing secret to the adapter: `new StripePaymentAdapter({ apiKey, webhookSecret })`.

The route is authenticated by its signature, not by `auth.verifyRequest`, and needs the unmodified request body. The server uses a webhook only as a prompt to read the payment back from the provider. When a transition is already leased or in flight, the route responds `200 { received: true, status: 'already_in_progress' }`. Refund and dispute events are ignored. The signature check needs Node.js crypto.

### Customer Profiles & Multi-IdP Identity Linking

Kinetik models customers independently from any single Identity Provider so accounts, order history, loyalty attributes, saved addresses, and PSP customer IDs (`cus_...`) stay intact when users link or migrate providers (Clerk, Auth0, Entra ID, Cognito, Supabase, Okta, or static tokens):

- **Canonical records (`@maetek/kinetik-core`):** `CustomerSchema` (`profile`, `status`, `attributes`, `paymentCustomers`, `savedAddresses`, `identities`) backed by `kinetik_customers` and `kinetik_customer_identities` (`PRIMARY KEY (tenant_id, provider, subject)`).
- **Web Crypto OIDC/JWKS (`@maetek/kinetik-server`):** `createOidcJwksVerifier()` verifies `RS256`/`ES256` JWTs via `globalThis.crypto.subtle` with zero external dependencies, `requireExpiration: true` by default (rejecting missing/non-finite `exp`), and JWKS caching + key-rotation refresh. Compose multiple providers with `createMultiIdpAuth({ storage, providers })` to JIT-provision and resolve `(provider, subject) → customerId`.
- **Automatic hydration & PSP forwarding:** Stored `customer.attributes` hydrate `customer.*` facts inside `POST /v1/quotes` without trusting client inputs, and `paymentCustomers.stripe` is forwarded as `paymentCustomerId` to `PaymentAdapter.createHold()` / `capture()`.
- **HTTP & SDK APIs:** Self-service `GET/PATCH /v1/customers/me` (`profile` & `savedAddresses` only; blocks `attributes`, `status`, `paymentCustomers`, `identities` with `403 FORBIDDEN_FIELD`) and `POST /v1/customers/me/payment-customer` (`client.ensurePaymentCustomer()`), admin `GET/POST/PATCH /v1/admin/customers` (`?status=&email=&provider=&query=&limit=&cursor=`), `POST/DELETE /v1/admin/customers/:id/identities`, and `POST /v1/admin/customers/:customerId/payment-customer` (`client.admin.ensurePaymentCustomer(customerId)`), `client.getMe()` / `client.updateMe()`, and React `useCustomer()`.

```ts
import {
  createKinetikServer,
  createMultiIdpAuth,
  createOidcJwksVerifier,
  createStaticTokenVerifier,
} from '@maetek/kinetik-server';

const server = createKinetikServer({
  storage,
  payments,
  eventBus,
  auth: createMultiIdpAuth({
    storage,
    providers: [
      createOidcJwksVerifier({
        provider: 'clerk',
        issuer: 'https://your-app.clerk.accounts.dev',
        jwksUri: 'https://your-app.clerk.accounts.dev/.well-known/jwks.json',
        defaultTenantId: 'tnt_demo',
      }),
      createStaticTokenVerifier({
        tokens: { admin_secret: { tenantId: 'tnt_demo', role: 'admin', subject: 'usr_admin' } },
      }),
    ],
  }),
});
```

### Inventory

Stock is tracked for `physical` products with `inventoryTracking: true`, per `fulfillmentConfig.sku` (or the product ID without one). Products with the same SKU share stock. Set the stock first: without it, nothing can be reserved.

```ts
await client.admin.setStock('AERO-RUN-001', 50);     // replaces the count, e.g. after a stocktake
await client.admin.adjustStock('AERO-RUN-001', 20);  // adds a delivery
await client.admin.getStock('AERO-RUN-001');         // { sku, onHand, reserved, available }
```

Then reserve before paying in the workflow. For most shops this is enough:

```ts
{ event: 'PAY', target: 'Paid', effects: [{ type: 'RESERVE_INVENTORY' }, { type: 'CAPTURE_PAYMENT' }] }
```

| Effect | What happens to the stock |
| --- | --- |
| `RESERVE_INVENTORY` | Holds the quoted quantity for `params.ttlSeconds` (default 15 minutes), or fails with `409 OUT_OF_STOCK`. The session shows the deadline as `context.inventoryReservedUntil`. |
| `CREATE_PAYMENT_HOLD` | Keeps the reservation until the payment is captured or released. |
| `CAPTURE_PAYMENT` | Checks the reservation again before charging, then marks the units as sold. |
| `RELEASE_PAYMENT_HOLD` | Lets the reservation lapse. Add `RELEASE_INVENTORY` to free it at once. |
| `RELEASE_INVENTORY` | Frees the units, or returns sold units to stock. Use it after `REFUND_PAYMENT` only if the goods come back. |
| `COMMIT_INVENTORY` | Marks the units as sold without a payment, e.g. for free orders. |

- **A declined payment** gives back stock that was reserved in the same transition.
- **3-D Secure:** customers have the default reservation time to authenticate. After that, if another customer needs the stock, the server cancels the waiting payment and frees it. A payment that has already gone through keeps its stock.
- **An authorized hold keeps its stock** until your workflow captures or releases it, even if the authorization expires at the provider.
- **Only workflows with `RESERVE_INVENTORY` are protected.** Tracked products are not reserved automatically.
- **Quantity comes from the quote.** Make sure your pricing rules multiply by it.
- **Variants** such as sizes need a product and SKU each.
- **Time-slot resources (`time_slot_resource`)** atomically enforce `capacityPerSlot`, `minBookingSlots`, and `maxBookingSlots` using canonical slot SKUs (`formatSlotSku(productId, slotStart)` = `slot:<productId>:<slotStart>`). Slot stock is lazily initialized on first reservation via `ensureStockOnHand()` (`ON CONFLICT DO NOTHING` in PostgreSQL), so concurrent bookings for the last spot never oversell. Missing `inputs.slotStart` or out-of-range quantities return `422 INVALID_SLOT_BOOKING`.

`GET /v1/catalog/products/:slug` returns `inventory: { inStock }` to customers for tracked physical goods, without the count. For `time_slot_resource` products, passing `?slotStart=<iso>` returns `inventory: { inStock, available, capacity, sku }`. Callers without credentials under `publicCatalog` always get `inventory: null` (see [Trust Model](#trust-model)).

### REST & SSE Endpoint Reference

All `/v1/*` routes except `GET /v1/health`, `GET /v1/health/live`, `POST /v1/quotes/estimate` (when `publicEstimates` is enabled, the default), `GET /v1/catalog/products/:slug` without an `Authorization` header (when `publicCatalog` is enabled; default off), and `POST /v1/webhooks/payments` require authentication. If `X-Kinetik-Tenant` is provided and does not match `auth.tenantId`, the server rejects with `403 TENANT_MISMATCH`.

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| `GET` | `/v1/health` | Public | Health check via `server.checkHealth()` / `StorageAdapter.checkHealth?()` returning `{ status: 'ok', timestamp }` or `503 STORAGE_UNHEALTHY` (`details.missingTables` / `details.missingColumns` when required tables or columns are missing, a timeout message when storage does not answer within `healthCheckTimeoutMs` (default `2000`, `0` disables), or sanitized `'Storage health check failed'` on other storage errors while forwarding the raw error/cause to `onError`). Use it as the readiness probe |
| `GET` | `/v1/health/live` | Public | Liveness probe: always `200` `{ status: 'ok', timestamp }` without touching storage. Use it for restart decisions, so a hung database does not restart every instance |
| `POST` | `/v1/admin/products` | `admin` | Create or update a `Product` (supports `If-Match` / `expectedVersion`, returns `ETag`, stamps `updatedAt`/`updatedBy`) |
| `GET` | `/v1/admin/products?activeOnly=true` | `admin`/`auditor` | List tenant products |
| `POST` | `/v1/admin/rulesets` | `admin` | Publish a `RuleSet` (supports `If-Match` / `expectedVersion`, returns `ETag`, stamps `createdAt`/`createdBy`) |
| `GET` | `/v1/admin/rulesets` | `admin`/`auditor` | List the latest version of each ruleset |
| `GET` | `/v1/admin/rulesets/:ruleSetId/versions` | `admin`/`auditor` | List immutable version history of a ruleset (newest first) |
| `GET` | `/v1/admin/rulesets/:ruleSetId/versions/:version` | `admin`/`auditor` | Fetch a specific historical ruleset version (returns `ETag`) |
| `POST` | `/v1/admin/workflows` | `admin` | Publish a `CheckoutWorkflow` (supports `If-Match` / `expectedVersion`, returns `ETag`, stamps `createdAt`/`createdBy`) |
| `GET` | `/v1/admin/workflows` | `admin`/`auditor` | List the latest version of each workflow |
| `GET` | `/v1/admin/workflows/:workflowId/versions` | `admin`/`auditor` | List immutable version history of a workflow (newest first) |
| `GET` | `/v1/admin/workflows/:workflowId/versions/:version` | `admin`/`auditor` | Fetch a specific historical workflow version (returns `ETag`) |
| `POST` | `/v1/admin/definitions/publish` | `admin` | Atomically publish `products`, `ruleSet`, and/or `workflow` with per-artifact concurrency options (`409 VERSION_CONFLICT` rolls back all writes) |
| `GET` | `/v1/admin/inventory` | `admin`/`auditor` | List stock levels |
| `GET` | `/v1/admin/inventory/:sku` | `admin`/`auditor` | Get one stock level |
| `PUT` | `/v1/admin/inventory/:sku` | `admin` | Set on-hand stock (`{ onHand }`) |
| `POST` | `/v1/admin/inventory/:sku/adjust` | `admin` | Add or remove stock (`{ delta }`; not idempotent) |
| `GET` | `/v1/admin/reconciliation` | `admin`/`auditor` | Dry-run reconciliation report (stuck pending transitions, expiring holds, shortfalls) |
| `POST` | `/v1/admin/reconciliation/run` | `admin` | Safely resume eligible stuck transitions inside `maxAutoResumeAgeHours` and return report |
| `POST` | `/v1/admin/sweep` | `admin` | Unified tenant sweep: fire due declarative state timeouts (`system:timeout`) and run interrupted-payment reconciliation |
| `GET` | `/v1/admin/reports/sessions` | `admin`/`auditor` | Server-side session totals and per-currency monetary aggregates including `tipMinor` (`?groupBy=operatorId\|productId\|status\|state\|day`, `?timeZone=` IANA identifier e.g. `America/Los_Angeles`, plus session & metadata filters; numeric offsets rejected with `400 INVALID_QUERY`) |
| `GET` | `/v1/operator/reports/sessions` | `operator`/`admin`/`system` | Operator self-report of per-currency session totals & breakdowns scoped to the caller (`?groupBy=`, `?timeZone=` IANA identifier; `403 FORBIDDEN` if an `operator` filters by `customerId` or another `operatorId`) |
| `POST` | `/v1/admin/sessions/:sessionId/replay` | `admin` | Deterministically replay a session's pinned quote/metered pricing and optionally diff against a candidate ruleset |
| `PATCH` | `/v1/admin/sessions/:sessionId/metadata` | `admin` | Merge or replace `session.metadata` (`mode: 'merge' \| 'replace'`, `null` deletes in merge mode; CAS-safe; `409 SESSION_TRANSITION_IN_PROGRESS` with `details.event` while a transition is unfinished; publishes `session.metadata_updated`) |
| `GET` | `/v1/admin/events/stream` | `admin`/`system`/`auditor` | Tenant-wide SSE stream (`?types=...`) with `Last-Event-ID` replay and compact `tenant.snapshot` fallback (final `stream.auth_expired` frame when the credential expires or is revoked) |
| `GET` | `/v1/operator/events/stream` | `operator`/`admin`/`system` | Operator-isolated SSE stream (`?types=...`) with `Last-Event-ID` replay, `tenant.snapshot` (with `quoteSummary` hydrated), `session.unavailable` on claim loss or replacement, and a final `stream.auth_expired` frame when the credential expires or is revoked |
| `GET` | `/v1/customers/me` | Any auth | Get authenticated customer profile (JIT-creates record for `customer` role if missing) |
| `PATCH` | `/v1/customers/me` | Any auth | Update `profile` and `savedAddresses` (`403 FORBIDDEN_FIELD` for server-managed fields) |
| `POST` | `/v1/customers/me/payment-customer` | Any auth | Ensure and persist a PSP customer record (`paymentCustomers.<provider>`) for the current customer |
| `GET` | `/v1/admin/customers` | `admin`/`auditor` | List/search tenant customers (`?status=&email=&provider=&query=&limit=&cursor=`) returning `{ customers, nextCursor }` |
| `POST` | `/v1/admin/customers` | `admin` | Create or replace a canonical `Customer` record |
| `GET` | `/v1/admin/customers/:customerId` | `admin`/`auditor` | Get a `Customer` by ID |
| `PATCH` | `/v1/admin/customers/:customerId` | `admin` | Update `status`, `profile`, `attributes`, `paymentCustomers`, or `savedAddresses` |
| `POST` | `/v1/admin/customers/:customerId/identities` | `admin` | Link an external `(provider, subject)` identity (`409 IDENTITY_CONFLICT` if taken) |
| `DELETE` | `/v1/admin/customers/:customerId/identities/:provider/:subject` | `admin` | Unlink an external identity from a customer |
| `POST` | `/v1/admin/customers/:customerId/payment-customer` | `admin` | Ensure and persist a PSP customer record for a specific customer |
| `GET` | `/v1/catalog/products/:slug` | Any auth (public with `publicCatalog`) | Fetch active product schema + linked workflow (`?slotStart=<iso>` for time-slot availability). Without an `Authorization` header under `publicCatalog`: reduced product, `workflow: null`, `inventory: null`, tenant from `X-Kinetik-Tenant` / `?tenantId=` / configured default (`400 MISSING_TENANT` otherwise) |
| `POST` | `/v1/quotes/estimate` | Public (opt-out) | Stateless anonymous pricing estimate without persisting a quote (`X-Kinetik-Tenant` or `body.tenantId`) |
| `POST` | `/v1/quotes` | Any auth | Evaluate pricing & persist expiring quote (`422 QUOTE_INELIGIBLE` if rejected) |
| `GET` | `/v1/quotes/:quoteId` | Any auth | Retrieve a stored quote (owning customer, authorized session operator, or `admin`/`system`/`auditor`) |
| `POST` | `/v1/checkout/sessions` | Any auth | Create session from `quoteId` or `productId` (supports `Idempotency-Key`, checks `QUOTE_EXPIRED`, back-office-writable `metadata` tags rejected with `403` for customers/operators, plus `resolveSessionMetadata` server hook for all sessions) |
| `GET` | `/v1/checkout/sessions` | Any auth | List tenant-scoped sessions (`?state=&states=&status=&customerId=&operatorId=&productId=&hasPendingTransition=&paymentStatus=&createdAfter=&createdBefore=&updatedAfter=&updatedBefore=&metadata.<k>=&excludeMetadata.<k>=&sortBy=updatedAt\|createdAt&limit=&cursor=`, max 20 metadata filter entries; returns `{ sessions, nextCursor }` with `quoteSummary` + `metrics` hydrated; customers pinned to own `userId`) |
| `GET` | `/v1/checkout/sessions/:sessionId` | Any auth | Get current session, `currentStep`, `availableTransitions` (`[]` for `auditor`), `pendingPayment`, and `quoteSummary` |
| `GET` | `/v1/checkout/sessions/:sessionId/audit` | Any auth | Export canonical quote-vs-charge audit record with SHA-256 digest and optional HMAC-SHA256 signature |
| `POST` | `/v1/checkout/sessions/:sessionId/payment/confirm` | Any auth | Finish a payment after the customer authenticated it |
| `POST` | `/v1/webhooks/payments` | Provider signature | Payment provider webhooks |
| `POST` | `/v1/checkout/sessions/:sessionId/events` | Any auth | Dispatch transition event (supports `Idempotency-Key` with `X-Idempotency-Replayed: true`, optional `clientTimestamp` with future-skew policy; `authorizeSession` receives `event` and the raw `payload`; the body is parsed before the session is loaded) |
| `POST` | `/v1/checkout/sessions/:sessionId/telemetry` | `operator`/`system`/`admin` | Publish live GPS telemetry (`coordinates`, `heading?`, `speedKmh?`, `etaSeconds?`, optional `clientTimestamp`; isolated via `saveSessionTelemetry?` without bumping `revision`, guarded by `requireAssignedOperator`) |
| `GET` | `/v1/checkout/sessions/:sessionId/stream` | Any auth | SSE stream pushing `session.snapshot` (with `quoteSummary` hydrated), `session.transitioned`, `session.metadata_updated`, `session.telemetry`, `dispatch.requested`, `payment.updated`, `notification.sent` (closes on live access revocation, and with a final `stream.auth_expired` frame when the credential expires or is revoked) |

### Response Envelopes & Error Mapping

- **Success:** `{ ok: true, data: T }`
- **Error:** `{ ok: false, error: { code, message, details?, issues? } }`
  - `400` invalid JSON / missing required field / `INVALID_QUERY` / `INVALID_CURSOR` / `INVALID_HEADER` / `MISSING_TENANT`
  - `401` `UNAUTHORIZED`
  - `402` `PAYMENT_FAILED` / `PAYMENT_ACTION_REQUIRED` / `PAYMENT_INCREMENT_UNAVAILABLE` / `PAYMENT_INCREMENT_DECLINED`
  - `403` `ADMIN_REQUIRED` / `OPERATOR_REQUIRED` / `READ_ONLY_ROLE` / `FORBIDDEN` / `TENANT_MISMATCH` / `UNAUTHORIZED_ACTOR` / `UNTRUSTED_PRICING_INPUT` / `RULESET_NOT_ALLOWED` / `WORKFLOW_NOT_ALLOWED` / `CUSTOMER_SUSPENDED` / `FORBIDDEN_FIELD`
  - `404` `NOT_FOUND` / `PRODUCT_NOT_FOUND` / `QUOTE_NOT_FOUND` / `SESSION_NOT_FOUND` / `STOCK_NOT_FOUND` / `CUSTOMER_NOT_FOUND`
  - `409` `DUPLICATE_SLUG` / `VERSION_CONFLICT` / `ILLEGAL_TRANSITION` / `TRANSITION_FROM_TERMINAL_STATE` / `TRANSITION_IN_PROGRESS` / `TRANSITION_PENDING` / `SESSION_CONFLICT` / `SESSION_TRANSITION_IN_PROGRESS` (metadata `PATCH` during an unfinished transition) / `REQUEST_IN_PROGRESS` / `OUT_OF_STOCK` / `INSUFFICIENT_STOCK` / `IDENTITY_CONFLICT` / `OPERATOR_ALREADY_ASSIGNED` / `OPERATOR_AT_CAPACITY`
  - `422` `VALIDATION_ERROR` / `QUOTE_INELIGIBLE` / `QUOTE_EXPIRED` / `GUARD_FAILED` / `INVALID_TRANSITION_PAYLOAD` (including a back-office `REFUND_PAYMENT` payload that carries a number but no `refundAmountMinor`) / `INVALID_INITIAL_CONTEXT` / `RESERVED_CONTEXT_KEY` / `IDEMPOTENCY_KEY_REUSED` / `MISSING_PAYMENT_AMOUNT` / `INVALID_QUOTE_TOTAL` / `INVALID_SLOT_BOOKING` / `NO_SHOW_WAIT_NOT_ELAPSED`
  - `500` `INTERNAL_ERROR` (sanitized message; raw error forwarded to `onError`) / `MISSING_CUSTOM_EFFECT_HANDLER` / `INVALID_CONFIG`
  - `502` `PAYMENT_CONFIGURATION_ERROR`
  - `503` `PAYMENT_INDETERMINATE` (retry the same event) / `STORAGE_UNHEALTHY` (returned by `GET /v1/health` with `details.missingTables` / `details.missingColumns` when required tables or columns are missing, with a timeout message after `healthCheckTimeoutMs`, or sanitized `'Storage health check failed'` on other storage errors while forwarding the raw error/cause to `onError`)

### Built-in & Custom Effect Execution

The server automatically runs emitted workflow effects sequentially and buffers emitted SSE events until the session state commit (or `onContextProgress` checkpoint) succeeds:
- `ASSIGN_OPERATOR` — sets `session.operatorId` atomically via CAS (and enforces `maxActiveSessionsPerOperator` with optional `operatorCapacityExcludeStates`/`operatorCapacityIncludeStates` filters via `CompareAndSaveSessionOptions.operatorClaim`, failing with `409 OPERATOR_AT_CAPACITY`). Supports both self-claim (`allowedActors` including `'operator'`) and central dispatch (`['system', 'admin']`).
- `UNASSIGN_OPERATOR` — atomically clears `session.operatorId` and `context.operatorId` via CAS (recording `previousOperatorId` in the executed effect details) so back-office workflows can release or reassign an active session.
- `CREATE_PAYMENT_HOLD`, `CAPTURE_PAYMENT` (adjusted capture from hold OR immediate charge), `RELEASE_PAYMENT_HOLD`
- `APPLY_CANCELLATION_POLICY` — enforces `product.fulfillmentConfig.cancellationPolicy` (`mode: 'cancel' | 'no_show'`, `noShowFeeMinor`, `noShowWaitSeconds`, `onEarlyNoShow?: 'release' | 'reject'`, `waitTimeSource?: 'server' | 'client_bounded'` defaulting to `'server'`, `maxClockDriftSeconds?: number` defaulting to `60`, `chargeActors`, `referenceState`). Rejects early no-show attempts with `422 NO_SHOW_WAIT_NOT_ELAPSED` when `onEarlyNoShow: 'reject'` fires before `noShowWaitSeconds`; otherwise writes the server-reserved `cancellationFeeMinor` and `cancellationFeeBasis` (`'client_bounded'` when a charged fee rested on phone timestamps, else `'server'`) and syncs `paymentIntents` (see [Recipe: Cancellation Fees](#recipe-cancellation-fees)).
- `COLLECT_PAYMENT_SHORTFALL` — charges any positive `paymentShortfallMinor` using a second `PaymentIntent` recorded in the multi-intent `context.paymentIntents` ledger. Supports 3-D Secure resumption and `params.onFailure?: 'fail' | 'record_shortfall'` (default `'fail'`). When `onRequiresAction: 'wait'` and `onFailure: 'record_shortfall'`, `requiresActionTimeoutSeconds` defaults to `900` seconds and timed-out challenges resolve safely under CAS lease.
- `REFUND_PAYMENT` — refunds across the `context.paymentIntents` ledger in LIFO order with per-intent CAS progress checkpoints (`__kinetikRefundProgress`). Partial refunds use `refundAmountMinor` in back-office event payloads (or `effect.params.amountMinor`). A refund transition may only take a number in its payload if its `payloadSchema` declares `refundAmountMinor`; otherwise publishing and `kinetik validate` fail with `REFUND_PAYLOAD_AMOUNT_KEY`. At runtime an `admin`/`system` payload that carries any numeric value but no `refundAmountMinor` is refused with `422 INVALID_TRANSITION_PAYLOAD` instead of refunding the whole charge; send no numbers for a full refund.
- `RECALCULATE_FINAL_QUOTE` — preserves `context.finalMetrics`, optionally merges operator metrics (`allowOperatorMetrics`) and server-computed `resolveFinalMetrics`, re-evaluates pricing with the quoted ruleset version and the quoted environment (skipping eligibility by default; pass `params: { enforceEligibility: true }` to enforce), and adds `tipMinor`. Metered usage is read from three payload keys only: `actualDistanceMiles` (sets `metrics.distanceMiles`), `actualDurationMinutes` (sets `metrics.durationMinutes`) and `actualMetrics` (an object merged into `metrics`). Any other name, such as `distanceMiles`, is ignored and the estimate is charged. The effect result reports `operatorMetricsApplied` and `operatorMetricsKeys`, and `kinetik validate` warns with `OPERATOR_METRICS_PAYLOAD_KEYS` (failing `--strict`) when a transition with `allowOperatorMetrics: true` declares a `payloadSchema` with none of the three.
- `EMIT_DISPATCH_EVENT`, `SEND_NOTIFICATION`
- `RESERVE_INVENTORY`, `COMMIT_INVENTORY`, `RELEASE_INVENTORY` (see [Inventory](#inventory))
- `CUSTOM`: invokes `customEffectHandlers[effect.params.name]` (missing handlers fail with HTTP `500 MISSING_CUSTOM_EFFECT_HANDLER` and roll back non-committed state):

```ts
const kinetik = createKinetikServer({
  storage,
  payments,
  eventBus,
  auth,
  customEffectHandlers: {
    awardLoyaltyPoints: async (ctx) => {
      const points = Math.floor(Number(ctx.session.context.finalTotalMinor ?? 0) / 100);
      return { awardedPoints: points };
    },
  },
});
```

---

## 5. Production & Custom Adapters

### PostgreSQL + PostGIS (`@maetek/kinetik-adapter-postgres`)

Works with any Drizzle `PgDatabase` driver (`node-postgres`, `postgres.js`, Neon, or PGlite for local/CI tests). Inventory needs interactive transactions, so use Neon's WebSocket driver (`neon-serverless`), not `neon-http`.

```ts
import {
  bootstrapKinetikSchema,
  kinetikSchema,
  PostgresStorageAdapter,
  stContainsPointSql,
  stWithinRadiusKmSql,
} from '@maetek/kinetik-adapter-postgres';
import { drizzle } from 'drizzle-orm/node-postgres';

const db = drizzle(process.env.DATABASE_URL!, { schema: kinetikSchema });
await bootstrapKinetikSchema(db); // Idempotent CREATE TABLE/INDEX IF NOT EXISTS

const storage = new PostgresStorageAdapter({ db });

// Optional PostGIS query helpers (require CREATE EXTENSION IF NOT EXISTS postgis;)
const insideFenceExpr = stContainsPointSql(pickup, polygon);
const nearbyExpr = stWithinRadiusKmSql(driverPoint, pickup, 2.5);
```

All tables (`kinetik_products`, `kinetik_rulesets`, `kinetik_ruleset_versions`, `kinetik_workflows`, `kinetik_workflow_versions`, `kinetik_quotes`, `kinetik_sessions`, `kinetik_session_telemetry`, `kinetik_customers`, `kinetik_customer_identities`, `kinetik_idempotency_keys`, `kinetik_stock`, `kinetik_reservations`, `kinetik_geofences`) use composite `(tenant_id, ...)` primary keys and map unique violation `23505` on `(tenant_id, slug)` to `DUPLICATE_SLUG`. `bootstrapKinetikSchema` also maintains `kinetik_sessions.state_timeout_at`, `kinetik_sessions.created_at` (backfilled from `payload->>'createdAt'` / `updated_at`), composite indexes `kinetik_sessions_timeout_idx`, `kinetik_sessions_tenant_updated_id_idx`, `kinetik_sessions_tenant_created_id_idx`, `kinetik_customers_tenant_updated_id_idx`, partial operator indexes `kinetik_sessions_active_operator_idx` / `kinetik_sessions_active_claiming_operator_idx` (enforcing `operatorClaim` under `pg_advisory_xact_lock`), and the additive `kinetik_session_telemetry` table (where `saveSessionTelemetry` acquires a `FOR SHARE` lock on `kinetik_sessions` to enforce `requireAssignedOperator`, `clearSessionTelemetry` removes stale snapshots on operator unassignment/change, and live GPS pings persist out-of-band without bumping `session.revision`). `PostgresStorageAdapter.publishDefinitions()` commits multi-artifact publishes in a single database transaction, and `PostgresStorageAdapter.checkHealth()` verifies all 14 tables via search_path-aware `to_regclass` and every column of the Drizzle schema on the tables that exist, reporting gaps as `StorageHealthResult.missingTables` and `missingColumns` (`"table.column"`, for example after an upgrade without `bootstrapKinetikSchema`). (`version` and `operatorId` live inside `definition` / `payload` JSONB.)

### Stripe PaymentIntents (`@maetek/kinetik-payment-stripe`)

```ts
import { StripePaymentAdapter } from '@maetek/kinetik-payment-stripe';

const payments = new StripePaymentAdapter({
  apiKey: process.env.STRIPE_SECRET_KEY!,
  // Both default to false so ordinary Stripe accounts never fail hold creation.
  // Enable only on IC+ accounts eligible for incremental auth / overcapture.
  autoIncrementAuthorization: false,
  allowOvercapture: false,
  onExceededHold: 'capture_authorized', // Default: capture hold & record paymentShortfallMinor; or 'fail' (HTTP 402)
});

// Verify Stripe webhook signatures cleanly:
const stripeEvent = payments.verifyWebhookEvent(
  rawBody,
  signatureHeader,
  process.env.STRIPE_WEBHOOK_SECRET!,
);
```

> **Stripe limits:** Incremental authorization and overcapture are **opt-in (`false` by default)** because ordinary Stripe accounts reject `request_incremental_authorization` / `request_overcapture` with HTTP 400 (`"not eligible for the requested card features"`), which Kinetik surfaces as HTTP `502 PAYMENT_CONFIGURATION_ERROR`. Non-card Stripe errors return sanitized messages with the raw Stripe error preserved on a non-enumerable `cause` property (forwarded to the server's `onError` hook); `verifyWebhookEvent` similarly throws sanitized `WEBHOOK_SIGNATURE_INVALID` (`"Invalid webhook signature."`) with the raw error attached on a non-enumerable `cause`. For standard accounts, leave both `false`, add a hold buffer on `CREATE_PAYMENT_HOLD` (e.g., `params: { holdBufferPercent: 20 }`), and chain `COLLECT_PAYMENT_SHORTFALL` after `CAPTURE_PAYMENT` (with `ensureCustomer` auto-provisioning `paymentCustomers.stripe`). Increases on IC+ accounts do **not** extend the standard hold window (~7 days for online cards). When `onExceededHold: 'capture_authorized'` caps a capture at the authorized amount, Kinetik persists `session.context.paymentShortfallMinor` and emits `shortfallMinor` on `payment.updated` SSE events so shortfalls are never silent. An indeterminate error (`PAYMENT_INDETERMINATE`) never triggers a lower-amount fallback.

### Implementing Custom Adapters

All three adapter contracts are exported as pure TypeScript interfaces from `@maetek/kinetik-core`:
- `StorageAdapter`: tenant-scoped CRUD for products, rulesets, workflows, quotes (with optional batch `getQuotesByIds?`), sessions (including `saveSessionTelemetry?` with `SaveSessionTelemetryOptions.requireAssignedOperator`, `clearSessionTelemetry?` for out-of-band clearing, `listSessions` and `listSessionsPage` with `metadata`/`excludeMetadata` filters and `sortBy: 'updatedAt' | 'createdAt'` cursor pagination, `dueTimeoutBefore`, and server-side `summarizeSessions` supporting `tipMinor`, `groupBy: 'operatorId' | 'productId' | 'status' | 'state' | 'day'`, and IANA `timeZone` validated via `isValidTimeZone`), customers (`listCustomersPage` with substring search & cursor pagination), idempotency records, optional `checkHealth?()`, and optional atomic `publishDefinitions?()`. `compareAndSaveSession` (accepting optional `CompareAndSaveSessionOptions` for atomic `operatorClaim` checks with `excludeStates`/`includeStates`) and `claimIdempotencyRecord` must be atomic across processes; payment safety depends on them. So must `applyReservation`, which should use `planReservation()` from `@maetek/kinetik-core`. `saveProduct`, `saveWorkflow`, and `saveRuleSet` should accept `SaveDefinitionOptions` (`planProductVersion`, `planWorkflowVersion`, `planRuleSetVersion`), and keep every earlier version for `listWorkflowVersions`/`getWorkflowVersion` and `listRuleSetVersions`/`getRuleSetVersion`.
- `PaymentAdapter`: `createHold`, `capture`, `releaseHold`, `refund`, `getPaymentIntent`, and optional `ensureCustomer` and `parseWebhook`. Return status `requires_action` when the customer must authenticate; see the interface comments for what that requires. Throw `KinetikError('PAYMENT_INDETERMINATE')` when the outcome is unknown.
- `EventBusAdapter`: `publish(event)`, `subscribe(tenantId, sessionId, handler): () => void`, optional `subscribeTenant(tenantId, handler): () => void` for admin/operator SSE streams, and optional `listTenantEventsAfter?(tenantId, lastEventId, options?)` returning `{ events, truncated }` for `Last-Event-ID` replay (`MemoryEventBusAdapter` accepts `{ maxRetainedEvents }`, default `2000`; swap for `@maetek/kinetik-eventbus-redis` when scaling horizontally).

### D. `@maetek/kinetik-eventbus-redis` (Horizontal SSE Scaling)

Each server instance holds one event-bus subscription per tenant stream and one per watched ride, however many clients are connected: all viewers of a ride on an instance share that subscription and a single session read per event, and each viewer still gets its own access check.

Works with any `ioredis`-compatible client out of the box (zero driver lock-in, zero `process.env` reads), or wrap a `node-redis` v4/v5 subscriber with `createNodeRedisSubscriberAdapter`:

```ts
import {
  RedisEventBusAdapter,
  createNodeRedisSubscriberAdapter,
} from '@maetek/kinetik-eventbus-redis';
import Redis from 'ioredis';

const publisher = new Redis(redisUrl);
const subscriber = publisher.duplicate();
const eventBus = new RedisEventBusAdapter({ publisher, subscriber });

// For node-redis v4/v5:
// const eventBus = new RedisEventBusAdapter({
//   publisher,
//   subscriber: createNodeRedisSubscriberAdapter(rawSubscriber),
// });
```

Channels are URI-encoded (`{prefix}:{tenantId}:{sessionId}` plus tenant channels via `subscribeTenant` for `GET /v1/admin/events/stream` and `GET /v1/operator/events/stream`, with dual-publish and collision protection), verified against incoming payloads to prevent cross-tenant spoofing, and reference-counted with serialized async subscribe/unsubscribe reconciliation. When `publisher` exposes `xadd`/`xrange` (`xrange(key, start, end)`, typed directly against `ioredis` v5/v6 without extra variadic args), `RedisEventBusAdapter` also records tenant events in Redis Streams (capped by `maxStreamLength`, default `2000`) to serve gap-free `Last-Event-ID` replay.

---

## 6. Frontend & Tauri v2 Client Development

### A. `@maetek/kinetik-client`

Isomorphic SDK built purely on Web-Standard `fetch`, `ReadableStream`, and `TextDecoder`.

```ts
import { createKinetikClient, KinetikClientError } from '@maetek/kinetik-client';

const client = createKinetikClient({
  baseUrl: 'https://api.kinetik.build',
  tenantId: 'tnt_metroride',
  getAuthToken: async () => secureVault.get('auth_token'),
});

// Auto-reconnecting SSE stream with exponential backoff & Last-Event-ID
const subscription = client.subscribeSession(sessionId, {
  onEvent: (event) => console.log(event.type, event.data),
  onStateChange: (state) => console.log('SSE:', state), // connecting | open | reconnecting | closed
  onError: (err) => console.error(err),
});

// Clean up when unmounting:
subscription.close();
await subscription.done;
```

`createSession()` and `dispatchEvent()` automatically attach a UUID `Idempotency-Key` header if you do not supply one explicitly.

When the credential a stream was opened with expires or is revoked, the server sends a final `stream.auth_expired` event (`data.reason: 'expired' | 'revoked'`) and closes the stream. The subscription delivers it to `onEvent`, then reconnects like after any dropped connection: it calls `getAuthToken` again and resumes from the last real event id. Return a fresh token from `getAuthToken` rather than a cached one.

A back-office tag (`PATCH /v1/admin/sessions/:sessionId/metadata`) publishes `session.metadata_updated` with `data: { metadata, changedKeys, mode, actorId, actorRole }` on the admin stream, the ride stream, and the operator stream for rides the operator may access. It is not written to the session history or the audit record; persist it from the admin stream if you need a durable trail. `useCheckoutSession` reloads the session on it. `useCheckoutSessions` lists do not refresh by themselves: call `refresh()` from a `useTenantEvents` / `useOperatorEvents` `onEvent` callback (or use `pollIntervalMs`).

Use `client.listSessions({ state, states, status, productId, paymentStatus, hasPendingTransition, createdAfter, createdBefore, updatedAfter, updatedBefore, metadata, excludeMetadata, sortBy, limit, cursor })` for operator dispatch queues or customer trip history, `client.admin.getSessionReport({ groupBy, timeZone, ...filters })` and `client.getOperatorSessionReport({ groupBy, timeZone, ...filters })` for server-side per-currency totals (including `tipMinor` and IANA `timeZone` day bucketing), `client.createSession({ ..., metadata })` and `client.admin.updateSessionMetadata(sessionId, { metadata, mode })` for back-office tags, `client.admin.publishDefinitions({ products, ruleSet, workflow })` for atomic multi-artifact publishing, `client.getQuote(quoteId)` to hydrate quotes, `client.estimateQuote(...)` (or `useQuote(..., { estimateOnly: true })`) for anonymous price previews, `client.admin.sweep()` to run tenant sweeps, `client.subscribeTenantEvents({ onEvent, types })` for admin live monitoring and `client.subscribeOperatorEvents({ onEvent, types })` for operator-isolated live streams (both with `Last-Event-ID` replay and `idleTimeoutMs`, default `45_000`ms, resetting on `: keep-alive` comments; SSE subscriptions stop retrying automatically on terminal `403`/`404` authorization failures), and `createOfflineCommandQueue` / `createTauriOfflineQueueBridge` / `isTauriRuntime` / `flushOfflineQueue` / `classifyOfflineSyncError` for offline-resilient operator sync (`flushOfflineQueue` returns `flushedCommands` in FIFO order, forwards `clientTimestamp` from `command.createdAt`, treats non-Kinetik proxy errors `INVALID_RESPONSE`/`REQUEST_FAILED` as transient, never retries a transition refused with `422 NO_SHOW_WAIT_NOT_ELAPSED` — it removes that one step, reports it in `dropped`, and keeps sending the session's later transitions and telemetry — and scopes permanent session drops to `kind === 'transition'`). In React apps, use `useCheckoutSessions({ state, states, status, productId, hasPendingTransition, paymentStatus, createdAfter, createdBefore, updatedAfter, updatedBefore, metadata, excludeMetadata, sortBy, limit, cursor, pollIntervalMs })` — forwarding canonicalized `metadata`/`excludeMetadata` filters and returning `{ sessions, nextCursor, hasMore, isLoading, isLoadingMore, error, refresh, loadMore }`; `refresh()` and `pollIntervalMs` re-read every page loaded with `loadMore()` (in requests of up to 100 rows), and changing a filter, `limit`, `sortBy` or `cursor` resets to page one — `useOperatorEvents` / `useTenantEvents` for live SSE event streams, `useQuote` (which clears stale quotes synchronously when inputs change), and `useCheckoutSession` (which hydrates `quoteSummary` including `quoteSummary.metrics` from `session.snapshot`, exposes `reconnect()`, automatically reopens closed streams after successful `refetch()`, reloads on reconnect snapshot drift, and clears stream errors without wiping action errors).

For customer profiles, PSP customer provisioning, and saved addresses, use `client.getMe()` / `client.updateMe({ profile, savedAddresses })` / `client.ensurePaymentCustomer()`, admin search & identity linking via `client.admin.listCustomers({ query, cursor })` and `client.admin.linkCustomerIdentity(customerId, { provider, subject })`, and `useCustomer()` from `@maetek/kinetik-react`.

```ts
// Daily reports in a tenant's IANA time zone + CAS-safe admin metadata patching + atomic publish
const dayReport = await admin.admin.getSessionReport({
  groupBy: 'day',
  timeZone: 'America/Los_Angeles',
});

await admin.admin.updateSessionMetadata(sessionId, {
  metadata: { dispatchZone: 'downtown', priority: true, obsoleteTag: null },
  mode: 'merge',
});

await admin.admin.publishDefinitions({
  products: [{ product, options: { expectedVersion: product.version } }],
});

void dayReport;
```

### B. `@maetek/kinetik-react` & `@maetek/kinetik-ui`

```tsx
import { KinetikProvider, useProduct, useQuote } from '@maetek/kinetik-react';
import {
  CheckoutOrchestrator,
  DynamicProductConfigurator,
  QuoteReceiptCard,
} from '@maetek/kinetik-ui';

export function BookingFlow({ sessionId }: { sessionId?: string }) {
  const { product } = useProduct('metroride-standard');
  const [inputs, setInputs] = useState<Record<string, unknown>>({});
  const { breakdown, rejections, isLoading } = useQuote('metroride-standard', inputs, {
    debounceMs: 250,
    enabled: Boolean(product) && !sessionId,
  });

  if (sessionId) {
    return (
      <CheckoutOrchestrator
        sessionId={sessionId}
        customStepComponents={{
          live_fulfillment: ({ latestTelemetry }) => (
            <MyCustomMap telemetry={latestTelemetry} />
          ),
        }}
      />
    );
  }

  return (
    <>
      {product && (
        <DynamicProductConfigurator product={product} onChange={setInputs} />
      )}
      <QuoteReceiptCard
        breakdown={breakdown}
        rejections={rejections}
        isLoading={isLoading}
      />
    </>
  );
}
```

#### Base Stylesheet & Commerce Component Features (`@maetek/kinetik-ui`)

- Import the optional base stylesheet (`import '@maetek/kinetik-ui/styles.css'`) alongside `@maetek/kinetik-tokens/tokens.css` for ready-made `--kinetik-*` styling (`"sideEffects": ["*.css"]` preserves CSS imports during tree-shaking).
- `<KinetikTargetProvider brand={{ primary, foreground }}>` overrides `--kinetik-color-brand-primary` and `--kinetik-color-brand-foreground` (automatically selecting a contrasting foreground when omitted), while `@maetek/kinetik-tokens` scopes target presets with `:not([data-kinetik-component])` so nested primitives inherit brand overrides.
- `<DynamicProductConfigurator />` supports controlled `values` (with synchronous update batching), `customFieldComponents` (matched by field key, `x-kinetik-widget`, or `format`), leaves unpicked `coordinates`/`map_pin` fields `undefined` so required validation works accurately, and accepts `hideSubmit` and `formId` so you can drop the built-in submit button and submit from your own `<button type="submit" form={formId}>`.
- `<CheckoutOrchestrator />` passes `pendingPayment` to custom step components, disables payment submission while verification is pending or no payment method is available (apps must supply `defaultPaymentMethodId`, `renderPaymentMethod`, or `showPaymentMethodInput`; there is no `'pm_default_card'` fallback, and missing methods render `labels.missingPaymentMethod`), displays `labels.totalPrefix ?? 'Total'` until payment is captured (switching to `labels.totalChargedPrefix ?? 'Total charged'` once captured), humanizes screaming-snake event names (`transition.label ?? labels.transitions[event] ?? humanizeEvent(event)`), and exposes `defaultPaymentMethodId`, `showPaymentMethodInput` (default `false`), `showRawTelemetry`, `renderPaymentMethod`, `labels.paymentMethodSummary`, `labels.missingPaymentMethod`, `labels.totalPrefix`, `labels.totalChargedPrefix`, and `labels.stateNames`.
- `<QuoteReceiptCard />` renders subtotal (`data-kinetik-summary="subtotal"`) before `fees_and_taxes` (`data-kinetik-line-items="fees_and_taxes"`) and final total, hides internal rejection codes by default (`showRejectionCodes = false`, preserving `data-kinetik-rejection`), and accepts `emptyMessage` / `loadingMessage`.
- `<Kinetik.Page />` accepts `hideSidebarLabel` / `showSidebarLabel` and styles its toggle button with shared secondary button token styling (`KINETIK_SECONDARY_BUTTON_STYLE` + `--kinetik-color-brand-primary` accent border).
- `<Kinetik.StatusBanner />` accepts `queuedLabel` (default `'queued'`) with a `whiteSpace: 'nowrap'` count badge, and styles its action button with the shared secondary button style (`KINETIK_SECONDARY_BUTTON_STYLE`).
- `<Kinetik.Action />` uses `--kinetik-color-brand-foreground` (WCAG AA `>= 4.5:1` across all targets and themes, with a `:root` default), accepts `type="submit"`, and supports optional `onClick`.
- `<Kinetik.Sheet />` uses native `<dialog>.showModal()` (with backdrop click, `Escape`, and customizable `closeLabel`, default `'Close'`) on `mobile` (safe-area bottom drawer overriding browser `dialog:modal` `top`/`maxWidth` with `top: 'auto'`, `maxWidth: '100%'`, safe-area `maxHeight`, and `overflowY: 'auto'`) and `web` (centered modal, `aria-modal="true"`), and renders a non-modal `<aside role="region">` on `desktop`.
- `<Kinetik.DataGrid />` moves real DOM focus with `ArrowDown`/`ArrowUp`, ignores `Enter`/`Space`/clicks originating inside inner interactive controls (`button`, `a`, `input`, `select`, `textarea`), applies secondary button token styling to action controls, inherits header typography on sortable column header buttons, and takes a controlled `selectedRowKey` (update it from `onRowSelect`): the matching row is highlighted and exposed with `aria-current="true"` and `data-kinetik-selected="true"`.

#### Target-Adaptive Primitives & Layout Archetypes (`@maetek/kinetik-ui`)

Use `<KinetikTargetProvider>` and the `Kinetik.*` namespace to render one component tree that adapts across `web`, `desktop`, and `mobile` targets using `@maetek/kinetik-tokens`:

```tsx
import { Kinetik } from '@maetek/kinetik-ui';

export function DispatchScreen({ rows }: { rows: { id: string; status: string }[] }) {
  return (
    <Kinetik.TargetProvider target="mobile" theme="light">
      <Kinetik.Page title="Dispatch Queue" sidebar={<nav>Filters</nav>}>
        <Kinetik.StatusBanner
          status="offline"
          message="Working offline"
          pendingQueueCount={3}
        />
        <Kinetik.DataGrid
          data={rows}
          columns={[{ key: 'status', header: 'Status', sortable: true }]}
          getRowKey={(row) => row.id}
          swipeActions={[{ id: 'accept', label: 'Accept', onSelect: () => {} }]}
        />
        <Kinetik.Action label="Go Online" fab onClick={() => {}} />
      </Kinetik.Page>
    </Kinetik.TargetProvider>
  );
}
```

For CLIs and build checks that run without React, import the zero-React Zod archetype validator from `@maetek/kinetik-ui/archetypes`:

```ts
import {
  REFERENCE_SCREEN_ARCHETYPES,
  safeValidateScreenArchetype,
} from '@maetek/kinetik-ui/archetypes';

const result = safeValidateScreenArchetype(REFERENCE_SCREEN_ARCHETYPES.operatorMobile);
if (!result.valid) {
  console.error(result.issues);
}
```

### C. Tauri v2 Architecture & Rust Offline Queue

All three reference Tauri v2 apps follow unified desktop + mobile conventions:
- **Reverse-domain bundle IDs:** `build.kinetik.customer`, `build.kinetik.operator`, `build.kinetik.studio`.
- **Platform-scoped capabilities (`src-tauri/capabilities/`):** `default.json` (base IPC), `mobile.json` (`iOS`/`android`), `desktop.json` (`macOS`/`windows`/`linux`).
- **`PlatformBridge` (`apps/customer-app/src/platform/bridge.ts`):** Wraps location, secure vault IPC commands, and payment sheet callbacks so the React UI runs seamlessly in both Tauri WebViews and standard browsers (`vite dev`).
- **Offline Command Queue (`crates/tauri-plugin-kinetik`):** Atomic JSON-persisted FIFO queue with `build.rs` and `permissions/default.toml` (`"kinetik:default"` capability in `src-tauri/capabilities/default.json`), registered via `.plugin(tauri_plugin_kinetik::init())` and exposing:
  - `plugin:kinetik|enqueue_command` (deduplicated by `idempotencyKey`)
  - `plugin:kinetik|list_commands`
  - `plugin:kinetik|ack_command`
  - `plugin:kinetik|record_command_attempt` (increments `attempts` and persists `lastError`)
  - `plugin:kinetik|clear_commands`
  - `plugin:kinetik|get_queue_status` (returns `QueueStatus` with `persistent` and `recoveryNotice` after corrupt-file recovery)

  Because `kinetik://offline-queue-recovered` emits during Tauri plugin `setup()` before WebView JS listeners exist (Rust-side listeners registered before plugin init can still observe the event), frontend apps **MUST** call `bridge.getQueueStatus()` (or `invoke('plugin:kinetik|get_queue_status')`) on mount and inspect `status.recoveryNotice`.

  Use `createOfflineCommandQueue`, `createTauriOfflineQueueBridge(invoke)`, `isTauriRuntime()`, and `flushOfflineQueue(queue, client)` from `@maetek/kinetik-client` (delegated by `apps/operator-app/src/offline/queue.ts`) to replay queued transitions and telemetry strictly in FIFO order when connectivity returns — returning `flushedCommands` (cloned in FIFO order) alongside `flushed`, forwarding `clientTimestamp` from `command.createdAt`, treating non-Kinetik proxy errors as transient, and dropping only the offending session's remaining commands on permanent `transition` rejections without blocking other sessions. A transition refused with `422 NO_SHOW_WAIT_NOT_ELAPSED` is the exception: `flushOfflineQueue` never retries it. It removes that one step from the queue, reports it in `dropped`, and keeps sending the later transitions and telemetry of the same session. Your app must tell the driver the no-show was refused, and queue a new one only if they tap No-show again.

---

## 7. Recipes

Task-focused guides built with `@maetek/kinetik-*` packages. Every snippet uses integer minor units (`amountMinor`) and pure domain contracts.

### Recipe: Surge Pricing

Apply a peak-hour multiplier during rush hours (7–9 am and 5–7 pm) and inspect `quote.trace` to explain why the final price changed.

```ts
import { evaluatePricing, type RuleSet } from '@maetek/kinetik-core';

const ruleSet: RuleSet = {
  id: 'rs_surge_demo',
  tenantId: 'tnt_demo',
  name: 'City Surge Pricing',
  version: 1,
  currency: 'USD',
  roundingMode: 'half_even',
  rules: [
    {
      id: 'base_rate',
      name: 'Base + Distance',
      phase: 'base_rate',
      priority: 10,
      enabled: true,
      conditions: {},
      actions: [
        { type: 'add_fixed', code: 'BASE', label: 'Base fare', amountMinor: 350 },
        {
          type: 'add_per_unit',
          code: 'DIST',
          label: 'Distance ($1.75/mi)',
          fact: 'metrics.distanceMiles',
          rateMinor: 175,
        },
      ],
    },
    {
      id: 'mod_peak_surge',
      name: 'Peak-hour 1.35x surge',
      phase: 'modifiers',
      priority: 10,
      enabled: true,
      conditions: {
        any: [
          // `between` includes both ends and hourOfDay is a whole hour:
          // [7, 8] covers 7:00–8:59 and [17, 18] covers 17:00–18:59.
          { fact: 'env.hourOfDay', operator: 'between', value: [7, 8] },
          { fact: 'env.hourOfDay', operator: 'between', value: [17, 18] },
        ],
      },
      actions: [
        {
          type: 'multiply_subtotal',
          code: 'PEAK_SURGE',
          label: 'Peak-hour surge (1.35x)',
          factor: 1.35,
        },
      ],
    },
  ],
};

const quote = evaluatePricing(
  product,
  { quantity: 1, inputs: {}, metrics: { distanceMiles: 4 } },
  { timestamp: '2026-12-24T18:00:00Z', hourOfDay: 18 },
  ruleSet,
);

// Inspect which rules fired and the exact subtotal delta:
for (const entry of quote.trace) {
  console.log(entry.phase, entry.ruleName, entry.matched, entry.subtotalAfterMinor - entry.subtotalBeforeMinor);
}
```

- Using `roundingMode: 'half_even'` (banker's rounding) keeps fractional minor-unit multipliers deterministic across runtimes.
- Every rule in `modifiers` and `fees_and_taxes` records `subtotalBeforeMinor`, `subtotalAfterMinor`, and `lineItemsAdded` inside `quote.trace`.

### Recipe: Deposits & Payment Holds

Hold a quoted estimate (with an optional buffer) before work begins, then capture the actual final amount after fulfillment.

```ts
import { StripePaymentAdapter } from '@maetek/kinetik-payment-stripe';

const payments = new StripePaymentAdapter({
  apiKey: process.env.STRIPE_SECRET_KEY!,
  // Defaults to false so ordinary Stripe accounts never fail hold creation.
  // Set true only on IC+ accounts eligible for incremental auth / overcapture.
  autoIncrementAuthorization: false,
  allowOvercapture: false,
  // 'capture_authorized' captures the hold & records paymentShortfallMinor;
  // 'fail' returns HTTP 402 (PAYMENT_INCREMENT_UNAVAILABLE / PAYMENT_INCREMENT_DECLINED)
  onExceededHold: 'capture_authorized',
});
```

On your workflow's authorization transition, configure `holdBufferPercent` on `CREATE_PAYMENT_HOLD` so small overruns capture without requiring an authorization increase, and chain `COLLECT_PAYMENT_SHORTFALL` after `CAPTURE_PAYMENT` to collect any remaining `paymentShortfallMinor` via a second `PaymentIntent` on standard Stripe accounts:

```ts
const authorizeTransition = {
  event: 'AUTHORIZE_PAYMENT',
  target: 'PreAuthHold',
  allowedActors: ['customer'],
  effects: [
    {
      type: 'CREATE_PAYMENT_HOLD',
      params: { holdBufferPercent: 20 }, // Ceiling-rounded: $23.68 quote -> $28.42 hold
    },
  ],
};
```

> **Stripe limits:** Incremental authorization and overcapture are opt-in (`false` by default) because ordinary Stripe accounts reject them with HTTP 400 (`502 PAYMENT_CONFIGURATION_ERROR`). Increases on IC+ accounts do not extend the standard ~7-day card hold window. Disclose temporary hold buffers to customers, and monitor `session.context.paymentShortfallMinor` (also emitted as `shortfallMinor` on `payment.updated` SSE events) whenever `onExceededHold: 'capture_authorized'` caps a capture. An indeterminate error (`PAYMENT_INDETERMINATE`) never falls back to a lower capture amount.

### Recipe: Cancellation Fees

Charge a cancellation or no-show fee directly from your product's `fulfillmentConfig.cancellationPolicy` using the built-in `APPLY_CANCELLATION_POLICY` effect. It measures elapsed time strictly against the authoritative server `timestamp`, caps charges at `authorizedAmountMinor`, updates `paymentIntents`, `paymentStatus`, `capturedAmountMinor`, and the server-reserved `cancellationFeeMinor`, emits `payment.updated`, and stays compatible with subsequent `REFUND_PAYMENT` transitions.

```ts
import type { OnDemandService, WorkflowTransition } from '@maetek/kinetik-core';

const rideServiceProduct: OnDemandService = {
  id: 'prod_ride_city',
  tenantId: 'tnt_acme',
  slug: 'ride-city',
  name: 'City Ride',
  version: 1,
  baseCurrency: 'USD',
  active: true,
  archetype: 'on_demand_service',
  inputSchema: { type: 'object', properties: {} },
  fulfillmentConfig: {
    requiresOperatorMatch: true,
    requiresOriginDestination: true,
    supportsLiveMetering: true,
    cancellationPolicy: {
      freeWindowSeconds: 120,
      feeMinor: 500, // $5.00 customer cancellation fee after 2 min
      noShowFeeMinor: 800, // $8.00 rider no-show fee (defaults to feeMinor when omitted)
      noShowWaitSeconds: 300, // Wait 5 min in the current state before charging a no-show fee
    },
  },
};

const cancellationTransitions: WorkflowTransition[] = [
  {
    event: 'CANCEL',
    target: 'Cancelled',
    allowedActors: ['customer', 'operator', 'admin'],
    // Defaults: mode: 'cancel', chargeActors: ['customer']
    effects: [{ type: 'APPLY_CANCELLATION_POLICY' }],
  },
  {
    event: 'NO_SHOW',
    target: 'NoShow',
    allowedActors: ['operator', 'admin'],
    // Defaults in no_show mode: charges all actors once noShowWaitSeconds has elapsed
    effects: [{ type: 'APPLY_CANCELLATION_POLICY', params: { mode: 'no_show' } }],
  },
];
```

- `mode: 'cancel'` (default) releases the hold when `elapsedSeconds <= freeWindowSeconds` or when triggered by an actor not in `chargeActors` (default `['customer']`). It anchors elapsed time at the most recent `CREATE_PAYMENT_HOLD` transition (or `params.referenceState` when specified).
- `mode: 'no_show'` charges `noShowFeeMinor ?? feeMinor` even when triggered by an `operator` or `admin`, anchored at entry into the state where `NO_SHOW` was dispatched (or `params.referenceState`). When `noShowWaitSeconds` is set and has not elapsed yet, `onEarlyNoShow: 'release'` (default) releases the hold with `cancellationFeeMinor: 0`, whereas `onEarlyNoShow: 'reject'` aborts with HTTP `422 NO_SHOW_WAIT_NOT_ELAPSED` without releasing the hold.
- For offline-queued `NO_SHOW` transitions, `APPLY_CANCELLATION_POLICY` defaults to `waitTimeSource: 'server'` and supports opt-in `waitTimeSource: 'client_bounded'` with `maxClockDriftSeconds` (default `60`, max `300`) when bounded offline `clientTimestamp` values show the operator waited after entering the reference state. `flushOfflineQueue` never retries a `NO_SHOW` refused with `422 NO_SHOW_WAIT_NOT_ELAPSED`: it removes that one step, reports it in `dropped`, and keeps sending the session's later transitions and telemetry.

  > **Warning — `client_bounded` trusts the phone.** Phone timestamps are claims, not proof. A modified app can backdate the arrival and charge the no-show fee without waiting. When a fee was charged on that basis, the session context carries `cancellationFeeBasis: 'client_bounded'` (otherwise `'server'`); it is a reserved context key, so only the server can write it. Review such fees against the recorded positions before treating them as final, or keep the default `waitTimeSource: 'server'`.
- You can override `freeWindowSeconds`, `feeMinor`, `noShowFeeMinor`, `noShowWaitSeconds`, `onEarlyNoShow`, `waitTimeSource`, `maxClockDriftSeconds`, `chargeActors`, and `referenceState` per transition in `effect.params`. Because `APPLY_CANCELLATION_POLICY` is an external effect, Kinetik journals and executes it with a deterministic `idempotencyKey`.

If you need bespoke fee math (for example, dynamic tiers or external waivers), register a `CUSTOM` effect handler on `createKinetikServer` and make sure it updates `paymentIntents`, `paymentStatus`, `capturedAmountMinor`, and `cancellationFeeMinor` and emits `payment.updated` so audits and later `REFUND_PAYMENT` effects stay consistent:

```ts
import type { PaymentIntentRecord, SessionPaymentEntry } from '@maetek/kinetik-core';
import { createKinetikServer } from '@maetek/kinetik-server';

function updateLedger(context: Record<string, unknown>, record: PaymentIntentRecord): void {
  const existing = Array.isArray(context.paymentIntents)
    ? (context.paymentIntents as SessionPaymentEntry[])
    : [];
  context.paymentIntents = existing.map((entry) =>
    entry.paymentIntentId === record.id
      ? {
          ...entry,
          status: record.status,
          authorizedAmountMinor: record.authorizedAmountMinor,
          capturedAmountMinor: record.capturedAmountMinor,
          refundedAmountMinor: record.refundedAmountMinor,
          updatedAt: record.updatedAt,
        }
      : entry,
  );
}

const server = createKinetikServer({
  storage,
  payments,
  eventBus,
  auth,
  customEffectHandlers: {
    cancel_with_policy: async ({
      tenantId,
      session,
      effect,
      payments: pmt,
      eventBus: bus,
      generateId,
      timestamp,
      idempotencyKey,
    }) => {
      const paymentIntentId = String(session.context.paymentIntentId ?? '');
      if (!paymentIntentId) {
        session.context.cancellationFeeMinor = 0;
        return { action: 'skipped', reason: 'no_payment_intent', cancellationFeeMinor: 0 };
      }

      const mode = effect.params?.mode === 'no_show' ? 'no_show' : 'cancel';
      const lastEntry = session.history[session.history.length - 1];
      const holdEntry = session.history.find((entry) => entry.toState === 'PreAuthHold');
      const anchor = holdEntry?.timestamp ?? session.createdAt;
      const elapsedSeconds = Math.max(0, (Date.parse(timestamp) - Date.parse(anchor)) / 1000);

      const freeWindowSeconds = 120;
      const feeMinor = mode === 'no_show' ? 800 : 500;
      const authorizedAmountMinor =
        typeof session.context.authorizedAmountMinor === 'number'
          ? session.context.authorizedAmountMinor
          : feeMinor;
      const chargeMinor = Math.min(feeMinor, authorizedAmountMinor);
      const shouldCharge =
        chargeMinor > 0 &&
        (mode === 'no_show' ||
          (lastEntry?.actor.role === 'customer' && elapsedSeconds > freeWindowSeconds));

      if (!shouldCharge) {
        const released = await pmt.releaseHold({
          tenantId,
          sessionId: session.id,
          paymentIntentId,
          idempotencyKey: idempotencyKey ? `${idempotencyKey}:release` : undefined,
          reason: 'cancelled_within_free_window',
        });
        updateLedger(session.context, released);
        session.context.paymentStatus = released.status;
        session.context.cancellationFeeMinor = 0;
        await bus.publish({
          id: generateId('evt'),
          type: 'payment.updated',
          tenantId,
          sessionId: session.id,
          timestamp,
          data: {
            paymentIntentId: released.id,
            status: released.status,
            cancellationFeeMinor: 0,
            currency: released.currency,
          },
        });
        return { action: 'released', mode, cancellationFeeMinor: 0 };
      }

      const captured = await pmt.capture({
        tenantId,
        sessionId: session.id,
        paymentIntentId,
        amountMinor: chargeMinor,
        currency: String(session.context.currency ?? 'USD'),
        idempotencyKey: idempotencyKey ? `${idempotencyKey}:cancel_fee` : undefined,
      });
      updateLedger(session.context, captured);
      session.context.paymentStatus = captured.status;
      session.context.capturedAmountMinor = captured.capturedAmountMinor;
      session.context.cancellationFeeMinor = captured.capturedAmountMinor;
      await bus.publish({
        id: generateId('evt'),
        type: 'payment.updated',
        tenantId,
        sessionId: session.id,
        timestamp,
        data: {
          paymentIntentId: captured.id,
          status: captured.status,
          capturedAmountMinor: captured.capturedAmountMinor,
          cancellationFeeMinor: captured.capturedAmountMinor,
          currency: captured.currency,
        },
      });
      return {
        action: 'charged_fee',
        mode,
        cancellationFeeMinor: captured.capturedAmountMinor,
      };
    },
  },
});
```

Reference the handler inside your workflow's `CANCEL` or `NO_SHOW` transition with `effects: [{ type: 'CUSTOM', params: { name: 'cancel_with_policy' } }]` (or `params: { name: 'cancel_with_policy', mode: 'no_show' }`). Because `CUSTOM` is classified as an external effect, Kinetik journals and executes it with a deterministic `idempotencyKey`.

### Recipe: 3-D Secure Authentication

Handle cards that require strong customer authentication (SCA / 3-D Secure) without losing session state or duplicating charges.

1. Configure `webhookSecret` on `StripePaymentAdapter` so Stripe can notify `/v1/webhooks/payments` once the customer finishes authenticating.
2. When `client.dispatchEvent(sessionId, { event: 'AUTHORIZE_PAYMENT', payload: { paymentMethodId } })` rejects with HTTP `402` (`code: 'PAYMENT_ACTION_REQUIRED'`), read `pendingPayment.clientSecret` from `GET /v1/checkout/sessions/:id` (only the owning customer ever receives `clientSecret`; it is never persisted or logged).
3. Complete the challenge client-side with Stripe.js and finalize via `client.confirmPayment(sessionId)` (even when authentication fails, so the failed hold is cleared). To abandon an untouched challenge and try another card or cancel, simply dispatch the next event (`{ event: 'AUTHORIZE_PAYMENT', payload: { paymentMethodId: otherCardId } }` or `{ event: 'CANCEL' }`) — the server cancels the waiting `PaymentIntent` automatically before applying the new transition:

```ts
import { KinetikClientError, type KinetikClient } from '@maetek/kinetik-client';
import { loadStripe } from '@stripe/stripe-js';

async function authorizeWith3ds(
  client: KinetikClient,
  sessionId: string,
  paymentMethodId: string,
) {
  try {
    const dispatched = await client.dispatchEvent(sessionId, {
      event: 'AUTHORIZE_PAYMENT',
      payload: { paymentMethodId },
    });
    return dispatched.session;
  } catch (err) {
    if (!(err instanceof KinetikClientError) || err.code !== 'PAYMENT_ACTION_REQUIRED') {
      throw err;
    }

    const { pendingPayment } = await client.getSession(sessionId);
    if (!pendingPayment?.clientSecret) throw err;

    const stripe = await loadStripe(publishableKey);
    const result = await stripe!.handleNextAction({ clientSecret: pendingPayment.clientSecret });

    if (result.error) {
      // Confirming after a failed challenge clears the failed hold so the customer can retry.
      // (To abandon without running handleNextAction, dispatch CANCEL or another AUTHORIZE_PAYMENT.)
      await client.confirmPayment(sessionId).catch(() => undefined);
      throw new Error(result.error.message);
    }

    const confirmed = await client.confirmPayment(sessionId);
    return confirmed.session;
  }
}
```

### Recipe: Limited Stock & Inventory Holds

Prevent overselling physical goods or limited-quantity SKUs using atomic reservations backed by `compareAndSave` semantics.

```ts
import type { PhysicalGood } from '@maetek/kinetik-core';

const sneakerProduct: PhysicalGood = {
  id: 'prod_sneaker',
  tenantId: 'tnt_demo',
  slug: 'aero-run-001',
  name: 'Aero Run Sneaker',
  version: 1,
  archetype: 'physical',
  baseCurrency: 'USD',
  defaultRuleSetId: 'rs_retail',
  defaultWorkflowId: 'wf_retail',
  active: true,
  inputSchema: { type: 'object', properties: {} },
  fulfillmentConfig: {
    requiresShipping: true,
    inventoryTracking: true,
    sku: 'AERO-RUN-001',
  },
};

// Seed on-hand inventory via the admin SDK:
await admin.admin.setStock('AERO-RUN-001', 50);
```

Wire the three inventory effects into your checkout workflow:
- `RESERVE_INVENTORY` (optional `params: { ttlSeconds: 600 }`) on entering checkout — fails atomically with HTTP `409 OUT_OF_STOCK` when available stock is insufficient.
- `COMMIT_INVENTORY` on payment capture — deducts permanently from on-hand stock.
- `RELEASE_INVENTORY` on cancellation — returns reserved units immediately.

### Recipe: Adding Kinetik to a Next.js App

Mount `@maetek/kinetik-server` inside a single Next.js App Router catch-all route handler — `kinetik.fetch` uses standard Web `Request` and `Response`, so no Express/Node adapter is needed.

**1. `app/api/kinetik/[...route]/route.ts`**

```ts
import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import { createKinetikServer } from '@maetek/kinetik-server';

const kinetik = createKinetikServer({
  storage: new MemoryStorageAdapter(), // Swap for PostgresStorageAdapter in prod
  payments: new MemoryPaymentAdapter(), // Swap for StripePaymentAdapter in prod
  eventBus: new MemoryEventBusAdapter(),
  auth: {
    verifyRequest: async (request) => {
      const token = request.headers.get('Authorization')?.replace('Bearer ', '');
      if (!token) return null;
      return { userId: 'usr_1', role: 'customer', tenantId: 'tnt_demo' };
    },
  },
});

async function handle(request: Request) {
  const url = new URL(request.url);
  // Rewrite /api/kinetik/v1/... -> /v1/...
  url.pathname = url.pathname.replace(/^\/api\/kinetik/, '') || '/';
  return kinetik.fetch(new Request(url, request));
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
```

**2. `app/checkout/page.tsx`**

```tsx
'use client';

import { createKinetikClient } from '@maetek/kinetik-client';
import { KinetikProvider, useQuote } from '@maetek/kinetik-react';

const client = createKinetikClient({
  baseUrl: '/api/kinetik',
  tenantId: 'tnt_demo',
  getAuthToken: () => 'demo_customer_token',
});

export default function CheckoutPage() {
  return (
    <KinetikProvider client={client} tenantId="tnt_demo">
      <QuoteSummary />
    </KinetikProvider>
  );
}

function QuoteSummary() {
  const { quote } = useQuote('day-pass', {}, { quantity: 1 });
  return <pre>{JSON.stringify(quote, null, 2)}</pre>;
}
```

---

## 8. Local Apps, Studio & Reference Demo

| App / Example | Command | Port / Output |
| --- | --- | --- |
| Reference Demo Script | `pnpm --filter @maetek/kinetik-example-rideshare demo` | CLI two-sided XL ride walkthrough |
| Reference API Server | `pnpm --filter @maetek/kinetik-example-rideshare start` | `http://localhost:4000` (tokens: `metroride_admin`, `metroride_auditor`, `metroride_rider`, `metroride_driver`). With `CORS_ORIGINS` unset and `NODE_ENV` not `production`, it allows the local reference apps: `localhost` and `127.0.0.1` on `:1420`–`:1422`, plus the Tauri webview origins. In production, or for any other origin, set `CORS_ORIGINS` |
| Customer App (Web / Tauri) | `pnpm --filter @maetek/kinetik-customer-app dev` | `http://localhost:1420` (Demo Mode + Driver Simulator) |
| Operator App (Web / Tauri) | `pnpm --filter @maetek/kinetik-operator-app dev` | `http://localhost:1421` (Tunnel Offline Queue Demo) |
| Kinetik Studio (Web / Tauri) | `pnpm --filter @maetek/kinetik-studio-app dev` | `http://localhost:1422` (Product Builder, Rule Sandbox, Graph Editor, Mobile Simulator) |
| `kinetik.build` Web/Docs | `pnpm --filter @maetek/kinetik-web dev` | `http://localhost:1423` (Landing, Playground, Searchable Docs) |

To launch any Tauri desktop window, run `pnpm --filter @maetek/kinetik-<app-name> tauri dev`.

Kinetik Studio (`apps/studio-app`) publishes multi-artifact workspaces atomically via `POST /v1/admin/definitions/publish` (with automatic `404` fallback to sequential upserts reporting `Already published: ...` on partial failures) and tracks `baseWorkspace` in `STUDIO_STORAGE_KEY` so a rebase can compare each artifact with the version it started from — adopting untouched remote edits (`auto_take_remote`) and keeping local-only changes (`auto_keep_local`). A RuleSet changed on both sides is merged by rule id and by ruleset field (`merge_rules`), asking only where the same rule or field was changed differently, or changed on one side and deleted on the other. Products, workflows, and any artifact without a stored baseline still need a whole-artifact choice (`manual_required`).

---

## 9. Contributing, Testing & Releasing

### Workspace Verification Gates

```bash
pnpm install      # Install and link all workspace packages
pnpm build        # Build all 16 JS/TS projects via Turborepo
pnpm typecheck    # Strict TypeScript checks across source and test configs
pnpm lint         # Biome formatting & lint checks
pnpm test         # Vitest unit, contract, E2E, doc-snippet & RTL suites (395+ tests)

# Rust checks
cargo test --manifest-path crates/tauri-plugin-kinetik/Cargo.toml
cargo check --manifest-path apps/customer-app/src-tauri/Cargo.toml
cargo check --manifest-path apps/operator-app/src-tauri/Cargo.toml
cargo check --manifest-path apps/studio-app/src-tauri/Cargo.toml
```

### NPM Publishing (Changesets)

All 11 `@maetek/kinetik-*` packages are configured with `publishConfig.access: "public"`, dual ESM/CJS `exports`, sourcemaps, and `.d.ts`/`.d.cts` declarations.

```bash
pnpm changeset         # Record a semver bump & changelog entry
pnpm version-packages  # Apply version bumps & update CHANGELOG.md files
pnpm release           # Build all packages & publish to npm
```

On GitHub:
- `.github/workflows/ci.yml` verifies every push/PR to `main`.
- `.github/workflows/release.yml` automates version bumps and npm publishing when `NPM_TOKEN` is configured.
- `.github/workflows/tauri-release.yml` builds macOS, Linux, and Windows Tauri v2 desktop installers for `customer-app`, `operator-app`, and `studio-app` on `desktop-v*` tags (creating a draft GitHub Release) or manual `workflow_dispatch`.

For self-hosting Docker images, environment variables, Traefik routing, and operational runbooks, see [deploy/README.md](../deploy/README.md).

### Agent-First CLI & MCP (`@maetek/kinetik-cli`)

`@maetek/kinetik-cli` helps coding agents **build, validate, and simulate** Kinetik checkouts locally before anything ships. `kinetik init` infers `namespace` from `package.json` and creates the `config/*` domain directories, `kinetik generate screen` writes screen archetypes to the configured `domain.screensDir` (or `--screens-dir`), `kinetik validate` preserves workflow graph error codes (such as `REFUND_PAYLOAD_AMOUNT_KEY`) through Zod v4 `superRefine`, `kinetik simulate` checks early no-show wait windows (`onEarlyNoShow: 'reject'`), and `kinetik simulate --chaos` validates multi-intent hold + shortfall ledgers. Every CLI command supports `--json` so agents receive pure structured JSON on stdout without ANSI noise:

```bash
kinetik init --json
kinetik tokens build --out generated/tokens --json
kinetik generate screen trip-history --targets web,desktop,mobile --json
kinetik validate --strict --json
kinetik simulate --input sim.json --json
kinetik simulate --input chaos.json --chaos --json
kinetik simulate --input scenarios.json --invariants --json
kinetik simulate --input scenarios.json --candidate rules-v2.json --max-delta-minor 500 --json
kinetik replay --input replay.json --candidate rules-v2.json --json
kinetik reconcile --url https://api.example.com --token <admin-token> --dry-run --json
kinetik mcp [--api-url https://api.example.com --token <token> --tenant <id>]   # Stdio JSON-RPC 2.0 MCP server
```

- **`validate` results.** A configured domain directory that is missing is a `DOMAIN_DIR_MISSING` warning and fails `--strict`. One that exists but is empty is a `DOMAIN_DIR_EMPTY` entry in `notes` (no longer in `warnings`) and never fails. The summary line reads `Valid`, `Failed (strict): N/M files valid, K warnings`, or `Invalid`. `OPERATOR_METRICS_PAYLOAD_KEYS` is a warning too.
- **Screens.** `validate` and `kinetik_validate_screen` reject an unknown `Kinetik.*` / `Kinetik<Name>` component with `UNKNOWN_COMPONENT` and a did-you-mean hint. Your app's own component names are not checked.
- **`simulate --chaos`.** Each event accepts an optional ISO `timestamp` that moves the simulated clock forward (never backwards). Invalid input prints `Chaos not run: invalid input` followed by `path: message` lines; the JSON result carries `stage` (`input` means nothing ran) and `invariants.evaluated`.
- **`simulate --invariants` / `--candidate`.** A scenario that fails validation no longer aborts the batch. It is reported as an `INVALID_SCENARIO` violation (`regression.invalidScenarios` for `--candidate`) with `ok: false`, and the other scenarios are still evaluated.

#### Connecting an MCP Client

Add Kinetik directly to Claude Code (optionally passing `--api-url` / `--token` or setting `KINETIK_API_URL` / `KINETIK_API_TOKEN` / `KINETIK_TENANT_ID` to enable the 4 read-only live session tools):

```bash
claude mcp add kinetik -- npx @maetek/kinetik-cli mcp --api-url http://localhost:4000
```

Or configure `.mcp.json` / Cursor / Antigravity / any stdio MCP client:

```json
{
  "mcpServers": {
    "kinetik": {
      "command": "npx",
      "args": ["@maetek/kinetik-cli", "mcp"],
      "env": {
        "KINETIK_API_URL": "http://localhost:4000"
      }
    }
  }
}
```

> **Security note:** `apiUrl` is configured exclusively on the `kinetik mcp` server process (`--api-url` or `KINETIK_API_URL`) and is never accepted as a per-call tool argument, preventing untrusted prompts from redirecting bearer tokens to arbitrary hosts.

#### MCP Tools (13)

All tool arguments are validated with Zod before execution. Invalid arguments return a tool result with `isError: true` and a clear error listing offending fields so agents can self-correct. Design-time validation, simulation, replay, and invariant tools accept `*Path` file paths on disk alongside inline JSON objects, and `includeTraces` defaults to `false` on passing workflow/invariant runs to keep token usage compact.

| Tool | Arguments | Purpose |
| --- | --- | --- |
| `kinetik_list_tokens` | `prefix?` | Lists W3C design tokens, CSS custom properties, brand palette, and target presets. |
| `kinetik_list_components` | `category?` (`provider` \| `adaptive_primitive` \| `commerce_component`) | Returns verified `@maetek/kinetik-ui` component names and real prop keys (compile-time checked against exported component `Props`). |
| `kinetik_get_archetype_rules` | `target?` (`web` \| `desktop` \| `mobile`) | Returns layout archetype constraints and reference screens. |
| `kinetik_validate_screen` | `screen` \| `screenPath` | Validates a screen definition inline or from a JSON file against `@maetek/kinetik-ui/archetypes`, and rejects unknown `Kinetik.*` component names with `UNKNOWN_COMPONENT`. |
| `kinetik_validate_domain` | `kind` (`config` \| `product` \| `ruleset` \| `workflow` \| `screen`), `document` \| `documentPath`, `registeredCustomEffects?` | Validates any Kinetik JSON document (including registered `CUSTOM` workflow effects) and returns structured error paths. |
| `kinetik_simulate_pricing` | `product` \| `productPath`, `ruleSet` \| `ruleSetPath`, `cart`, `environment?` | Runs deterministic in-process `evaluatePricing()` and returns line items plus rule trace. |
| `kinetik_simulate_workflow` | `product` \| `productPath`, `ruleSet` \| `ruleSetPath`, `workflow` \| `workflowPath`, `cart`, `environment?`, `registeredCustomEffects?`, `session?`, `events?`, `includeTraces?` | Runs pricing (validating inputs including `serviceTiers`) plus checkout workflow state machine transitions including `ASSIGN_OPERATOR`/`UNASSIGN_OPERATOR` and early no-show wait window checks (`APPLY_CANCELLATION_POLICY` with `onEarlyNoShow: 'reject'`; `includeTraces` defaults to `false` on passing runs). |
| `kinetik_replay_pricing` | `session` \| `sessionPath`, `quote` \| `quotePath`, `product` \| `productPath`, `pinnedRuleSet` \| `pinnedRuleSetPath`, `candidateRuleSet?` \| `candidateRuleSetPath?` | Re-evaluates a session's stored quote (and metered final quote) against its pinned ruleset to prove zero drift, and optionally diffs against a candidate ruleset. |
| `kinetik_check_rule_invariants` | `product` \| `productPath`, `ruleSet` \| `ruleSetPath`, `scenarios` \| `scenariosPath`, `options?`, `includeTraces?`, `includeLineItems?` | Checks non-negative totals, line-item sum equality, expected eligibility, min/max bounds, and monotonicity across a scenario matrix (`includeTraces` and `includeLineItems` default to `false` on passing scenarios, returning `lineItemCount` instead). A scenario that fails validation becomes an `INVALID_SCENARIO` violation (`ok: false`) and the rest are still evaluated. |
| `kinetik_live_list_sessions` | `status?`, `state?`, `customerId?`, `operatorId?`, `limit?`, `cursor?`, `includeFullDetails?`, `tenantId?` | Lists live checkout sessions as compact summaries by default (`limit` default `20`; pass `includeFullDetails: true` for full objects; strictly read-only). |
| `kinetik_live_get_session` | `sessionId`, `tenantId?` | Fetches a live checkout session, `currentStep`, `availableTransitions`, `pendingPayment`, quote summary, and payment ledger (strictly read-only). |
| `kinetik_live_get_session_audit` | `sessionId`, `tenantId?` | Fetches `/v1/checkout/sessions/:id/audit` cryptographic quote-vs-charge audit record (strictly read-only). |
| `kinetik_live_reconcile_preview` | `maxAutoResumeAgeHours?`, `holdWarningHours?`, `limit?`, `tenantId?` | Previews stuck transitions, expiring holds, and payment shortfalls on the live server via `GET /v1/admin/reconciliation` (strictly read-only; never mutates live state). |

Network failures on `kinetik_live_*` tools return `code: 'MCP_LIVE_API_UNREACHABLE'` with redacted URLs and a hint to check `--api-url` / `KINETIK_API_URL`.

**Simulation input shape example:**

```json
{
  "product": { "...": "ProductSchema" },
  "ruleSet": { "...": "RuleSetSchema" },
  "cart": {
    "quantity": 1,
    "inputs": { "vehicleTier": "standard" },
    "metrics": { "distanceMiles": 4, "durationMinutes": 12 }
  },
  "environment": {
    "timestamp": "2026-12-24T18:00:00Z",
    "hourOfDay": 18,
    "geofences": {
      "downtown": [{ "lat": 37.7, "lng": -122.5 }, { "lat": 37.8, "lng": -122.4 }]
    }
  },
  "workflow": { "...": "CheckoutWorkflowSchema (required for kinetik_simulate_workflow)" },
  "events": [
    {
      "event": "AUTHORIZE_PAYMENT",
      "actor": { "id": "u1", "role": "customer" },
      "payload": { "paymentMethodId": "pm_card_visa" }
    }
  ]
}
```

#### MCP Resources (3)

| URI | MIME Type | Contents |
| --- | --- | --- |
| `kinetik://tokens/w3c` | `application/json` | Canonical W3C design token tree and brand palette. |
| `kinetik://archetypes/rules` | `application/json` | Layout archetype rules and reference definitions for `web`, `desktop`, and `mobile`. |
| `kinetik://ui/taxonomy` | `application/json` | Verified `@maetek/kinetik-ui` component catalog and real prop names. |

#### Protocol Behavior

- Implements newline-delimited JSON-RPC 2.0 over stdio (`protocolVersion: "2024-11-05"`).
- `serverInfo.version` and `kinetik --version` are sourced directly from `@maetek/kinetik-cli/package.json`.
- Any JSON-RPC notification (message without an `id` member, including `notifications/initialized` and `notifications/cancelled`) receives **no reply**.
- Malformed JSON returns `-32700` (Parse error) and non-object JSON values (`null`, numbers, strings, arrays) return `-32600` (Invalid Request) without terminating the server.
- Zero React runtime dependency: component prop verification runs at compile time using `import type` only.

---

## Further Reading

- [PROJECT_PLAN.md](./PROJECT_PLAN.md) — Milestone tracker and Phase 7 roadmap
- [AGENT_FIRST_ARCHITECTURE.md](./AGENT_FIRST_ARCHITECTURE.md) — Phase 6 brand tokens, adaptive UI, archetype contracts, CLI & MCP blueprint
- [deploy/README.md](../deploy/README.md) — Production Docker, Traefik, Cloudflare & PostgreSQL runbook
- [kinetik_backend_npm_framework_context.md](./kinetik_backend_npm_framework_context.md) — Original backend architecture context
- [kinetik_tauri_v2_client_ui_sdk_context.md](./kinetik_tauri_v2_client_ui_sdk_context.md) — Original Tauri v2 client architecture context
