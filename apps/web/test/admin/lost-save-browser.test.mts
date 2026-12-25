import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { type MerchantDraft, MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { busyWaits } from './support/busy-waits.mts';
import { required } from './support/fixtures.mts';
import {
  draft,
  editName,
  fixture,
  hostSave,
  selectedConfigView,
  storedIntent,
  unsettledSave,
} from './support/selected-browser.mts';

const savedElsewhere =
  'This draft was saved elsewhere, for example in another tab. Your changes on this page are not saved. Reloading the current draft shows the saved version and discards them.';
const original = 'Right chest';
const name = (page: Page) => page.getByRole('textbox', { name: /^Placement name/ });
const button = (page: Page, label: string) => page.getByRole('button', { name: label, exact: true });
const placementName = (value: MerchantDraft | undefined) =>
  value?.selectedSetup?.product.views[0]?.placements[0]?.name ?? null;
const named = (value: string) => {
  const next = structuredClone(draft);
  required(required(required(next.selectedSetup).product.views[0]).placements[0]).name = value;
  return next;
};

/** The editor over a server that, like the real one, does a request once per key and refuses to save over a newer
 * draft. While it is down, a write `arrives` or not, but is never answered. */
async function editor(t: TestContext, { absent = false, width = 1280, locale = 'en' } = {}) {
  const f = await fixture(t, { absent });
  await f.page.setViewportSize({ width, height: 844 });
  f.page.on('dialog', (dialog) => void dialog.accept());
  let stored = { version: 1, draft: structuredClone(draft) as MerchantDraft };
  let exists = !absent;
  let published = false;
  let down: { arrives: boolean; times: number; status?: number } | null = null;
  let refuse: string | null = null;
  const receipts = new Map<string, { status: number; json: object }>();
  const sent: string[] = [];
  const view = () =>
    selectedConfigView(
      structuredClone(stored.draft),
      String(stored.version),
      exists,
      published ? 'ACTIVE' : 'DRAFT',
      published ? (stored.draft.selectedSetup ?? null) : null,
    );
  const stale = { status: 409, json: { error: 'Draft changed', noEffect: true } };
  function answer(body: { action: string; draftVersion?: string; draft?: unknown }) {
    if (body.action === 'create') {
      if (exists) return stale;
      exists = true;
      stored = {
        version: 1,
        draft: MerchantDraftSchema.parse({
          ...draft,
          methods: [],
          placements: [],
          pricingRules: [],
          labels: undefined,
          selectedSetup: undefined,
          geometry: {
            version: 'm5-geometry-v1',
            views: [{ id: 'front', placements: [], variantImages: [] }],
            steps: [],
          },
        }),
      };
      return {
        status: 201,
        json: {
          kind: 'created',
          configId: 'cfg-selected-111',
          draftVersion: '1',
          installationGeneration: '1',
          draft: stored.draft,
        },
      };
    }
    if (body.action === 'save') {
      if (String(stored.version) !== body.draftVersion) return stale;
      const next = MerchantDraftSchema.parse(body.draft);
      if (refuse && placementName(next) === refuse)
        return { status: 422, json: { error: 'Too large', code: 'SETUP_SIZE_INVALID', noEffect: true } };
      stored = { version: stored.version + 1, draft: next };
      return { status: 200, json: { kind: 'saved', draftVersion: String(stored.version) } };
    }
    published = true;
    return { status: 202, json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-selected-111' } };
  }
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: view() });
    const body = request.postDataJSON();
    if (body.action === 'prepare') return route.fallback();
    const key = required(request.headers()['idempotency-key']);
    const outage = down && down.times > 0 ? down : null;
    if (outage) outage.times--;
    if (body.action === 'reconcile') {
      sent.push('reconcile');
      if (outage && !outage.arrives) return route.abort('failed');
      const operation = `${body.operationKey}:${body.stage}`;
      if (!receipts.has(operation)) receipts.set(operation, stale);
      if (outage) return route.abort('failed');
      return route.fulfill({ json: { kind: 'resolved' } });
    }
    sent.push(body.action);
    if (outage && !outage.arrives) return route.abort('failed');
    const receipt = receipts.get(key) ?? answer(body);
    receipts.set(key, receipt);
    if (outage?.status) return route.fulfill({ status: outage.status, json: { error: 'Unavailable' } });
    if (outage) return route.abort('failed');
    if (receipt.status !== 200) return route.fulfill(receipt);
    return route.fulfill({ json: { ...receipt.json, view: view() } });
  });
  const pass = await busyWaits(f.page);
  await f.open(locale);
  if (width < 800) await f.page.locator('[data-panel="settings"]').click();
  return {
    page: f.page,
    pass,
    sent,
    /** The next writes get no answer; without `times` that lasts until `up`. */
    lose: (arrives: boolean, times = Number.POSITIVE_INFINITY, status?: number) => {
      down = { arrives, times, status };
    },
    up: () => {
      down = null;
    },
    refuse: (value: string) => {
      refuse = value;
    },
    colleagueSaves: () => {
      stored = { version: stored.version + 1, draft: named('Colleague') };
    },
    name: () => placementName(stored.draft),
    version: () => stored.version,
    published: () => published,
  };
}
type Editor = Awaited<ReturnType<typeof editor>>;
const settled = (page: Page) =>
  page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ) && !document.querySelector('.placement-workflow-content[inert]'),
  );
/** Changes the name to A and saves it while the server doesn't answer. */
async function loseSaveA(e: Editor, arrives: boolean) {
  await editName(e.page, 'A');
  e.lose(arrives);
  await hostSave(e.page);
  await e.pass(unsettledSave(e.page));
  e.up();
}
async function discard(page: Page) {
  await page
    .locator('ui-save-bar button:not([variant="primary"])')
    .evaluate((element: HTMLButtonElement) => element.click());
  await page
    .locator('s-modal#discard-product-changes s-button[slot="primary-action"]')
    .evaluate((element: HTMLElementTagNameMap['s-button']) => element.click());
}

for (const [label, arrives, status] of [
  ['a lost answer', true, undefined],
  ['a request that never arrived', false, undefined],
  ['a 500', true, 500],
  ['a 503', true, 503],
] as const)
  test(`${label} on a save is repaired by itself: no message, stored once`, { timeout: 45_000 }, async (t) => {
    const e = await editor(t);
    await editName(e.page, 'A');
    e.lose(arrives, 1, status);
    await hostSave(e.page);
    await e.pass(e.page.getByText('Draft saved.', { exact: false }));
    await settled(e.page);
    assert.deepEqual(e.sent, ['save', 'save']);
    assert.equal(e.version(), 2, 'one draft version added');
    assert.equal(e.name(), 'A');
    assert.equal(await unsettledSave(e.page).count(), 0);
  });

for (const arrives of [true, false]) {
  const lost = arrives ? 'a lost save that arrived' : 'a lost save that never arrived';

  test(`${lost} leaves the editor open; the next save ends at the newer edits`, { timeout: 45_000 }, async (t) => {
    const e = await editor(t);
    await loseSaveA(e, arrives);
    assert.equal(await e.page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    assert.equal(await name(e.page).inputValue(), 'A', 'the edit is still there');
    assert.equal(await e.page.locator('.placement-workflow-content[inert]').count(), 0);
    // Undo, fields and the canvas tools work.
    await button(e.page, 'Undo').click();
    assert.equal(await name(e.page).inputValue(), original);
    await button(e.page, 'Redo').click();
    assert.equal(await name(e.page).inputValue(), 'A');
    await editName(e.page, 'B');
    e.sent.length = 0;
    await hostSave(e.page);
    await settled(e.page);
    await unsettledSave(e.page).waitFor({ state: 'detached' });
    assert.deepEqual(e.sent, ['save', 'save'], 'A is settled first, then B is saved');
    assert.equal(e.name(), 'B');
    assert.equal(await name(e.page).inputValue(), 'B');
  });

  test(`${lost}: undo to the original and save, by keyboard on a phone, ends at the original`, {
    timeout: 45_000,
  }, async (t) => {
    const e = await editor(t, { width: 390 });
    await loseSaveA(e, arrives);
    assert.ok(
      await e.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      'the page is no wider than the phone',
    );
    await e.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await e.page.keyboard.press('Control+z');
    assert.equal(await name(e.page).inputValue(), original);
    await e.page.keyboard.press('Control+s');
    await settled(e.page);
    await unsettledSave(e.page).waitFor({ state: 'detached' });
    assert.equal(e.name(), original);
    assert.equal(await name(e.page).inputValue(), original);
  });

  test(`${lost}: discarding shows the stored version, and nothing is saved later`, { timeout: 45_000 }, async (t) => {
    const e = await editor(t);
    await loseSaveA(e, arrives);
    await editName(e.page, 'B');
    // Without a connection nothing is thrown away.
    e.lose(false);
    e.sent.length = 0;
    await discard(e.page);
    await e.page.waitForFunction(() => !document.querySelector('.placement-workflow-content[inert]'));
    assert.deepEqual(e.sent, ['reconcile']);
    await unsettledSave(e.page).waitFor();
    assert.equal(await name(e.page).inputValue(), 'B');
    e.up();
    await discard(e.page);
    await settled(e.page);
    await unsettledSave(e.page).waitFor({ state: 'detached' });
    assert.equal(await name(e.page).inputValue(), arrives ? 'A' : original);
    assert.equal(e.name(), arrives ? 'A' : original);
    assert.deepEqual(e.sent, ['reconcile', 'reconcile'], 'no save was sent');
    assert.equal(await e.page.locator('ui-save-bar button[variant="primary"]').isDisabled(), true);
  });

  test(`${lost}: after a discard without an answer, saving stores the edits`, { timeout: 45_000 }, async (t) => {
    const e = await editor(t);
    await loseSaveA(e, arrives);
    await editName(e.page, 'B');
    e.lose(true, 1);
    e.sent.length = 0;
    await discard(e.page);
    await e.page.waitForFunction(() => !document.querySelector('.placement-workflow-content[inert]'));
    await unsettledSave(e.page).waitFor();
    assert.equal(await name(e.page).inputValue(), 'B');
    await hostSave(e.page);
    await settled(e.page);
    await unsettledSave(e.page).waitFor({ state: 'detached' });
    assert.equal(e.name(), 'B');
    assert.equal(await name(e.page).inputValue(), 'B');
    assert.equal(await e.page.getByText(savedElsewhere).count(), 0);
  });

  test(`${lost}: after a reload the page shows the stored version and no click saves another`, {
    timeout: 45_000,
  }, async (t) => {
    const e = await editor(t);
    await loseSaveA(e, arrives);
    await editName(e.page, 'B, never saved');
    await e.page.reload();
    await name(e.page).waitFor();
    assert.equal(e.name(), 'A', 'the save the merchant asked for');
    assert.equal(await name(e.page).inputValue(), 'A');
    assert.equal(await unsettledSave(e.page).count(), 0);
    assert.equal(await storedIntent(e.page), null);
    assert.equal(e.version(), 2);
    e.sent.length = 0;
    await hostSave(e.page);
    await e.page.clock.runFor(1000);
    assert.deepEqual(e.sent, []);
  });

  test(`${lost}: a colleague’s save meanwhile is not overwritten`, { timeout: 45_000 }, async (t) => {
    const e = await editor(t);
    await loseSaveA(e, arrives);
    e.colleagueSaves();
    await editName(e.page, 'B');
    await hostSave(e.page);
    await e.page.locator('s-banner').filter({ hasText: savedElsewhere }).waitFor();
    await e.page.waitForFunction(() => !document.querySelector('.placement-workflow-content[inert]'));
    await hostSave(e.page);
    await e.page.clock.runFor(1000);
    assert.equal(e.name(), 'Colleague');
    assert.equal(await name(e.page).inputValue(), 'B', 'the edits stay on the page');
  });

  test(`${lost}: publishing settles it first and publishes once`, { timeout: 45_000 }, async (t) => {
    const e = await editor(t);
    await loseSaveA(e, arrives);
    await editName(e.page, 'B');
    e.sent.length = 0;
    await e.page
      .locator('s-button[slot="primary-action"]')
      .filter({ hasText: /^Publish$/ })
      .evaluate((element: HTMLElementTagNameMap['s-button']) => element.click());
    const modal = e.page.locator('s-modal').filter({ hasText: 'Publish customization?' });
    await modal.getByRole('button', { name: 'Publish', exact: true }).click();
    await modal.waitFor({ state: 'hidden' });
    await settled(e.page);
    assert.deepEqual(e.sent, ['save', 'save', 'publish']);
    assert.equal(e.name(), 'B');
    assert.equal(e.published(), true);
    assert.equal(await unsettledSave(e.page).count(), 0);
  });

  test(`${lost}: newer edits the server refuses stay, and discarding them shows the save`, {
    timeout: 45_000,
  }, async (t) => {
    const e = await editor(t);
    await loseSaveA(e, arrives);
    e.refuse('B');
    await editName(e.page, 'B');
    await hostSave(e.page);
    await settled(e.page);
    await e.page.locator('[data-refusal-notice]').waitFor();
    assert.equal(e.name(), 'A');
    assert.equal(await name(e.page).inputValue(), 'B');
    await e.page
      .locator('#placement-page-actions s-button')
      .filter({ hasText: 'Discard changes' })
      .evaluate((element: HTMLElementTagNameMap['s-button']) => element.click());
    await e.page
      .locator('s-modal')
      .filter({ hasText: 'Discard changes?' })
      .locator('s-button[slot="primary-action"]')
      .last()
      .evaluate((element: HTMLElementTagNameMap['s-button']) => element.click());
    await e.page.waitForFunction(() => ![...document.querySelectorAll('input')].some((input) => input.value === 'B'));
    assert.equal(await name(e.page).inputValue(), 'A');
  });
}

test('a publish whose save gets no answer closes its dialog and keeps the edit; publishing again sends one publish', {
  timeout: 45_000,
}, async (t) => {
  const e = await editor(t);
  await editName(e.page, 'A');
  const publish = async () => {
    await e.page
      .locator('s-button[slot="primary-action"]')
      .filter({ hasText: /^Publish$/ })
      .evaluate((element: HTMLElementTagNameMap['s-button']) => element.click());
    const modal = e.page.locator('s-modal').filter({ hasText: 'Publish customization?' });
    await modal.getByRole('button', { name: 'Publish', exact: true }).click();
    return modal;
  };
  e.lose(true);
  const modal = await publish();
  await e.pass(unsettledSave(e.page));
  await modal.waitFor({ state: 'hidden' });
  assert.equal(e.published(), false);
  e.up();
  await publish();
  await modal.waitFor({ state: 'hidden' });
  await settled(e.page);
  assert.deepEqual(e.sent, ['save', 'save', 'save', 'publish']);
  assert.equal(e.version(), 2);
});

test('a reload while saving still fails keeps that save, with Retry, and Retry shows it', {
  timeout: 45_000,
}, async (t) => {
  const e = await editor(t);
  await loseSaveA(e, false);
  e.lose(false);
  await e.page.reload();
  await e.pass(button(e.page, 'Retry'));
  assert.notEqual(await storedIntent(e.page), null);
  assert.equal(await unsettledSave(e.page).count(), 0, 'the edit is not on this page, so nothing says so');
  assert.equal(await e.page.locator('.placement-workflow-content[inert]').count(), 1);
  e.up();
  await button(e.page, 'Retry').click();
  await settled(e.page);
  assert.equal(e.name(), 'A');
  assert.equal(await name(e.page).inputValue(), 'A');
});

test('the message fits a phone in every language', { timeout: 60_000 }, async (t) => {
  for (const [locale, text] of [
    ['nl', 'Ze staan nog op deze pagina.'],
    ['de', 'Sie sind noch auf dieser Seite.'],
    ['fr', 'Elles sont toujours sur cette page.'],
    ['es', 'Siguen en esta página.'],
    ['it', 'Sono ancora in questa pagina.'],
  ] as const) {
    const e = await editor(t, { locale, width: 390 });
    await e.page.locator('input').evaluateAll((inputs, value) => {
      const input = (inputs as HTMLInputElement[]).find((entry) => entry.value === value);
      input?.focus();
    }, original);
    await e.page.keyboard.type('A');
    e.lose(false);
    await hostSave(e.page);
    const shown = e.page.locator('s-banner').filter({ hasText: text });
    await e.pass(shown);
    assert.ok(
      await e.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      locale,
    );
  }
});
