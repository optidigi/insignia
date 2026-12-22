import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdminPublishEligibilityCodeSchema } from '@insignia/contracts';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import type { PublicationState } from '../../../../apps/web/src/shared/admin-view.ts';
import {
  CONFIG_REJECTION_CODES,
  PUBLICATION_PROBLEM_CODES,
  PUBLISH_ELIGIBILITY_CODES,
} from '../../../../apps/web/src/shared/config-rejection.ts';
import {
  blockedPublicationRejection,
  configRejectionFrom,
  configRejectionNeedsReload,
  configRejectionText,
  configRejectionTone,
  freeProductTakenText,
  publicationDetailText,
  publishBlockedText,
} from '../../src/shared/config-rejection.ts';

const languages = ['en', 'nl', 'de', 'fr', 'es', 'it'] as const;
const rejected = (extra: object) =>
  Object.assign(new Error('Review the configuration validation errors.'), { status: 422, ...extra });

test('only a 422 is a rejection; lost, throttled, unavailable and conflicting writes are not', () => {
  for (const status of [400, 401, 403, 409, 429, 500, 503])
    assert.equal(configRejectionFrom(Object.assign(new Error('x'), { status, code: 'SETUP_SIZE_INVALID' })), null);
  for (const lost of [new Error('Admin request timed out'), new TypeError('Failed to fetch'), null, undefined, 'x'])
    assert.equal(configRejectionFrom(lost), null);
});

test('a rejection carries the server code, the first field issue and its path', () => {
  assert.deepEqual(
    configRejectionFrom(
      rejected({
        code: 'DRAFT_SCHEMA_INVALID',
        validationIssues: [
          { path: 'selectedSetup.product.views.0.name', message: 'Too short' },
          { path: 'other', message: 'Ignored' },
        ],
      }),
    ),
    { code: 'DRAFT_SCHEMA_INVALID', reason: 'Too short', path: 'selectedSetup.product.views.0.name' },
  );
  assert.deepEqual(configRejectionFrom(rejected({ code: 'SETUP_SIZE_INVALID' })), {
    code: 'SETUP_SIZE_INVALID',
    reason: 'Review the configuration validation errors.',
    path: null,
  });
});

test('a code this page does not know is still a rejection, without a code', () => {
  assert.deepEqual(configRejectionFrom(rejected({ code: 'FROM_A_NEWER_SERVER' })), {
    code: null,
    reason: 'Review the configuration validation errors.',
    path: null,
  });
  assert.equal(configRejectionFrom(rejected({ code: 42, validationIssues: 'x' }))?.code, null);
});

test('only rejections caused by state that moved after the draft was made ask for a reload', () => {
  const reloading = CONFIG_REJECTION_CODES.filter((code) =>
    configRejectionNeedsReload({ code, reason: '', path: null }),
  );
  assert.deepEqual([...reloading].sort(), [
    'INSTALLATION_CHANGED',
    'MEDIA_URL_NOT_CANONICAL',
    'METHOD_LINKS_CHANGED',
    'PRODUCT_IDENTITY_CHANGED',
    'SHOP_CURRENCY_CHANGED',
  ]);
  assert.equal(configRejectionNeedsReload({ code: null, reason: '', path: null }), false);
});

for (const language of languages)
  test(`${language}: every code the server can send reads as a rejection, never as a lost request`, () => {
    const { t } = createAdminTranslator(language);
    const lost = t('editor:placementWorkflowPreview.realSaveFailed');
    for (const code of [...CONFIG_REJECTION_CODES, null]) {
      const text = configRejectionText({ code, reason: 'Server reason', path: 'selectedSetup.field' }, t);
      assert.ok(text.length > 20, `${code}: ${text}`);
      assert.notEqual(text, lost, `${code} must not claim the write is unconfirmed`);
      assert.doesNotMatch(text, /\{\{|\}\}/, `${code} leaves a placeholder unfilled`);
      assert.ok(!text.includes('selectedSetup.field'), `${code} must not show the internal field path`);
    }
  });

test('en: merchant-actionable codes name what to fix and the generic fallback points to support', () => {
  const { t } = createAdminTranslator('en');
  const say = (code: (typeof CONFIG_REJECTION_CODES)[number] | null, path: string | null = null) =>
    configRejectionText({ code, reason: 'The server reason', path }, t);
  const schema = (path: string | null) => say('DRAFT_SCHEMA_INVALID', path);
  for (const [path, item] of [
    ['selectedSetup.product.views.0.name', 'view'],
    ['selectedSetup.product.views.0.placements.1.name', 'placement'],
    ['selectedSetup.product.views.0.placements.1.sizes.0.widthPercent', 'decoration size'],
    ['selectedSetup.product.views.0.placements.1.sizes.0.prices', 'price'],
    ['selectedSetup.product.methods.0.name', 'method'],
    ['selectedSetup.methodBindings', 'method'],
    ['pricingRules.2.rate', 'price'],
    ['selectedSetup.product.title', 'value'],
    ['configuration', 'value'],
    [null, 'value'],
  ] as const) {
    const text = schema(path);
    assert.match(text, new RegExp(`^An? ${item} in this setup isn’t valid\\. Correct it, then save again\\.$`));
    assert.ok(!path || !text.includes(path), 'The raw path is never shown');
  }
  for (const code of ['PUBLICATION_INCOMPLETE', 'CONFIG_POLICY_INVALID', null] as const) {
    assert.ok(!say(code).includes('The server reason'), `${code}: the English server reason is never shown`);
    assert.match(say(code), /contact support at insignia@optidigi\.nl\.$/, `${code} points to support`);
  }
  for (const code of [
    'SHOP_CURRENCY_CHANGED',
    'METHOD_LINKS_CHANGED',
    'PRODUCT_IDENTITY_CHANGED',
    'MEDIA_URL_NOT_CANONICAL',
  ] as const)
    assert.match(say(code), /Reloading discards the changes you have not saved\.$/);
  const specific = new Set(
    (
      [
        'DRAFT_SCHEMA_INVALID',
        'SETUP_CAPACITY_EXCEEDED',
        'SETUP_MEDIA_NOT_OWNED',
        'SETUP_SIZE_INVALID',
        'PRICE_AMOUNT_INVALID',
        'LEAN_PRICING_INVALID',
        'GEOMETRY_INVALID',
        'SHOP_CURRENCY_CHANGED',
        'METHOD_LINKS_CHANGED',
        'PRODUCT_IDENTITY_CHANGED',
        'MEDIA_URL_NOT_CANONICAL',
        'PUBLICATION_INCOMPLETE',
      ] as const
    ).map((code) => say(code, 'selectedSetup.field')),
  );
  assert.equal(specific.size, 12, 'Each actionable code has its own wording');
});

test('a plan refusal for orders without artwork says how to publish; other plan refusals stay generic', () => {
  const { t } = createAdminTranslator('en');
  const say = (code: 'LOGO_LATER_PLAN_REQUIRED' | 'PLAN_FEATURE_REQUIRED') =>
    configRejectionText({ code, reason: 'The server reason', path: null }, t);
  assert.equal(
    say('LOGO_LATER_PLAN_REQUIRED'),
    'Orders without artwork need Insignia Pro. Turn off ‘Allow orders without artwork’ for this product, or upgrade in Billing, then publish again.',
  );
  assert.equal(
    say('PLAN_FEATURE_REQUIRED'),
    'Your Insignia plan doesn’t include everything this setup uses. Review your plan in Billing, then publish again.',
  );
  for (const language of languages) {
    const translated = createAdminTranslator(language).t;
    const text = configRejectionText({ code: 'LOGO_LATER_PLAN_REQUIRED', reason: '', path: null }, translated);
    assert.match(text, /Insignia Pro/, language);
    // The error appears away from the switch, so it names the setting by its exact label.
    assert.ok(text.includes(translated('editor:placementWorkflowPreview.allowOrdersWithoutArtwork')), language);
  }
});

test('a new store getting ready reads as an expected wait with a time and next step, not as an error', () => {
  const preparing = { code: 'STORE_PREPARING', reason: 'The server reason', path: null } as const;
  assert.equal(
    configRejectionText(preparing, createAdminTranslator('en').t),
    'Your store is still being set up for product customization, so nothing was published. This takes up to 30 minutes. Then publish again.',
  );
  for (const language of languages) {
    const { t } = createAdminTranslator(language);
    const text = configRejectionText(preparing, t);
    assert.match(text, /30/, language);
    assert.notEqual(text, configRejectionText({ ...preparing, code: 'PUBLICATION_UNAVAILABLE' }, t), language);
  }
  assert.equal(configRejectionTone(preparing), 'info');
  // With the server's ready time the merchant sees when they can publish, in their own locale and time zone.
  const at = { ...preparing, readyAt: '2026-12-13T17:14:27.000Z' };
  const time = (locale: string) =>
    new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(
      new Date('2026-12-13T17:15:00.000Z'),
    );
  const zone = (locale: string) =>
    new Intl.DateTimeFormat(locale, { timeZoneName: 'short' })
      .formatToParts(new Date('2026-12-13T17:15:00.000Z'))
      .find((part) => part.type === 'timeZoneName')?.value;
  assert.equal(
    configRejectionText(at, createAdminTranslator('en').t, 'en-US'),
    `Your store is still being set up for product customization, so nothing was published. You can publish again from ${time('en-US')} ${zone('en-US')}.`,
  );
  for (const language of languages) {
    const text = configRejectionText(at, createAdminTranslator(language).t, language);
    assert.ok(text.includes(time(language)), `${language}: ${text}`);
    assert.doesNotMatch(text, /\{\{|\}\}/, language);
  }
  // A ready time that is not a time falls back to the general wording.
  assert.equal(
    configRejectionText({ ...preparing, readyAt: 'soon' }, createAdminTranslator('en').t, 'en'),
    configRejectionText(preparing, createAdminTranslator('en').t),
  );
  assert.equal(
    configRejectionFrom(rejected({ code: 'STORE_PREPARING', readyAt: '2026-12-13T17:14:27.000Z' }))?.readyAt,
    '2026-12-13T17:14:27.000Z',
  );
  assert.equal(configRejectionNeedsReload(preparing), false, 'Publishing again later needs no reload');
  for (const code of CONFIG_REJECTION_CODES.filter((code) => code !== 'STORE_PREPARING'))
    assert.equal(configRejectionTone({ code, reason: '', path: null }), 'critical', code);
});

test('the ready time reads naturally at one o’clock, where Spanish and Italian change the word before it', () => {
  const at = (hour: number) => ({
    code: 'STORE_PREPARING' as const,
    reason: '',
    path: null,
    readyAt: new Date(2026, 11, 13, hour, 5).toISOString(),
  });
  const text = (language: string, hour: number) =>
    configRejectionText(at(hour), createAdminTranslator(language).t, language);
  assert.match(text('es', 1), /a partir de la 1:05 \S+\.$/);
  assert.match(text('es', 13), /a partir de las 13:05 \S+\.$/);
  assert.match(text('it', 1), /dall'1:05 \S+\.$/);
  assert.match(text('it', 13), /dalle 13:05 \S+\.$/);
  for (const language of languages)
    for (const hour of [0, 1, 13]) assert.doesNotMatch(text(language, hour), /\{\{|\}\}|_one|_other/, language);
});

test('an interrupted store setup asks the merchant to publish again, not to contact support', () => {
  const interrupted = { code: 'STORE_SETUP_INTERRUPTED', reason: 'The server reason', path: null } as const;
  assert.equal(
    configRejectionText(interrupted, createAdminTranslator('en').t),
    'Setting up your store for product customization was interrupted, so nothing was published. Publish again to continue.',
  );
  for (const language of languages) {
    const { t } = createAdminTranslator(language);
    const text = configRejectionText(interrupted, t);
    assert.notEqual(text, configRejectionText({ ...interrupted, code: 'PUBLICATION_UNAVAILABLE' }, t), language);
    assert.doesNotMatch(text, /support|Support|assistenza|soporte|ondersteuning/, language);
  }
  assert.equal(configRejectionNeedsReload(interrupted), false);
});

test("Free's one-product refusal says another product holds Free, names it when known, and is not the plan refusal", () => {
  const { t } = createAdminTranslator('en');
  assert.equal(
    configRejectionText({ code: 'FREE_PRODUCT_TAKEN', reason: 'The server reason', path: null }, t),
    'Free covers customization for one product, and that is now another product. To publish this product, choose it for Free or upgrade in Billing.',
  );
  assert.equal(
    freeProductTakenText(t, 'Team hoodie'),
    'Free covers customization for one product, and that is now “Team hoodie”. To publish this product, choose it for Free or upgrade in Billing.',
  );
  // Each language quotes the product name its own way.
  const quoted = { en: '“X”', nl: '“X”', de: '„X“', fr: '«\u00a0X\u00a0»', es: '«X»', it: '«X»' } as const;
  for (const language of languages) {
    const translated = createAdminTranslator(language).t;
    assert.ok(freeProductTakenText(translated, 'X').includes(quoted[language]), language);
    assert.ok(
      translated('editor:placementWorkflowPreview.configRejection.chooseFreeProductConsequence', {
        productName: 'X',
      }).includes(quoted[language]),
      language,
    );
  }
  for (const language of languages) {
    const translated = createAdminTranslator(language).t;
    const plan = configRejectionText({ code: 'PLAN_FEATURE_REQUIRED', reason: '', path: null }, translated);
    const unnamed = configRejectionText({ code: 'FREE_PRODUCT_TAKEN', reason: '', path: null }, translated);
    const named = freeProductTakenText(translated, 'Team <hoodie> & cap');
    assert.notEqual(unnamed, plan, language);
    assert.match(unnamed, /Free/, language);
    assert.ok(named.includes('Team <hoodie> & cap'), `${language}: the title is shown as written: ${named}`);
    assert.doesNotMatch(named + unnamed, /\{\{|\}\}/, language);
    assert.equal(freeProductTakenText(translated), unnamed, language);
  }
});

test('a published product that is not the Free product is told why and what choosing it does, in every language', () => {
  const key = 'editor:placementWorkflowPreview.configRejection';
  const { t } = createAdminTranslator('en');
  assert.equal(
    t(`${key}.freeProductNotChosen`),
    'This product isn’t your Free product, so customers can’t buy it. To sell it, choose it for Free or upgrade your plan.',
  );
  assert.equal(t(`${key}.freeProductChosenLive`), 'This product is now your Free product. Customers can customize it.');
  for (const language of languages) {
    const translated = createAdminTranslator(language).t;
    for (const message of ['freeProductNotChosen', 'freeProductChosenLive'] as const) {
      const text = translated(`${key}.${message}`);
      assert.match(text, /Free/, `${language} ${message}`);
      if (language !== 'en') assert.notEqual(text, t(`${key}.${message}`), `${language} ${message} is translated`);
    }
  }
});

test('a publish refused as incomplete says the coded problem in the merchant language, never the English reason', () => {
  const issue = (code: string, extra: object = {}) =>
    rejected({
      code: 'PUBLICATION_INCOMPLETE',
      validationIssues: [{ path: 'selectedSetup', message: 'English server reason', code, ...extra }],
    });
  const parsed = configRejectionFrom(issue('variant-image-required', { groupName: 'Blauw', viewName: 'Voorkant' }));
  assert.deepEqual(parsed?.problem, { code: 'variant-image-required', groupName: 'Blauw', viewName: 'Voorkant' });
  assert.equal(configRejectionFrom(issue('from-a-newer-server'))?.problem, undefined);
  const en = createAdminTranslator('en').t;
  assert.equal(
    configRejectionText(required(parsed), en),
    'This setup isn’t ready to publish: Add an image for Blauw · Voorkant.',
  );
  assert.equal(
    configRejectionText(required(configRejectionFrom(issue('media-changed'))), en),
    'This setup isn’t ready to publish: A product photo this setup uses was changed or removed in Shopify. Choose a photo again, then publish.',
  );
  for (const language of languages) {
    const { t } = createAdminTranslator(language);
    const texts = new Set<string>();
    for (const code of PUBLICATION_PROBLEM_CODES) {
      const text = configRejectionText(
        required(configRejectionFrom(issue(code, { groupName: 'Blauw', viewName: 'Voorkant' }))),
        t,
      );
      assert.ok(!text.includes('English server reason'), `${language} ${code}: ${text}`);
      assert.doesNotMatch(text, /\{\{|\}\}|publicationProblems|placementValidation/, `${language} ${code}`);
      texts.add(text);
    }
    assert.equal(texts.size, PUBLICATION_PROBLEM_CODES.length, `${language}: each problem has its own wording`);
    const unknown = configRejectionText(required(configRejectionFrom(issue('from-a-newer-server'))), t);
    assert.ok(!unknown.includes('English server reason'), `${language}: ${unknown}`);
    assert.ok(unknown.includes('insignia@optidigi.nl'), `${language}: the fallback points to support`);
  }
});

function required<T>(value: T | null | undefined): T {
  assert.ok(value);
  return value;
}

const PUBLICATION_STATES: readonly PublicationState[] = [
  'DRAFT',
  'PUBLISH_REQUESTED',
  'REMOTE_PENDING',
  'REMOTE_READY_ACTIVATION_PENDING',
  'ACTIVATION_WAITING_RELEASE',
  'ACTIVATION_WAITING_HOLD',
  'HELD_ACTIVATION_PENDING',
  'ACTIVATED_RESTORATION_PENDING',
  'RESTORATION_CONFLICT',
  'ACTIVE',
  'CONFLICT',
  'OPERATOR_HOLD',
  'FAILED',
  'ABANDONMENT_RESTORING',
  'ABANDONED_RESTORED',
  'HOLD_NEEDS_SUPPORT',
];
// The English the server still sends in `reason` for logs and API clients; the admin must never show any of it.
const SERVER_REASONS = [
  'Current subscription does not grant every configured feature',
  'Entitlement unavailable',
  'Draft or entitlement unavailable',
  'Publication policy is not configured',
  'Configured products require customization. Review and save the required policy.',
  'Shop currency changed. Review amounts and adopt the current shop currency.',
  'This historical configuration needs a new Lean price proposal before publication.',
  'Availability recovery is required before another publication.',
  'This request is terminal. The prior effective revision remains unchanged.',
  'Remote fields read back. Function identity and activation admission remain pending.',
  'Publication requires operator review.',
];
const config = (
  state: PublicationState,
  eligibility: { allowed: boolean; refusalCode?: string; reason: string | null },
) =>
  ({
    publication: { state, reason: 'Server reason' },
    publishEligibility: eligibility,
  }) as unknown as Parameters<typeof publicationDetailText>[0];

for (const language of languages)
  test(`${language}: a product that cannot be published says why in the merchant's language, never in the server's English`, () => {
    const { t } = createAdminTranslator(language);
    const seen = new Set<string>();
    for (const code of [...PUBLISH_ELIGIBILITY_CODES, 'FROM_A_NEWER_SERVER', undefined]) {
      const text = publishBlockedText(code, t);
      assert.ok(text.length > 20, `${code}: ${text}`);
      assert.doesNotMatch(text, /\{\{|\}\}/, `${code} leaves a placeholder unfilled`);
      for (const reason of SERVER_REASONS) assert.ok(!text.includes(reason), `${code} shows the server reason`);
      seen.add(text);
      const shown = publicationDetailText(
        config('DRAFT', { allowed: false, refusalCode: code, reason: SERVER_REASONS[0] ?? null }),
        t,
      );
      assert.equal(shown, text, `${code}: the editor shows the same text`);
    }
    // Each known code has its own wording, and an unknown or missing code its own general one.
    assert.equal(seen.size, PUBLISH_ELIGIBILITY_CODES.length + 1, language);
    for (const state of PUBLICATION_STATES) {
      const shown = publicationDetailText(config(state, { allowed: true, reason: null }), t);
      for (const reason of SERVER_REASONS) assert.ok(!shown?.includes(reason), `${state} shows the server reason`);
      assert.doesNotMatch(shown ?? '', /\{\{|\}\}/, state);
    }
  });

test('en: each refusal and publication state has its own merchant wording, and the fallback points to support', () => {
  const { t } = createAdminTranslator('en');
  const blocked = (code: string | undefined) => publishBlockedText(code, t);
  assert.equal(
    blocked('PLAN_FEATURE_REQUIRED'),
    'Your Insignia plan doesn’t include everything this setup uses. Review your plan in Billing, then publish again.',
  );
  assert.equal(blocked('REQUIRED_MODE_REQUIRED'), 'Customization must be required for this product.');
  assert.match(blocked('SHOP_CURRENCY_CHANGED'), /^The shop currency changed after this draft was made\./);
  assert.match(blocked('PUBLICATION_UNAVAILABLE'), /^Publishing isn’t available for this store right now/);
  assert.equal(
    blocked('FROM_A_NEWER_SERVER'),
    'Publishing isn’t possible for this product right now. If it keeps happening, contact support at insignia@optidigi.nl.',
  );
  assert.equal(blocked(undefined), blocked('FROM_A_NEWER_SERVER'));
  assert.match(
    publishBlockedText('FREE_PRODUCT_TAKEN', t, 'Team hoodie'),
    /^Free covers customization for one product, and that is now “Team hoodie”\./,
  );
  const detail = (state: PublicationState) => publicationDetailText(config(state, { allowed: true, reason: null }), t);
  assert.match(detail('FAILED') ?? '', /^This publish didn’t go through/);
  assert.match(detail('REMOTE_READY_ACTIVATION_PENDING') ?? '', /^This publish has reached Shopify/);
  for (const state of ['CONFLICT', 'OPERATOR_HOLD', 'RESTORATION_CONFLICT'] as const)
    assert.match(detail(state) ?? '', /^Insignia support needs to check this publish.*insignia@optidigi\.nl\.$/, state);
  // A state about the publication wins over the refusal, as the server's reason did; no wording means no line.
  assert.match(
    publicationDetailText(config('FAILED', { allowed: false, refusalCode: 'PLAN_FEATURE_REQUIRED', reason: 'x' }), t) ??
      '',
    /^This publish didn’t go through/,
  );
  assert.equal(detail('ACTIVE'), null);
  assert.equal(detail('DRAFT'), null);
  // A product waiting for support has its own notice; no second, conflicting line is added to it.
  assert.equal(
    publicationDetailText(
      config('HOLD_NEEDS_SUPPORT', { allowed: false, refusalCode: 'PUBLICATION_UNAVAILABLE', reason: 'x' }),
      t,
    ),
    null,
  );
});

test('the contract accepts exactly the refusal codes this page words', () => {
  assert.deepEqual([...AdminPublishEligibilityCodeSchema.options].sort(), [...PUBLISH_ELIGIBILITY_CODES].sort());
});

test('a publish stopped by the server’s own check says the reason it knows, never an unconfirmed change (#1222)', () => {
  const now = Date.parse('2026-12-21T03:00:00Z');
  const later = '2026-12-21T03:30:00.000Z';
  const stopped = (
    refusalCode: 'PUBLICATION_UNAVAILABLE' | 'FREE_PRODUCT_TAKEN' | 'PLAN_FEATURE_REQUIRED',
    at?: string,
  ) =>
    blockedPublicationRejection(
      {
        config: config('DRAFT', { allowed: false, reason: 'Server reason', refusalCode }),
        ...(at ? { storePreparingUntil: at } : {}),
      },
      now,
    );
  assert.deepEqual(stopped('PUBLICATION_UNAVAILABLE', later), {
    code: 'STORE_PREPARING',
    reason: 'Server reason',
    path: null,
    readyAt: later,
  });
  assert.equal(stopped('PUBLICATION_UNAVAILABLE', '2026-12-21T02:59:00.000Z')?.code, 'PUBLICATION_UNAVAILABLE');
  assert.equal(stopped('PUBLICATION_UNAVAILABLE')?.code, 'PUBLICATION_UNAVAILABLE');
  assert.equal(stopped('FREE_PRODUCT_TAKEN', later)?.code, 'FREE_PRODUCT_TAKEN', 'waiting does not free the choice');
  assert.equal(stopped('PLAN_FEATURE_REQUIRED', later), null);
});
