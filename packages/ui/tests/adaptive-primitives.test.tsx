import { KINETIK_TARGET_PRESETS, KINETIK_TOKENS } from '@maetek/kinetik-tokens';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Kinetik,
  type KinetikDataGridColumn,
  KinetikTargetProvider,
  detectKinetikTarget,
  useKinetikTarget,
} from '../src';

interface RecordRow {
  id: string;
  tier: string;
  fare: number;
  driver: string;
}

const SAMPLE_ROWS: RecordRow[] = [
  { id: 'r1', tier: 'Standard', fare: 2400, driver: 'Zoe' },
  { id: 'r2', tier: 'XL', fare: 4200, driver: 'Alex' },
  { id: 'r3', tier: 'Standard', fare: 1800, driver: 'Maya' },
];

const COLUMNS: KinetikDataGridColumn<RecordRow>[] = [
  { key: 'tier', header: 'Tier', sortable: true },
  { key: 'fare', header: 'Fare', sortable: true },
  { key: 'driver', header: 'Driver', sortable: true },
];

afterEach(() => {
  cleanup();
});

function TargetReadout() {
  const ctx = useKinetikTarget();
  return (
    <span data-testid="target-readout">
      {ctx.target}:{ctx.theme}:{ctx.accentHex}
    </span>
  );
}

describe('KinetikTargetProvider & detectKinetikTarget', () => {
  it('injects target attributes, dark theme, and CSS custom properties', () => {
    const { container } = render(
      <KinetikTargetProvider target="desktop" theme="dark">
        <TargetReadout />
      </KinetikTargetProvider>,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.getAttribute('data-kinetik-target')).toBe('desktop');
    expect(wrapper.getAttribute('data-kinetik-theme')).toBe('dark');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-primary')).toBe(
      KINETIK_TARGET_PRESETS.desktop.accentHex,
    );
    expect(wrapper.style.getPropertyValue('--kinetik-control-min-height')).toBe('32px');
    expect(screen.getByTestId('target-readout').textContent).toBe(
      `desktop:dark:${KINETIK_TARGET_PRESETS.desktop.accentHex}`,
    );
  });

  it('falls back to web in jsdom when no Tauri globals or coarse pointer are present', () => {
    expect(detectKinetikTarget()).toBe('web');

    render(<TargetReadout />);
    expect(screen.getByTestId('target-readout').textContent).toBe(
      `web:light:${KINETIK_TARGET_PRESETS.web.accentHex}`,
    );
  });

  it('KinetikTargetProvider injects dark theme CSS variables and brand foreground variable', () => {
    const { container, rerender } = render(
      <KinetikTargetProvider target="web" theme="light">
        <TargetReadout />
      </KinetikTargetProvider>,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.style.getPropertyValue('--kinetik-color-surface-canvas')).toBe('#F8FAFC');
    expect(wrapper.style.getPropertyValue('--kinetik-color-surface-elevated')).toBe('#FFFFFF');
    expect(wrapper.style.getPropertyValue('--kinetik-color-text-primary')).toBe('#0F172A');
    expect(wrapper.style.getPropertyValue('--kinetik-color-border-default')).toBe('#CBD5E1');
    expect(wrapper.style.getPropertyValue('--kinetik-color-status-error')).toBe('#DC2626');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-primary')).toBe('#00C6FF');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-foreground')).toBe('#0F172A');

    rerender(
      <KinetikTargetProvider target="desktop" theme="dark">
        <TargetReadout />
      </KinetikTargetProvider>,
    );

    expect(wrapper.style.getPropertyValue('--kinetik-color-surface-canvas')).toBe('#020617');
    expect(wrapper.style.getPropertyValue('--kinetik-color-surface-elevated')).toBe('#0F172A');
    expect(wrapper.style.getPropertyValue('--kinetik-color-surface-subtle')).toBe('#1E293B');
    expect(wrapper.style.getPropertyValue('--kinetik-color-text-primary')).toBe('#F8FAFC');
    expect(wrapper.style.getPropertyValue('--kinetik-color-text-secondary')).toBe('#CBD5E1');
    expect(wrapper.style.getPropertyValue('--kinetik-color-text-inverse')).toBe('#0F172A');
    expect(wrapper.style.getPropertyValue('--kinetik-color-border-default')).toBe('#334155');
    expect(wrapper.style.getPropertyValue('--kinetik-color-status-error')).toBe('#DC2626');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-primary')).toBe('#0052FF');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-foreground')).toBe('#F8FAFC');

    rerender(
      <KinetikTargetProvider target="mobile" theme="dark">
        <TargetReadout />
      </KinetikTargetProvider>,
    );

    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-primary')).toBe('#FF5500');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-foreground')).toBe('#0F172A');
  });

  it('KinetikTargetProvider brand prop overrides --kinetik-color-brand-primary and --kinetik-color-brand-foreground', () => {
    const { container, rerender } = render(
      <KinetikTargetProvider target="web" brand={{ primary: '#16A34A', foreground: '#FFFFFF' }}>
        <TargetReadout />
      </KinetikTargetProvider>,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-primary')).toBe('#16A34A');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-foreground')).toBe('#FFFFFF');
    expect(screen.getByTestId('target-readout').textContent).toBe('web:light:#16A34A');

    // Auto-selects contrasting foreground when only brand.primary is provided
    rerender(
      <KinetikTargetProvider target="web" brand={{ primary: '#1E293B' }}>
        <TargetReadout />
      </KinetikTargetProvider>,
    );
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-primary')).toBe('#1E293B');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-foreground')).toBe('#F8FAFC');

    // Light brand color gets dark ink foreground automatically
    rerender(
      <KinetikTargetProvider target="desktop" brand={{ primary: '#FDE047' }}>
        <TargetReadout />
      </KinetikTargetProvider>,
    );
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-primary')).toBe('#FDE047');
    expect(wrapper.style.getPropertyValue('--kinetik-color-brand-foreground')).toBe('#0F172A');
  });
});

describe('Kinetik.Page', () => {
  it('renders collapsible sidebar toggle on desktop', () => {
    render(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.Page title="Studio" sidebar={<nav>Filters</nav>}>
          <p>Workbench</p>
        </Kinetik.Page>
      </Kinetik.TargetProvider>,
    );

    expect(document.querySelector('[data-kinetik-layout="desktop-split"]')).not.toBeNull();
    expect(document.querySelector('[data-kinetik-slot="sidebar"]')).not.toBeNull();

    const toggle = screen.getByRole('button', { name: 'Hide Sidebar' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.style.borderColor).toBe('var(--kinetik-color-brand-primary)');
    expect(toggle.style.backgroundColor).toBe('var(--kinetik-color-surface-elevated)');
    expect(toggle.style.color).toBe('var(--kinetik-color-text-primary)');
    expect(toggle.style.borderRadius).toBe(KINETIK_TOKENS.radius.sm);
    expect(toggle.style.cursor).toBe('pointer');

    fireEvent.click(toggle);
    expect(document.querySelector('[data-kinetik-slot="sidebar"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show Sidebar' }).getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  it('supports custom hideSidebarLabel and showSidebarLabel on desktop', () => {
    render(
      <Kinetik.TargetProvider target="desktop" brand={{ primary: '#16A34A' }}>
        <Kinetik.Page
          title="Studio"
          sidebar={<nav>Filters</nav>}
          hideSidebarLabel="Collapse Panel"
          showSidebarLabel="Expand Panel"
        >
          <p>Workbench</p>
        </Kinetik.Page>
      </Kinetik.TargetProvider>,
    );

    const toggle = screen.getByRole('button', { name: 'Collapse Panel' });
    expect(toggle.style.borderColor).toBe('var(--kinetik-color-brand-primary)');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Expand Panel' })).toBeTruthy();
  });

  it('omits desktop sidebar and renders bottomSheet slot on mobile', () => {
    render(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.Page
          title="Rides"
          sidebar={<nav>Should Not Render</nav>}
          bottomSheet={<div>Active Trip Drawer</div>}
        >
          <p>Map</p>
        </Kinetik.Page>
      </Kinetik.TargetProvider>,
    );

    expect(document.querySelector('[data-kinetik-layout="mobile-stack"]')).not.toBeNull();
    expect(document.querySelector('[data-kinetik-slot="sidebar"]')).toBeNull();
    expect(screen.queryByText('Should Not Render')).toBeNull();
    expect(document.querySelector('[data-kinetik-slot="bottom-sheet"]')?.textContent).toContain(
      'Active Trip Drawer',
    );
  });

  it('renders responsive layout on web', () => {
    render(
      <Kinetik.TargetProvider target="web">
        <Kinetik.Page title="Storefront">
          <p>Catalog</p>
        </Kinetik.Page>
      </Kinetik.TargetProvider>,
    );

    expect(document.querySelector('[data-kinetik-layout="web-responsive"]')).not.toBeNull();
  });

  it('KinetikPage mobile uses max(16px, env(safe-area-inset-bottom, 0px))', () => {
    render(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.Page title="Mobile Safe Area">
          <p>Content</p>
        </Kinetik.Page>
      </Kinetik.TargetProvider>,
    );

    const page = document.querySelector('[data-kinetik-component="page"]') as HTMLElement;
    expect(page).not.toBeNull();
    expect(page.style.paddingBottom).toBe('max(16px, env(safe-area-inset-bottom, 0px))');
  });
});

describe('Kinetik.DataGrid', () => {
  it('marks the row named by selectedRowKey with aria-current, a data attribute and a highlight on table and mobile targets', () => {
    const selectedKey = SAMPLE_ROWS[1]?.id as string;
    const otherKey = SAMPLE_ROWS[0]?.id as string;
    const { rerender } = render(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.DataGrid
          data={SAMPLE_ROWS}
          columns={COLUMNS}
          getRowKey={(row) => row.id}
          onRowSelect={() => {}}
          selectedRowKey={selectedKey}
        />
      </Kinetik.TargetProvider>,
    );

    const selectedRow = document.querySelector(
      `tr[data-kinetik-row-key="${selectedKey}"]`,
    ) as HTMLElement;
    const otherRow = document.querySelector(
      `tr[data-kinetik-row-key="${otherKey}"]`,
    ) as HTMLElement;
    expect(selectedRow.getAttribute('data-kinetik-selected')).toBe('true');
    expect(selectedRow.getAttribute('aria-current')).toBe('true');
    expect(selectedRow.style.backgroundColor).not.toBe('');
    expect(otherRow.hasAttribute('data-kinetik-selected')).toBe(false);
    expect(otherRow.hasAttribute('aria-current')).toBe(false);
    expect(otherRow.style.backgroundColor).toBe('');
    // aria-selected is only valid inside role="grid"; the table keeps its native table role.
    expect(document.querySelector('[aria-selected]')).toBeNull();
    expect(document.querySelector('table')?.getAttribute('role')).toBeNull();
    expect(document.querySelectorAll('[data-kinetik-selected="true"]')).toHaveLength(1);

    rerender(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.DataGrid
          data={SAMPLE_ROWS}
          columns={COLUMNS}
          getRowKey={(row) => row.id}
          onRowSelect={() => {}}
          selectedRowKey={selectedKey}
        />
      </Kinetik.TargetProvider>,
    );
    const selectedItem = document.querySelector(
      `li[data-kinetik-row-key="${selectedKey}"]`,
    ) as HTMLElement;
    expect(selectedItem.getAttribute('data-kinetik-selected')).toBe('true');
    expect(selectedItem.style.backgroundColor).not.toBe('');
    expect(
      selectedItem.querySelector('[data-kinetik-row-select="true"]')?.getAttribute('aria-current'),
    ).toBe('true');
    const otherItem = document.querySelector(
      `li[data-kinetik-row-key="${otherKey}"]`,
    ) as HTMLElement;
    expect(otherItem.hasAttribute('data-kinetik-selected')).toBe(false);
    expect(
      otherItem.querySelector('[data-kinetik-row-select="true"]')?.hasAttribute('aria-current'),
    ).toBe(false);

    rerender(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.DataGrid data={SAMPLE_ROWS} columns={COLUMNS} getRowKey={(row) => row.id} />
      </Kinetik.TargetProvider>,
    );
    expect(document.querySelector('[data-kinetik-selected]')).toBeNull();
    expect(document.querySelector('[aria-current]')).toBeNull();
  });

  it('supports multi-column sort, keyboard navigation, and export on desktop', () => {
    const onRowSelect = vi.fn();
    const onExport = vi.fn();

    render(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.DataGrid
          data={SAMPLE_ROWS}
          columns={COLUMNS}
          getRowKey={(row) => row.id}
          onRowSelect={onRowSelect}
          onExport={onExport}
        />
      </Kinetik.TargetProvider>,
    );

    expect(document.querySelector('[data-kinetik-datagrid-mode="table"]')).not.toBeNull();

    // Multi-sort: primary by Tier asc, secondary by Fare asc (Shift+click)
    const tierSortBtn = screen.getByRole('button', { name: /Tier/ });
    expect(tierSortBtn.style.fontFamily).toBe('inherit');
    expect(tierSortBtn.style.fontSize).toBe('inherit');
    expect(tierSortBtn.style.color).toBe('inherit');
    fireEvent.click(tierSortBtn);
    fireEvent.click(screen.getByRole('button', { name: /Fare/ }), { shiftKey: true });

    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows.map((el) => el.getAttribute('data-kinetik-row-key'))).toEqual(['r3', 'r1', 'r2']);

    // Keyboard navigation: ArrowDown from row 0 to row 1, then Enter
    fireEvent.keyDown(rows[0] as HTMLElement, { key: 'ArrowDown' });
    const updatedRows = Array.from(document.querySelectorAll('tbody tr'));
    expect(updatedRows[1]?.getAttribute('data-kinetik-focused')).toBe('true');

    fireEvent.keyDown(updatedRows[1] as HTMLElement, { key: 'Enter' });
    expect(onRowSelect).toHaveBeenCalledWith(SAMPLE_ROWS[0]);

    // Export callback receives currently sorted rows
    const exportBtn = screen.getByRole('button', { name: 'Export' });
    expect(exportBtn.style.backgroundColor).toBe('var(--kinetik-color-surface-elevated)');
    expect(exportBtn.style.color).toBe('var(--kinetik-color-text-primary)');
    expect(exportBtn.style.borderRadius).toBe(KINETIK_TOKENS.radius.sm);
    expect(exportBtn.style.cursor).toBe('pointer');
    fireEvent.click(exportBtn);
    expect(onExport).toHaveBeenCalledWith([SAMPLE_ROWS[2], SAMPLE_ROWS[0], SAMPLE_ROWS[1]]);
  });

  it('renders thumb-accessible list with >= 48px targets and swipe actions on mobile', () => {
    const onSwipeEdit = vi.fn();
    const onRowSelect = vi.fn();

    render(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.DataGrid
          data={SAMPLE_ROWS}
          columns={COLUMNS}
          getRowKey={(row) => row.id}
          onRowSelect={onRowSelect}
          swipeActions={[{ id: 'edit', label: 'Edit', onSelect: onSwipeEdit }]}
        />
      </Kinetik.TargetProvider>,
    );

    expect(document.querySelector('[data-kinetik-datagrid-mode="mobile-list"]')).not.toBeNull();
    expect(document.querySelector('ul')).not.toBeNull();

    const rowButtons = Array.from(document.querySelectorAll('[data-kinetik-row-select="true"]'));
    expect(rowButtons).toHaveLength(3);
    expect((rowButtons[0] as HTMLElement).style.minHeight).toBe('48px');
    expect((rowButtons[0] as HTMLElement).style.fontFamily).toBe('inherit');
    expect((rowButtons[0] as HTMLElement).style.fontSize).toBe('inherit');
    expect((rowButtons[0] as HTMLElement).style.color).toBe('inherit');

    fireEvent.click(rowButtons[1] as HTMLElement);
    expect(onRowSelect).toHaveBeenCalledWith(SAMPLE_ROWS[1]);

    const editButtons = screen.getAllByRole('button', { name: 'Edit' });
    const editBtn = editButtons[0] as HTMLElement;
    expect(editBtn.style.minHeight).toBe('48px');
    expect(editBtn.style.backgroundColor).toBe('var(--kinetik-color-surface-elevated)');
    expect(editBtn.style.color).toBe('var(--kinetik-color-text-primary)');
    expect(editBtn.style.borderRadius).toBe(KINETIK_TOKENS.radius.sm);
    expect(editBtn.style.cursor).toBe('pointer');
    fireEvent.click(editBtn);
    expect(onSwipeEdit).toHaveBeenCalledWith(SAMPLE_ROWS[0]);
  });

  it('renders responsive grid and empty message on web', () => {
    const { rerender } = render(
      <Kinetik.TargetProvider target="web">
        <Kinetik.DataGrid data={SAMPLE_ROWS} columns={COLUMNS} getRowKey={(row) => row.id} />
      </Kinetik.TargetProvider>,
    );

    expect(document.querySelector('[data-kinetik-datagrid-mode="responsive-grid"]')).not.toBeNull();

    rerender(
      <Kinetik.TargetProvider target="web">
        <Kinetik.DataGrid
          data={[]}
          columns={COLUMNS}
          getRowKey={(row) => row.id}
          emptyMessage="Nothing queued."
        />
      </Kinetik.TargetProvider>,
    );

    expect(screen.getByText('Nothing queued.')).toBeTruthy();
  });

  it('KinetikDataGrid moves DOM focus across rows with ArrowDown/ArrowUp and does not call onRowSelect when pressing Enter/Space on an inner button', () => {
    const onRowSelect = vi.fn();
    const onActionClick = vi.fn();

    const actionColumns: KinetikDataGridColumn<RecordRow>[] = [
      ...COLUMNS,
      {
        key: 'actions',
        header: 'Actions',
        render: (row) => (
          <button type="button" onClick={() => onActionClick(row.id)}>
            Inspect {row.id}
          </button>
        ),
      },
    ];

    render(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.DataGrid
          data={SAMPLE_ROWS}
          columns={actionColumns}
          getRowKey={(row) => row.id}
          onRowSelect={onRowSelect}
        />
      </Kinetik.TargetProvider>,
    );

    const rows = Array.from(document.querySelectorAll('tbody tr')) as HTMLElement[];
    expect(rows).toHaveLength(3);

    rows[0]?.focus();
    expect(document.activeElement).toBe(rows[0]);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows[1]);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows[2]);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(rows[1]);

    const innerButton = screen.getByRole('button', { name: 'Inspect r2' });
    innerButton.focus();
    expect(document.activeElement).toBe(innerButton);

    const enterAllowed = fireEvent.keyDown(innerButton, { key: 'Enter' });
    expect(enterAllowed).toBe(true);
    fireEvent.click(innerButton);

    const spaceAllowed = fireEvent.keyDown(innerButton, { key: ' ' });
    expect(spaceAllowed).toBe(true);
    fireEvent.click(innerButton);

    expect(onActionClick).toHaveBeenCalledTimes(2);
    expect(onActionClick).toHaveBeenNthCalledWith(1, 'r2');
    expect(onActionClick).toHaveBeenNthCalledWith(2, 'r2');
    expect(onRowSelect).not.toHaveBeenCalled();

    rows[1]?.focus();
    fireEvent.keyDown(rows[1] as HTMLElement, { key: 'Enter' });
    expect(onRowSelect).toHaveBeenCalledTimes(1);
    expect(onRowSelect).toHaveBeenCalledWith(SAMPLE_ROWS[1]);
  });
});

describe('Kinetik.Action', () => {
  it('adapts height, mode, and shortcut hint across targets', () => {
    const onClick = vi.fn();

    const { rerender } = render(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.Action label="New Rule" shortcut="⌘K" onClick={onClick} />
      </Kinetik.TargetProvider>,
    );

    let button = screen.getByRole('button', { name: /New Rule/ });
    expect(button.getAttribute('data-kinetik-action-mode')).toBe('toolbar-button');
    expect(button.style.minHeight).toBe('32px');
    expect(document.querySelector('kbd[data-kinetik-shortcut="true"]')?.textContent).toBe('⌘K');

    rerender(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.Action label="New Ride" fab shortcut="⌘K" onClick={onClick} />
      </Kinetik.TargetProvider>,
    );

    button = screen.getByRole('button', { name: 'New Ride' });
    expect(button.getAttribute('data-kinetik-action-mode')).toBe('fab');
    expect(button.style.minHeight).toBe('48px');
    expect(button.style.minWidth).toBe('48px');
    expect(document.querySelector('kbd')).toBeNull();

    rerender(
      <Kinetik.TargetProvider target="web">
        <Kinetik.Action label="Continue" onClick={onClick} />
      </Kinetik.TargetProvider>,
    );

    button = screen.getByRole('button', { name: 'Continue' });
    expect(button.getAttribute('data-kinetik-action-mode')).toBe('button');
    expect(button.style.minHeight).toBe('40px');
  });

  it('KinetikAction uses CSS custom properties instead of hardcoded hex', () => {
    render(
      <Kinetik.TargetProvider target="web" theme="dark">
        <Kinetik.Action label="Primary CTA" variant="primary" />
        <Kinetik.Action label="Secondary CTA" variant="secondary" />
        <Kinetik.Action label="Danger CTA" variant="danger" />
      </Kinetik.TargetProvider>,
    );

    const primary = screen.getByRole('button', { name: 'Primary CTA' });
    const secondary = screen.getByRole('button', { name: 'Secondary CTA' });
    const danger = screen.getByRole('button', { name: 'Danger CTA' });

    expect(primary.style.backgroundColor).toBe('var(--kinetik-color-brand-primary)');
    expect(primary.style.color).toBe('var(--kinetik-color-brand-foreground)');

    expect(secondary.style.backgroundColor).toBe('var(--kinetik-color-surface-elevated)');
    expect(secondary.style.color).toBe('var(--kinetik-color-text-primary)');
    expect(secondary.style.border).toBe('1px solid var(--kinetik-color-border-default)');

    expect(danger.style.backgroundColor).toBe('var(--kinetik-color-status-error)');
    expect(danger.style.color).toBe('var(--kinetik-color-status-error-foreground)');

    for (const btn of [primary, secondary, danger]) {
      const styleAttr = btn.getAttribute('style') ?? '';
      expect(styleAttr).not.toMatch(/#[0-9a-f]{3,8}/i);
      expect(styleAttr).not.toMatch(/rgb\(/i);
    }
  });

  it('KinetikAction accepts type="submit" without onClick', () => {
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());

    render(
      <Kinetik.TargetProvider target="mobile">
        <form onSubmit={onSubmit}>
          <Kinetik.Action label="Book Ride" type="submit" />
          <Kinetik.Action label="Reset Form" type="reset" variant="secondary" />
          <Kinetik.Action label="Default Button" />
        </form>
      </Kinetik.TargetProvider>,
    );

    const submitBtn = screen.getByRole('button', { name: 'Book Ride' });
    const resetBtn = screen.getByRole('button', { name: 'Reset Form' });
    const defaultBtn = screen.getByRole('button', { name: 'Default Button' });

    expect(submitBtn.getAttribute('type')).toBe('submit');
    expect(resetBtn.getAttribute('type')).toBe('reset');
    expect(defaultBtn.getAttribute('type')).toBe('button');

    fireEvent.click(submitBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('Kinetik.Sheet', () => {
  it('returns null when closed and closes on Escape or button click', () => {
    const onClose = vi.fn();

    const { rerender } = render(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.Sheet open={false} onClose={onClose} title="Trip Details">
          <p>Hidden</p>
        </Kinetik.Sheet>
      </Kinetik.TargetProvider>,
    );

    expect(screen.queryByRole('dialog')).toBeNull();

    rerender(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.Sheet open={true} onClose={onClose} title="Trip Details">
          <p>Visible</p>
        </Kinetik.Sheet>
      </Kinetik.TargetProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Trip Details' });
    expect(dialog.getAttribute('data-kinetik-sheet-mode')).toBe('bottom-sheet');
    const closeBtn = screen.getByRole('button', { name: 'Close' });
    expect(closeBtn.style.minHeight).toBe('48px');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(2);

    rerender(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.Sheet open={true} onClose={onClose} title="Inspector">
          <p>Props</p>
        </Kinetik.Sheet>
      </Kinetik.TargetProvider>,
    );
    expect(
      screen.getByRole('region', { name: 'Inspector' }).getAttribute('data-kinetik-sheet-mode'),
    ).toBe('docked-inspector');

    rerender(
      <Kinetik.TargetProvider target="web">
        <Kinetik.Sheet open={true} onClose={onClose} title="Modal">
          <p>Body</p>
        </Kinetik.Sheet>
      </Kinetik.TargetProvider>,
    );
    expect(screen.getByRole('dialog').getAttribute('data-kinetik-sheet-mode')).toBe('modal');
  });

  it('KinetikSheet positions fixed at bottom on mobile, sets aria-modal on web, and renders non-modal aside without aria-modal on desktop', () => {
    const onClose = vi.fn();

    const { rerender } = render(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.Sheet open={true} onClose={onClose} title="Mobile Drawer">
          <p>Drawer Content</p>
        </Kinetik.Sheet>
      </Kinetik.TargetProvider>,
    );

    const mobileSheet = screen.getByRole('dialog', { name: 'Mobile Drawer' });
    expect(mobileSheet.style.position).toBe('fixed');
    expect(mobileSheet.style.top).toBe('auto');
    expect(mobileSheet.style.left).toBe('0px');
    expect(mobileSheet.style.right).toBe('0px');
    expect(mobileSheet.style.bottom).toBe('0px');
    expect(mobileSheet.style.maxWidth).toBe('100%');
    expect(mobileSheet.style.maxHeight).toBe('calc(100dvh - env(safe-area-inset-top, 0px))');
    expect(mobileSheet.style.overflowY).toBe('auto');
    expect(mobileSheet.style.zIndex).toBe('50');
    expect(mobileSheet.style.paddingBottom).toBe('max(16px, env(safe-area-inset-bottom, 0px))');
    expect(mobileSheet.getAttribute('aria-modal')).toBe('true');
    expect(document.querySelector('[data-kinetik-sheet-backdrop="true"]')).not.toBeNull();

    rerender(
      <Kinetik.TargetProvider target="web">
        <Kinetik.Sheet open={true} onClose={onClose} title="Web Modal">
          <p>Modal Content</p>
        </Kinetik.Sheet>
      </Kinetik.TargetProvider>,
    );

    const webSheet = screen.getByRole('dialog', { name: 'Web Modal' });
    expect(webSheet.getAttribute('aria-modal')).toBe('true');
    expect(webSheet.style.position).toBe('fixed');
    expect(webSheet.style.top).toBe('50%');
    expect(webSheet.style.left).toBe('50%');
    expect(webSheet.style.transform).toBe('translate(-50%, -50%)');
    expect(webSheet.style.maxHeight).toBe('calc(100dvh - 32px)');
    expect(webSheet.style.overflowY).toBe('auto');
    expect(document.querySelector('[data-kinetik-sheet-backdrop="true"]')).not.toBeNull();

    rerender(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.Sheet open={true} onClose={onClose} title="Desktop Inspector">
          <p>Inspector Content</p>
        </Kinetik.Sheet>
      </Kinetik.TargetProvider>,
    );

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('[data-kinetik-sheet-backdrop="true"]')).toBeNull();
    const desktopSheet = screen.getByRole('region', { name: 'Desktop Inspector' });
    expect(desktopSheet.tagName).toBe('ASIDE');
    expect(desktopSheet.getAttribute('data-kinetik-sheet-mode')).toBe('docked-inspector');
    expect(desktopSheet.hasAttribute('aria-modal')).toBe(false);
  });

  it('calls showModal(), handles cancel event, styles Close button, and supports closeLabel', () => {
    const onClose = vi.fn();
    const proto = HTMLDialogElement.prototype as HTMLDialogElement & {
      showModal?: () => void;
      close?: () => void;
    };
    const originalShowModal = proto.showModal;
    const originalClose = proto.close;
    const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    const closeSpy = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    });
    proto.showModal = showModalSpy;
    proto.close = closeSpy;

    try {
      const { rerender, unmount } = render(
        <Kinetik.TargetProvider target="mobile">
          <Kinetik.Sheet open={true} onClose={onClose} title="Trip Sheet" closeLabel="Dismiss">
            <p>Body</p>
          </Kinetik.Sheet>
        </Kinetik.TargetProvider>,
      );

      expect(showModalSpy).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-kinetik-sheet-backdrop="true"]')).toBeNull();
      const dialog = screen.getByRole('dialog', { name: 'Trip Sheet' });
      expect(dialog.style.padding).toBe('0px');
      expect(dialog.style.top).toBe('auto');
      expect(dialog.style.bottom).toBe('0px');
      expect(dialog.style.maxWidth).toBe('100%');
      expect(dialog.style.maxHeight).toBe('calc(100dvh - env(safe-area-inset-top, 0px))');
      expect(dialog.style.overflowY).toBe('auto');
      const sheetBody = dialog.querySelector('[data-kinetik-sheet-body="true"]') as HTMLElement;
      expect(sheetBody).not.toBeNull();
      expect(sheetBody.style.paddingBottom).toBe('max(16px, env(safe-area-inset-bottom, 0px))');

      const closeBtn = screen.getByRole('button', { name: 'Dismiss' });
      expect(closeBtn.style.backgroundColor).toContain('var(--kinetik-color-');
      expect(closeBtn.style.border).toContain('var(--kinetik-color-');

      // Re-rendering with a new inline onClose arrow must NOT close/reopen the native modal.
      const secondOnClose = vi.fn();
      rerender(
        <Kinetik.TargetProvider target="mobile">
          <Kinetik.Sheet
            open={true}
            onClose={() => secondOnClose()}
            title="Trip Sheet"
            closeLabel="Dismiss"
          >
            <p>Updated Body</p>
          </Kinetik.Sheet>
        </Kinetik.TargetProvider>,
      );
      expect(showModalSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(0);

      // Clicking inside the sheet body must NOT dismiss; clicking the dialog backdrop must call latest onClose.
      fireEvent.click(sheetBody);
      fireEvent.click(screen.getByText('Updated Body'));
      expect(secondOnClose).toHaveBeenCalledTimes(0);

      fireEvent.click(dialog);
      expect(secondOnClose).toHaveBeenCalledTimes(1);

      const cancelEvent = new Event('cancel', { cancelable: true });
      dialog.dispatchEvent(cancelEvent);
      expect(cancelEvent.defaultPrevented).toBe(true);
      expect(secondOnClose).toHaveBeenCalledTimes(2);
      expect(onClose).toHaveBeenCalledTimes(0);

      unmount();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalShowModal === undefined) {
        Reflect.deleteProperty(proto, 'showModal');
      } else {
        proto.showModal = originalShowModal;
      }
      if (originalClose === undefined) {
        Reflect.deleteProperty(proto, 'close');
      } else {
        proto.close = originalClose;
      }
    }
  });
});

describe('Kinetik.StatusBanner', () => {
  it('styles the action button as a secondary button instead of a bare browser button', () => {
    render(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.StatusBanner
          status="warning"
          message="Sync paused"
          actionLabel="Retry"
          onAction={() => {}}
        />
      </Kinetik.TargetProvider>,
    );
    const button = screen.getByRole('button', { name: 'Retry' });
    expect(button.style.border).toBe('1px solid var(--kinetik-color-border-default)');
    expect(button.style.backgroundColor).toBe('var(--kinetik-color-surface-elevated)');
    expect(button.style.color).toBe('var(--kinetik-color-text-primary)');
    expect(button.style.fontWeight).toBe('600');
    expect(button.style.minHeight).not.toBe('');
  });

  it('renders offline alert with queued command count on mobile and adapts across targets', () => {
    const onRetry = vi.fn();

    const { rerender } = render(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.StatusBanner
          status="offline"
          message="No network connection"
          pendingQueueCount={3}
          actionLabel="Retry Sync"
          onAction={onRetry}
        />
      </Kinetik.TargetProvider>,
    );

    const banner = screen.getByRole('alert');
    expect(banner.getAttribute('data-kinetik-banner-mode')).toBe('offline-banner');
    const pill = document.querySelector('[data-kinetik-queue-count="3"]') as HTMLElement;
    expect(pill?.textContent).toBe('3 queued');
    expect(pill.style.whiteSpace).toBe('nowrap');
    expect(pill.style.flexShrink).toBe('0');

    rerender(
      <Kinetik.TargetProvider target="mobile">
        <Kinetik.StatusBanner
          status="offline"
          message="Offline"
          pendingQueueCount={2}
          queuedLabel="en attente"
          actionLabel="Retry Sync"
          onAction={onRetry}
        />
      </Kinetik.TargetProvider>,
    );
    expect(document.querySelector('[data-kinetik-queue-count="2"]')?.textContent).toBe(
      '2 en attente',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Retry Sync' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <Kinetik.TargetProvider target="desktop">
        <Kinetik.StatusBanner status="success" message="Saved locally" />
      </Kinetik.TargetProvider>,
    );
    expect(screen.getByRole('status').getAttribute('data-kinetik-banner-mode')).toBe(
      'footer-strip',
    );

    rerender(
      <Kinetik.TargetProvider target="web">
        <Kinetik.StatusBanner status="info" message="New pricing rules active" />
      </Kinetik.TargetProvider>,
    );
    expect(screen.getByRole('status').getAttribute('data-kinetik-banner-mode')).toBe('toast');
  });
});
