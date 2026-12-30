import {
  ORDERS_PERMISSION_REQUIRED,
  READ_PERMISSION_REQUIRED,
} from '../../../../apps/web/src/shared/config-rejection.ts';
import { tokenPerson } from './bridge-token.ts';
import { sessionStore } from './browser-storage.ts';

const rights = [
  { links: ['products', 'methods'], code: READ_PERMISSION_REQUIRED, reads: /^\/api\/admin\/(?!billing)/ },
  { links: ['orders'], code: ORDERS_PERMISSION_REQUIRED, reads: /^\/api\/purchases\// },
];
const shop = () => (window as { shopify?: { config?: { shop?: string } } }).shopify?.config?.shop;
const noteKey = (code: string) => `insignia:refused:v1:${shop()}:${code}`;
let links: Element[] = [];

/** App Bridge copies these links to Shopify's menu, so one that is of no use is left out, not hidden. */
export function syncAdminMenu(root: ParentNode): void {
  const menu = root.querySelector('s-app-nav');
  if (!menu || !shop()) return;
  if (!links.length) links = [...menu.children];
  const refused = rights.filter(({ code }) => sessionStore().getItem(noteKey(code)) !== null);
  const hidden = refused.flatMap((right) => right.links);
  const shown = links.filter((link) => !hidden.includes(link.getAttribute('data-admin-nav') ?? ''));
  if (shown.length !== menu.children.length) menu.replaceChildren(...shown);
}

/** Remembers which right the server refused, until it answers such a read or another person's request. */
export function noteAccess(path: string, token: string, answer: { code?: unknown }, ok: boolean): void {
  if (!shop()) return;
  const store = sessionStore();
  const person = tokenPerson(token);
  for (const { code, reads } of rights) {
    if (answer.code === code) store.setItem(noteKey(code), person);
    else if ((ok && reads.test(path)) || store.getItem(noteKey(code)) !== person) store.removeItem(noteKey(code));
  }
  syncAdminMenu(document);
}
