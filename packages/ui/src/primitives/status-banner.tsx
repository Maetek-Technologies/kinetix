import { KINETIK_TOKENS, type KinetikUiTarget } from '@maetek/kinetik-tokens';
import { useKinetikTarget } from '../target-provider';
import { KINETIK_SECONDARY_BUTTON_STYLE } from './styles';

export type KinetikBannerStatus = 'info' | 'success' | 'warning' | 'error' | 'offline';

export interface KinetikStatusBannerProps {
  status: KinetikBannerStatus;
  message: string;
  pendingQueueCount?: number;
  queuedLabel?: string;
  actionLabel?: string;
  onAction?: () => void;
  target?: KinetikUiTarget;
  className?: string;
}

function getStatusColor(status: KinetikBannerStatus): string {
  switch (status) {
    case 'success':
      return KINETIK_TOKENS.color.status.success;
    case 'warning':
    case 'offline':
      return KINETIK_TOKENS.color.status.warning;
    case 'error':
      return KINETIK_TOKENS.color.status.error;
    default:
      return KINETIK_TOKENS.color.status.info;
  }
}

/**
 * Target-adaptive status banner:
 * - `desktop`: compact `footer-strip`
 * - `mobile`: prominent `offline-banner` displaying queued offline command count when > 0
 * - `web`: `toast` notification bar
 */
export function KinetikStatusBanner({
  status,
  message,
  pendingQueueCount,
  queuedLabel = 'queued',
  actionLabel,
  onAction,
  target,
  className,
}: KinetikStatusBannerProps) {
  const { target: resolvedTarget, preset } = useKinetikTarget(target);

  const mode =
    resolvedTarget === 'desktop'
      ? 'footer-strip'
      : resolvedTarget === 'mobile'
        ? 'offline-banner'
        : 'toast';

  const role = status === 'error' || status === 'offline' ? 'alert' : 'status';
  const accentColor = getStatusColor(status);

  return (
    <div
      className={className}
      role={role}
      data-kinetik-component="status-banner"
      data-kinetik-target={resolvedTarget}
      data-kinetik-banner-mode={mode}
      data-kinetik-status={status}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: KINETIK_TOKENS.spacing.sm,
        padding: `${KINETIK_TOKENS.spacing.sm} ${KINETIK_TOKENS.spacing.md}`,
        border: '1px solid var(--kinetik-color-border-subtle, #e2e8f0)',
        borderLeft: `4px solid ${accentColor}`,
        borderRadius: KINETIK_TOKENS.radius.sm,
        backgroundColor: 'var(--kinetik-color-surface-subtle, #f1f5f9)',
        color: 'var(--kinetik-color-text-primary, #0f172a)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: KINETIK_TOKENS.spacing.sm }}>
        <span>{message}</span>
        {pendingQueueCount !== undefined && pendingQueueCount > 0 ? (
          <span
            data-kinetik-queue-count={String(pendingQueueCount)}
            style={{
              fontFamily: KINETIK_TOKENS.typography.fontMono,
              fontSize: KINETIK_TOKENS.typography.bodySm,
              fontWeight: 600,
              padding: `2px ${KINETIK_TOKENS.spacing.sm}`,
              borderRadius: KINETIK_TOKENS.radius.full,
              backgroundColor: accentColor,
              color: KINETIK_TOKENS.color.text.inverse,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            {pendingQueueCount} {queuedLabel}
          </span>
        ) : null}
      </div>

      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          style={{
            ...KINETIK_SECONDARY_BUTTON_STYLE,
            minHeight: preset.controlMinHeight,
            minWidth: resolvedTarget === 'mobile' ? KINETIK_TOKENS.touch.minTarget : undefined,
            padding: `0 ${KINETIK_TOKENS.spacing.sm}`,
          }}
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}
