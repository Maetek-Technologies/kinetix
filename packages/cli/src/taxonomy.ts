import type {
  CheckoutOrchestratorProps,
  DynamicProductConfiguratorProps,
  KinetikActionProps,
  KinetikDataGridProps,
  KinetikPageProps,
  KinetikSheetProps,
  KinetikStatusBannerProps,
  KinetikTargetProviderProps,
  QuoteReceiptCardProps,
} from '@maetek/kinetik-ui';

export interface ComponentTaxonomyEntry {
  name: string;
  importPath: string;
  category: 'provider' | 'adaptive_primitive' | 'commerce_component';
  description: string;
  keyProps: readonly string[];
  adaptations?: {
    web: string;
    desktop: string;
    mobile: string;
  };
}

/**
 * Compile-time exhaustiveness guard ensuring every prop on the real component's Props type
 * is explicitly listed (and no stale or invented prop names remain).
 * Uses type-only imports so `@maetek/kinetik-cli` never loads React at runtime.
 */
function defineTaxonomyEntry<Props>(
  entry: Omit<ComponentTaxonomyEntry, 'keyProps'> & {
    props: Record<keyof Props & string, true>;
  },
): ComponentTaxonomyEntry {
  return {
    name: entry.name,
    importPath: entry.importPath,
    category: entry.category,
    description: entry.description,
    keyProps: Object.freeze(Object.keys(entry.props)),
    ...(entry.adaptations ? { adaptations: entry.adaptations } : {}),
  };
}

/** Machine-readable component taxonomy for `@maetek/kinetik-ui` exposed via `kinetik mcp`. */
export const KINETIK_UI_TAXONOMY: readonly ComponentTaxonomyEntry[] = [
  defineTaxonomyEntry<KinetikTargetProviderProps>({
    name: 'KinetikTargetProvider',
    importPath: '@maetek/kinetik-ui',
    category: 'provider',
    description:
      'Resolves active target (`web` | `desktop` | `mobile`) and theme (`light` | `dark`) and injects preset CSS custom properties.',
    props: {
      target: true,
      theme: true,
      brand: true,
      className: true,
      style: true,
      children: true,
    },
  }),
  defineTaxonomyEntry<KinetikPageProps>({
    name: 'Kinetik.Page',
    importPath: '@maetek/kinetik-ui',
    category: 'adaptive_primitive',
    description: 'Target-adaptive page layout shell.',
    props: {
      title: true,
      subtitle: true,
      sidebar: true,
      defaultSidebarOpen: true,
      hideSidebarLabel: true,
      showSidebarLabel: true,
      headerActions: true,
      footer: true,
      bottomSheet: true,
      target: true,
      className: true,
      children: true,
    },
    adaptations: {
      web: 'Responsive container with semantic header, main, and footer landmarks.',
      desktop: 'Multi-pane split layout with collapsible sidebar toggle and toolbar header.',
      mobile:
        'Single-column touch stack with safe-area padding and bottom-sheet slot (no desktop sidebar).',
    },
  }),
  defineTaxonomyEntry<KinetikDataGridProps<unknown>>({
    name: 'Kinetik.DataGrid',
    importPath: '@maetek/kinetik-ui',
    category: 'adaptive_primitive',
    description: 'Target-adaptive collection viewer and table/list component.',
    props: {
      data: true,
      columns: true,
      getRowKey: true,
      onRowSelect: true,
      selectedRowKey: true,
      onExport: true,
      swipeActions: true,
      emptyMessage: true,
      target: true,
      className: true,
    },
    adaptations: {
      web: 'Responsive HTML table with single-column sorting and row selection (`selectedRowKey` marks the current row with `aria-current`).',
      desktop:
        'High-density table with Shift+click multi-sort, keyboard navigation, and Export button.',
      mobile: 'Stacked <ul> list with >= 48px touch targets and inline swipe action buttons.',
    },
  }),
  defineTaxonomyEntry<KinetikActionProps>({
    name: 'Kinetik.Action',
    importPath: '@maetek/kinetik-ui',
    category: 'adaptive_primitive',
    description: 'Target-adaptive primary, secondary, or danger action control.',
    props: {
      label: true,
      onClick: true,
      type: true,
      fab: true,
      shortcut: true,
      icon: true,
      variant: true,
      disabled: true,
      ariaLabel: true,
      target: true,
      className: true,
    },
    adaptations: {
      web: 'Standard 40px button.',
      desktop: 'Compact 32px toolbar button with <kbd> shortcut hint.',
      mobile: '>= 48px touch CTA or rounded FAB pill when `fab={true}`.',
    },
  }),
  defineTaxonomyEntry<KinetikSheetProps>({
    name: 'Kinetik.Sheet',
    importPath: '@maetek/kinetik-ui',
    category: 'adaptive_primitive',
    description: 'Target-adaptive overlay and inspector container across web, desktop, and mobile.',
    props: {
      open: true,
      onClose: true,
      title: true,
      closeLabel: true,
      target: true,
      className: true,
      children: true,
    },
    adaptations: {
      web: 'Centered modal `<dialog open aria-modal="true">` with backdrop.',
      desktop: 'Non-modal docked inspector panel (`<aside role="region">`).',
      mobile:
        'Fixed bottom-sheet drawer (`<dialog open aria-modal="true">`) with safe-area padding and >= 48px close button.',
    },
  }),
  defineTaxonomyEntry<KinetikStatusBannerProps>({
    name: 'Kinetik.StatusBanner',
    importPath: '@maetek/kinetik-ui',
    category: 'adaptive_primitive',
    description: 'Target-adaptive status and offline queue notification bar.',
    props: {
      status: true,
      message: true,
      pendingQueueCount: true,
      queuedLabel: true,
      actionLabel: true,
      onAction: true,
      target: true,
      className: true,
    },
    adaptations: {
      web: 'Toast notification bar.',
      desktop: 'Compact footer status strip.',
      mobile: 'Prominent offline banner displaying queued command count when > 0.',
    },
  }),
  defineTaxonomyEntry<DynamicProductConfiguratorProps>({
    name: 'DynamicProductConfigurator',
    importPath: '@maetek/kinetik-ui',
    category: 'commerce_component',
    description: 'Renders interactive controls from `Product.inputSchema` with core validation.',
    props: {
      product: true,
      values: true,
      initialValues: true,
      customFieldComponents: true,
      onChange: true,
      onSubmit: true,
      submitLabel: true,
      hideSubmit: true,
      formId: true,
      disabled: true,
      className: true,
    },
  }),
  defineTaxonomyEntry<QuoteReceiptCardProps>({
    name: 'QuoteReceiptCard',
    importPath: '@maetek/kinetik-ui',
    category: 'commerce_component',
    description:
      'Displays itemized quote line items, modifiers, taxes, and eligibility rejections.',
    props: {
      breakdown: true,
      rejections: true,
      isLoading: true,
      locale: true,
      title: true,
      showRejectionCodes: true,
      emptyMessage: true,
      loadingMessage: true,
      labels: true,
      className: true,
    },
  }),
  defineTaxonomyEntry<CheckoutOrchestratorProps>({
    name: 'CheckoutOrchestrator',
    importPath: '@maetek/kinetik-ui',
    category: 'commerce_component',
    description: 'Drives multi-stage checkout workflows with SSE updates and step overrides.',
    props: {
      sessionId: true,
      customStepComponents: true,
      labels: true,
      locale: true,
      stream: true,
      defaultPaymentMethodId: true,
      showPaymentMethodInput: true,
      showRawTelemetry: true,
      renderPaymentMethod: true,
      className: true,
      onEvent: true,
      onPaymentAction: true,
    },
  }),
];
