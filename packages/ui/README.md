# `@maetek/kinetik-ui`

Schema-driven and target-adaptive React UI primitives, commerce components, and layout archetype contracts for Kinetik Web, Desktop, and Mobile apps.

## Commerce Components

- `<DynamicProductConfigurator />` — renders interactive controls directly from `Product.inputSchema` (`coordinates`, `tier_select`, `stepper`, `boolean`, `date-time`, `string`, `number`) with controlled `values` (or uncontrolled `initialValues`), same-tick change batching, `customFieldComponents` overrides, unpicked coordinates left `undefined`, `@maetek/kinetik-core` validation, and `hideSubmit` / `formId` for submitting from your own `<button type="submit" form={formId}>`.
- `<QuoteReceiptCard />` — displays auditable itemized `QuoteResult` line items (with `fees_and_taxes` rendered below **Subtotal** and above **Total**), surge badges, eligibility rejections (`showRejectionCodes` default `false`, preserving `data-kinetik-rejection`), `emptyMessage`/`loadingMessage`, and minor-unit formatted currency totals.
- `<CheckoutOrchestrator />` — renders checkout state machine steps dynamically from `UiStepType` with `customStepComponents` overrides (receiving `pendingPayment`), customer-ready defaults (`showRawTelemetry` default `false`, `showPaymentMethodInput` default `false` displaying `labels.paymentMethodSummary` when set or `labels.missingPaymentMethod` with non-`CANCEL` payment buttons disabled when absent — no `'pm_default_card'` fallback — `defaultPaymentMethodId`, `renderPaymentMethod`), displays `"Total"` (`labels.totalPrefix`, default `"Total"`) until payment is captured (switching to `"Charged"` / `labels.chargedPrefix` once captured), disabled submit during pending verification, humanized/overridable labels (including `labels.stateNames`), and optimistic transition locking.
- Optional base stylesheet: `import '@maetek/kinetik-ui/styles.css'` (`"sideEffects": ["*.css"]`) styled purely via `--kinetik-*` CSS custom properties.

## Adaptive Target Primitives (`Kinetik.*`)

Wrap your app in `<KinetikTargetProvider target="web" | "desktop" | "mobile" theme="light" | "dark" brand={{ primary?, foreground? }}>` (or omit `target` for runtime auto-detection via `detectKinetikTarget()`) so `@maetek/kinetik-tokens` CSS variables cascade automatically; omitting `brand.foreground` automatically picks a contrasting `#0F172A` or `#F8FAFC` foreground when `brand.primary` is set:

- `<Kinetik.Page />` — desktop split pane with collapsible sidebar (`hideSidebarLabel`/`showSidebarLabel`, brand CSS variable and secondary button token styling, inherited header/control typography), mobile touch stack with `max(16px, env(safe-area-inset-bottom, 0px))` safe-area padding and `bottomSheet` slot, or web responsive container.
- `<Kinetik.DataGrid />` — desktop high-density multi-sort keyboard-navigable table (`ArrowDown`/`ArrowUp` real DOM focus; inner interactive control guard) with secondary button token-styled export button, inherited header/control typography and a controlled `selectedRowKey` (highlighted row exposed with `aria-current="true"` and `data-kinetik-selected="true"`), mobile `>= 48px` touch list with swipe actions, or web responsive table.
- `<Kinetik.Action />` — uses CSS custom properties (`--kinetik-color-brand-foreground`, WCAG AA `>= 4.5:1`), supports `type="submit"` and optional `onClick`, adapting across desktop (`<kbd>` shortcut hint), mobile (`>= 48px` CTA / FAB pill), and web.
- `<Kinetik.Sheet />` — desktop non-modal docked inspector (`<aside role="region">`), mobile fixed bottom drawer (`top: 'auto'`, `maxWidth: '100%'`, `maxHeight: 'calc(100dvh - env(safe-area-inset-top, 0px))'`, `overflowY: 'auto'`) with safe-area padding, or web centered modal `<dialog>` (`aria-modal="true"`, `maxHeight: 'calc(100dvh - 32px)'`, `overflowY: 'auto'`) using native `showModal()`/`::backdrop` with `closeLabel` (default `"Close"`), backdrop-click dismissal, and `cancel`/`Escape` close support.
- `<Kinetik.StatusBanner />` — desktop footer strip, mobile offline banner with nowrap queued command pill (`queuedLabel`, default `"queued"`), or web toast notification; its action button uses the shared secondary button style.

## Zero-React Layout Archetype Contracts (`@maetek/kinetik-ui/archetypes`)

Import Zod-backed platform blueprint validators in Node CLIs or tooling without pulling in React:

```ts
import {
  REFERENCE_SCREEN_ARCHETYPES,
  safeValidateScreenArchetype,
  validateScreenArchetype,
} from '@maetek/kinetik-ui/archetypes';

const check = safeValidateScreenArchetype(REFERENCE_SCREEN_ARCHETYPES.studioDesktop);
```

Enforces disallowed cross-platform patterns (e.g. `bottom_sheet_primary_nav` on desktop, `persistent_filter_panel` or `< 48px` touch targets on mobile, `os_window_chrome` or missing web fallbacks on web) and validates optional `tokenPaths` against `@maetek/kinetik-tokens`.

## License

MIT
