---
"@maetek/kinetik-core": minor
---

Rideshare test 5 remediation (`#127`, `#128`, `#134`, `#135`, `#136`, `#138`):

- **Refund payload rule widened (`#135`, behaviour change):** a transition that runs `REFUND_PAYMENT` may only declare a `number`/`integer` property in its `payloadSchema` if it also declares `refundAmountMinor`. Anything else fails with `REFUND_PAYLOAD_AMOUNT_KEY`, not just the four names `amountMinor`, `amount`, `refundAmount`, `refundMinor`.
- **Stored workflows are checked structurally only (`#138`):** `validateWorkflowGraph(workflow, { rules: 'publish' | 'structural' })` splits the rules. Publish-time rules (currently `REFUND_PAYLOAD_AMOUNT_KEY`) run on publish and in the CLI. `createCheckoutSession` now uses the new `validateStoredWorkflow` / `StoredCheckoutWorkflowSchema`, so a rule added in a later release never stops sessions on a version that was valid when published. Refund transitions always accept `refundAmountMinor`, even when the pinned `payloadSchema` does not list it. New `auditWorkflowPublishRules(workflow)` lists what a stored version would fail if published today.
- **Upgrade note from 0.7.0:** workflows stored under 0.7.0 whose refund transitions declare `amountMinor`, `amount`, `refundAmount` or `refundMinor` keep working. Partial refunds on them must send `refundAmountMinor`. Publishing a new version requires fixing the `payloadSchema`.
- **Effect params (`#128`):** `INVALID_EFFECT_PARAMS` messages list the params the effect accepts, and `getBuiltInEffectParamKeys(type)` returns them (`undefined` for the open `EMIT_DISPATCH_EVENT`, `SEND_NOTIFICATION`, `CUSTOM`).
- **Operator metrics (`#127`):** added `OPERATOR_METRICS_PAYLOAD_KEYS` and `findOperatorMetricsPayloadWarnings(workflow)` for transitions that run `RECALCULATE_FINAL_QUOTE` with `allowOperatorMetrics` but declare none of `actualDistanceMiles`, `actualDurationMinutes`, `actualMetrics`.
- **Reserved context key (`#136`):** `cancellationFeeBasis` is now in `RESERVED_CONTEXT_KEYS`, so callers can no longer write it.
- **Contract additions (`#124`, `#141`, `#153`):** `StorageHealthResult.missingColumns?: string[]` (`"table.column"`), and `KinetikStreamEventType` gains `'session.metadata_updated'` (a back-office caller changed `session.metadata`) and `'stream.auth_expired'` (final frame before the server closes a stream whose credential expired or was revoked; never on the event bus, never replayed). Exhaustive `switch` statements over the event type need the two new cases.
- **Invalid scenarios (`#134`):** `checkRuleInvariants` and `compareRuleSetRegression` accept `invalidScenarios` and report each as an `INVALID_SCENARIO` violation (`ok: false`) instead of the caller aborting the batch.
