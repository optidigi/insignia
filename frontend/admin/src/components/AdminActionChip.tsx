import type { ComponentChildren, JSX } from 'preact';
import { useAdminLocale } from '../shared/admin-i18n.js';

type ActionChipClick = JSX.IntrinsicElements['button']['onClick'];

function ActionChipContent({
  children,
  menu = false,
  iconOnly = false,
}: {
  children: ComponentChildren;
  menu?: boolean;
  iconOnly?: boolean;
}) {
  return (
    <span class="admin-action-chip-content">
      {iconOnly ? (
        <s-icon type="menu-horizontal" />
      ) : (
        <>
          <span class="admin-action-chip-label">{children}</span>
          {menu && <s-icon type="chevron-down" size="small" />}
        </>
      )}
    </span>
  );
}

/** Use Polaris' trigger so the menu owns expansion and focus. */
export function AdminMenuActionChip({
  accessibilityLabel,
  commandFor,
  iconOnly = false,
  disabled = false,
}: {
  accessibilityLabel: string;
  commandFor: string;
  iconOnly?: boolean;
  disabled?: boolean;
}) {
  return (
    <s-clickable
      class={`admin-action-chip ${iconOnly ? 'admin-action-chip-icon-only' : 'admin-action-chip-with-trailing-icon'}`}
      accessibilityLabel={accessibilityLabel}
      borderRadius="max"
      commandFor={commandFor}
      disabled={disabled}
    >
      <ActionChipContent menu iconOnly={iconOnly}>
        {accessibilityLabel}
      </ActionChipContent>
    </s-clickable>
  );
}

/** Compact action control for dense resource-selection rows. */
export default function AdminActionChip({
  children,
  accessibilityLabel,
  disabled = false,
  loading = false,
  commandFor,
  describedBy,
  onClick,
}: {
  children?: ComponentChildren;
  accessibilityLabel?: string;
  disabled?: boolean;
  loading?: boolean;
  commandFor?: string;
  /** Id of the element that explains the control, e.g. why it is disabled. */
  describedBy?: string;
  onClick?: ActionChipClick;
}) {
  const { t } = useAdminLocale();
  const label =
    accessibilityLabel ??
    (typeof children === 'string' || typeof children === 'number' ? String(children) : t('common:actions.action'));

  return (
    <button
      type="button"
      class="admin-action-chip"
      aria-label={label}
      aria-controls={commandFor}
      aria-describedby={describedBy}
      aria-haspopup={commandFor ? 'dialog' : undefined}
      aria-busy={loading ? 'true' : undefined}
      commandFor={commandFor}
      command={commandFor ? '--show' : undefined}
      disabled={disabled || loading}
      onClick={onClick}
    >
      <ActionChipContent>{children}</ActionChipContent>
    </button>
  );
}
