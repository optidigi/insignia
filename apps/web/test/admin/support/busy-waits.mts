import type { Locator, Page } from 'playwright';

/** Puts the page on a fake clock. The answer passes the waits between the tries of a busy request, until `done` shows. */
export async function busyWaits(page: Page) {
  await page.clock.install();
  let open = 0;
  const api = (request: { url(): string }) => new URL(request.url()).pathname.startsWith('/api/');
  page.on('request', (request) => {
    if (api(request)) open++;
  });
  const ended = (request: { url(): string }) => {
    if (api(request)) open--;
  };
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);
  return async (done: Locator) => {
    const giveUp = Date.now() + 10_000;
    while (!(await done.first().isVisible())) {
      if (Date.now() > giveUp) throw new Error('The busy request did not end');
      // Never while a request is out: its own deadline runs on the same clock.
      if (open === 0) await page.clock.fastForward(5000);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
}
