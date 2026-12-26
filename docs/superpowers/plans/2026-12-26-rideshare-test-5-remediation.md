# Rideshare Test 5 Remediation Plan

Source: `docs/rideshare-test-5/FINDINGS.md` and `docs/rideshare-test-5/KINETIK_REPORT.md`, checked against `main` at `15ba5db` on 2026-12-26.

## 1. Vetting result

Every open finding was checked by reading the current source. Nothing was run except the built CLI for 133 and 152. All 31 open items (27 new, 4 partly fixed) are real; two are narrower than reported.

| Status | Findings |
| --- | --- |
| Confirmed in source | 124, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 142, 143, 144, 145, 146, 147, 148, 150, 152, 153 |
| Confirmed, narrower than reported | 122 (button has sizing, lacks colour, border, font), 151 (reasons are printed, but on stderr and not tied to the failure) |
| Mechanism confirmed, behaviour still to reproduce in a test | 141, 149 |

Corrections to the report's proposed fixes:

- **135 and 138 pull in opposite directions.** A stricter refund rule (135) makes more stored workflows invalid, which is exactly what stops new rides in 138. `validateWorkflow` runs the full graph check every time a stored workflow is used (`packages/core/src/workflow/engine.ts:113`). They must be designed together (batch 1).
- **144:** do not hide the submit button when `onSubmit` is absent. Studio's `ProductBuilder.tsx:182` relies on it. Add `hideSubmit` instead.
- **145:** `publicEstimates` is on by default, so tying catalog reads to it would expose full products, workflows and inventory. It needs its own opt-in and a reduced response.
- **151:** creating the folders in `init` is not enough; empty folders raise `DOMAIN_DIR_EMPTY`, which also fails `--strict`.
- **146:** `aria-selected` is only valid inside `role="grid"`; otherwise use `aria-current`.

## 2. Decisions needed before coding

| # | Question | Recommendation |
| --- | --- | --- |
| 136 | May a no-show fee rest on phone time with nobody looking? | Keep charging, but mark it: write `cancellationFeeBasis: 'client_bounded'` to the session context (add to `RESERVED_CONTEXT_KEYS`), make it filterable in reports, and warn in the guide. Add opt-in `onClientBoundedWait: 'charge' \| 'reject'` only if you want a hard stop. Phone times cannot be proven, so there is no full fix |
| 137 | What does the offline queue do with a refused no-show? | Drop that one step, report it in `dropped`, never retry by itself. The app re-queues if the driver taps again. This reverses part of the test 4 fix for 114, but keeps its goal (later steps are not dropped) |
| 138 | Should rules added after a workflow was stored block that workflow? | No. Split validation: structural rules always; lint-like rules (`REFUND_PAYLOAD_AMOUNT_KEY`) only on publish and in the CLI. The runtime guard still protects the refund itself |
| 132 | Refuse steps after a state timeout, or document? | Document plus a guard example now. Refusing is a behaviour change for every workflow; defer |
| 148 | Rule-level merge in Studio, or fix the wording? | Merge by rule id; ask only when the same rule changed on both sides. Until then, stop calling it a "true 3-way rebase" |

## 3. Method for each fix

1. Write a failing test in this repo that reproduces the finding (files named below).
2. Fix, then run that package's tests, `pnpm typecheck` and `pnpm lint`.
3. For anything touching sessions, effects or payments, re-read `transition-runner.ts` first and run `payment-safety.test.ts` and `cancellation-policy.test.ts`.
4. Add a changeset per published package. Update `docs/DEVELOPERS_GUIDE.md`, regenerate with `pnpm --filter @maetek/kinetik-web generate:docs`, and update `CLAUDE.md` where it states the old behaviour (137, 135).
5. Final check per batch: point `kinetik-test-5` at the local build and run the suites from section 5 of the report. Those tests assert today's behaviour, so each fixed finding should make its test fail.

## 4. Batches

### Batch 1: wrong money (135, 137, 142, 138, 139, 127, 136)

| # | Change | Files | Test |
| --- | --- | --- | --- |
| 137, 142 | On `NO_SHOW_WAIT_NOT_ELAPSED`, ack and report the step in `dropped`; do not add the session to `deferredSessions`, so positions keep flowing. Never drop later steps | `packages/client/src/offline.ts:262-277` | `packages/client/tests/offline.test.ts`: refused no-show, then Start; second flush sends no no-show |
| 135 | Invert the guard. Validation: a `REFUND_PAYMENT` transition whose `payloadSchema` declares any `number`/`integer` property without `refundAmountMinor` is an issue. Runtime: back-office payload with any numeric value and no `refundAmountMinor` gives `422 INVALID_TRANSITION_PAYLOAD`. Keep `AMBIGUOUS_REFUND_PAYLOAD_KEYS` exported for compatibility | `core/src/workflow/schema.ts:249, 412`; `server/src/services/effect-executor.ts:1809` | `core/tests/workflow.test.ts`; `server/tests/shortfall-and-multi-refund.test.ts` with `refundCents` |
| 138 | Split graph validation into structural and publish-time rules. Stored versions are checked structurally only. Always accept `refundAmountMinor` in the payload of a refund transition, even if the pinned `payloadSchema` does not list it, so rides under way keep partial refunds. Add `server.auditStoredDefinitions()` and report its result as a non-fatal warning. Upgrade note in the changeset | `core/src/workflow/schema.ts`, `engine.ts:77-113`; `server/src/kinetik.ts:2901, 3011`; payload check in `canTransition` | `server/tests/workflow-versions.test.ts`: store a legacy workflow directly, create a ride, refund part of it |
| 139 | `PATCH .../metadata` answers `409 SESSION_TRANSITION_IN_PROGRESS` while `pendingTransition` is set. To vet first: whether the pre-claim conflict (tag lands just before the claim, nothing charged) can be retried once inside dispatch, since no effect has run | `server/src/kinetik.ts:4267-4325`; `transition-runner.ts` | `server/tests/admin-concurrency.test.ts` |
| 127 | Document `actualDistanceMiles`, `actualDurationMinutes`, `actualMetrics`. `validate` warns when `allowOperatorMetrics` is on and the transition's `payloadSchema` has none of them. Add `operatorMetricsApplied` to the effect result | guide; `core/src/workflow/schema.ts`; `effect-executor.ts:469-482` | `server/tests/recalculation-and-custom-effects.test.ts` |
| 136 | Per decision above | `effect-executor.ts:1569-1616`; `core/src/workflow/schema.ts` (reserved key); report filters | `server/tests/cancellation-policy.test.ts`: backdated arrival is charged and marked |

### Batch 2: live streams and health (153, 140, 141, 143, 149, 124)

| # | Change | Files | Test |
| --- | --- | --- | --- |
| 153 | Add optional `expiresAt` to `KinetikAuthContext`, filled from `exp` by the JWKS verifier. All three streams close with a named frame at expiry. Optional `streamAuthRecheckSeconds` plus a `revalidateAuth` hook for a lost role. To vet: that the client's SSE reconnect fetches a fresh token | `server/src/auth/types.ts`, `oidc-jwks.ts:247`, `kinetik.ts:1598, 4555`; `client` SSE | `server/tests/tenant-stream.test.ts`, `live-streams.test.ts`; `client/tests/sse.test.ts` |
| 140 | One session read per telemetry event shared by all viewers of that ride, modelled on `TenantEventHub` (`kinetik.ts:746, 1329`). Applies to both branches of the ride stream | `server/src/kinetik.ts:4578-4640` and the live-auth branch | `live-streams.test.ts`: count `getSessionById` with 0, 1, 10 viewers |
| 141 | New `session.metadata_updated` event and a record of who changed what. To vet first: where the audit record is assembled, and whether history can hold a non-transition entry | `core/src/adapters/contracts.ts:493`; both adapters; `eventbus-redis`; `client`, `react` | `server/tests/metadata-and-reports.test.ts` |
| 143 | Pass `event` and `payload` to `authorizeSession` for the `event` action | `server/src/types.ts:134`; `kinetik.ts:1814` | `server/tests/operator-assignment.test.ts` |
| 149 | `healthCheckTimeoutMs` (default 2000) answering `503 STORAGE_UNHEALTHY`; new `GET /v1/health/live` without storage, exempt from auth | `server/src/kinetik.ts:1227, 2746` | `server/tests/health.test.ts` with a storage that never resolves |
| 124 | `missingColumns` in `StorageHealthResult`, read from `pg_attribute`, expected columns from the Drizzle schema | `core/src/adapters/contracts.ts:172`; `adapter-postgres/src/storage.ts:1875` | `adapter-postgres/tests/postgres-adapter.test.ts:3732, 3771` (the second mocks `db.execute`) |

### Batch 3: React, UI, Studio (147, 148, 144, 146, 122, 145)

| # | Change | Files |
| --- | --- | --- |
| 147 | `refresh()` and polling re-read as many rows as are shown. To vet: the server's maximum page size | `react/src/use-checkout-sessions.ts:195-241` |
| 148 | Per decision above | `apps/studio-app/src/utils/publish-diff.ts:56`; Studio docs wording |
| 144 | `hideSubmit` prop; add to the taxonomy | `ui/src/dynamic-product-configurator.tsx:410`; `cli/src/taxonomy.ts:178` |
| 146 | `selectedRowKey` with correct ARIA; taxonomy | `ui/src/primitives/data-grid.tsx`; `cli/src/taxonomy.ts:88` |
| 122 | Spread `KINETIK_SECONDARY_BUTTON_STYLE` | `ui/src/primitives/status-banner.tsx:103` |
| 145 | Opt-in `publicCatalog` returning a reduced product, reusing the estimate's tenant resolution | `server/src/kinetik.ts:2746, 3216`; `server/src/types.ts:149` |

### Batch 4: CLI, MCP, docs, reference server (128 to 134, 150, 151, 152)

| # | Change | Files |
| --- | --- | --- |
| 128 | Allowed keys in the `INVALID_EFFECT_PARAMS` message; parameter table in the guide | `core/src/workflow/schema.ts:36-145` |
| 129 | `timestamp` on chaos events, moving clock | `cli/src/commands/chaos.ts:51, 218` |
| 152 | Print the input error; no `singleCharge=false` when nothing ran | `cli/src/runner.ts:311`; `chaos.ts:441` |
| 151 | Missing or empty default folders do not fail `--strict` right after `init`; summary line names the cause; text mode prints issues | `cli/src/commands/validate.ts:320-346`; `runner.ts:285` |
| 133 | Reject unknown `Kinetik.*` component names in a helper shared by `validate` and the MCP; accept `Kinetik.TargetProvider` | `cli/src/commands/validate.ts:213`; `cli/src/mcp.ts:724` |
| 134 | Per-scenario `INVALID_SCENARIO` result. An existing test asserts the abort and must change | `cli/src/commands/simulate.ts:480`; `core/src/pricing/invariants.ts:37` |
| 130, 131, 132 | Guide: final price reuses the quoted hour and weekday (line 460); `between` is inclusive, recipe to `[7, 8]` (lines 308, 1008); late steps are accepted until a sweep, with a guard example (line 342). Add a test pinning 130 | `docs/DEVELOPERS_GUIDE.md` |
| 150 | Outside production, default CORS to `localhost:1420-1422`, in an importable helper; one line in the three app READMEs | `examples/rideshare-reference/src/server.ts:14` |

The example configs also use `between [7, 9]`. Changing them alters expected prices and the deployed demo, so leave them and explain the inclusivity instead.

## 5. Release order

1. **Patch release:** batch 1. Client, core, server.
2. **Minor release:** batch 2. Touches the storage and event-bus contracts, so memory, Postgres and Redis adapters move together.
3. **Minor release:** batches 3 and 4, which are independent of each other and of batch 2.

`examples/rideshare-reference` is the production API at `api.kinetik.build`, so batch 4's CORS change and any change to its workflow deploy on merge to `main`.

## 6. Outcome

Implemented on `fix/rideshare-test-5-remediation` with the recommendations in section 2. Differences from the plan:

- **141:** tagging a ride publishes `session.metadata_updated` (who, which keys), but nothing durable is stored. Session history only holds transition entries, so a stored trail needs a new session field.
- **139:** besides the `409 SESSION_TRANSITION_IN_PROGRESS`, a transition whose claim loses only to a tag or a position ping is re-claimed up to twice before any effect runs.
- **136:** the fee is marked with `cancellationFeeBasis`; no report filter was added.
- **138:** `server.auditStoredDefinitions(tenantId)` is a method to call after an upgrade; it is not part of the health check.
- **144:** `formId` was added with `hideSubmit`, so an external button can submit the form.
- **151:** `init` creates the domain folders, and an empty folder is a note that never fails `--strict`.
- **153:** `expiresAt` is `exp` plus the verifier's clock tolerance.
