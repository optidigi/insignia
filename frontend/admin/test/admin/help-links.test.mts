import assert from 'node:assert/strict';
import { test } from 'node:test';
import { helpLinks, SUPPORT_EMAIL } from '../../src/shared/help-links.ts';

test('T1-1: Help links go to support and to the site’s privacy policy and terms, in Dutch where the site has them', () => {
  assert.deepEqual(helpLinks('en'), {
    support: `mailto:${SUPPORT_EMAIL}`,
    privacy: 'https://insigniacustomizer.com/privacy',
    terms: 'https://insigniacustomizer.com/terms',
  });
  assert.equal(SUPPORT_EMAIL, 'insignia@optidigi.nl');
  assert.deepEqual(helpLinks('nl'), {
    support: 'mailto:insignia@optidigi.nl',
    privacy: 'https://insigniacustomizer.com/nl/privacy',
    terms: 'https://insigniacustomizer.com/nl/voorwaarden',
  });
  for (const language of ['de', 'fr', 'es', 'it', 'en-XA'])
    assert.deepEqual(helpLinks(language), helpLinks('en'), `${language} uses the English pages`);
});
