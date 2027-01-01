import { expect, it } from 'vitest';
import { siteSource } from './site-source.js';

it('tells the kind of website or campaign by a whole part of its name', () => {
  const kinds = {
    'www.google.nl': 'search',
    'ChatGPT.com': 'ai',
    'gemini.google.com': 'ai',
    't.co': 'social',
    'x.com': 'social',
    linkedin: 'social',
    'apps.shopify.com': 'shopify',
    'netflix.com': 'other',
    newsletter: 'other',
    constructor: 'other',
  };
  for (const [from, kind] of Object.entries(kinds)) expect(siteSource(from), from).toBe(kind);
});
