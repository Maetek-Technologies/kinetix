<img src="../../images/kinetik-mark.png" alt="Kinetik Mark" width="56" />

# `@maetek/kinetik-studio-app` (Kinetik Studio · `studio.kinetik.build`)

Desktop-first Tauri v2 & web authoring workspace for visually configuring Kinetik commerce schemas:

- **Multi-Product Workspaces & Templates:** Switch between starter templates (`?template=<id>`), add/remove multiple products in a shared workspace (`products` / `activeProductIndex`), import single- or multi-product JSON bundles, share links via `#state=`, and copy snippets from **Use this in my app**.
- **Product Builder:** Edit `Product` metadata and custom `inputSchema` fields with live `<DynamicProductConfigurator />` preview.
- **Rule Sandbox:** Toggle, add, edit, or delete rules across all 4 phases, adjust peak surge factors, test geofences/tiers plus **Pricing Facts & Context** (promo codes, `demandRatio`, custom customer attributes JSON, and environment facts JSON honoring `hourOfDay` and object `geofences` maps) locally via `@maetek/kinetik-core`'s `evaluatePricing()`, and inspect the full execution trace.
- **Workflow Graph Editor:** Visual SVG state graph with live structural diagnostics from `validateWorkflowGraph()`, `admin` actor transition authoring, and declarative state `timeout` editing (`afterSeconds`, `event`, and `⏱` node badges).
- **Mobile Simulator:** Embedded ephemeral `@maetek/kinetik-server` phone preview running `<CheckoutOrchestrator />` with `Customer`/`Driver`/`System`/`Admin` actor switching, a **Trigger Timeout / Sweep** button (advancing the simulated clock past `stateTimeoutAt` and calling `server.sweep()`), and a warning banner when unregistered `CUSTOM` effects run as stubs.
- **Publish with Pre-Flight Optimistic Concurrency & Conflict Diffs:** Pre-flight checks all workspace product, ruleset, and workflow versions against the server before issuing any write, then publishes atomically in a single request via `POST /v1/admin/definitions/publish` (`expectedVersion` / `If-Match`) — with automatic `404` fallback to sequential publishing that reports `Already published: ...` on partial failure. On drift or `409 VERSION_CONFLICT`, shows structured per-artifact diffs and collapsible JSON comparisons with non-destructive actions: **Rebase My Changes onto Latest Versions** (compares each artifact with the `baseWorkspace` snapshot kept in local storage: an artifact changed on one side only is taken from that side; a RuleSet changed on both sides is merged by rule id and by ruleset field, asking only for a rule or field changed differently on both sides, or changed on one side and deleted on the other; a Product or Workflow changed on both sides, or any artifact without a baseline, needs a whole-artifact choice between **Keep My Version** and **Take Server Version**), **Copy My Changes (JSON)** (with textarea fallback), and in-app two-step confirmed **Discard Local & Reload Latest** / **Force Publish Overwrite** (`allowAutoIncrement: true`).

> **Local server and CORS:** Publishing to the `localhost:4000` target works out of the box against `pnpm --filter @maetek/kinetik-example-rideshare start` (non-production), which allows Studio's dev origin (`http://localhost:1422`) by default. If you set `CORS_ORIGINS` on the server, serve Studio from another host/port, or run the server with `NODE_ENV=production`, add Studio's origin to `CORS_ORIGINS` or every request fails with "Failed to fetch".

## Commands

```bash
pnpm --filter @maetek/kinetik-studio-app dev         # Start Vite dev server (port 1422)
pnpm --filter @maetek/kinetik-studio-app build       # Build web bundle for studio.kinetik.build
pnpm --filter @maetek/kinetik-studio-app test        # Run Vitest + RTL tests
pnpm --filter @maetek/kinetik-studio-app tauri dev   # Launch Tauri v2 desktop window
```
