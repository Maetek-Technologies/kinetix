---
"@maetek/kinetik-cli": minor
---

Rideshare test 5 remediation (`#127`, `#129`, `#133`, `#134`, `#151`, `#152`):

- **`validate` output (behaviour change):** `DOMAIN_DIR_EMPTY` moved from `warnings` to the new `notes` array and never fails `--strict`; a missing directory is still a `DOMAIN_DIR_MISSING` warning. The text summary now reads `Valid`, `Failed (strict): N/M files valid, K warnings`, or `Invalid`. `kinetik init` creates the `config/*` domain directories.
- **`UNKNOWN_COMPONENT`:** `validate` and `kinetik_validate_screen` reject unknown `Kinetik.*` / `Kinetik<Name>` components with a did-you-mean hint. An app's own component names are not checked.
- **`OPERATOR_METRICS_PAYLOAD_KEYS`:** `validate` warns (and fails `--strict`) when a transition runs `RECALCULATE_FINAL_QUOTE` with `allowOperatorMetrics` but its `payloadSchema` has none of `actualDistanceMiles`, `actualDurationMinutes`, `actualMetrics`.
- **Invalid scenarios (behaviour change):** in `simulate --invariants`, `--candidate` and `kinetik_check_rule_invariants` a scenario that fails validation is reported as an `INVALID_SCENARIO` violation (`regression.invalidScenarios` for regressions) with `ok: false`, and the rest are still evaluated. `scenariosEvaluated` counts only valid scenarios.
- **Chaos:** `simulate --chaos` events accept an optional ISO `timestamp` that advances the simulated clock (never backwards). Invalid input prints `Chaos not run: invalid input` with `path: message` lines; JSON carries `stage` and `invariants.evaluated`.
