import { type ComponentChildren, render } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Button } from '../components/button';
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

/** Whether a button at the top of the page is behind the question. The menu is a list that someone opened. */
function covers(question: Element) {
  const own = question.getBoundingClientRect();
  return [...document.querySelectorAll('#demo :is(button, a), header :is(button, a):not(nav *)')].some((button) => {
    const { left, right, top, bottom, width } = button.getBoundingClientRect();
    return width > 0 && left < own.right && right > own.left && top < own.bottom && bottom > own.top;
  });
}
type Wanted = { preferences: boolean; statistics: boolean; marketing: boolean };
function allow({ preferences, statistics, marketing }: Wanted) {
  const { made, counting } = choice();
  keepPreferences(preferences);
  answer(
    { statistics: statistics && !refused(), marketing: marketing && !refused(), counting },
    made ? 'panel' : 'banner',
  );
  // Also when the browser keeps no cookies.
  show({ asking: false });
}
/** The bar and the window differ only in the button in the middle. */
function Answers(props: { allow: (wanted: Wanted) => void; children: ComponentChildren }) {
  const { t } = useLanguage();
  const every = (on: boolean) => () => props.allow({ preferences: on, statistics: on, marketing: on });
  return (
    <div class="answers">
      <Button onClick={every(true)}>{t('Allow all', 'Alles toestaan')}</Button>
      {props.children}
      <Button white onClick={every(false)}>
        {t('Only necessary', 'Alleen noodzakelijk')}
      </Button>
    </div>
  );
}

function Question() {
  const { t, privacy } = useLanguage();
  const box = useRef<HTMLElement>(null);
  const [waiting, wait] = useState(true);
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
  return (
    <section ref={box} class={waiting ? 'question waiting' : 'question'} aria-labelledby="question-title">
      <div>
        <h2 id="question-title">{t('We use cookies', 'We gebruiken cookies')}</h2>
        <p>
          {t(
            'We always use necessary cookies. Preferences, statistics with recordings of your visit, and marketing only with your consent. You can change this any time at the bottom of the page.',
            'Noodzakelijke cookies gebruiken we altijd. Voorkeuren, statistieken met opnames van je bezoek en marketing alleen met je toestemming. Aanpassen kan altijd onderaan de pagina.',
          )}{' '}
          <a href={privacy}>Privacy</a>
        </p>
      </div>
      <Answers allow={allow}>
        <Button white onClick={openSettings}>
          {t('Customise', 'Aanpassen')}
        </Button>
      </Answers>
    </section>
  );
}

function Switch(props: {
  on: boolean;
  change?: false | ((on: boolean) => void);
  /** What it is for. */
  use?: string;
  children: ComponentChildren;
}) {
  const { on, change, use, children } = props;
  const id = useId();
  return (
    <label class="toggle">
      <input
        type="checkbox"
        // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox says itself whether it is checked.
        role="switch"
        checked={on}
        disabled={!change}
        onChange={(e) => change && change(e.currentTarget.checked)}
        aria-labelledby={use && id}
        aria-describedby={use && `${id}-use`}
      />
      {use ? (
        <span>
          <b id={id}>{children}</b>
          <small id={`${id}-use`}>{use}</small>
        </span>
      ) : (
        children
      )}
    </label>
  );
}

function Settings() {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [wanted, want] = useState<Wanted>(() => ({ ...choice(), preferences: preferences() }));
  const [linked, link] = useState('');
  /** A no that has to reach our server before this closes. */
  const [ending, end] = useState<boolean>();
  useLayoutEffect(() => dialog.current!.showModal(), []);
  const unfinished = untold() && visitorNumber() !== undefined && (ending ?? !choice().statistics);
  useEffect(() => {
    if (ending !== undefined && !unfinished) dialog.current!.close();
  });
  const save = (next: Wanted) => {
    const before = choice();
    allow(next);
    const now = choice();
    want({ ...now, preferences: next.preferences });
    end(!now.statistics || (before.marketing && !now.marketing));
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too.
    <dialog
      ref={dialog}
      class="cookies"
      aria-labelledby="cookies-title"
      onClose={() => show({ choosing: false })}
      // Beside the window. Not the second half of a double click on the button that opened it.
      onClick={(e) => e.target === e.currentTarget && e.detail < 2 && e.currentTarget.close()}
    >
      <div>
        <h2 id="cookies-title">{t('Cookie settings', 'Cookie-instellingen')}</h2>
        <Switch
          on
          use={t(
            'The site needs these. They also remember your choice.',
            'Nodig voor de website. Ze onthouden ook je keuze.',
          )}
        >
          {t('Necessary', 'Noodzakelijk')}
        </Switch>
        <Switch
          on={wanted.preferences}
          change={(on) => want({ ...wanted, preferences: on })}
          use={t(
            'Remembers if you chose the light or dark look.',
            'Onthoudt of je de lichte of donkere weergave koos.',
          )}
        >
          {t('Preferences', 'Voorkeuren')}
        </Switch>
        <Switch
          on={wanted.statistics}
          change={
            !refused() &&
            ((statistics) => {
              want({ ...wanted, statistics, marketing: statistics && wanted.marketing });
              link(!statistics && wanted.marketing ? t('Marketing is off too', 'Marketing staat nu ook uit') : '');
            })
          }
          use={t(
            'Shows us how visitors use the site, also with recordings.',
            'Laat ons zien hoe bezoekers de website gebruiken, ook met opnames.',
          )}
        >
          {t('Statistics', 'Statistieken')}
        </Switch>
        <Switch
          on={wanted.marketing}
          change={
            !refused() &&
            ((marketing) => {
              want({ ...wanted, marketing, statistics: marketing || wanted.statistics });
              link(marketing && !wanted.statistics ? t('Statistics is on too', 'Statistieken staat nu ook aan') : '');
            })
          }
          use={t(
            'Shows us which ad or website brought you here.',
            'Laat ons zien via welke advertentie of website je hier kwam.',
          )}
        >
          Marketing
        </Switch>
        <p role="status" class="unseen">
          {linked}
        </p>
        {refused() && (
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
        <Answers allow={save}>
          <Button white onClick={() => save(wanted)}>
            {t('Allow selection', 'Selectie toestaan')}
          </Button>
        </Answers>
        <button
          type="button"
          class="dismiss"
          onClick={() => dialog.current!.close()}
          aria-label={t('Close', 'Sluiten')}
        >
          <I n="close" />
        </button>
      </div>
    </dialog>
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
let shown = { asking: false, choosing: false };
export function show(change: Partial<typeof shown> = {}) {
  shown = { ...shown, ...change };
  if (!root.isConnected) document.querySelector('#site')!.prepend(root);
  render(
    <>
      {shown.asking && !choice().made && <Question />}
      {shown.choosing && <Settings />}
    </>,
    root,
  );
  if (counting) render(<Counting />, counting);
  if (number) render(<VisitorNumber />, number);
}
onChange(show);
export const openSettings = () => show({ choosing: true });
