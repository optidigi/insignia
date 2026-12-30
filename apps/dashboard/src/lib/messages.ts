import type { AskedProblemKind, ReportedProblemKind } from '@insignia/database';
import type { ProblemKind } from '../data/types.ts';
import { count } from './format.ts';

type Subjects = readonly (string | null)[];
const list = new Intl.ListFormat('en-GB');
const known = (subjects: Subjects) => subjects.filter((subject) => subject !== null);

/** "Order #1001", or "3 of your orders (#1001, #1002 and 1 more)". */
function orders(subjects: Subjects) {
  const names = known(subjects);
  const more = subjects.length - names.length;
  if (subjects.length === 1) return names.length ? `Order ${names[0]}` : 'One of your orders';
  const all = names.length && more ? [...names, `${more} more`] : names;
  return `${subjects.length} of your orders${all.length ? ` (${list.format(all)})` : ''}`;
}
/** Where to find an order that we can't name. */
const marked = (subjects: Subjects) =>
  subjects.includes(null) ? ` Insignia marks ${subjects.length === 1 ? 'it' : 'them'} “Needs review”.` : '';
function products(subjects: Subjects) {
  const names = known(subjects).map((name) => `“${name}”`);
  if (subjects.length === 1) return names[0] ?? 'one of your products';
  return names.length === subjects.length ? list.format(names) : count(subjects.length, 'product');
}

/** Which kinds there are, here and in `reports`, is decided in the database package, which refuses every other one. */
const messages: Record<AskedProblemKind, (subjects: Subjects, one: boolean) => string> = {
  'connection-lost': () =>
    'Hi! Insignia lost its connection with your store. Could you open Insignia once in your Shopify admin? That repairs it.',
  'store-blocked': () =>
    'Hi! Shopify doesn’t let Insignia into your store at the moment, so Insignia can’t read your new orders. Could you open Insignia once in your Shopify admin, and tell us what you see there?',
  'order-unmatched': (subjects, one) =>
    `Hi! ${orders(subjects)} ${one ? 'has' : 'have'} no design in Insignia.${marked(subjects)} Could you look at ${one ? 'it' : 'them'} in Shopify before you make anything?`,
  'order-changed': (subjects, one) =>
    `Hi! ${orders(subjects)} ${one ? 'was changed in Shopify and no longer fits its design' : 'were changed in Shopify and no longer fit their designs'}.${marked(subjects)} Could you check what you should make?`,
  'email-uncertain': (subjects, one) =>
    `Hi! The artwork ${one ? 'email' : 'emails'} for ${orders(subjects).replace(/^O/, 'o')} may not have arrived. If the artwork is still missing, could you open ${one ? 'the order' : 'each order'} in Insignia, press “Copy customer upload link” and send the link to your customer?`,
  'publish-stopped': (subjects, one) =>
    `Hi! Publishing ${products(subjects)} didn’t finish, so customers may not be able to buy ${one ? 'it' : 'them'}. Could you open ${one ? 'the product' : 'each product'} in Insignia? The page there says how to finish it.`,
  'publish-conflict': (subjects, one) =>
    `Hi! Your change to ${products(subjects)} in Insignia didn’t go through, because something else changed ${one ? 'the product' : 'the products'}. Could you open ${one ? 'it' : 'each product'} in Insignia? The page there says what to do.`,
};

/** A ready message to the store about its problems of one kind. Null when none would be true or useful. */
export function storeMessage(kind: ProblemKind, subjects: readonly (string | null)[]): string | null {
  return Object.hasOwn(messages, kind) ? messages[kind as AskedProblemKind](subjects, subjects.length === 1) : null;
}

/** Work of ours that is stuck. No store can do something about it. */
const reports: Record<ReportedProblemKind, true> = { 'message-failed': true, 'erasure-held': true };
/** Whom we tell about it: the store, or whoever fixes Insignia. Null when that wouldn't help. */
export function toldTo(kind: ProblemKind): 'store' | 'report' | null {
  if (Object.hasOwn(messages, kind)) return 'store';
  return Object.hasOwn(reports, kind) ? 'report' : null;
}
