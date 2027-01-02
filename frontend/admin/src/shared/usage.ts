import type { BrowserUsageEvent } from '@insignia/contracts';
import { type BrowserError, onOwnBrowserError } from '@insignia/contracts/browser-error';
import { heldSessionToken, renewHeldSessionToken } from './admin-request.ts';
import { planPageUrl } from './plan-prompt.ts';

type Name = BrowserUsageEvent['name'];
type Properties<Event extends Name> = Extract<BrowserUsageEvent, { name: Event }>['properties'];
type Screen = Properties<'screen_opened'>['screen'];

/** The server names the screen in the page only while it tracks. */
const currentScreen = () => globalThis.document?.documentElement?.dataset.usageScreen as Screen | undefined;

async function send(report: { name: Name; properties: object } | { error: BrowserError }): Promise<void> {
  const { shopify } = window as unknown as { shopify?: { idToken?: () => Promise<string> } };
  // These presses leave the page, perhaps before App Bridge answers.
  const held = 'name' in report && ['plan_page_opened', 'plans_asked'].includes(report.name) && heldSessionToken();
  const token = held || (await shopify?.idToken?.());
  if (!token) return;
  await fetch('/api/admin/events', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
    credentials: 'omit',
    redirect: 'error',
    // The click that is reported may leave the page.
    keepalive: true,
  });
}

/** Usage event (docs/architecture/usage-statistics.md). Returns at once and never throws. It bypasses
 * `authenticatedJson`, which asks for a new session and tries again. */
export function reportUsage<Event extends Name>(name: Event, properties: Properties<Event>): void {
  if (currentScreen()) send({ name, properties }).catch(() => {});
}

const reported = new Set<string>();
/** Drops the same report for as long as the page is open. */
export function reportUsageOnce<Event extends Name>(name: Event, properties: Properties<Event>): void {
  const key = JSON.stringify([name, properties]);
  if (reported.has(key)) return;
  reported.add(key);
  reportUsage(name, properties);
}

function linkOf(event: Event): HTMLElement | undefined {
  const link = event
    .composedPath()
    .find((node) => node instanceof Element && node.matches('s-link[href],s-button[href]'));
  return link instanceof HTMLElement ? link : undefined;
}
const leadsToPlans = (link: HTMLElement) => !!link.dataset.planReason || !!planPageUrl(link.getAttribute('href'));

export function installUsage(): void {
  const screen = currentScreen();
  if (!screen) return;
  onOwnBrowserError(import.meta.url, (error) => void send({ error }).catch(() => {}));
  document.addEventListener('insignia:admin-revealed', () => reportUsage('screen_opened', { screen }));
  for (const approach of ['pointerover', 'focusin'])
    document.addEventListener(approach, (event) => {
      const link = linkOf(event);
      if (link && leadsToPlans(link)) renewHeldSessionToken();
    });
  document.addEventListener(
    'click',
    (event) => {
      const link = linkOf(event);
      if (!link) return;
      if (planPageUrl(link.getAttribute('href'))) reportUsage('plan_page_opened', { screen, automatic: false });
      const reason = link.dataset.planReason as Properties<'plans_asked'>['reason'] | undefined;
      if (reason) reportUsageOnce('plans_asked', { screen, reason });
    },
    true,
  );
}
