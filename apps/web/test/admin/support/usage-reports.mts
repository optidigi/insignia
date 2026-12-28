import { type BrowserUsageEvent, BrowserUsageEventSchema } from '@insignia/contracts';
import type { Page, Route } from 'playwright';

/** Collects what a page reports. The real endpoint always answers 204. */
export async function usageReports(
  page: Page,
  answer: (route: Route) => Promise<void> | void = (route) => route.fulfill({ status: 204 }),
) {
  const events: BrowserUsageEvent[] = [];
  await page.route('**/api/admin/events', (route) => {
    events.push(BrowserUsageEventSchema.parse(route.request().postDataJSON()));
    return answer(route);
  });
  return {
    events,
    named: (name: BrowserUsageEvent['name']) =>
      events.filter((event) => event.name === name).map(({ properties }) => properties),
    /** For a page of a server that doesn't track: makes it report from now on. */
    start: (screen: string) =>
      page.evaluate((value) => {
        document.documentElement.dataset.usageScreen = value;
      }, screen),
  };
}
/** Reports leave a moment after the action. */
export async function until(done: () => boolean) {
  for (let tries = 0; tries < 100 && !done(); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
}
