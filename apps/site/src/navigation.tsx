import { hydrate } from 'preact';
import { Header, type Page } from './layout';

const { lang, dataset } = document.documentElement;
hydrate(<Header lang={lang} page={dataset.page as Page} />, document.getElementById('top')!);

function markSection() {
  for (const link of document.querySelectorAll<HTMLAnchorElement>('.toc a')) {
    if (link.hash === location.hash) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
markSection();
window.addEventListener('hashchange', markSection);
