import type { ComponentChildren, JSX } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';

type ActionChipIcon = JSX.IntrinsicElements['s-icon']['type'];
type ActionChipCommand = JSX.IntrinsicElements['button']['command'];
type ActionChipClick = JSX.IntrinsicElements['button']['onClick'];

/** Compact action control for dense resource-selection rows. */
export default function AdminActionChip({
  children,
  accessibilityLabel,
  icon,
  trailingIcon,
  iconOnly = false,
  disabled = false,
  loading = false,
  commandFor,
  command,
  describedBy,
  onClick,
}: {
  children?: ComponentChildren;
  accessibilityLabel?: string;
  icon?: ActionChipIcon;
  trailingIcon?: ActionChipIcon;
  iconOnly?: boolean;
  disabled?: boolean;
  loading?: boolean;
  commandFor?: string;
  command?: ActionChipCommand;
  /** Id of the element that explains the control, e.g. why it is disabled. */
  describedBy?: string;
  onClick?: ActionChipClick;
}) {
  const { t } = useAdminLocale();
  const label =
    accessibilityLabel ??
    (typeof children === 'string' || typeof children === 'number' ? String(children) : t('common:actions.action'));
  const hasTrailingIcon = !iconOnly && trailingIcon !== undefined;
  const buttonRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const button = buttonRef.current;
    if (!button || !commandFor) return;
    const menu = button.ownerDocument.getElementById(commandFor);
    if (menu?.localName !== 's-menu') return;

    // The pinned Polaris runtime emits ToggleEvent on the menu host. Its Menu typings omit the event.
    const syncExpanded = (event: ToggleEvent) => {
      if (event.target === menu) button.setAttribute('aria-expanded', String(event.newState === 'open'));
    };
    button.setAttribute('aria-expanded', 'false');
    menu.addEventListener('toggle', syncExpanded);
    return () => {
      menu.removeEventListener('toggle', syncExpanded);
      button.removeAttribute('aria-expanded');
    };
  }, [commandFor]);

  return (
    <button
      ref={buttonRef}
      type="button"
      class={`admin-action-chip${iconOnly ? ' admin-action-chip-icon-only' : ''}${hasTrailingIcon ? ' admin-action-chip-with-trailing-icon' : ''}`}
      aria-label={label}
      aria-controls={commandFor}
      aria-describedby={describedBy}
      aria-haspopup={commandFor ? (command === '--show' ? 'dialog' : 'menu') : undefined}
      aria-busy={loading ? 'true' : undefined}
      commandFor={commandFor}
      command={commandFor ? (command ?? '--auto') : undefined}
      disabled={disabled || loading}
      onClick={onClick}
    >
      <span class="admin-action-chip-content">
        {iconOnly ? (
          icon && <s-icon type={icon} />
        ) : (
          <>
            <span class="admin-action-chip-label">{children}</span>
            {trailingIcon && <s-icon type={trailingIcon} size="small" />}
          </>
        )}
      </span>
    </button>
  );
}
