import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';

export default function AdminDisclosure({
  label,
  children,
  actionLabels,
}: {
  label: string;
  children: ComponentChildren;
  actionLabels?: { show: string; hide: string };
}) {
  const { t } = useAdminLocale();
  const [open, setOpen] = useState(false);
  // The name says whether it is open: s-button does not pass aria-expanded on to the button that has the focus.
  const name = open
    ? (actionLabels?.hide ?? t('orders:items.hideVariantBreakdown', { summary: label }))
    : (actionLabels?.show ?? t('orders:items.showVariantBreakdown', { summary: label }));
  return (
    <s-stack gap="base">
      <div class="admin-action-wrap">
        <s-button
          accessibilityLabel={name}
          variant="tertiary"
          inlineSize="fill"
          icon={open ? 'chevron-up' : 'chevron-down'}
          onClick={() => setOpen(!open)}
        >
          <span class="admin-action-label admin-action-label--start">{label}</span>
        </s-button>
      </div>
      <div hidden={!open}>{children}</div>
    </s-stack>
  );
}
