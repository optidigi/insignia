import { fileURLToPath } from 'node:url';
import { preview } from 'astro';
import type { Page } from 'playwright';

export async function startPreview() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const server = await preview({ root, server: { port: 0 }, logLevel: 'error' });
  return { origin: 'http://127.0.0.1:' + server.port, stop: () => server.stop() };
}
/** Opens a page and waits until its controls work: the load event doesn't wait for them. */
export async function visit(page: Page, address: string) {
  await page.goto(address);
  await page.locator('astro-island:not([ssr])').waitFor({ state: 'attached' });
}
/** Goes back from an open demo, which is there for the Back button a moment after it shows. */
export async function back(page: Page) {
  await page.waitForFunction(() => history.state?.insigniaDesigner);
  await page.goBack();
}
