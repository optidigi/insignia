import 'posthog-js/dist/dead-clicks-autocapture';
import 'posthog-js/dist/posthog-recorder';
import 'posthog-js/dist/web-vitals';
import '../components/arrival';
import { AnalyticsExtensions, SessionReplayExtensions } from 'posthog-js/dist/extension-bundles';
import posthog from 'posthog-js/dist/module.slim.no-external';
import { follow, key, type Report, context as reportContext, stands } from './report';
import { type Section, watchSections } from './sections';

/** The visitor's own logo, with its file name. */
const ownLogo = '[src^="data:"], .original:has([src^="data:"]), input[type=file]';
/** Shows what a visitor types there as text and in labels too. */
const editor = 'dialog.merchant';
/** Their clicks are left out, so that a no isn't counted itself. */
const withoutClicks = [ownLogo, editor, '.question', 'dialog.cookies'];
const demos = [
  ['designer_demo', 'dialog.designer[open]'],
  ['order_files_demo', 'dialog.sheet[open]'],
  ['editor_demo', 'dialog.merchant[open]'],
];
/** The kind of website they came from belongs to marketing, and PostHog gets the website itself then. */
function context() {
  const { page, language } = reportContext();
  return { page, language };
}
const IDLE_MS = 30_000;
const MOST_SECONDS = 300;

/** How long each part was looked at: sent when the page is hidden. */
function measureTime(section: () => Section | undefined) {
  const total: Record<string, number> = {};
  let unsent: Record<string, number> = {};
  let active = Date.now();
  const heard = new WeakSet<Window>();
  function listen(window: Window) {
    heard.add(window);
    for (const name of ['pointermove', 'pointerdown', 'keydown', 'scroll', 'touchmove']) {
      window.addEventListener(name, () => (active = Date.now()), { capture: true, passive: true });
    }
  }
  listen(window);
  const timer = setInterval(() => {
    // The Designer is a page of its own.
    const frame = document.querySelector<HTMLIFrameElement>('dialog.designer[open] iframe')?.contentWindow;
    if (frame && !heard.has(frame)) listen(frame);
    if (document.hidden || Date.now() - active > IDLE_MS) return;
    const [demo] = demos.find(([, open]) => document.querySelector(open)) ?? [];
    const place = 'seconds_' + (demo ?? section() ?? 'page');
    total[place] = (total[place] ?? 0) + 1;
    if (total[place] <= MOST_SECONDS) unsent[place] = (unsent[place] ?? 0) + 1;
  }, 1000);
  function send() {
    if (!document.hidden || !Object.keys(unsent).length) return;
    const properties = { ...unsent, last_section: section(), ...context() };
    posthog.capture('web_sections_read', properties, { send_instantly: true, transport: 'sendBeacon' });
    unsent = {};
  }
  document.addEventListener('visibilitychange', send);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', send);
  };
}

const ends: ((() => void) | undefined)[] = [];
/** With marketing PostHog gets the campaign in the address, and the website that the visitor came from. Nothing else of both. */
function cleanAddresses(marketing: boolean) {
  function clean(address: string) {
    const url = new URL(address);
    for (const name of [...url.searchParams.keys()])
      if (!marketing || !name.startsWith('utm_')) url.searchParams.delete(name);
    return url.href;
  }
  /** Back can return to an entry from before the yes: this hears of it before PostHog does. */
  function cleanEntry() {
    const address = clean(location.href);
    if (address !== location.href) history.replaceState(history.state, '', address);
  }
  cleanEntry();
  for (const name of ['popstate', 'pageshow']) {
    addEventListener(name, cleanEntry, true);
    ends.push(() => removeEventListener(name, cleanEntry, true));
  }
  const from = marketing && document.referrer && `${new URL(document.referrer).origin}/`;
  Object.defineProperty(document, 'referrer', { value: from || '' });
  return clean;
}

/** The statistics of a visitor who said yes (docs/architecture/usage-statistics.md). */
export function start(number: string, marketing: boolean) {
  const clean = cleanAddresses(marketing);
  const ownAddress = new RegExp(`${location.origin}/[^\\s"\\\\]*`, 'g');
  posthog.init(key, {
    api_host: 'https://e.insigniacustomizer.com',
    ui_host: 'https://eu.posthog.com',
    defaults: '2026-08-30',
    extensionClasses: { ...AnalyticsExtensions, ...SessionReplayExtensions },
    disable_external_dependency_loading: true,
    bootstrap: { distinctID: number },
    // A new number finds nothing of the one before, such as its campaign.
    persistence_name: `${number}_posthog`,
    person_profiles: 'always',
    cross_subdomain_cookie: false,
    cookie_expiration: 180,
    save_campaign_params: marketing,
    save_referrer: marketing,
    before_send(event) {
      if (!event || !stands(number, marketing)) return null;
      // A recording is large, and has its own way below.
      if (event.event === '$snapshot') return event;
      // The browser measures loading times under the address from before it was cleaned.
      const { timestamp, ...rest } = event;
      return { ...JSON.parse(JSON.stringify(rest).replace(ownAddress, clean)), timestamp };
    },
    autocapture: { css_selector_ignorelist: withoutClicks },
    capture_dead_clicks: { css_selector_ignorelist: withoutClicks },
    capture_heatmaps: true,
    capture_performance: { web_vitals: true, web_vitals_attribution: false, network_timing: false },
    enable_recording_console_log: false,
    session_recording: {
      maskAllInputs: true,
      // The Designer shows the logo and its name in many places.
      blockSelector: `${ownLogo}, dialog.designer iframe`,
      maskTextSelector: editor,
      maskAttributeFn: (name, value, element) =>
        /^(aria-label|title|value|placeholder)$/.test(name) && element?.closest(editor) ? '*' : value,
      captureJsonLd: false,
      maskCapturedNetworkRequestFn: (request) => ({ ...request, name: request.name && clean(request.name) }),
    },
  });
  const seen = new Set<string>();
  const mirror: Report = (name, properties) => {
    const code = JSON.stringify([name, properties]);
    if (name === 'site_page_opened' || name === 'site_consent_chosen' || seen.has(code)) return;
    seen.add(code);
    posthog.capture(name.replace('site_', 'web_'), { ...properties, ...context() });
  };
  follow(mirror);
  let section: Section | undefined;
  ends.push(
    watchSections((next) => {
      section = next;
      mirror('site_section_seen', { section });
    }),
    measureTime(() => section),
  );
}
export function stop() {
  for (const end of ends.splice(0)) end?.();
  follow(undefined);
  posthog.set_config({
    opt_out_capturing_by_default: true,
    disable_session_recording: true,
    disable_persistence: true,
    // A request that still fails would be tried again for up to an hour. PostHog plans that right after this.
    on_request_error: () => setTimeout(() => posthog.shutdown()),
  });
  // Sends what is waiting once, now, and forgets it.
  void posthog.shutdown();
}
