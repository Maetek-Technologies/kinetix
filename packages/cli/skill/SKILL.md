---
name: kinetik
description: Build, validate, simulate, replay, inspect, and scaffold multi-platform Kinetik Web, Desktop, and Mobile applications using @maetek/kinetik-cli and kinetik mcp.
---

# Kinetik Agent-First CLI & MCP Skill

Use `@maetek/kinetik-cli` (`kinetik`) and its built-in stdio MCP server (`kinetik mcp`) whenever working with Kinetik design tokens, adaptive `Kinetik.*` UI primitives, layout archetype contracts, pricing rules, checkout workflows, or live session diagnostics.

## Machine-Readable CLI Commands (`--json`)

Always pass `--json` when invoking `kinetik` CLI commands programmatically so stdout contains only valid JSON:

- `kinetik init [--name <name>] [--force] --json` — Generates `kinetik.config.json` (inferring `namespace` from `package.json` when present) and creates the configured `domain.*Dir` directories (with `.gitkeep`), so `kinetik validate --strict` passes on a fresh project.
- `kinetik tokens build [--out <dir>] [--targets css,json,ts,swiftui,compose,svg] --json` — Emits CSS custom properties, W3C JSON, TypeScript snapshots, SwiftUI, Jetpack Compose, and canonical SVG brand marks.
- `kinetik generate screen <name> [--targets web,desktop,mobile] [--out <dir>] [--screens-dir <dir>] [--force] --json` — Scaffolds shared business logic, target-adapted React TSX components, and validated screen archetype JSON manifests (routed to configured `domain.screensDir` by default, overridable via `--screens-dir`).
- `kinetik validate [--config <path>] [--strict] [--file <path> --kind config|product|ruleset|workflow|screen] --json` — Validates workspace manifests, products, rulesets, workflows (including graph checks, custom-effect checks, and preserved workflow graph error codes such as `REFUND_PAYLOAD_AMOUNT_KEY`), and layout archetypes with structured issue paths. Screens with an unknown `Kinetik.*` / `Kinetik<Name>` component fail with `UNKNOWN_COMPONENT` (with a did-you-mean hint; app-owned names are not checked). A configured domain directory that is missing is a `DOMAIN_DIR_MISSING` warning (fails `--strict`); one that exists but is empty is a `DOMAIN_DIR_EMPTY` entry in `notes` (never fails).
- `kinetik simulate --input <path> [--chaos | --invariants | --candidate <ruleset.json> [--max-delta-minor <n>] [--max-delta-percent <n>]] --json` — Evaluates pricing rules, workflow state transitions (applying `ASSIGN_OPERATOR`/`UNASSIGN_OPERATOR` effects, early no-show wait window checks for `APPLY_CANCELLATION_POLICY` with `onEarlyNoShow: 'reject'`, and cross-validating inputs via `validateProductInputs`, including `serviceTiers`), chaos failure/retry single-charge and two-part charge ledger safety, invariant matrices, or candidate ruleset regressions in-process via `@maetek/kinetik-core`. `--chaos` events accept an optional ISO `timestamp` that advances the simulated clock (never backwards), and its result carries `stage` (`input` means nothing ran) and `invariants.evaluated`. In `--invariants` / `--candidate` batches an invalid scenario is reported per scenario (`INVALID_SCENARIO` violation / `regression.invalidScenarios`) while the rest are still evaluated.
- `kinetik replay (--input <path> | --url <api> --token <token> --session <id> [--audit]) [--candidate <ruleset.json>] --json` — Replays pinned session quotes locally or against a live server and exports cryptographic pricing audit records.
- `kinetik reconcile --url <api> --token <admin> [--tenant <id>] [--dry-run] [--max-age-hours <n>] [--hold-warning-hours <n>] [--limit <n>] --json` — Inspects or resumes interrupted payment transitions on a live server.
- `kinetik mcp [--api-url <url>] [--token <token>] [--tenant <id>]` — Starts the newline-delimited JSON-RPC 2.0 MCP server over stdio (also reads `KINETIK_API_URL`, `KINETIK_API_TOKEN`, and `KINETIK_TENANT_ID`).

## MCP Tools (13) & Resources (3)

Connect any MCP-capable agent to `kinetik mcp` for grounded introspection. File-backed `*Path` arguments (`productPath`, `ruleSetPath`, `workflowPath`, `screenPath`, `documentPath`, `scenariosPath`, `sessionPath`, `quotePath`, `pinnedRuleSetPath`, `candidateRuleSetPath`) are preferred over pasting large inline JSON blobs, and `includeTraces` defaults to `false` on eligible workflow quotes and passing invariant scenarios to keep token usage compact.

### Design-Time In-Process Tools (9)

- `kinetik_list_tokens` (`prefix?`)
- `kinetik_list_components` (`category?`: `provider` | `adaptive_primitive` | `commerce_component`)
- `kinetik_get_archetype_rules` (`target?`: `web` | `desktop` | `mobile`)
- `kinetik_validate_screen` (`screen` | `screenPath` — also rejects unknown `Kinetik.*` component names with `UNKNOWN_COMPONENT`)
- `kinetik_validate_domain` (`kind`, `document` | `documentPath`, `registeredCustomEffects?`)
- `kinetik_simulate_pricing` (`product` | `productPath`, `ruleSet` | `ruleSetPath`, `cart`, `environment?`)
- `kinetik_simulate_workflow` (`product` | `productPath`, `ruleSet` | `ruleSetPath`, `workflow` | `workflowPath`, `cart`, `environment?`, `registeredCustomEffects?`, `session?`, `events?`, `includeTraces?`)
- `kinetik_replay_pricing` (`session` | `sessionPath`, `quote` | `quotePath`, `product` | `productPath`, `pinnedRuleSet` | `pinnedRuleSetPath`, `candidateRuleSet?` | `candidateRuleSetPath?`)
- `kinetik_check_rule_invariants` (`product` | `productPath`, `ruleSet` | `ruleSetPath`, `scenarios` | `scenariosPath`, `options?`, `includeTraces?`, `includeLineItems?` — passing scenarios omit `lineItems` and return `lineItemCount` by default; an invalid scenario becomes an `INVALID_SCENARIO` violation and the others are still evaluated)

### Read-Only Live Inspection Tools (4)

Requires `--api-url` / `KINETIK_API_URL` (and `--token` / `KINETIK_API_TOKEN` for authenticated endpoints) configured when launching `kinetik mcp`. `apiUrl` is never passed as a per-call tool argument. Prefer an `'auditor'` role token for read-only live MCP access (mutations return `403`, `availableTransitions` is `[]`, and payment `clientSecret` values are withheld). Network errors return `MCP_LIVE_API_UNREACHABLE` with URL credentials, query strings, hash fragments, Bearer headers, and configured token/secret values redacted.

- `kinetik_live_list_sessions` (`status?`, `state?`, `customerId?`, `operatorId?`, `limit?`, `cursor?`, `includeFullDetails?`, `tenantId?` — compact summaries by default with `limit: 20`; set `includeFullDetails: true` or call `kinetik_live_get_session` for full payloads)
- `kinetik_live_get_session` (`sessionId`, `tenantId?`)
- `kinetik_live_get_session_audit` (`sessionId`, `tenantId?`)
- `kinetik_live_reconcile_preview` (`maxAutoResumeAgeHours?`, `holdWarningHours?`, `limit?`, `tenantId?` — calls `GET /v1/admin/reconciliation` with no `dryRun` input arg; strictly read-only and returns `{ ok: true, dryRun: true, report }`)

### Resources (3)

- `kinetik://tokens/w3c`
- `kinetik://archetypes/rules`
- `kinetik://ui/taxonomy` (compile-time exhaustive `KINETIK_UI_TAXONOMY` covering all `@maetek/kinetik-ui` props, including `brand`, `hideSidebarLabel`/`showSidebarLabel`, `closeLabel`, `queuedLabel`, `values`, `defaultPaymentMethodId`, `showPaymentMethodInput`, `showRawTelemetry`, and `renderPaymentMethod`)
