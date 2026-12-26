import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';

export function AdminNotFound({ t }: { t: AdminLocaleSnapshot['t'] }) {
  return (
    <s-page heading={t('admin-shell:notFound.heading')} inlineSize="small" data-admin-not-found-page>
      <s-section>
        <s-stack gap="base">
          <s-paragraph>{t('admin-shell:notFound.body')}</s-paragraph>
          <s-stack direction="inline">
            <s-button variant="primary" href="/admin/home" data-admin-not-found-home>
              {t('admin-shell:notFound.home')}
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>
    </s-page>
  );
}
