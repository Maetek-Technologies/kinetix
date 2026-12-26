import { KINETIK_TOKENS, type KinetikUiTarget } from '@maetek/kinetik-tokens';
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useKinetikTarget } from '../target-provider';
import { KINETIK_SECONDARY_BUTTON_STYLE } from './styles';

export interface KinetikDataGridColumn<T> {
  key: string;
  header: string;
  sortable?: boolean;
  render?: (row: T) => ReactNode;
  sortValue?: (row: T) => string | number;
}

export interface KinetikDataGridSwipeAction<T> {
  id: string;
  label: string;
  onSelect: (row: T) => void;
}

export interface KinetikDataGridProps<T> {
  data: readonly T[];
  columns: readonly KinetikDataGridColumn<T>[];
  getRowKey: (row: T) => string;
  onRowSelect?: (row: T) => void;
  /**
   * Key (as returned by `getRowKey`) of the row to mark as the current selection, e.g. the row a
   * docked inspector belongs to. Controlled: update it from `onRowSelect`.
   */
  selectedRowKey?: string;
  onExport?: (rows: readonly T[]) => void;
  swipeActions?: readonly KinetikDataGridSwipeAction<T>[];
  emptyMessage?: string;
  target?: KinetikUiTarget;
  className?: string;
}

interface SortCriterion {
  key: string;
  direction: 'asc' | 'desc';
}

function getDefaultCellValue<T>(row: T, key: string): string | number {
  const record = row as Record<string, unknown>;
  const raw = record[key];
  if (typeof raw === 'number') {
    return raw;
  }
  if (typeof raw === 'string') {
    return raw;
  }
  return raw === null || raw === undefined ? '' : String(raw);
}

// The table keeps its native `table` role, where `aria-selected` is not allowed on rows, so the
// selected row is exposed with `aria-current` and `data-kinetik-selected`.
const SELECTED_ROW_BACKGROUND = `var(--kinetik-color-surface-subtle, ${KINETIK_TOKENS.color.surface.subtle})`;
const SELECTED_ROW_MARKER = `inset 3px 0 0 var(--kinetik-color-brand-primary, ${KINETIK_TOKENS.color.brand.primary})`;

function compareValues(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  return String(a).localeCompare(String(b));
}

function nextDirection(current: 'asc' | 'desc' | undefined): 'asc' | 'desc' | null {
  if (!current) {
    return 'asc';
  }
  if (current === 'asc') {
    return 'desc';
  }
  return null;
}

/**
 * Target-adaptive data grid:
 * - `desktop`: high-density table with multi-column sort (Shift+click), keyboard navigation, and export button
 * - `mobile`: thumb-accessible stacked `<ul>` list with `>= 48px` touch targets and inline swipe actions
 * - `web`: responsive HTML table with single-column sorting and row selection
 */
export function KinetikDataGrid<T>({
  data,
  columns,
  getRowKey,
  onRowSelect,
  selectedRowKey,
  onExport,
  swipeActions,
  emptyMessage = 'No records found.',
  target,
  className,
}: KinetikDataGridProps<T>) {
  const { target: resolvedTarget, preset } = useKinetikTarget(target);
  const [sortCriteria, setSortCriteria] = useState<SortCriterion[]>([]);
  const [focusedIndex, setFocusedIndex] = useState<number>(0);
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);

  const sortedData = useMemo(() => {
    if (sortCriteria.length === 0) {
      return [...data];
    }
    const columnMap = new Map(columns.map((column) => [column.key, column]));
    return [...data].sort((left, right) => {
      for (const criterion of sortCriteria) {
        const column = columnMap.get(criterion.key);
        const leftVal = column?.sortValue
          ? column.sortValue(left)
          : getDefaultCellValue(left, criterion.key);
        const rightVal = column?.sortValue
          ? column.sortValue(right)
          : getDefaultCellValue(right, criterion.key);
        const cmp = compareValues(leftVal, rightVal);
        if (cmp !== 0) {
          return criterion.direction === 'asc' ? cmp : -cmp;
        }
      }
      return 0;
    });
  }, [columns, data, sortCriteria]);

  const handleSort = (columnKey: string, event: MouseEvent<HTMLButtonElement>) => {
    const multiSort = resolvedTarget === 'desktop' && event.shiftKey;
    setSortCriteria((prev) => {
      const existing = prev.find((item) => item.key === columnKey);
      const updatedDirection = nextDirection(existing?.direction);

      if (!multiSort) {
        return updatedDirection ? [{ key: columnKey, direction: updatedDirection }] : [];
      }

      if (!updatedDirection) {
        return prev.filter((item) => item.key !== columnKey);
      }

      if (existing) {
        return prev.map((item) =>
          item.key === columnKey ? { key: columnKey, direction: updatedDirection } : item,
        );
      }

      return [...prev, { key: columnKey, direction: updatedDirection }];
    });
  };

  const getAriaSort = (columnKey: string): 'ascending' | 'descending' | 'none' => {
    const match = sortCriteria.find((item) => item.key === columnKey);
    if (!match) {
      return 'none';
    }
    return match.direction === 'asc' ? 'ascending' : 'descending';
  };

  const isInteractiveDescendant = (
    eventTarget: EventTarget | null,
    currentTarget: EventTarget | null,
  ): boolean =>
    eventTarget !== currentTarget &&
    eventTarget instanceof Element &&
    eventTarget.closest('button, a, input, select, textarea') !== null;

  const handleTableRowKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, index: number) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const nextIndex = Math.min(index + 1, sortedData.length - 1);
      setFocusedIndex(nextIndex);
      rowRefs.current[nextIndex]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const nextIndex = Math.max(index - 1, 0);
      setFocusedIndex(nextIndex);
      rowRefs.current[nextIndex]?.focus();
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (isInteractiveDescendant(event.target, event.currentTarget)) {
        return;
      }
      const row = sortedData[index];
      if (row && onRowSelect) {
        event.preventDefault();
        onRowSelect(row);
      }
    }
  };

  if (data.length === 0) {
    return (
      <div
        className={className}
        data-kinetik-component="data-grid"
        data-kinetik-target={resolvedTarget}
        data-kinetik-datagrid-mode={
          resolvedTarget === 'desktop'
            ? 'table'
            : resolvedTarget === 'mobile'
              ? 'mobile-list'
              : 'responsive-grid'
        }
      >
        <p data-kinetik-empty="true">{emptyMessage}</p>
      </div>
    );
  }

  if (resolvedTarget === 'mobile') {
    return (
      <div
        className={className}
        data-kinetik-component="data-grid"
        data-kinetik-target="mobile"
        data-kinetik-datagrid-mode="mobile-list"
      >
        <ul
          data-kinetik-datagrid-list="true"
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: KINETIK_TOKENS.spacing.sm,
          }}
        >
          {sortedData.map((row) => {
            const key = getRowKey(row);
            const isSelected = selectedRowKey !== undefined && key === selectedRowKey;
            return (
              <li
                key={key}
                data-kinetik-row-key={key}
                data-kinetik-selected={isSelected ? 'true' : undefined}
                style={{
                  ...(isSelected
                    ? { backgroundColor: SELECTED_ROW_BACKGROUND, boxShadow: SELECTED_ROW_MARKER }
                    : {}),
                  border: `1px solid ${isSelected ? KINETIK_TOKENS.color.border.default : KINETIK_TOKENS.color.border.subtle}`,
                  borderRadius: KINETIK_TOKENS.radius.md,
                  padding: KINETIK_TOKENS.spacing.sm,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: KINETIK_TOKENS.spacing.xs,
                }}
              >
                <button
                  type="button"
                  data-kinetik-row-select="true"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onRowSelect?.(row)}
                  style={{
                    minHeight: KINETIK_TOKENS.touch.minTarget,
                    width: '100%',
                    textAlign: 'left',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'center',
                    gap: KINETIK_TOKENS.spacing.xs,
                    background: 'transparent',
                    border: 'none',
                    font: 'inherit',
                    fontFamily: 'inherit',
                    fontSize: 'inherit',
                    color: 'inherit',
                    padding: KINETIK_TOKENS.spacing.xs,
                    cursor: onRowSelect ? 'pointer' : 'default',
                  }}
                >
                  {columns.map((column, colIndex) => {
                    const cell = column.render
                      ? column.render(row)
                      : String(getDefaultCellValue(row, column.key));
                    return (
                      <span
                        key={column.key}
                        style={{
                          fontWeight: colIndex === 0 ? 600 : 400,
                          fontSize:
                            colIndex === 0
                              ? KINETIK_TOKENS.typography.bodyMd
                              : KINETIK_TOKENS.typography.bodySm,
                        }}
                      >
                        {colIndex > 0 ? `${column.header}: ` : null}
                        {cell}
                      </span>
                    );
                  })}
                </button>
                {swipeActions && swipeActions.length > 0 ? (
                  <div
                    data-kinetik-slot="swipe-actions"
                    style={{ display: 'flex', gap: KINETIK_TOKENS.spacing.xs, flexWrap: 'wrap' }}
                  >
                    {swipeActions.map((action) => (
                      <button
                        key={action.id}
                        type="button"
                        data-kinetik-swipe-action={action.id}
                        onClick={() => action.onSelect(row)}
                        style={{
                          ...KINETIK_SECONDARY_BUTTON_STYLE,
                          minHeight: KINETIK_TOKENS.touch.minTarget,
                          minWidth: KINETIK_TOKENS.touch.minTarget,
                          padding: `0 ${KINETIK_TOKENS.spacing.md}`,
                        }}
                      >
                        {action.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  const mode = resolvedTarget === 'desktop' ? 'table' : 'responsive-grid';

  return (
    <div
      className={className}
      data-kinetik-component="data-grid"
      data-kinetik-target={resolvedTarget}
      data-kinetik-datagrid-mode={mode}
      style={{ display: 'flex', flexDirection: 'column', gap: KINETIK_TOKENS.spacing.sm }}
    >
      {resolvedTarget === 'desktop' && onExport ? (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            data-kinetik-action="export"
            onClick={() => onExport(sortedData)}
            style={{
              ...KINETIK_SECONDARY_BUTTON_STYLE,
              minHeight: preset.controlMinHeight,
              padding: `0 ${KINETIK_TOKENS.spacing.sm}`,
            }}
          >
            Export
          </button>
        </div>
      ) : null}

      <div style={{ overflowX: 'auto' }}>
        <table
          style={{
            width: '100%',
            borderCollapse: 'collapse',
          }}
        >
          <thead>
            <tr>
              {columns.map((column) => {
                const sortIndex = sortCriteria.findIndex((item) => item.key === column.key);
                const sortEntry = sortIndex >= 0 ? sortCriteria[sortIndex] : undefined;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={column.sortable ? getAriaSort(column.key) : undefined}
                    style={{
                      textAlign: 'left',
                      height: preset.rowHeight,
                      borderBottom: `1px solid ${KINETIK_TOKENS.color.border.default}`,
                      padding: `0 ${KINETIK_TOKENS.spacing.sm}`,
                    }}
                  >
                    {column.sortable ? (
                      <button
                        type="button"
                        data-kinetik-sort-key={column.key}
                        onClick={(event) => handleSort(column.key, event)}
                        style={{
                          minHeight: preset.controlMinHeight,
                          background: 'transparent',
                          border: 'none',
                          font: 'inherit',
                          fontFamily: 'inherit',
                          fontSize: 'inherit',
                          color: 'inherit',
                          fontWeight: 600,
                          cursor: 'pointer',
                          padding: 0,
                        }}
                      >
                        {column.header}
                        {sortEntry
                          ? ` ${sortEntry.direction === 'asc' ? '↑' : '↓'}${sortCriteria.length > 1 ? `(${sortIndex + 1})` : ''}`
                          : ''}
                      </button>
                    ) : (
                      column.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {sortedData.map((row, index) => {
              const key = getRowKey(row);
              const isFocused = resolvedTarget === 'desktop' && index === focusedIndex;
              const isSelected = selectedRowKey !== undefined && key === selectedRowKey;
              return (
                <tr
                  key={key}
                  ref={(element) => {
                    rowRefs.current[index] = element;
                  }}
                  data-kinetik-row-key={key}
                  data-kinetik-focused={isFocused ? 'true' : undefined}
                  data-kinetik-selected={isSelected ? 'true' : undefined}
                  aria-current={isSelected ? 'true' : undefined}
                  tabIndex={0}
                  onFocus={() => setFocusedIndex(index)}
                  onClick={(event) => {
                    if (isInteractiveDescendant(event.target, event.currentTarget)) {
                      return;
                    }
                    setFocusedIndex(index);
                    onRowSelect?.(row);
                  }}
                  onKeyDown={(event) => handleTableRowKeyDown(event, index)}
                  style={{
                    height: preset.rowHeight,
                    borderBottom: `1px solid ${KINETIK_TOKENS.color.border.subtle}`,
                    cursor: onRowSelect ? 'pointer' : 'default',
                    ...(isSelected
                      ? { backgroundColor: SELECTED_ROW_BACKGROUND, boxShadow: SELECTED_ROW_MARKER }
                      : {}),
                  }}
                >
                  {columns.map((column) => (
                    <td
                      key={column.key}
                      style={{
                        padding: `0 ${KINETIK_TOKENS.spacing.sm}`,
                      }}
                    >
                      {column.render
                        ? column.render(row)
                        : String(getDefaultCellValue(row, column.key))}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
