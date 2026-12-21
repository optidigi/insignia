import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import type { Locator, Page } from 'playwright';

const captures = new URL('../../../../../.m1-artifacts/merchant-limits/', import.meta.url);

/** The element is wholly inside the page's width, none of its text is cut off or runs over what follows it, and the
 * page has no sideways scroll. Leaves a capture beside the other browser artifacts. */
export async function assertFits(page: Page, target: Locator, name: string) {
  await mkdir(captures, { recursive: true });
  await page.screenshot({ path: new URL(`${name}.png`, captures).pathname });
  const found = await target.evaluate((element) => {
    // Some Polaris hosts are `display: contents`: their box is that of the first sized element they render.
    const boxOf = (host: Element) =>
      [host, ...(host.shadowRoot?.querySelectorAll('*') ?? [])]
        .map((at) => at.getBoundingClientRect())
        .find((rect) => rect.width > 0 && rect.height > 0) ?? host.getBoundingClientRect();
    const box = boxOf(element);
    const clipped: string[] = [];
    // Polaris renders text through open shadow roots, so ancestors are followed across them.
    const parent = (node: Node): Element | null =>
      (node as Element).assignedSlot ?? node.parentElement ?? ((node.getRootNode() as ShadowRoot).host || null);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let texts = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const line of range.getClientRects()) {
        texts++;
        for (let at = parent(node); at && at !== document.documentElement; at = parent(at)) {
          const style = getComputedStyle(at);
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
          const edge = at.getBoundingClientRect();
          if (line.left < edge.left - 1 || line.right > edge.right + 1) clipped.push(node.textContent.trim());
        }
        if (line.bottom > box.bottom + 1 || line.right > innerWidth + 1) clipped.push(node.textContent.trim());
      }
    }
    const next = element.nextElementSibling && boxOf(element.nextElementSibling);
    return {
      texts,
      clipped,
      left: box.left,
      right: box.right,
      overlapsNext:
        !!next && next.height > 0 && next.top < box.bottom - 1 && next.left < box.right && next.right > box.left,
      sideways: document.documentElement.scrollWidth - innerWidth,
      width: innerWidth,
    };
  });
  assert.ok(found.texts > 0, `${name}: has text`);
  assert.deepEqual(found.clipped, [], `${name}: no cut-off text`);
  assert.ok(found.left >= 0 && found.right <= found.width + 1, `${name}: ${JSON.stringify(found)}`);
  assert.equal(found.overlapsNext, false, `${name}: does not cover what follows`);
  assert.ok(found.sideways <= 0, `${name}: no sideways scroll`);
}
