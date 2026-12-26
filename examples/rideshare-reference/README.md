# `@maetek/kinetik-example-rideshare` (MetroRide Reference)

Runnable two-sided ride-share reference implementation showcasing:
- **Standard** and **XL** `on_demand_service` product definitions with custom JSON Schema inputs (`origin`, `destination`, `vehicleTier`, `passengerCount`).
- Deterministic 4-phase pricing rules: downtown geofence eligibility, passenger capacity checks, base + per-mile + per-minute rates, peak-hour `1.35x` surge, `10%` Platinum loyalty discount (`customer.loyaltyTier === 'platinum'`), minimum fare floors, platform fee, and municipal transit tax.
- Seeded demo customer (`metrorideDemoCustomer`: `Alex Rivera`, `gold` tier, `paymentCustomers: {}` auto-provisioned on first payment hold, saved addresses *Home (Mission)* and *Work (Financial District)*).
- 5-stage stateful checkout workflow: `Quote → PreAuthHold → DispatchMatch → InProgressMetering → FinalCaptureAndTip → Refunded` (terminal-to-terminal `REFUND`), showcasing self-claim/dispatch `ASSIGN_OPERATOR`, driver/admin `OPERATOR_UNASSIGNED` (`UNASSIGN_OPERATOR` returning `DispatchMatch → PreAuthHold`), default `maxActiveSessionsPerOperator: 1` (configurable on `MetroRideAppOptions`), declarative `PreAuthHold` `timeout` (`300s` `DISPATCH_TIMEOUT`), `valueFromFact` assigned-driver guards on `TRIP_STARTED`/`TRIP_COMPLETED`/`CANCEL`/`OPERATOR_UNASSIGNED`, chained `COLLECT_PAYMENT_SHORTFALL` over the multi-intent `context.paymentIntents` ledger, and cancellation fee policy (`metroride_cancel_with_policy`: free within `120s` or on operator cancel; `$5.00` Standard / `$7.00` XL fee captured on late customer cancel in `DispatchMatch`).
- Live SSE session streaming, dispatch queue discovery (`listSessions`), and operator GPS telemetry via `@maetek/kinetik-client`.
- **Production server (`src/server.ts`, deployed at `https://api.kinetik.build`):** Supports PostgreSQL (`DATABASE_URL` via `@maetek/kinetik-adapter-postgres`), `@hono/node-server` 2.x, locked-down production auth (`NODE_ENV=production` disables demo tokens), optional OIDC/JWKS identity verification (`OIDC_ISSUER` + `OIDC_JWKS_URI`), `CORS_ORIGINS`, optional Stripe test/live mode (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`), and graceful `SIGTERM` shutdown.

## Commands

```bash
pnpm --filter @maetek/kinetik-example-rideshare build   # Build server, demo, and library bundles
pnpm --filter @maetek/kinetik-example-rideshare demo    # Run the in-process two-sided XL walkthrough
pnpm --filter @maetek/kinetik-example-rideshare start   # Start HTTP/SSE server on http://localhost:4000
pnpm --filter @maetek/kinetik-example-rideshare test    # Run Standard, XL & production-hardening tests
```

## Environment Variables (`src/server.ts`)

| Variable | Purpose |
| --- | --- |
| `PORT` | Listen port (default `4000`) |
| `NODE_ENV` | Set `production` to enforce locked-down Bearer tokens (disables demo tokens) |
| `DATABASE_URL` | Optional PostgreSQL connection string (`PostgresStorageAdapter` + `bootstrapKinetikSchema`) |
| `KINETIK_ADMIN_TOKEN` | Required in production (`>= 16` chars) |
| `KINETIK_AUDITOR_TOKEN` | Optional read-only `'auditor'` Bearer token (recommended for live `kinetik mcp`) |
| `KINETIK_OPERATOR_TOKEN` | Optional operator/driver Bearer token |
| `KINETIK_CUSTOMER_TOKEN` | Optional customer/rider Bearer token |
| `CORS_ORIGINS` | Comma-separated allowed browser origins. Unset in production: no browser origin is allowed. Unset outside production: defaults to the local reference apps (`http://localhost` and `http://127.0.0.1` on `:1420`-`:1422`, plus the Tauri webview origins `tauri://localhost` and `http://tauri.localhost`) |
| `STRIPE_SECRET_KEY` | Optional; switches from `MemoryPaymentAdapter` to `StripePaymentAdapter` |
| `STRIPE_WEBHOOK_SECRET` | Optional Stripe webhook signing secret for `/v1/webhooks/payments` |
| `OIDC_ISSUER` | Optional OIDC issuer URL (paired with `OIDC_JWKS_URI`) to enable JWT auth via `createOidcJwksVerifier` |
| `OIDC_JWKS_URI` | Optional remote JWKS URL for RS256/ES256 token verification |
| `OIDC_AUDIENCE` | Optional expected JWT `aud` claim |
| `OIDC_PROVIDER` | Optional logical provider name stored on `CustomerIdentity.provider` (default `oidc`) |
| `SWEEPER_INTERVAL_MS` | Optional interval (ms) for periodic `kinetik.startSweeper()` recovery/timeout sweeps (default `30000`; set `0` to disable) |

## Local Demo Bearer Tokens (non-production only)

| Role | Token |
| --- | --- |
| Admin | `Bearer metroride_admin` |
| Auditor (read-only) | `Bearer metroride_auditor` |
| Rider (Customer) | `Bearer metroride_rider` |
| Driver (Operator) | `Bearer metroride_driver` |
