import { useAdminLocale } from '../shared/admin-i18n.js';

/** For a read the server refused with 403: trying again can't help, only the store owner can. */
export default function ProductAccessNotice() {
  const { t } = useAdminLocale();
  return <s-paragraph>{t('admin-shell:errors.productAccess')}</s-paragraph>;
}
