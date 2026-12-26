---
"@maetek/kinetik-react": minor
---

Rideshare test 5 remediation (`#141`, `#147`):

- `useCheckoutSession` reloads the session when a back-office tag arrives as `session.metadata_updated`, so `session.metadata` and `revision` stay current. `useCheckoutSessions` lists do not refresh on it by themselves; call `refresh()` from a `useTenantEvents` / `useOperatorEvents` callback.
- `useCheckoutSessions`: `refresh()` and `pollIntervalMs` re-read every page loaded with `loadMore()` (in requests of up to 100 rows), so a grown list no longer shrinks back to page one. Changing a filter, `limit`, `sortBy` or `cursor` still resets to page one.
