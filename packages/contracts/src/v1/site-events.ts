import { z } from 'zod';
import { event } from './event-schema.js';

/** Goes up when the cookie question changes its purposes or recipients. Everyone is then asked again. */
export const SITE_QUESTION_VERSION = 1 as const;

/** `missing`: an address that doesn't exist. With the source `own`, a link of ours is broken. */
export const SITE_PAGES = ['home', 'support', 'privacy', 'terms', 'missing'] as const;
/** The parts of Home, from top to bottom. */
export const SITE_SECTIONS = ['top', 'features', 'editor', 'pricing', 'questions', 'end'] as const;
/** `own`: another page of ours, a reload or Back, so the same visit goes on. `unknown`: typed, or the browser doesn't say. */
export const SITE_SOURCES = ['own', 'search', 'ai', 'social', 'shopify', 'other', 'unknown'] as const;
export const SITE_QUESTIONS = [
  'access',
  'own_products',
  'setup',
  'theme',
  'speed',
  'files',
  'production',
  'prices',
  'artwork_later',
  'billing',
] as const;

/** All that a page of insigniacustomizer.com may report. Each page reports the same event once until it is reloaded. */
export const SiteEventSchema = z.discriminatedUnion('name', [
  /** Does anyone come? A visit is one whose `source` isn't `own`. */
  event('site_page_opened', {}),
  /** How far down Home do people get? The section reached the middle of the screen. */
  event('site_section_seen', { section: z.enum(SITE_SECTIONS) }),
  /** Do people try the example at the top? `placed`: moved or resized. */
  event('site_example_used', { action: z.enum(['design', 'own_logo', 'own_logo_refused', 'placed', 'color']) }),
  /** Do people try the product? */
  event('site_demo_opened', { demo: z.enum(['designer', 'order_files', 'editor']) }),
  /** Which demo doesn't open? */
  event('site_demo_failed', { demo: z.enum(['designer', 'editor']) }),
  /** Where do they stop in the Designer? */
  event('site_designer_reached', { step: z.enum(['quantities', 'review', 'cart']) }),
  /** Where do they stop in the editor? */
  event('site_editor_reached', { step: z.enum(['changed', 'saved', 'previewed', 'published']) }),
  /** What do they want to know before they decide? */
  event('site_plans_compared', {}),
  event('site_question_opened', { question: z.enum(SITE_QUESTIONS) }),
  /** Does the page lead to a request? Pressing it doesn't prove that an email was sent. `email_copied`: our address. */
  event('site_button_pressed', {
    button: z.enum(['request_access', 'ask_free', 'ask_standard', 'ask_pro', 'email', 'email_copied']),
  }),
  /** What stays in the menu and on the help page? `menu_opened`: on a phone. */
  event('site_link_pressed', {
    link: z.enum([
      'menu_opened',
      'menu_demo_shopper',
      'menu_demo_store',
      'menu_features',
      'menu_pricing',
      'menu_faq',
      'language',
      'theme',
      'help_start',
      'help_artwork',
      'help_orders',
    ]),
  }),
  /** How many say yes to statistics? `withdrawn`: no, after a yes. */
  event('site_consent_chosen', {
    choice: z.enum(['statistics', 'none', 'withdrawn']),
    place: z.enum(['banner', 'panel']),
    version: z.number().int().min(1).max(SITE_QUESTION_VERSION),
  }),
]);
export type SiteEvent = z.infer<typeof SiteEventSchema>;
export type SiteEventName = SiteEvent['name'];
export type SiteProperties<Name extends SiteEventName> = Extract<SiteEvent, { name: Name }>['properties'];

/** What comes with each event. `consent`: whether this visitor said yes to statistics; `open` is no answer yet. */
const context = {
  page: z.enum(SITE_PAGES),
  language: z.enum(['en', 'nl']),
  source: z.enum(SITE_SOURCES),
  consent: z.enum(['yes', 'no', 'open']),
};
export const SiteReportSchema = z.strictObject({ event: SiteEventSchema, ...context });
export type SiteReport = z.infer<typeof SiteReportSchema>;
/** In the browser's name for itself. Anything else is a computer. */
export const SITE_PHONE = /Mobi|Android/;
/** Our server adds these. `country`: two letters, null when it isn't known. */
export type SiteEventContext = Omit<SiteReport, 'event'> & { device: 'phone' | 'computer'; country: string | null };

/**
 * The answer to the cookie question (`POST /api/site/choice`). `marketing`: keep which campaign or website brought them,
 * only together with `statistics`. `counting`: no objection to the events above.
 */
export const SiteChoiceSchema = z
  .strictObject({
    version: z.literal(SITE_QUESTION_VERSION),
    language: z.enum(['en', 'nl']),
    statistics: z.boolean(),
    marketing: z.boolean(),
    counting: z.boolean(),
  })
  .refine(({ statistics, marketing }) => statistics || !marketing);
export type SiteChoice = z.infer<typeof SiteChoiceSchema>;
