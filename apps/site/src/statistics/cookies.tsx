import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { I, type Lang, pathsFor, type Translate } from '../components/navigation';
import { answer, late, onChange } from './answer';
import { type Answer, choice, refused, untold, visitorNumber } from './report';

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
    answer({ ...choice(), statistics: yes, recordings: yes }, 'banner');
    show();
  };
  return (
    <section ref={box} class={waiting ? 'question waiting' : 'question'} aria-label="Cookies">
      <p>
        <b>{t('May we use cookies?', 'Mogen we cookies gebruiken?')}</b>{' '}
        {t(
          'They help us improve this site: we see how you use it and record your visits. You can change this any time at the bottom of the page.',
          'Daarmee verbeteren we deze site: we zien hoe je hem gebruikt en nemen je bezoeken op. Je kunt dit altijd aanpassen onderaan de pagina.',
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
        {t('Let me choose', 'Zelf kiezen')}
      </button>
    </section>
  );
}

function Panel() {
  const { t, privacy } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [chosen, choose] = useState<Answer>(choice);
  const [added, add] = useState(false);
  const [saved, save] = useState(false);
  const [stopped, stop] = useState(false);
  const { statistics, recordings, counting } = chosen;
  useEffect(() => dialog.current!.showModal(), []);
  const number = visitorNumber();
  const unfinished = untold() && number !== undefined && (stopped || !choice().statistics);
  useEffect(() => {
    if (saved && !unfinished) dialog.current!.close();
  });
  const row = (name: keyof Answer, title: string, text: string, change: (on: boolean) => void) => (
    <label>
      <span>
        <b>{title}</b> {text}
      </span>
      <input
        type="checkbox"
        // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox says itself whether it is checked.
        role="switch"
        checked={chosen[name]}
        disabled={name !== 'counting' && refused()}
        onChange={(e) => change(e.currentTarget.checked)}
      />
      <span aria-hidden="true">{chosen[name] ? t('On', 'Aan') : t('Off', 'Uit')}</span>
    </label>
  );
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
          const before = choice();
          stop(!recordings && (stopped || before.recordings));
          answer({ statistics, recordings, counting }, 'panel');
          save(true);
          show();
        }}
      >
        <h2 id="cookies-title">Cookies</h2>
        <h3>{t('Only if you agree', 'Alleen als je het goedvindt')}</h3>
        {refused() && (
          <p>
            {t(
              'Your browser asks sites not to follow you, so these stay off.',
              'Je browser vraagt sites om je niet te volgen. Daarom blijven deze uit.',
            )}
          </p>
        )}
        {row(
          'statistics',
          t('Statistics.', 'Statistieken.'),
          t(
            'We see how you use this site and recognise you when you come back.',
            'We zien hoe je deze site gebruikt en herkennen je als je terugkomt.',
          ),
          (on) => {
            choose({ statistics: on, recordings: on && recordings, counting });
            add(false);
          },
        )}
        {row(
          'recordings',
          t('Recordings.', 'Opnames.'),
          t(
            'We can play back your visits. What you type is hidden.',
            'We kunnen je bezoeken terugkijken. Wat je typt is verborgen.',
          ),
          (on) => {
            choose({ statistics: on || statistics, recordings: on, counting });
            add(on && !statistics);
          },
        )}
        <p role="status">
          {added &&
            t(
              'Recordings need statistics, so that is on too.',
              'Opnames kunnen niet zonder statistieken. Die staan nu ook aan.',
            )}
        </p>
        <h3>{t('On, unless you turn it off', 'Aan, tenzij je het uitzet')}</h3>
        {row(
          'counting',
          t('Counting visits.', 'Bezoeken tellen.'),
          t(
            "Without cookies, and we don't recognise you. If you object, turn this off.",
            'Zonder cookies, en we herkennen je niet. Heb je bezwaar? Zet dit dan uit.',
          ),
          (on) => choose({ ...chosen, counting: on }),
        )}
        {number && (
          <p>
            {t('Your visitor number:', 'Je bezoekersnummer:')} <code>{number}</code>
          </p>
        )}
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

const root = document.createElement('div');
let shown = { asking: false, choosing: false };
function show(change: Partial<typeof shown> = {}) {
  shown = { ...shown, ...change };
  if (!root.isConnected) document.querySelector('#site')!.prepend(root);
  render(
    <>
      {shown.asking && !choice().made && <Question />}
      {shown.choosing && <Panel />}
    </>,
    root,
  );
}
onChange(show);
export const ask = () => show({ asking: true });
export const openPanel = () => show({ choosing: true });
