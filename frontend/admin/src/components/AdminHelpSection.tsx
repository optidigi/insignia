import { useAdminLocale } from '../shared/admin-i18n.js';
import { helpLinks } from '../shared/help-links.js';

/** The Help section at the bottom of Home and Settings: support by email, and the site's privacy policy and terms. */
export default function AdminHelpSection() {
  const { t, activeLanguage } = useAdminLocale();
  const links = helpLinks(activeLanguage);
  return (
    <s-section heading={t('admin-shell:help.heading')} data-admin-help="">
      <s-stack direction="inline" gap="base">
        <s-link href={links.support} target="_blank">
          {t('admin-shell:help.contactSupport')}
        </s-link>
        <s-link href={links.privacy} target="_blank">
          {t('admin-shell:help.privacy')}
        </s-link>
        <s-link href={links.terms} target="_blank">
          {t('admin-shell:help.terms')}
        </s-link>
      </s-stack>
    </s-section>
  );
}
