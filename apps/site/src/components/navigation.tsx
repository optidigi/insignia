import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { keepTheme, theme } from '../statistics/preferences';
import { key } from '../statistics/report';
import { Button } from './button';

export type Lang = 'en' | 'nl';
export type Translate = (en: string, nl: string) => string;
/** `translated` is the address of the same page in the other language. */
type Navigation = { lang: Lang; translated: string; switchLanguage?: (e: MouseEvent) => void };
/** Opens each demo on the home page. */
export type OpenDemo = Record<'shopper' | 'store', (e?: MouseEvent) => void>;
const paths: Record<string, string> = {
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  up: 'M5 19 19 5M6 5h13v13',
  upload: 'M4 15v4q0 2 2 2h12q2 0 2-2v-4M12 16V3M6 9l6-6 6 6',
  reset: 'M3 4v6h6M3 10a9 9 0 1 1 2 8',
  moon: 'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z',
  sun: 'M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4',
  lock: 'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2Zm1 0V7a5 5 0 0 1 10 0v3m-5 5v1',
  globe: 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0M2 12h20M12 2q-8 10 0 20 8-10 0-20',
  check: 'm4 12 5 5 11-11',
  close: 'M5 5l14 14m0-14L5 19',
  files: 'M14 2H6a2 2 0 0 0-2 2v16q0 2 2 2h12q2 0 2-2V8zM14 2v6h6M8 13h8m-8 4h6',
  shirt: 'M9 3 2 6l2 5 3-1v11h10V10l3 1 2-5-7-3a3 3 0 0 1-6 0Z',
  frame: 'M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5M8 8h8v8H8z',
  bag: 'M4 7h16l1 14H3L4 7Zm4 2V6a4 4 0 0 1 8 0v3',
  download: 'M4 16v4h16v-4M12 3v12m-5-5 5 5 5-5',
  plus: 'M4 12h16m-8-8v16',
  move: 'M12 2v20M2 12h20m-4-4 4 4-4 4m-12 0-4-4 4-4m2-2 4-4 4 4m0 12-4 4-4-4',
  store: 'M4 10v11h16V10M9 21v-6h6v6M4 3h16l2 5a3 3 0 0 1-6.7 0 3.3 3.3 0 0 1-6.6 0A3 3 0 0 1 2 8Z',
  down: 'm6 9 6 6 6-6',
  mail: 'M3 5h18v14H3ZM3 6l9 7 9-7',
  menu: 'M3 6h18M3 12h18M3 18h18',
  layers: 'm2 8 10-5 10 5-10 5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  link: 'M10 14a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 10a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2',
  expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5',
};
export function I({ n }: { n: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d={paths[n]} />
    </svg>
  );
}
function Brand({ home, children }: { home: string; children?: ComponentChildren }) {
  return (
    <a class="brand" aria-label="Insignia" href={home}>
      <img src="/assets/logo.webp" width="35" height="35" alt="" />
      {children}
    </a>
  );
}
export function Access({ t, plan }: { t: Translate; plan?: string }) {
  const subject = t('Request access to Insignia', 'Toegang aanvragen voor Insignia') + (plan ? ' ' + plan : '');
  return (
    <Button
      href={'mailto:insignia@optidigi.nl?subject=' + encodeURIComponent(subject)}
      data-button={plan ? 'ask_' + plan.toLowerCase() : 'request_access'}
    >
      {plan ? t('Ask about ', 'Vraag naar ') + plan : t('Request access', 'Toegang aanvragen')}
      <I n="up" />
    </Button>
  );
}
export function pathsFor(lang: Lang) {
  const nl = lang === 'nl';
  return {
    home: nl ? '/nl' : '/',
    support: nl ? '/nl/support' : '/support',
    privacy: nl ? '/nl/privacy' : '/privacy',
    terms: nl ? '/nl/voorwaarden' : '/terms',
    dpa: nl ? '/nl/voorwaarden#verwerkersovereenkomst' : '/terms#dpa',
    title: nl ? 'Insignia · Productpersonalisatie voor Shopify' : 'Insignia · Product customizer for Shopify',
    description: nl
      ? 'Laat klanten hun logo op je producten plaatsen en bekijk het ontwerp en het productieblad bij de bestelling.'
      : 'Let shoppers place their logo on your products and preview it live. Download original artwork and production sheets from your Shopify orders.',
  };
}
const linkLabels = [
  ['demo', 'Demo', 'Demo'],
  ['features', 'Features', 'Functies'],
  ['pricing', 'Pricing', 'Prijzen'],
  ['faq', 'FAQ', 'Vragen'],
];
export function Header({ lang, translated, switchLanguage, openDemo }: Navigation & { openDemo?: OpenDemo }) {
  const t: Translate = (en, nl) => (lang === 'en' ? en : nl);
  const other = t('nl', 'en');
  const routes = pathsFor(lang);
  const [menu, toggle] = useState(false);
  const demos = useRef<HTMLDetailsElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [dark, setDark] = useState(false);
  useEffect(() => {
    setDark(document.documentElement.dataset.theme === 'dark');
    const system = matchMedia('(prefers-color-scheme: dark)');
    function follow(e: MediaQueryListEvent) {
      if (!theme()) apply(e.matches);
    }
    system.addEventListener('change', follow);
    return () => system.removeEventListener('change', follow);
  }, []);
  function apply(isDark: boolean) {
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    setDark(isDark);
  }
  function changeTheme() {
    apply(!dark);
    keepTheme(dark ? 'light' : 'dark');
  }
  // Links, so that they also work from another page and without scripts.
  const choices = [
    [
      'shopper',
      'demo',
      'shirt',
      t('Try as a shopper', 'Probeer als klant'),
      t('Design a T-shirt', 'Ontwerp een T-shirt'),
    ],
    [
      'store',
      'setup',
      'store',
      t('Try as a store owner', 'Probeer als winkelier'),
      t('Set up a product', 'Stel een product in'),
    ],
  ] as const;
  function close() {
    toggle(false);
    demos.current!.open = false;
  }
  /** Also puts the focus on the button of what was open. */
  function leave() {
    close();
    (menu ? menuButton.current : demos.current!.querySelector('summary'))!.focus();
  }
  // The list on a phone shows both demos at once.
  useLayoutEffect(() => {
    demos.current!.open = menu;
    if (menu) demos.current!.querySelector('summary')!.focus();
  }, [menu]);
  useEffect(() => {
    function dismiss(e: KeyboardEvent) {
      if (e.key === 'Escape' && (menu || demos.current!.open)) leave();
    }
    function outside(e: Event) {
      if (!(e.target instanceof Element)) return;
      if (!e.target.closest('header')) toggle(false);
      if (!menu && !demos.current!.contains(e.target)) demos.current!.open = false;
    }
    const phone = matchMedia('(max-width: 860px)');
    phone.addEventListener('change', close);
    document.addEventListener('keydown', dismiss);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      phone.removeEventListener('change', close);
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [menu]);
  return (
    <header class="bar">
      <a class="skip" href="#main">
        {t('Skip to content', 'Naar de inhoud')}
      </a>
      <div class="wrap">
        <Brand home={routes.home} />
        <nav id="navigation" class={menu ? 'open' : ''} aria-label={t('Main navigation', 'Hoofdnavigatie')}>
          <details class="demoMenu" ref={demos}>
            <summary>
              Demo
              <I n="down" />
            </summary>
            <div class="demos">
              {choices.map(([demo, section, icon, name, what]) => (
                <a
                  href={`${routes.home}?demo=${demo}#${section}`}
                  data-link={'menu_demo_' + demo}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    // First, because a closing demo gives the focus back to where it was.
                    leave();
                    if (!openDemo) return;
                    e.preventDefault();
                    openDemo[demo](e);
                  }}
                >
                  <I n={icon} />
                  <span>
                    <b>{name}</b>
                    {what}
                  </span>
                </a>
              ))}
            </div>
          </details>
          {linkLabels.slice(1).map(([id, en, nl]) => (
            <a href={routes.home + '#' + id} data-link={'menu_' + id} onClick={() => toggle(false)}>
              {t(en, nl)}
            </a>
          ))}
        </nav>
        <div class="actions">
          <a
            id="lang"
            href={translated}
            data-link="language"
            lang={other}
            hreflang={other}
            aria-label={t('NL – Nederlands', 'EN – English')}
            onClick={switchLanguage}
          >
            <I n="globe" />
            {other.toUpperCase()}
          </a>
          <button
            type="button"
            class="theme"
            data-link="theme"
            onClick={changeTheme}
            aria-label={dark ? t('Light mode', 'Lichte modus') : t('Dark mode', 'Donkere modus')}
          >
            <I n={dark ? 'sun' : 'moon'} />
          </button>
          <Access t={t} />
          <button
            type="button"
            id="menu"
            data-link={menu ? undefined : 'menu_opened'}
            ref={menuButton}
            aria-label="Menu"
            aria-expanded={menu}
            aria-controls="navigation"
            onClick={() => toggle(!menu)}
          >
            <I n={menu ? 'close' : 'menu'} />
          </button>
        </div>
      </div>
    </header>
  );
}
export function Footer({ lang, translated, switchLanguage }: Navigation) {
  const t: Translate = (en, nl) => (lang === 'en' ? en : nl);
  const routes = pathsFor(lang),
    other = t('nl', 'en');
  return (
    <footer>
      <div class="wrap">
        <div class="footgrid">
          <div>
            <Brand home={routes.home}>Insignia</Brand>
            <p>
              {t(
                'Product customization for Shopify, made in the Netherlands by Optidigi.',
                'Productpersonalisatie voor Shopify, gemaakt in Nederland door Optidigi.',
              )}
            </p>
            <a href={translated} data-link="language" lang={other} hreflang={other} onClick={switchLanguage}>
              <I n="globe" />
              {t('Nederlands', 'English')}
            </a>
          </div>
          <div>
            <h2>Insignia</h2>
            {linkLabels.slice(0, 3).map(([id, en, nl]) => (
              <a href={routes.home + '#' + id}>{t(en, nl)}</a>
            ))}
          </div>
          <div>
            <h2>{t('Help', 'Hulp')}</h2>
            <a href={routes.support}>{t('Support centre', 'Hulp en contact')}</a>
            <a href={routes.home + '#faq'}>{t('Common questions', 'Veelgestelde vragen')}</a>
            <a href="mailto:insignia@optidigi.nl">insignia@optidigi.nl</a>
          </div>
          <div>
            <h2>{t('Legal', 'Juridisch')}</h2>
            <a href={routes.privacy}>{t('Privacy policy', 'Privacybeleid')}</a>
            <a href={routes.terms}>{t('Terms of service', 'Gebruiksvoorwaarden')}</a>
            <a href={routes.dpa}>{t('Data processing agreement', 'Verwerkersovereenkomst')}</a>
            {key && (
              <button type="button" data-cookies>
                Cookies
              </button>
            )}
          </div>
        </div>
        <div class="company">
          <span>© Optidigi V.O.F.</span>
          <span>Parmentierstraat 30, 6044 VN Roermond, {t('Netherlands', 'Nederland')}</span>
          <span>KvK 99460165 · {t('VAT', 'btw')} NL869001073B01</span>
        </div>
      </div>
    </footer>
  );
}
