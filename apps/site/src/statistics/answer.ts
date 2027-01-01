import type { SiteProperties } from '@insignia/contracts';
import { type Answer, choice, context, follow, keep, report, stands, untold, version, visitorNumber } from './report';

/** What PostHog kept, apart from that of this number. Our own cookies go through the server. */
function clear(number?: string) {
  const old = (name = '') => /^(__)?ph_/.test(name) && !(number && name.includes(number));
  for (const entry of document.cookie.split('; ')) {
    const [name] = entry.split('=');
    if (old(name)) document.cookie = `${name}=; Path=/; Max-Age=0`;
  }
  try {
    for (const storage of [localStorage, sessionStorage]) {
      for (const name of Object.keys(storage)) if (old(name)) storage.removeItem(name);
    }
  } catch {}
}
let visit: Promise<typeof import('./visitor')> | undefined;
let followed: Parameters<typeof stands> | undefined;
/** A second yes on the same page starts on the next one. */
function start() {
  const number = visitorNumber();
  const { statistics, marketing } = choice();
  // PostHog would keep the address of a missing page, and someone can have typed anything there.
  if (!statistics || !number || untold() || visit || context().page === 'missing') return;
  clear(number);
  followed = [number, marketing];
  visit = import('./visitor');
  visit.then((module) => followed && module.start(...followed)).catch(() => {});
}
function stopIfEnded() {
  if (followed && !stands(...followed)) {
    const [ended] = followed;
    followed = undefined;
    visit
      ?.then(({ stop }) => {
        stop();
        // Another tab can have gone on with a new number.
        const number = visitorNumber();
        clear(number === ended ? undefined : number);
      })
      .catch(() => {});
  }
  if (!choice().statistics) {
    clear();
    follow(undefined);
  }
}

const WAITS = [2, 10, 60];
let tries = 0;
let sending = false;
let latest: Answer;
/** Our server has missed the answer so far. */
export let late = false;
let changed = () => {};
export const onChange = (look: () => void) => (changed = look);

const pending = () => {
  const { made, statistics } = choice();
  return untold() || (made && !statistics && visitorNumber() !== undefined);
};
/** Two tabs that tell the same yes at once would make two numbers. */
const alone = (work: () => Promise<boolean>) => navigator.locks?.request('insignia_choice', work).catch(work) ?? work();
/** Our server keeps the answer and the proof of a yes, and has what was collected deleted after a no. */
async function tell() {
  const { statistics, marketing, counting } = choice();
  latest = { statistics, marketing, counting };
  if (sending) return;
  sending = true;
  let sent = latest;
  const ok = await alone(async () => {
    sent = latest;
    if (!pending()) return true;
    return fetch('/api/site/choice', {
      method: 'POST',
      // A yes that outlives its page could bring its cookies back after a later no.
      keepalive: !sent.statistics,
      signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version, language: document.documentElement.lang, ...sent }),
    }).then(
      (response) => response.ok,
      () => false,
    );
  });
  sending = false;
  if (latest !== sent) {
    // The cookie that came back is of the answer before this one.
    keep(latest);
    return tell();
  }
  late = !ok;
  if (late && tries < WAITS.length) setTimeout(resume, WAITS[tries++]! * 1000);
  changed();
  start();
}
/** Goes on with what was answered on an earlier page or in another tab. */
export function resume() {
  stopIfEnded();
  if (pending()) void tell();
  else start();
  changed();
}

const tabs = new BroadcastChannel('insignia_choice');
function look() {
  stopIfEnded();
  changed();
}
tabs.onmessage = ({ data }: MessageEvent<Answer>) => {
  if (sending) latest = data;
  look();
  // The message can arrive a few milliseconds before the cookie.
  setTimeout(look, 500);
};
export function answer(next: Answer, place: SiteProperties<'site_consent_chosen'>['place']) {
  const before = choice();
  const { statistics, marketing, counting } = next;
  keep(next);
  tabs.postMessage({ statistics, marketing, counting });
  stopIfEnded();
  if (!before.made || before.statistics !== statistics) {
    const no = before.statistics ? 'withdrawn' : 'none';
    report('site_consent_chosen', { choice: statistics ? 'statistics' : no, place, version });
  }
  tries = 0;
  void tell();
}
