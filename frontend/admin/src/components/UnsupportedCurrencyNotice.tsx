import { useAdminLocale } from '../shared/admin-i18n.js';

/** Says that this store's currency isn't supported. Trying again changes nothing, so it offers no Retry. */
export default function UnsupportedCurrencyNotice({ currency }: { currency: string }) {
  const { t } = useAdminLocale();
  return (
    <s-banner tone="warning" heading={t('admin-shell:unsupportedCurrency.heading')} data-unsupported-currency="">
      {t('admin-shell:unsupportedCurrency.body', { currency })}
    </s-banner>
  );
}
