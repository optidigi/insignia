import { type ComponentChildren, render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { I, type Lang, pathsFor, type Translate } from '../components/navigation';
import { answer, late, onChange } from './answer';
import { keepPreferences, preferences } from './preferences';
import { choice, refused, untold, visitorNumber } from './report';

/** A change in the meaning of these texts needs a new version of the question in `packages/contracts`. */
function useLanguage() {
  const root = document.documentElement;
  const [lang, change] = useState(root.lang as Lang);
  useEffect(() => {
    const observer = new MutationObserver(() => change(root.lang as Lang));
    observer.observe(root, { attributeFilter: ['lang'] });
    return () => observer.disconnect();
  }, []);
  const t: Translate = (en, nl) => (lang === 'en' ? en : nl);
  return { t, privacy: pathsFor(lang).privacy + '#cookies' };
}

/** Whether a button at the top of the page is behind the question. */
function covers(question: Element) {
  const own = question.getBoundingClientRect();
  return [...document.querySelectorAll('#demo :is(button, a), header :is(button, a)')].some((button) => {
    const { left, right, top, bottom, width } = button.getBoundingClientRect();
    return width > 0 && left < own.right && right > own.left && top < own.bottom && bottom > own.top;
  });
}
function Switch(props: { on: boolean; change?: (on: boolean) => void; children: ComponentChildren }) {
  return (
    <label class="switch">
      <input
        type="checkbox"
        // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox says itself whether it is checked.
        role="switch"
        checked={props.on}
        disabled={!props.change}
        onChange={(e) => props.change?.(e.currentTarget.checked)}
      />
      {props.children}
    </label>
  );
}

/** `again`: opened from the bottom of the page. */
function Question({ again }: { again: boolean }) {
  const { t, privacy } = useLanguage();
  const box = useRef<HTMLElement>(null);
  const [waiting, wait] = useState(true);
  const [customising, customise] = useState(false);
  const open = again || customising;
  const [wanted, want] = useState(() => {
    const { statistics, marketing } = choice();
    return { preferences: preferences(), statistics, marketing };
  });
  const [linked, link] = useState('');
  /** A no that has to reach our server before this closes. */
  const [ending, end] = useState<boolean>();
  useEffect(() => {
    const own = box.current!;
    const observer = new ResizeObserver(() =>
      document.documentElement.style.setProperty('--question', `${own.offsetHeight}px`),
    );
    observer.observe(own);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!waiting) return;
    const look = () => wait(covers(box.current!));
    addEventListener('scroll', look, { passive: true });
    addEventListener('resize', look);
    void document.fonts.ready.then(() => box.current && look());
    return () => {
      removeEventListener('scroll', look);
      removeEventListener('resize', look);
    };
  }, [waiting]);
  useLayoutEffect(() => {
    if (customising) box.current!.querySelector<HTMLElement>('input:enabled')!.focus();
  }, [customising]);
  const unfinished = untold() && visitorNumber() !== undefined && (ending ?? !choice().statistics);
  useEffect(() => {
    if (ending !== undefined && !unfinished) close();
  });

  function allow(next: typeof wanted) {
    const before = choice();
    const statistics = next.statistics && !refused();
    const marketing = next.marketing && !refused();
    want({ preferences: next.preferences, statistics, marketing });
    end(!statistics || (before.marketing && !marketing));
    keepPreferences(next.preferences);
    answer({ statistics, marketing, counting: before.counting }, again ? 'panel' : 'banner');
    show();
  }
  const every = (on: boolean) => () => allow({ preferences: on, statistics: on, marketing: on });
  return (
    <section
      ref={box}
      class={waiting && !again ? 'question waiting' : 'question'}
      aria-label="Cookies"
      tabIndex={-1}
      onKeyDown={(e) => e.key === 'Escape' && again && close()}
    >
      <p>
        {t(
          'We always use necessary cookies. Preferences, statistics with recordings of your visit, and marketing only with your consent. You can change this any time at the bottom of the page.',
          'Noodzakelijke cookies gebruiken we altijd. Voorkeuren, statistieken met opnames van je bezoek en marketing alleen met je toestemming. Aanpassen kan altijd onderaan de pagina.',
        )}{' '}
        <a href={privacy}>Privacy</a>
      </p>
      {open && (
        <div class="switches">
          <Switch on>{t('Necessary', 'Noodzakelijk')}</Switch>
          <Switch on={wanted.preferences} change={(on) => want({ ...wanted, preferences: on })}>
            {t('Preferences', 'Voorkeuren')}
          </Switch>
          <Switch
            on={wanted.statistics}
            change={
              refused()
                ? undefined
                : (statistics) => {
                    want({ ...wanted, statistics, marketing: statistics && wanted.marketing });
                    link(
                      !statistics && wanted.marketing ? t('Marketing is off too', 'Marketing staat nu ook uit') : '',
                    );
                  }
            }
          >
            {t('Statistics', 'Statistieken')}
          </Switch>
          <Switch
            on={wanted.marketing}
            change={
              refused()
                ? undefined
                : (marketing) => {
                    want({ ...wanted, marketing, statistics: marketing || wanted.statistics });
                    link(
                      marketing && !wanted.statistics ? t('Statistics is on too', 'Statistieken staat nu ook aan') : '',
                    );
                  }
            }
          >
            Marketing
          </Switch>
        </div>
      )}
      <p role="status" class="unseen">
        {linked}
      </p>
      {open && refused() && (
        <p>
          {t(
            'Your browser asks sites not to follow you, so statistics and marketing stay off.',
            'Je browser vraagt sites om je niet te volgen. Daarom blijven statistieken en marketing uit.',
          )}
        </p>
      )}
      <p role="status">
        {unfinished &&
          late &&
          t(
            "It's off, but your choice hasn't reached us yet. We'll try again, also on your next visit. Then we'll delete your data.",
            'Het staat uit, maar je keuze is nog niet bij ons binnen. We proberen het opnieuw, ook bij je volgende bezoek. Daarna verwijderen we je gegevens.',
          )}
      </p>
      <div class="answers">
        <button type="button" class="all" onClick={every(true)}>
          {t('Allow all', 'Alles toestaan')}
        </button>
        {open ? (
          <button key="selection" type="button" onClick={() => allow(wanted)}>
            {t('Allow selection', 'Selectie toestaan')}
          </button>
        ) : (
          <button key="customise" type="button" onClick={() => customise(true)}>
            {t('Customise', 'Aanpassen')}
          </button>
        )}
        <button type="button" onClick={every(false)}>
          {t('Only necessary', 'Alleen noodzakelijk')}
        </button>
      </div>
      {again && (
        <button type="button" class="dismiss" onClick={close} aria-label={t('Close', 'Sluiten')}>
          <I n="close" />
        </button>
      )}
    </section>
  );
}

/** On the privacy page, where a visitor can object to the counts. */
function Counting() {
  const { t } = useLanguage();
  const now = choice();
  return (
    <Switch
      on={now.counting}
      change={(counting) => {
        answer({ ...now, counting }, 'panel');
        show();
      }}
    >
      <b>{t('Count my visits', 'Mijn bezoeken tellen')}</b>
      <span aria-hidden="true">{now.counting ? t('On', 'Aan') : t('Off', 'Uit')}</span>
    </Switch>
  );
}
function VisitorNumber() {
  const { t } = useLanguage();
  return <>{visitorNumber() ?? t('none', 'geen')}</>;
}
const counting = document.querySelector('#counting');
const number = document.querySelector('#visitor-number');

const root = document.createElement('div');
let shown = { asking: false, again: false };
export function show(change: Partial<typeof shown> = {}) {
  shown = { ...shown, ...change };
  if (!root.isConnected) document.querySelector('#site')!.prepend(root);
  render(((shown.asking && !choice().made) || shown.again) && <Question again={shown.again} />, root);
  if (counting) render(<Counting />, counting);
  if (number) render(<VisitorNumber />, number);
}
onChange(show);
export function reopen() {
  show({ again: true });
  root.querySelector<HTMLElement>('.question')!.focus();
}
function close() {
  const focused = root.contains(document.activeElement);
  show({ again: false });
  if (focused) document.querySelector<HTMLElement>('[data-cookies]')!.focus({ preventScroll: true });
}
