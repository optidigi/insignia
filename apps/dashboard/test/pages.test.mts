import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type App, startApp } from './app.mts';

/** The pages themselves, built as `pnpm dev:dashboard` does and asked as a browser would. */
let app: App;
before(async () => {
  app = await startApp('astro.sample.config.ts');
});
after(() => app?.stop());

const ask = async (sample: string, path: string, form?: Record<string, string>) => {
  const response = await fetch(app.base + path, {
    redirect: 'manual',
    headers: { cookie: `sample=${sample}`, ...(form && { origin: app.base }) },
    ...(form && { method: 'POST', body: new URLSearchParams(form) }),
  });
  return { status: response.status, to: response.headers.get('location'), html: await response.text() };
};
const mainOf = (html: string) => /<main[\s\S]*<\/main>/.exec(html)?.[0] ?? '';
const version = (html: string) =>
  /name="version" value="([^"]*)"/.exec(html)?.[1]?.replaceAll('&#34;', '"').replaceAll('&quot;', '"') ?? '';

test('a form that is sent twice ends on the list, or says that someone changed it', async () => {
  const handled = '/change?action=handled&problem=p1';
  const first = version((await ask('busy', handled)).html);
  assert.match((await ask('busy', handled, { version: first })).to ?? '', /^\/errors\?saved=/);
  assert.deepEqual(await ask('busy', handled, { version: first }).then(({ status, to }) => [status, to]), [
    303,
    '/errors',
  ]);
  const mark = '/change?action=test-store&store=s1&to=on';
  const form = { version: version((await ask('quiet', mark)).html), reason: 'Ours' };
  assert.equal((await ask('quiet', mark, form)).status, 303);
  const second = await ask('quiet', mark, form);
  assert.equal(second.status, 409);
  assert.match(second.html, /someone changed this in the meantime/);
  assert.match(second.html, /Now<\/dt><dd>Test store</);
  assert.equal((await ask('busy', '/change?action=handled&problem=p1')).status, 404);
});

test('made-up data never looks like production', async () => {
  const { html } = await ask('busy', '/');
  assert.match(html, /<aside aria-label="Whose data this is"[^>]*>\s*<p>Made-up data<\/p>/);
  assert.doesNotMatch(html, />Production</);
});

test('a page that fails names no cause, also when a form was sent', async () => {
  for (const form of [undefined, { version: 'x' }]) {
    const { status, html } = await ask('offline', '/change?action=handled&problem=p1', form);
    assert.equal(status, 500);
    assert.match(html, /This page can’t be shown now/);
    assert.equal(html.includes('whether your change was saved'), form !== undefined);
  }
});

test('Analytics stays useful without PostHog', async () => {
  const { html } = await ask('stopped', '/analytics');
  assert.match(html, /PostHog doesn’t answer now/);
  assert.match(html, /Stuck longest/);
});

test('before the first merchant Live is empty and names no test store, and Test has them all', async () => {
  for (const path of ['/', '/merchants', '/analytics']) {
    const { html } = await ask('launch', path);
    assert.match(html, /No merchants yet/);
    assert.match(html, /once Insignia is in the App Store/);
    assert.doesNotMatch(mainOf(html), /insignia-|test store/i, path);
    assert.doesNotMatch(mainOf((await ask('launch', `/test${path}`)).html), /No (?:merchants|test stores)/, path);
  }
});

test('the old address of Privacy still works', async () => {
  const { status, to } = await ask('busy', '/data?show=open');
  assert.deepEqual([status, to], [301, '/privacy?show=open']);
  assert.match((await ask('busy', '/privacy')).html, /<h1[^>]*>Privacy</);
});

test('Overview says that everything is fine only when bugs are read and there are none', async () => {
  const says = async (sample: string) => {
    const { html } = await ask(sample, '/');
    return [html.includes('Everything is fine'), /(\d+ open bug|Bugs in Insignia can’t be read)/.exec(html)?.[1]];
  };
  assert.deepEqual(await says('quiet'), [true, undefined]);
  assert.deepEqual(await says('crashes'), [false, '2 open bug']);
  assert.deepEqual(await says('stopped'), [false, 'Bugs in Insignia can’t be read']);
});

test('the menu counts what needs us as the tab on Errors does', async () => {
  const { html } = await ask('busy', '/errors');
  const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const [, menu] = /Errors (\d+) need you/.exec(text) ?? [];
  const [, tab] = /All \d+ Needs you (\d+)/.exec(text) ?? [];
  assert.ok(tab);
  assert.equal(menu, tab);
});

/** Every page that a view's links lead to, with what is opened over a page and what they redirect to. */
async function walk(start: string) {
  const pages = new Map<string, string>();
  const waiting = [start];
  for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
    if (pages.has(path)) continue;
    const { status, to, html } = await ask('busy', path);
    assert.ok(status === 200 || (status === 302 && to), `${status} ${path}`);
    pages.set(path, html);
    const menu = [...html.matchAll(/<nav aria-label="Screens">[\s\S]*?<\/nav>/g)].join('');
    const links = [...`${menu}${mainOf(html)}`.matchAll(/ href="(\/[^"]*)"/g)].map(([, link = '']) =>
      link.replaceAll(/&(?:amp|#38);/g, '&'),
    );
    if (to) links.push(to);
    // Sorting shows the same stores in another order.
    waiting.push(...links.filter((link) => !/[?&](?:sort|order|days)=/.test(link)));
  }
  return pages;
}
const inTest = (path: string) => /^\/test(?=[/?]|$)/.test(path);
const isShared = (path: string) => /^(?:\/test)?\/(?:features|system|choose|change)/.test(path);

test('no page shows a store of the other view, and its links stay in its own', async () => {
  const pages = await walk('/');
  const separate = [...pages].filter(([path]) => !isShared(path));
  assert.ok(separate.filter(([path]) => inTest(path)).length > 15);
  assert.ok(separate.filter(([path]) => !inTest(path)).length > 60);
  for (const [path, html] of separate) {
    const main = mainOf(html);
    assert.equal(html.includes('Nothing on this page is about a real merchant.'), inTest(path), path);
    if (inTest(path)) assert.doesNotMatch(main.replace(/<[^>]*>/g, ' '), /merchant/i, path);
    const names = main.match(/[a-z0-9-]+-sample|the-original[a-z-]+/g) ?? [];
    for (const name of names)
      assert.equal(/^(?:insignia-|studio-north-dev)/.test(name), inTest(path), `${name} on ${path}`);
    for (const [, link = ''] of main.matchAll(/ (?:href|action)="(\/[^"]*)"/g))
      assert.equal(inTest(link), inTest(path), `${link} on ${path}`);
  }
});

test('the switch keeps the page, or leads to the list of what isn’t in the other view', async () => {
  const twin = async (path: string) => {
    const { html } = await ask('busy', path);
    const [menu = ''] = /<ul aria-label="Live or test"[\s\S]*?<\/ul>/.exec(html) ?? [];
    return [...menu.matchAll(/href="([^"]*)"/g)].map(([, link]) => link);
  };
  assert.deepEqual(await twin('/'), ['/', '/test']);
  assert.deepEqual(await twin('/test/errors?show=bug&saved=c1'), ['/errors?show=bug', '/test/errors?show=bug']);
  assert.deepEqual(await twin('/merchants/s1?tab=products'), ['/merchants', '/test/merchants']);
  assert.deepEqual(await twin('/test/errors/x2'), ['/errors', '/test/errors']);
  assert.deepEqual(await twin('/features/products'), ['/features/products', '/test/features/products']);
  assert.deepEqual(await twin('/test/nothing'), ['/', '/test']);
  assert.deepEqual(await twin('/merchants/?show=new'), ['/merchants?show=new', '/test/merchants?show=new']);
  assert.deepEqual(await twin('/test/errors/'), ['/errors', '/test/errors']);
});

test('the address of a store or problem of the other view leads there', async () => {
  for (const [from, to] of [
    ['/merchants/t1?tab=products', '/test/merchants/t1?tab=products'],
    ['/test/merchants/s2', '/merchants/s2'],
    ['/errors/x2', '/test/errors/x2'],
    ['/test/errors/e2', '/errors/e2'],
    ['/change?action=test-store&store=t2&to=off', '/test/change?action=test-store&store=t2&to=off'],
    ['/test/data?show=open', '/test/privacy?show=open'],
  ] as const)
    assert.equal((await ask('busy', from)).to, to);
  const nobody = await ask('busy', '/test/merchants/nobody');
  assert.equal(nobody.status, 404);
  assert.match(nobody.html, /href="\/test"[^>]*>To the overview/);
});

test('a change in Test is saved there, and a store that is marked moves to it', async () => {
  const save = async (path: string) =>
    ask('quiet', path, { version: version((await ask('quiet', path)).html), reason: 'Trying' });
  const { status, to } = await save('/test/change?action=statistics&store=t2');
  assert.equal(status, 303);
  assert.match(to ?? '', /^\/test\/merchants\/t2\?saved=/);
  assert.match((await ask('quiet', to ?? '')).html, /Saved\.[\s\S]*turned off statistics/);
  const marked = (await save('/change?action=test-store&store=s3&to=on')).to ?? '';
  assert.match(marked, /^\/merchants\/s3\?saved=/);
  assert.equal((await ask('quiet', marked)).to, `/test${marked}`);
  const unmark = async (id: string) => (await ask('quiet', `/test/change?action=test-store&store=${id}&to=off`)).html;
  assert.match(await unmark('t1'), /It moves from Test to Live/);
  assert.match(await unmark('t2'), /It stays in Test/);
  // Not marked anymore.
  assert.doesNotMatch((await ask('quiet', '/change?action=test-store&store=s5&to=off')).html, /It (?:moves|stays)/);
  const known = (await ask('quiet', '/test/change?action=test-store&store=t7&to=on')).html;
  assert.doesNotMatch(known, /It moves from/);
});

test('turning statistics off finds only a store of the view, and says where the other is', async () => {
  const choose = (path: string) => ask('busy', path);
  const { status, html } = await choose('/test/choose?action=statistics&domain=canal-street-caps');
  assert.equal(status, 200);
  assert.match(html, /href="\/choose\?action=statistics[^"]*domain=canal-street-caps"[^>]*>1 in Live</);
  assert.match((await choose('/choose?action=statistics&domain=canal-street-caps')).to ?? '', /^\/change\?/);
  assert.match((await choose('/choose?action=statistics&domain=insignia-demo')).html, />1 in Test</);
  assert.match((await choose('/test/choose?action=statistics&domain=insignia-demo')).to ?? '', /^\/test\/change\?/);
  assert.match((await choose('/choose?action=test-store&to=on&domain=studio-north')).to ?? '', /^\/change\?/);
});

test('a problem of the system is on the Overview of Live only, and in both menus', async () => {
  const [live, own] = [(await ask('stopped', '/')).html, (await ask('stopped', '/test')).html];
  const listed = (html: string) => / href="(?:\/test)?\/system"/.test(mainOf(html));
  assert.deepEqual([listed(live), listed(own)], [true, false]);
  const menu = (html: string) =>
    /System\s*(\d+)/.exec(
      (/<nav aria-label="Screens">[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '').replace(/<[^>]*>/g, ' '),
    )?.[1];
  assert.ok(menu(live));
  assert.equal(menu(own), menu(live));
});

test('a page of Test that fails says so', async () => {
  const { status, html } = await ask('offline', '/test/errors');
  assert.equal(status, 500);
  assert.match(html, /This page can’t be shown now/);
  assert.match(html, /href="\/test\/errors"[^>]*>Try again/);
});
