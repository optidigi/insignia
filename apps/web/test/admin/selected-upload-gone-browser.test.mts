import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { draft, fixture, imageUrl } from './support/selected-browser.mts';

// Scope: a setup whose uploaded photos are no longer stored (such as after a reinstall), in the real built editor with
// synthetic provider HTTP. This is not a native Shopify observation.
const uploaded = (digit: string) => {
  const id = `upload_${digit.repeat(8)}-1111-4111-8111-111111111111`;
  return {
    id,
    url: `https://app.example/api/admin/products/111/media/${id}`,
    width: 1000,
    height: 1000,
    alt: '',
  };
};
const redKey = JSON.stringify([['colour', 'Red']]);

test('a setup whose uploaded photos are gone opens, says which are missing and takes other photos', {
  timeout: 60000,
}, async (t) => {
  const value = structuredClone(draft);
  const { product } = required(value.selectedSetup);
  const [front, red] = [uploaded('1'), uploaded('2')];
  product.images.push(front, red);
  const view = required(product.views[0]);
  view.imageUrl = front.url;
  required(view.calibration).imageUrl = front.url;
  const colours = ['Navy', 'Red'];
  product.variantPhotos = {
    options: [{ id: 'colour', name: 'Colour', values: colours.map((label) => ({ id: label, label })) }],
    variants: colours.map((colour, index) => ({
      id: `gid://shopify/ProductVariant/${index + 1}`,
      label: colour,
      optionValues: { colour },
    })),
    groupingOptionIds: ['colour'],
    assignments: [
      { groupKey: JSON.stringify([['colour', 'Navy']]), viewId: 'front', useShared: true },
      { groupKey: redKey, viewId: 'front', imageId: red.id },
    ],
  };
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
  await f.page.route('**/api/admin/products/111/media?ids=*', (route) => route.fulfill({ json: { media: [] } }));
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const read = f.view();
    return route.fulfill({
      json: {
        ...read,
        product: {
          ...read.product,
          options: [{ id: 'colour', name: 'Colour', values: colours }],
          variants: colours.map((colour, index) => ({
            id: `gid://shopify/ProductVariant/${index + 1}`,
            title: colour,
            imageUrl: null,
            selectedOptions: [{ name: 'Colour', value: colour }],
          })),
        },
      },
    });
  });
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en&view=front&placement=chest`);
  const notice = f.page.locator('s-banner[tone="warning"][data-uploaded-photo-gone]');
  const said = async (text: string) => {
    await notice.filter({ hasText: text }).waitFor();
    assert.equal(await notice.count(), 1);
  };
  const choose = async (heading: string) => {
    await notice.getByRole('button', { name: 'Choose image', exact: true }).click();
    const dialog = f.page.locator(`s-modal[heading="${heading}"]`);
    await dialog.getByRole('radio').first().click();
    assert.equal(await dialog.getByRole('radio').count(), 1, 'a gone photo cannot be chosen again');
    // Disabled until the chosen photo has loaded; a scripted click on it does nothing then.
    await dialog
      .locator('s-button[slot="primary-action"]')
      .evaluate(async (button: HTMLElementTagNameMap['s-button']) => {
        while (button.disabled) await new Promise(requestAnimationFrame);
        button.click();
      });
    await dialog.waitFor({ state: 'hidden' });
  };
  await said('The photo you uploaded for Front is no longer available. Choose another photo.');

  // The outline marks the view as broken, not as a step still to do.
  const outlined = f.page.locator('.placement-outline-mark[data-broken="true"]').getByRole('button');
  assert.equal(await outlined.count(), 1);
  // Navy uses the view's own photo, so it needs one as well.
  assert.equal(await outlined.getAttribute('aria-label'), 'Image missing, 1 photo missing, Add 1 photo');

  // Publishing says the same, once for each photo, and sends nothing.
  await f.page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElement) => button.click());
  const checklist = f.page.locator('s-modal').filter({ hasText: 'Finish setup' });
  await checklist.getByRole('button', { name: 'Choose image', exact: true }).first().waitFor();
  for (const text of ['Choose a working product image.', 'Choose a working image for Red · Front.'])
    assert.equal(await checklist.getByText(text).count(), 1, text);
  assert.equal(await checklist.getByText('Choose an image for this view.').count(), 0);
  assert.equal(await checklist.getByText('Add an image for Red · Front.').count(), 0);
  await checklist.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(f.mutations.length, 0);

  await choose('Change view image');
  // The measurement went with the photo it was made on; the new one can be measured again.
  await f.page.locator('[data-measurement-offer]').first().waitFor();
  await said('The photo you uploaded for Red · Front is no longer available. Choose another photo.');
  await choose('Choose Front image for Red');
  await notice.waitFor({ state: 'detached' });

  await f.page.keyboard.press('Control+s');
  const deadline = Date.now() + 8000;
  while (!f.mutations.length && Date.now() < deadline) await f.page.waitForTimeout(50);
  const saved = required(f.read().selectedSetup).product;
  assert.equal(saved.views[0]?.imageUrl, imageUrl);
  assert.deepEqual(
    saved.images.map((image) => image.id),
    ['product_111'],
  );
  assert.equal(saved.variantPhotos?.assignments.find((item) => item.groupKey === redKey)?.imageId, 'product_111');
});
