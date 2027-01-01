import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { I, type Lang, pathsFor, type Translate } from '../components/navigation';
import { answer, late, onChange } from './answer';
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
  const choose = (yes: boolean) => () => {
    answer({ ...choice(), statistics: yes }, 'banner');
    show();
  };
  return (
    <section ref={box} class={waiting ? 'question waiting' : 'question'} aria-label="Cookies">
      <p>
        <b>
          <img src="/assets/logo.webp" width="24" height="24" alt="" />
          {t('We use cookies', 'We gebruiken cookies')}
        </b>{' '}
        {t(
          'We use necessary cookies to make the website work. With your consent, we also collect statistics and record your visit. You can change this any time at the bottom of the page.',
          'We gebruiken noodzakelijke cookies om de website goed te laten werken. Met je toestemming verzamelen we ook statistieken en nemen we je bezoek op. Aanpassen kan altijd onderaan de pagina.',
        )}{' '}
        <a href={privacy}>Privacy</a>
      </p>
      <div>
        <button type="button" onClick={choose(true)}>
          {t('Accept', 'Accepteren')}
        </button>
        <button type="button" onClick={choose(false)}>
          {t('Reject', 'Weigeren')}
        </button>
      </div>
      <button type="button" class="own" onClick={openPanel}>
        {t('Settings', 'Instellingen')}
      </button>
    </section>
  );
}

function Switch(props: { title: string; text?: string; on: boolean; change?: (on: boolean) => void }) {
  const { t } = useLanguage();
  const { title, text, on, change } = props;
  return (
    <label class="switch">
      <span>
        <b>{title}</b> {text}
      </span>
      <input
        type="checkbox"
        // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox says itself whether it is checked.
        role="switch"
        checked={on}
        disabled={!change}
        onChange={(e) => change?.(e.currentTarget.checked)}
      />
      <span aria-hidden="true">{on ? t('On', 'Aan') : t('Off', 'Uit')}</span>
    </label>
  );
}

function Panel() {
  const { t, privacy } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [statistics, choose] = useState(choice().statistics);
  const [saved, save] = useState(false);
  useEffect(() => dialog.current!.showModal(), []);
  const unfinished = untold() && visitorNumber() !== undefined && !choice().statistics;
  useEffect(() => {
    if (saved && !unfinished) dialog.current!.close();
  });
  return (
    <dialog
      ref={dialog}
      class="cookies"
      aria-labelledby="cookies-title"
      closedby="any"
      onClose={() => show({ choosing: false })}
    >
      <button type="button" class="dismiss" onClick={() => dialog.current!.close()} aria-label={t('Close', 'Sluiten')}>
        <I n="close" />
      </button>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          answer({ ...choice(), statistics }, 'panel');
          save(true);
          show();
        }}
      >
        <h2 id="cookies-title">Cookies</h2>
        <Switch
          title={t('Necessary.', 'Noodzakelijk.')}
          text={t('Remembers your choices on this site.', 'Onthoudt je keuzes op deze site.')}
          on
        />
        <Switch
          title={t('Statistics.', 'Statistieken.')}
          text={
            refused()
              ? t(
                  'Your browser asks sites not to follow you, so this stays off.',
                  'Je browser vraagt sites om je niet te volgen. Daarom blijft dit uit.',
                )
              : t(
                  'We see how you use this site, record your visit and recognise you when you come back. What you type is hidden.',
                  'We zien hoe je deze site gebruikt, nemen je bezoek op en herkennen je als je terugkomt. Wat je typt is verborgen.',
                )
          }
          on={statistics}
          change={refused() ? undefined : choose}
        />
        <p>
          <a href={privacy}>{t('Read more', 'Lees meer')}</a>
        </p>
        <p role="status">
          {unfinished &&
            late &&
            t(
              "It's off, but your choice hasn't reached us yet. We'll try again, also on your next visit. Then we'll delete your data.",
              'Het staat uit, maar je keuze is nog niet bij ons binnen. We proberen het opnieuw, ook bij je volgende bezoek. Daarna verwijderen we je gegevens.',
            )}
        </p>
        <button type="submit" class="save">
          {t('Save', 'Opslaan')}
        </button>
      </form>
    </dialog>
  );
}

/** On the privacy page, where a visitor can object to the counts. */
function Counting() {
  const { t } = useLanguage();
  return (
    <Switch
      title={t('Count my visits', 'Mijn bezoeken tellen')}
      on={choice().counting}
      change={(counting) => {
        answer({ ...choice(), counting }, 'panel');
        show();
      }}
    />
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
      {shown.choosing && <Panel />}
    </>,
    root,
  );
  if (counting) render(<Counting />, counting);
  if (number) render(<VisitorNumber />, number);
}
onChange(show);
export const openPanel = () => show({ choosing: true });
