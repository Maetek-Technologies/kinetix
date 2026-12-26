# `@maetek/kinetik-react`

Headless React provider and hooks connecting web and Tauri v2 applications to `@maetek/kinetik-server` via `@maetek/kinetik-client`:

- `<KinetikProvider client={client} tenantId="..." />`
- `useCustomer(options?)` (loads authenticated customer profile and saved addresses, exposing `customer`, `isLoading`, `isUpdating`, `error`, `refresh()`, and `updateProfile()`)
- `useProduct(slug)`
- `useQuote(productSlug, inputs, options?)` (debounced live pricing + `estimateOnly` anonymous mode + structured eligibility rejections; synchronously clears stale state on input change while pending debounce/fetch so `quote: null`, `breakdown: null`, `rejections: []`, `error: null`, and `isLoading: true` are returned immediately)
- `useCheckoutSession(sessionId, options?)` (auto-reconnecting SSE with `reconnect()` and automatic closed-stream reopening after a successful `refetch()`, hydrating `quoteSummary` from `session.snapshot`, reconnect snapshot drift reload, reload on `session.metadata_updated` (back-office tags), scoped stream vs. action error clearing, `mergeHydratedTelemetry`, idempotent `dispatchEvent` with optimistic transition lock, plus `pendingPayment` & `confirmPayment()` for 3-D Secure)
- `useCheckoutSessions(options?)` (tenant- & actor-scoped listing with reporting filters `state`, `states`, `status`, `customerId`, `operatorId`, `productId`, `hasPendingTransition`, `paymentStatus`, `createdAfter`, `createdBefore`, `updatedAfter`, `updatedBefore`, canonicalized key-order-independent `metadata` & `excludeMetadata` forwarding, `sortBy`, `limit`, paging via `cursor`/`nextCursor`/`hasMore`/`isLoadingMore`/`loadMore()`, stale-cursor reload guard with ID deduplication, `refresh()`, and optional `pollIntervalMs` for dispatch queues and trip history; `refresh()` and polling re-read every page loaded with `loadMore()` in requests of up to 100 rows, and a change of filter, `limit`, `sortBy` or `cursor` resets to page one; lists do not refresh on `session.metadata_updated` by themselves, so call `refresh()` from a `useTenantEvents` / `useOperatorEvents` callback)
- `useOperatorEvents(options?)` / `useTenantEvents(options?)` (SSE subscriptions for operator and admin/system/auditor event streams with stabilized `types` keys, ref-backed `onEvent`/`onError` callbacks, `enabled`, `lastEventId`, `idleTimeoutMs`, and `reconnect()`)

## License

MIT
