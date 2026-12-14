import assert from 'node:assert/strict';
import axe from 'axe-core';
import type { Page } from 'playwright';

/** Fails on serious and critical axe violations in the page, including open shadow roots. */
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
    .filter(({ impact }) => impact === 'serious' || impact === 'critical')
    .flatMap(({ id, impact, help, nodes }) =>
      nodes.map((node) => `${impact} ${id}: ${help}\n  at ${JSON.stringify(node.target)}\n  ${node.html}`),
    );
  assert.equal(failures.length, 0, `Serious or critical axe violations:\n\n${failures.join('\n\n')}`);
}

export { assertAccessible };
