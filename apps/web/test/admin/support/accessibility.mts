import assert from 'node:assert/strict';
import axe from 'axe-core';
import type { Page } from 'playwright';

// The page heading is drawn by Shopify's title bar outside the app frame, so the frame has no level-one heading.
const hostOwned = new Set(['page-has-heading-one']);

/** Fails on reported violations in the page and open shadow roots, with the host-owned rule above exempted.
 * Axe leaves some checks incomplete for manual review. See ../README.md for observed contrast gaps.
 */
async function assertAccessible(page: Page) {
  // `evaluate` is not subject to the page's CSP, unlike an injected script tag.
  await page.evaluate(axe.source);
  const { passes, violations } = await page.evaluate(async () => {
    const { axe: runner } = window as unknown as { axe: typeof import('axe-core') };
    const results = await runner.run(document);
    return { passes: results.passes.length, violations: results.violations };
  });
  assert.ok(passes > 0, 'axe evaluated the page');
  const failures = violations
    .filter(({ id }) => !hostOwned.has(id))
    .flatMap(({ id, impact, help, nodes }) =>
      nodes.map((node) => `${impact} ${id}: ${help}\n  at ${JSON.stringify(node.target)}\n  ${node.html}`),
    );
  assert.equal(failures.length, 0, `axe violations:\n\n${failures.join('\n\n')}`);
}

export { assertAccessible };

/**
 * Every Polaris button on the page that opens an `s-menu` says so in the browser's accessibility tree, which is what a
 * screen reader reads. An attribute on the `s-button` host never reaches it. Shopify renders the title bar's buttons.
 */
export async function assertMenusAnnounced(page: Page, expected: string[]): Promise<void> {
  const triggers = await page.locator('s-button:not([slot])').evaluateAll((buttons) =>
    buttons
      .filter((button) => {
        const target = document.getElementById((button as HTMLElementTagNameMap['s-button']).commandFor ?? '');
        return target?.localName === 's-menu';
      })
      .map((button) => button.getAttribute('accessibilitylabel') || button.textContent?.trim() || ''),
  );
  assert.deepEqual(triggers, expected, 'the menu buttons on this page');
  const session = await page.context().newCDPSession(page);
  const { nodes } = await session.send('Accessibility.getFullAXTree');
  await session.detach();
  const announced = nodes
    .filter(({ ignored, role }) => !ignored && role?.value === 'button')
    .filter(({ properties }) => properties?.some(({ name, value }) => name === 'hasPopup' && value.value === 'menu'))
    .map(({ name }) => name?.value);
  for (const trigger of triggers) assert.ok(announced.includes(trigger), `"${trigger}" is announced as a menu button`);
}
