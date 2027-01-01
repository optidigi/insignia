import type { SiteProperties } from '@insignia/contracts';
import { onOwnBrowserError } from '@insignia/contracts/browser-error';
import { resume } from './answer';
import { keepPreferences, preferences } from './preferences';
import { active, choice, report, reportCrash } from './report';
import { watchSections } from './sections';

type Button = SiteProperties<'site_button_pressed'>['button'];
type Link = SiteProperties<'site_link_pressed'>['link'];
if (active) {
  onOwnBrowserError(import.meta.url, reportCrash);
  document.documentElement.dataset.statistics = '';
  report('site_page_opened', {});
  watchSections((section) => report('site_section_seen', { section }));
  document.addEventListener('click', ({ target }) => {
    if (!(target instanceof Element)) return;
    const mail = target.closest<HTMLElement>('a[href^="mailto:"]');
    if (mail) report('site_button_pressed', { button: (mail.dataset.button as Button | undefined) ?? 'email' });
    if (target.closest('[data-cookies]')) void import('./cookies').then(({ openSettings }) => openSettings());
  });
  // First, because the press can change the page: an open menu is no longer one to open.
  document.addEventListener(
    'click',
    ({ target }) => {
      const pressed = target instanceof Element && target.closest<HTMLElement>('[data-link]');
      if (pressed) report('site_link_pressed', { link: pressed.dataset.link as Link });
    },
    true,
  );
  document.addEventListener('copy', () => {
    if (getSelection()?.toString().includes('insignia@optidigi.nl'))
      report('site_button_pressed', { button: 'email_copied' });
  });
  // Before the question existed, everyone's theme was kept for a next visit.
  if (!preferences()) keepPreferences(false);
  resume();
  addEventListener('pageshow', ({ persisted }) => persisted && resume());
  document.addEventListener('visibilitychange', () => document.hidden || resume());
  const asking = !choice().made;
  if (asking || document.querySelector('#counting')) void import('./cookies').then(({ show }) => show({ asking }));
}
