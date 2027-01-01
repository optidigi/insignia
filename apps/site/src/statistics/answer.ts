import type { SiteProperties } from '@insignia/contracts';
import { type Answer, choice, report, version } from './report';

/** The number that our server gives a visitor who said yes. */
export const visitorNumber = () => document.cookie.match(/(?:^|; )insignia_visitor=([\w-]+)/)?.[1];

/** PostHog's own names. Ours go through the server. */
function clear() {
  const own = /^(__)?ph_/;
  for (const entry of document.cookie.split('; ')) {
    const [name] = entry.split('=');
    if (own.test(name)) document.cookie = `${name}=; Path=/; Max-Age=0`;
  }
  try {
    for (const storage of [localStorage, sessionStorage]) {
      for (const name of Object.keys(storage)) if (own.test(name)) storage.removeItem(name);
    }
  } catch {}
}
let visit: Promise<typeof import('./visitor')> | undefined;
let stopped = false;
/** A second yes on the same page starts on the next one. */
function start() {
  const { statistics, recordings } = choice();
  const number = visitorNumber();
  if (!statistics || !number || visit) return;
  visit = Promise.all([import('./visitor'), recordings && import('posthog-js/dist/posthog-recorder')]).then(
    ([module]) => module,
  );
  visit.then(({ start }) => stopped || start(number, recordings)).catch(() => {});
}
function stop() {
  clear();
  if (!visit) return;
  stopped = true;
  visit
    .then(({ stop }) => {
      stop();
      clear();
    })
    .catch(() => {});
}

let told: Promise<unknown> = Promise.resolve();
/** Our server keeps the answer and the proof of a yes, and has what was collected deleted after a no. */
function tell({ statistics, recordings, counting }: Answer) {
  const language = document.documentElement.lang;
  const mine = told
    .then(() =>
      fetch('/api/site/choice', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version, language, statistics, recordings, counting }),
      }),
    )
    .catch(() => {})
    .then(() => {
      if (told === mine) start();
    });
  told = mine;
}
export function answer(next: Answer, place: SiteProperties<'site_consent_chosen'>['place']) {
  const before = choice();
  // Counts at once, also when our server can't be reached: the next page then tells it again.
  const kept = [next.statistics, next.recordings, next.counting].map(Number).join('');
  document.cookie = `insignia_choice=${version}.${kept}; Path=/; Max-Age=${180 * 24 * 60 * 60}; Secure; SameSite=Lax`;
  const changed = before.statistics !== next.statistics || before.recordings !== next.recordings;
  if (changed) stop();
  if (changed || !before.made) {
    const no = before.statistics ? 'withdrawn' : 'none';
    report('site_consent_chosen', {
      choice: next.recordings ? 'all' : next.statistics ? 'statistics' : no,
      place,
      version,
    });
  }
  tell(next);
}
/** What was answered on an earlier page. */
export function resume() {
  const kept = choice();
  if (!kept.statistics) clear();
  if (kept.made && kept.statistics !== Boolean(visitorNumber())) tell(kept);
  else start();
}
