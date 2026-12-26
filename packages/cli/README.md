# `@maetek/kinetik-cli`

Agent-first CLI, declarative manifest schema (`kinetik.config.json`), multi-platform token compiler, in-process domain & chaos simulator, pricing replay/invariant checker, screen scaffolder, and built-in stdio MCP server (`kinetik mcp`) for Kinetik.

## Commands

Every command (except `kinetik mcp`, which speaks JSON-RPC 2.0 over stdio) supports `--json` to emit pure machine-readable JSON to stdout:

```bash
kinetik init [--name <name>] [--force] [--json]               # infers namespace from package.json, creates the config/* domain directories
kinetik tokens build [--out <dir>] [--targets css,json,ts,swiftui,compose,svg] [--json]
kinetik generate screen <name> [--targets web,desktop,mobile] [--out <dir>] [--screens-dir <dir>] [--force] [--json]
kinetik validate [--config <path>] [--strict] [--file <path> --kind config|product|ruleset|workflow|screen] [--json]
kinetik simulate --input <path> [--chaos | --invariants | --candidate <ruleset.json> [--max-delta-minor <n>] [--max-delta-percent <n>]] [--json]
kinetik replay (--input <path> | --url <api> --token <token> --session <id> [--audit]) [--candidate <ruleset.json>] [--json]
kinetik reconcile --url <api> --token <admin> [--tenant <id>] [--dry-run] [--max-age-hours <n>] [--hold-warning-hours <n>] [--limit <n>] [--json]
kinetik mcp [--api-url <url>] [--token <token>] [--tenant <id>]
```

- `validate`: a missing domain directory is a `DOMAIN_DIR_MISSING` warning (fails `--strict`); an empty one is a `DOMAIN_DIR_EMPTY` entry in `notes` (never fails). The summary line reads `Valid`, `Failed (strict): N/M files valid, K warnings`, or `Invalid`. Unknown `Kinetik.*` / `Kinetik<Name>` screen components fail with `UNKNOWN_COMPONENT`; a `RECALCULATE_FINAL_QUOTE` transition with `allowOperatorMetrics` whose `payloadSchema` has none of `actualDistanceMiles`, `actualDurationMinutes`, `actualMetrics` warns with `OPERATOR_METRICS_PAYLOAD_KEYS`.
- `simulate --chaos`: events accept an optional ISO `timestamp` that advances the simulated clock (never backwards). Invalid input prints `Chaos not run: invalid input` with `path: message` lines; JSON carries `stage` and `invariants.evaluated`.
- `simulate --invariants` / `--candidate`: an invalid scenario is an `INVALID_SCENARIO` violation (`regression.invalidScenarios` for `--candidate`) with `ok: false`; the rest are still evaluated and `scenariosEvaluated` counts only valid scenarios.

## Built-in MCP Server (`kinetik mcp`)

Exposes 13 zero-hallucination tools (9 design-time in-process tools + 4 strictly read-only live server inspection tools) and 3 resources over newline-delimited JSON-RPC 2.0 stdio.

### Live Server Configuration

Configure the target API server once on the `kinetik mcp` process via CLI flags or environment variables:

```bash
kinetik mcp --api-url https://api.example.com --token "$KINETIK_API_TOKEN" --tenant tnt_demo
# or via environment variables:
# KINETIK_API_URL=https://api.example.com KINETIK_API_TOKEN=... KINETIK_TENANT_ID=tnt_demo kinetik mcp
```

> **Security & Least-Privilege Note:** `apiUrl` is never accepted as a per-call tool argument so untrusted prompts cannot redirect bearer tokens to arbitrary hosts. For live read-only inspection, prefer a bearer token with the `'auditor'` role (read-only across `/v1/admin/*` reads, sessions, quotes, and admin SSE; mutations return `403`, `availableTransitions` is `[]`, and payment `clientSecret` values are withheld) instead of an `'admin'` token. Network failures return `MCP_LIVE_API_UNREACHABLE` with URL userinfo, query strings, hash fragments, Bearer headers, and configured token/secret values redacted.

### Design-Time Tools (9)

- `kinetik_list_tokens` (`prefix?`) — Lists canonical W3C tokens, CSS variables, brand palette, and target presets.
- `kinetik_list_components` (`category?`) — Lists verified `@maetek/kinetik-ui` adaptive primitives and commerce components.
- `kinetik_get_archetype_rules` (`target?`) — Returns enforceable layout archetype rules and reference screens.
- `kinetik_validate_screen` (`screen` | `screenPath`) — Validates a screen archetype definition inline or from disk, including `UNKNOWN_COMPONENT` for `Kinetik.*` names that are not in the component taxonomy.
- `kinetik_validate_domain` (`kind`, `document` | `documentPath`, `registeredCustomEffects?`) — Validates `config`, `product`, `ruleset`, `workflow`, or `screen` JSON with structured issue paths, preserving workflow graph error codes (including `REFUND_PAYLOAD_AMOUNT_KEY`).
- `kinetik_simulate_pricing` (`product` | `productPath`, `ruleSet` | `ruleSetPath`, `cart`, `environment?`) — Runs deterministic in-process `evaluatePricing()`.
- `kinetik_simulate_workflow` (`product` | `productPath`, `ruleSet` | `ruleSetPath`, `workflow` | `workflowPath`, `cart`, `environment?`, `registeredCustomEffects?`, `session?`, `events?`, `includeTraces?`) — Runs pricing + checkout workflow transitions (`validateProductInputs` cross-validation including `serviceTiers`, `ASSIGN_OPERATOR`/`UNASSIGN_OPERATOR` effect execution mirroring server behavior, early no-show wait window checks for `APPLY_CANCELLATION_POLICY` with `onEarlyNoShow: 'reject'`, blocks workflow transitions with `ok: false` when `quote.eligible` is `false` while retaining `quote.trace`, omits `quote.trace` on eligible quotes including workflow failures unless `includeTraces: true`, and orders `error` and `workflowRun` before `quote` on step failures). `kinetik simulate --chaos` also enforces the two-part charge ledger invariant.
- `kinetik_replay_pricing` (`session` | `sessionPath`, `quote` | `quotePath`, `product` | `productPath`, `pinnedRuleSet` | `pinnedRuleSetPath`, `candidateRuleSet?` | `candidateRuleSetPath?`) — Replays a session quote against its pinned ruleset and optionally diffs a candidate ruleset.
- `kinetik_check_rule_invariants` (`product` | `productPath`, `ruleSet` | `ruleSetPath`, `scenarios` | `scenariosPath`, `options?`, `includeTraces?`, `includeLineItems?`) — Checks `validateProductInputs` cross-validation, non-negative totals, line-item sum equality, eligibility, bounds, and monotonicity (`includeTraces` and `includeLineItems` default to `false` on passing scenarios, returning `lineItemCount` instead). An invalid scenario is reported as an `INVALID_SCENARIO` violation while the remaining scenarios are still evaluated.

### Read-Only Live Tools (4)

- `kinetik_live_list_sessions` (`status?`, `state?`, `customerId?`, `operatorId?`, `limit?`, `cursor?`, `includeFullDetails?`, `tenantId?`) — Lists live checkout sessions with keyset cursor pagination. Returns compact summaries by default (`limit: 20`); pass `includeFullDetails: true` or call `kinetik_live_get_session` for full session payloads.
- `kinetik_live_get_session` (`sessionId`, `tenantId?`) — Fetches a live checkout session, `currentStep`, `availableTransitions`, `pendingPayment`, quote summary, and payment ledger.
- `kinetik_live_get_session_audit` (`sessionId`, `tenantId?`) — Fetches `/v1/checkout/sessions/:id/audit` cryptographic quote-vs-charge audit record.
- `kinetik_live_reconcile_preview` (`maxAutoResumeAgeHours?`, `holdWarningHours?`, `limit?`, `tenantId?`) — Calls `GET /v1/admin/reconciliation` (accepts no `dryRun` argument; strictly read-only, never mutates live state) and returns `{ ok: true, dryRun: true, report }`.

### Resources (3)

- `kinetik://tokens/w3c`
- `kinetik://archetypes/rules`
- `kinetik://ui/taxonomy` (compile-time exhaustive against `@maetek/kinetik-ui` prop types via `defineTaxonomyEntry`, including `brand`, `hideSidebarLabel`/`showSidebarLabel`, `closeLabel`, `queuedLabel`, `values`, `defaultPaymentMethodId`, `showPaymentMethodInput`, `showRawTelemetry`, and `renderPaymentMethod`)

A companion Agent Skill is bundled at `skill/SKILL.md`.

## License

MIT
