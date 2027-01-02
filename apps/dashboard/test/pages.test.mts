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
  assert.match(second.html, /this has changed/);
  assert.match(second.html, /Now<\/dt><dd>Test store</);
  assert.equal((await ask('busy', '/change?action=handled&problem=p1')).status, 404);
});

test('who gets a feature is saved from both views, and only as it was shown', async () => {
  const who = '/features/who';
  const tools = { feature: 'm5.production-tools', to: 'share' };
  const field = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
  const look = async (path: string, share: string) => {
    const { html } = await ask('busy', `${path}?${new URLSearchParams({ ...tools, share })}`);
    return { ...tools, share, shown: field(html, 'shown'), version: field(html, 'version'), reason: 'Next step' };
  };
  const { html } = await ask('busy', `${who}?${new URLSearchParams({ ...tools, share: '25' })}`);
  assert.match(html, /Pro and 25% of other stores/);
  assert.match(html, /New stores may get it too/);
  const [first, late] = [await look(who, '25'), await look(who, '50')];
  for (const wrong of [
    { ...first, share: '26' },
    { ...first, share: '0' },
    { ...first, reason: '' },
  ])
    assert.equal((await ask('busy', who, wrong)).status, 422);
  assert.match((await ask('busy', who, first)).to ?? '', /^\/features\/m5\.production-tools\?saved=/);
  const refused = await ask('busy', who, late);
  assert.equal(refused.status, 409);
  assert.match(refused.html, /this has changed/);
  assert.match(refused.html, /Now<\/dt><dd>Pro and 25% of other stores</);
  const test = `/test${who}`;
  assert.match(
    (await ask('busy', test, await look(test, '10'))).to ?? '',
    /^\/test\/features\/m5\.production-tools\?saved=/,
  );
  assert.equal((await ask('busy', `${who}?feature=m5.example`)).status, 404);
  assert.equal((await ask('busy', '/change?action=audience&feature=m5.copy-setup&to=plan')).status, 404);
});

test('a feature’s page says who gets it, whether it helped, and what can’t be known', async () => {
  const read = async (sample: string, path: string) => textOf(mainOf((await ask(sample, `/features/${path}`)).html));
  const tools = await read('quiet', 'm5.production-tools');
  assert.match(tools, /3 given by us Asked for bulk downloads, until /);
  assert.match(tools, /Too early to compare orders\. Given on .* Orders can be compared from /);
  assert.match(tools, /21 days before 21 days since/);
  const copy = await read('busy', 'm5.copy-setup');
  assert.match(copy, /28 days before 28 days since/);
  assert.match(copy, /Was paused, resumed on /);
  assert.doesNotMatch(copy, /Too early/);
  assert.match(await read('busy', 'm5.logo-later'), /Paused since .* Gets it back after resume: 1 store\./);
  const unread = await read('stopped', 'm5.production-tools');
  assert.match(unread, /Use unknown now\..*PostHog doesn’t answer/);
  assert.doesNotMatch(unread, /Nobody used it|not yet|not since/);
  assert.match(textOf(mainOf((await ask('stopped', '/features')).html)), /PostHog doesn’t answer/);
});

test('on a feature’s page only what we gave can be ticked, also while it is paused', async () => {
  const page = async (feature: string) => mainOf((await ask('busy', `/features/${feature}`)).html);
  const ticks = (html: string) => [...html.matchAll(/name="store" value="([^",]+)" aria-label/g)].map(([, id]) => id);
  const tools = await page('m5.production-tools');
  assert.match(textOf(tools), /Tick all 6 given by us/);
  assert.equal(ticks(tools).length, 6);
  assert.deepEqual(ticks(await page('m5.logo-later')), ['s7']);
  const { html } = await ask('busy', `/give?feature=m5.production-tools&store=${ticks(tools)}&action=take-back`);
  assert.match(textOf(html), /Take a feature back from 6 stores/);
});

test('a feature is paused and resumed after saying who loses it, and only once', async () => {
  const pause = (to: string) => `/features/pause?feature=m5.production-tools&to=${to}`;
  const page = '/features/m5.production-tools';
  const save = async (to: string, reason = 'Downloads fail') =>
    ask('quiet', pause(to), { version: version((await ask('quiet', pause(to))).html), reason });
  const { html } = await ask('quiet', pause('on'));
  assert.match(textOf(mainOf(html)), /3 stores lose it bergkamp-teamwear-sample canal-street-caps-sample/);
  assert.equal((await save('on', '')).status, 422);
  assert.match((await save('on')).to ?? '', /^\/features\/m5\.production-tools\?saved=/);
  const paused = textOf(mainOf((await ask('quiet', page)).html));
  assert.match(paused, /Resume .*Paused since .*Gets it back after resume: 3 stores/);
  assert.match(textOf(mainOf((await ask('quiet', '/features')).html)), /Paused\. Only Pro has it/);
  // It is paused already.
  assert.deepEqual(await ask('quiet', pause('on')).then(({ status, to }) => [status, to]), [303, page]);
  assert.match(textOf(mainOf((await ask('quiet', pause('off'))).html)), /3 stores get it/);
  await save('off', 'Solved');
  assert.doesNotMatch(textOf(mainOf((await ask('quiet', page)).html)), /Paused since/);
});

test('the chart of Analytics and of one store name what we changed, also without scripts', async () => {
  const chart = async (path: string) => textOf(mainOf((await ask('busy', path)).html));
  assert.match(
    await chart('/analytics?group=g2'),
    /Feature changed by us Many orders at once: Asked for bulk downloads/,
  );
  assert.match(await chart('/stores/s34'), /Feature changed by us Many orders at once: off for this store/);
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

test('Stores stays useful without PostHog', async () => {
  const { html } = await ask('stopped', '/stores');
  assert.match(html, /<b>–<\/b> designs in the cart/);
  assert.match(html, /All 9 stores/);
});

/** The numbers of a page, in their order. */
const figures = (html: string) =>
  [...(/<div class="figures[\s\S]*?<\/div>/.exec(html)?.[0] ?? '').matchAll(/<b>([^<]*)<\/b> ([^<]*)</g)].map(
    ([, value, name]) => `${value} ${name}`,
  );
const hrefs = (html: string) =>
  [...html.matchAll(/ href="([^"]*)"/g)].map(([, link = '']) => link.replaceAll(/&(?:amp|#38);/g, '&'));

test('Analytics and Stores give the same numbers for the same choice, and lead to each other with it', async () => {
  for (const choice of ['?days=7', '?plan=pro&days=90', '?group=g2', '?orders=none', '?store=quarry-climbing-sample']) {
    const [stores, analytics] = [await ask('busy', `/stores${choice}`), await ask('busy', `/analytics${choice}`)];
    const numbers = figures(stores.html);
    assert.equal(numbers.length, 4, choice);
    assert.deepEqual(figures(analytics.html).slice(0, 4), numbers, choice);
    const choose = (link: string) => [...new URL(link, app.base).searchParams].sort().join();
    const menu = (html: string, to: string) => hrefs(html).find((link) => link.split('?')[0] === to) ?? '';
    const same = choose(`/${choice}`);
    assert.equal(choose(menu(stores.html, '/analytics')), same);
    assert.equal(choose(menu(analytics.html, '/stores')), same);
  }
});

test('with all time every page compares with nothing, and the menu keeps the choice', async () => {
  for (const sample of ['busy', 'one'])
    for (const path of [
      ...['overview', 'growth', 'shoppers', 'income'].map((part) => `/analytics?part=${part}&`),
      ...['selling', 'new', 'cart'].map((show) => `/analytics?show=${show}&`),
      '/stores?',
      '/stores/s3?',
      '/website?',
      '/website/visitors?',
    ]) {
      const { html, status } = await ask(sample, `${path}days=all`);
      if (sample === 'one' && status === 404) continue;
      const about = `${sample} ${path}`;
      const main = mainOf(html);
      assert.match(main, /aria-current="true"[^>]*>All time</, about);
      // Also what a chart says when it is pointed at.
      assert.doesNotMatch(
        main,
        /\bwas [$\d]|\bWas \d|before<|as before|\d days before|more orders|fewer orders|Change per store|Stopped:|>Change<\/a>|in these|undefined|NaN|null/,
        about,
      );
      const menu = hrefs(html).filter((link) => /^\/(stores|analytics|website)\?/.test(link));
      if (!path.startsWith('/stores/'))
        assert.ok(
          menu.some((link) => link.includes('days=all')),
          about,
        );
    }
});

test('the menu has App and Website under Analytics, open on both', async () => {
  const menuOf = async (path: string) => {
    const { html } = await ask('busy', path);
    const [group = ''] = /<details class="folding"[\s\S]*?<\/details>/.exec(html) ?? [];
    return {
      open: /^<details[^>]* open/.test(group),
      marked: /<summary[^>]* aria-current="true"/.test(group),
      pages: [...group.matchAll(/<a href="([^"]*)"(?: aria-current="(\w+)")?[^>]*>\s*(\w+)/g)].map((link) =>
        link.slice(1),
      ),
      title: /<h1[^>]*>([^<]*)/.exec(html)?.[1],
    };
  };
  const app = ['/analytics', undefined, 'App'];
  const website = ['/website', undefined, 'Website'];
  const on = ([href, , name]: typeof app, current: string) => [href, current, name];
  const chosen = { open: true, marked: true };
  assert.deepEqual(await menuOf('/analytics'), { ...chosen, pages: [on(app, 'page'), website], title: 'Analytics' });
  assert.deepEqual(await menuOf('/website'), { ...chosen, pages: [app, on(website, 'page')], title: 'Website' });
  assert.deepEqual((await menuOf('/website/visitors')).pages, [app, on(website, 'true')]);
  assert.deepEqual(await menuOf('/features'), {
    open: false,
    marked: false,
    pages: [app, website],
    title: 'Features',
  });
  assert.deepEqual(
    (await menuOf('/test')).pages.map(([href]) => href),
    ['/test/analytics', '/test/website'],
  );
  assert.match((await ask('busy', '/stores')).html, /<a href="\/" class="brand" aria-label="Insignia, home"/);
  const linksOn = async (path: string) => (await menuOf(path)).pages.map(([href]) => href);
  assert.deepEqual(await linksOn('/stores?days=7'), ['/analytics?days=7', '/website?days=7']);
  assert.deepEqual(await linksOn('/analytics?days=90&plan=pro'), ['/analytics', '/website?days=90']);
  for (const path of ['/website?days=7', '/website/visitors?days=7&show=clicked'])
    assert.equal((await linksOn(path))[0], '/analytics?days=7');
  assert.equal((await linksOn('/website/visitors?days=7'))[1], '/website?days=7');
});

test('the search finds both parts of Analytics by name', async () => {
  const found = async (search: string) =>
    textOf((await ask('busy', `/stores/find?search=${search}`)).html).match(/Analytics · \w+/g);
  assert.deepEqual(await found('analytics'), ['Analytics · App', 'Analytics · Website']);
  assert.deepEqual(await found('website'), ['Analytics · Website']);
});

test('a finding opens exactly its stores, and says how many', async () => {
  let opened = 0;
  for (const [sample, path] of [
    ['busy', '/analytics'],
    ['busy', '/analytics?plan=pro'],
    ['busy', '/analytics?days=90'],
    ['quiet', '/analytics'],
    ['many', '/analytics'],
    ['busy', '/test/analytics'],
  ] as const) {
    const [section = ''] =
      /<section class="card findings[\s\S]*?<\/section>/.exec((await ask(sample, path)).html) ?? [];
    for (const finding of section.split('<h2').slice(1)) {
      const [, amount, one] = /Show (?:these (\d+) stores|(this) store)/.exec(textOf(finding)) ?? [];
      if (!amount && !one) continue;
      const names = finding.match(/[a-z0-9-]+-sample|the-original[a-z-]+/g) ?? [];
      const links = hrefs(finding);
      assert.equal(links[0], links.at(-1), 'a phone opens the same');
      const { html } = await ask(sample, `${links[0]}${amount ? '&list=all' : ''}`);
      const listed = new Set(hrefs(mainOf(html)).flatMap((link) => /\/stores\/(\w+)/.exec(link)?.[1] ?? []));
      if (amount) assert.equal(listed.size, Number(amount), links[0]);
      for (const name of names) assert.ok(mainOf(html).includes(name), `${name} at ${links[0]}`);
      opened++;
    }
  }
  assert.ok(opened > 6);
});

test('a link says how many stores only when it shows just those', async () => {
  const partOf = async (part: string) => mainOf((await ask('many', `/analytics${part}`)).html);
  const main = await partOf('?part=income');
  const [, link = '', amount] = /<a class="tap" href="([^"]*)"><b>(\d+)<\/b>\s*Pro/.exec(main) ?? [];
  assert.equal(link, '/stores?plan=pro');
  assert.match(textOf(mainOf((await ask('many', link)).html)), new RegExp(`${amount} of [\\d,]+ stores`));
  assert.match(main, /<b>\d+<\/b>\s*<a class="tap" href="\/stores\?sort=-plan">Unknown/);
  assert.match(await partOf(''), /\d+\s*<a class="tap" href="\/stores\?sort=change">more up/);
  assert.match(
    textOf(await partOf('?part=growth')),
    /Days to the first order \d+ of \d+ stores sold\. Half of those within \d+ days\./,
  );
});

test('Analytics says what it can’t know, and what is too early to say', async () => {
  const read = async (sample: string, path: string) => textOf(mainOf((await ask(sample, path)).html));
  const failed = await read('stopped', '/analytics?show=cart');
  assert.match(failed, /– designs in the cart unknown now/);
  for (const [part, title] of [
    ['shoppers', 'Where shoppers stop'],
    ['growth', 'What stops publishing'],
  ])
    assert.match(
      await read('stopped', `/analytics?part=${part}`),
      new RegExp(`${title} No numbers: PostHog doesn’t answer`),
    );
  assert.match(failed, /All 9 stores/);
  const one = await read('one', '/analytics');
  assert.match(one, /No big changes in these 30 days\. Shoppers counted since/);
  assert.match(
    await read('one', '/analytics?part=shoppers'),
    /Where shoppers stop \d+ of \d+ end in the cart\. .* Orders \d+ (?:Unknown how it ended: \d+\. )?Problems for shoppers None known in these 30 days\. Counted since \d+ \w+\./,
  );
  assert.match(
    await read('one', '/analytics?part=growth'),
    /This store Installed .* What stops publishing None known in these 30 days\. Counted since \d+ \w+\. Not enough data yet New stores 0 new stores Why stores left 0 removed stores/,
  );
  assert.doesNotMatch(one, /Change per store/);
  assert.match(await read('busy', '/analytics?plan=pro&pays=no&orders=none'), /No stores found .*Show all stores/);
  for (const choice of ['show=cart', 'part=shoppers', 'part=growth'])
    assert.match(
      await read('busy', `/analytics?store=quarry-climbing-sample&${choice}`),
      /Not counted: statistics are off/,
    );
  assert.match(await read('busy', '/analytics?plan=pro'), /stores? left out ?: plan unknown/);
  assert.match(
    await read('busy', '/analytics?part=income'),
    /\$1,480 per 30 days was \$1,\d+ List price, before discounts and Shopify’s share .* Change Started paying \d+ \+\$\d+ Upgraded 2 \+\$40 Downgraded \$0 Stopped paying \d −\$\d+ Total \+\$\d+ Plans 24 of 50 stores pay\. 7 plans unknown\. .* Stops paying soon 2 stores stop paying\. oak-street-aprons-sample −\$70 Pro until \d+ \w+ /,
  );
  assert.match(
    await read('busy', '/analytics?store=quarry-climbing-sample&part=income'),
    /\$0 per 30 days was \$0 List price.* Plan Unknown Stops paying soon None/,
  );
  assert.match(
    await read('one', '/analytics?part=income'),
    /\$0 per 30 days List price, before discounts and Shopify’s share Counted since \d+ \w+ \d+\. The chart appears after 7 days\. Change Started paying \$0 .* Total \$0 Plan Free Stops paying soon None/,
  );
  assert.match(
    await read('busy', '/analytics?part=income&plan=pro'),
    /\$980 per 30 days List price.* Change Unknown with this filter\. Stops paying soon 1 store stops paying/,
  );
  assert.match(
    await read('busy', '/analytics?part=growth'),
    /Why stores left 4 stores left\. .* Deleted store Reason not known after 14 days/,
  );
  assert.match(
    await read('many', '/analytics?part=growth'),
    /Why stores left \d+ stores left\. .* Reason not known \d+, .*Show removed stores/,
  );
  assert.match(await read('busy', '/analytics'), /\$1,480 per 30 days was \$1,\d+ · 24 stores pay/);
  assert.match(await read('one', '/analytics'), /\$0 per 30 days 0 stores pay, list price/);
});

test('each part of Analytics keeps the choice, and the links to it open the right one', async () => {
  const partOf = async (sample: string, path: string) => {
    const { html } = await ask(sample, path);
    return /<a [^>]*aria-current="page"[^>]*>([^<]*)<\/a>/.exec(mainOf(html))?.[1];
  };
  const { html } = await ask('busy', '/analytics?plan=pro&days=90&show=cart');
  const tabs = hrefs(/<nav aria-label="Show"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '');
  assert.deepEqual(tabs, [
    '/analytics?plan=pro&days=90',
    '/analytics?plan=pro&days=90&part=growth',
    '/analytics?plan=pro&days=90&part=shoppers',
    '/analytics?plan=pro&days=90&part=income',
  ]);
  for (const [path, name] of [
    ['/analytics', 'Overview'],
    ['/analytics?show=new', 'Overview'],
    ['/analytics?show=income', 'Income'],
    ['/analytics?part=growth&days=7', 'Growth'],
    ['/analytics?part=nothing', 'Overview'],
  ] as const)
    assert.equal(await partOf('busy', path), name, path);
  for (const part of ['growth', 'shoppers', 'income']) {
    const choices = hrefs(mainOf((await ask('busy', `/analytics?part=${part}&plan=pro`)).html)).filter((link) =>
      /^\/analytics\?.*days=/.test(link),
    );
    assert.deepEqual(
      [...new Set(choices)],
      ['7', '90', 'all'].map((days) => `/analytics?plan=pro&days=${days}&part=${part}`),
    );
  }
  assert.ok(hrefs(mainOf((await ask('busy', '/')).html)).includes('/analytics?part=income'));
  const launch = mainOf((await ask('launch', '/analytics?part=growth')).html);
  assert.doesNotMatch(launch, /aria-label="Show"/);
});

test('Website labels what only visitors with statistics allowed tell, and says when it has no numbers', async () => {
  const read = async (sample: string, path: string) => textOf(mainOf((await ask(sample, path)).html));
  const busy = await read('busy', '/website');
  assert.match(busy, /12 clicks on Request access was 8 312 visits was 214 .* price views/);
  assert.match(busy, /Home page per page load · left here and time: only with Statistics on/);
  assert.match(busy, /Visitors only with Statistics on · on in 71% of answers/);
  assert.match(await read('one', '/website'), /Counted since .* 14 visits .* on in 8 of 11 answers/);
  const clicked = (await ask('busy', '/website/visitors?show=clicked')).html;
  assert.match(textOf(mainOf(clicked)), /6 visitors only with Statistics on · source: only with Marketing on/);
  assert.match(clicked, /href="https:\/\/eu\.posthog\.com\/project\/0\/person\/sample-2"/);
  for (const path of ['/website', '/website/visitors']) {
    assert.match(await read('launch', path), /Counting starts on \d+ \w+\./);
    assert.match(await read('stopped', path), /PostHog doesn’t answer/);
    assert.match((await ask('busy', `/test${path}`)).html, /href="\/test\/website\/visitors"/);
  }
});

test('before the first store Live is empty and names no test store, and Test has them all', async () => {
  for (const path of ['/', '/stores', '/analytics']) {
    const { html } = await ask('launch', path);
    assert.match(html, /No stores yet/);
    assert.match(html, /once Insignia is in the App Store/);
    assert.doesNotMatch(mainOf(html), /insignia-|test store/i, path);
    assert.doesNotMatch(mainOf((await ask('launch', `/test${path}`)).html), /No (?:stores|test stores) yet/, path);
  }
});

test('the old addresses still work, with the same choice', async () => {
  for (const [from, to] of [
    ['/data?show=open', '/privacy?show=open'],
    ['/stores?show=new', '/analytics?show=new'],
    ['/stores?show=income&plan=pro', '/analytics?plan=pro&part=income'],
    ['/test/stores?show=cart&days=7&plan=pro', '/test/analytics?plan=pro&days=7&show=cart'],
    ['/merchants?filter=paying&sort=plan', '/stores?pays=yes&sort=plan'],
    ['/merchants?filter=no-product&sort=products', '/stores'],
    ['/test/merchants?search=Demo&go=1', '/test/stores?store=demo'],
    ['/merchants/s1?tab=products', '/stores/s1'],
  ] as const) {
    const answer = await ask('busy', from);
    assert.deepEqual([answer.status, answer.to], [301, to], from);
  }
  assert.match((await ask('busy', '/privacy')).html, /<h1[^>]*>Privacy requests</);
});

const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/ ([.,])/g, '$1');
/** What the menu, Home and Errors say is open, all of them read from the screens. */
async function counts(sample: string, view = '') {
  const [home, errors] = [(await ask(sample, view || '/')).html, (await ask(sample, `${view}/errors`)).html];
  const waiting = (await ask(sample, `${view}/errors?show=waiting`)).html;
  const number = (words: RegExp, text: string) => Number(words.exec(textOf(text))?.[1] ?? 0);
  const rows = (html: string) =>
    (/<ul class="card[\s\S]*?<\/ul>/.exec(mainOf(html))?.[0].match(/<li class="row">/g) ?? []).length;
  const missing = (html: string) => (mainOf(html).match(/can’t be shown now/g) ?? []).length;
  const solves = textOf(mainOf(home));
  return {
    menu: [home, errors, waiting].map((html) => number(/ Errors (\d+) open/, html)),
    all: number(/All errors (\d+)/, mainOf(home)),
    needs: [
      number(/ (\d+) to do\./, home),
      number(/To do (\d+)/, mainOf(home)),
      number(/Needs you (\d+)/, errors),
      rows(home) - missing(home),
      rows(errors) - missing(errors),
    ],
    waits: [
      number(/(\d+) problems? solves? (?:itself|themselves)/, solves),
      number(/Solves itself (\d+)/, errors),
      rows(waiting) - missing(waiting),
    ],
  };
}

test('the number in the menu, the list at Errors and both counts on Home agree, in Live and Test', async () => {
  for (const view of ['', '/test'])
    for (const sample of ['busy', 'quiet', 'crashes', 'stopped', 'launch']) {
      const { menu, all, needs, waits } = await counts(sample, view);
      const [need = 0, wait = 0] = [needs[0], waits[0]];
      const at = `${sample} ${view}`;
      assert.deepEqual(
        needs,
        needs.map(() => need),
        at,
      );
      assert.deepEqual(
        waits,
        waits.map(() => wait),
        at,
      );
      assert.deepEqual([...menu, all], Array(4).fill(need + wait), at);
      if (sample === 'busy') assert.ok(need > 1 && wait, at);
    }
});

test('Home says what stopped and what can’t be read, and then never that everything runs', async () => {
  const home = async (sample: string, view = '/') => textOf(mainOf((await ask(sample, view)).html));
  assert.match(await home('quiet'), /Nothing to do\. Checked at [\s\S]*To do Nothing to do/);
  assert.match(await home('crashes'), /3 to do\.[\s\S]*Crash in the Designer 6 stores/);
  const stopped = await home('stopped');
  assert.match(stopped, /Background work: stopped 41 minutes ago[\s\S]*Errors can’t be shown now/);
  // It is listed in Live, so Test only says it.
  const own = await home('stopped', '/test');
  assert.match(own, /Some checks don’t work now\. Problem in Insignia itself: see Live\./);
  for (const text of [stopped, own]) assert.doesNotMatch(text, /Nothing to do/);
});

test('the words that were replaced are on none of these pages', async () => {
  for (const path of [
    '/',
    '/errors',
    '/errors?show=waiting',
    '/errors?show=handled',
    '/system',
    '/privacy',
    '/features',
    '/features/m5.production-tools',
    '/features/m5.logo-later',
    '/features/products',
  ])
    for (const view of ['', '/test']) {
      const text = textOf(mainOf((await ask('busy', path === '/' && view ? view : view + path)).html));
      assert.doesNotMatch(text, /merchant|exception|chosen by the percentage/i, view + path);
    }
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
    const menu = [...html.matchAll(/<nav aria-label="Screens"[^>]*>[\s\S]*?<\/nav>/g)].join('');
    const links = [...`${menu}${mainOf(html)}`.matchAll(/ href="(\/[^"]*)"/g)].map(([, link = '']) =>
      link.replaceAll(/&(?:amp|#38);/g, '&'),
    );
    if (to) links.push(to);
    // Sorting shows the same stores in another order, and one filter at a time is enough.
    waiting.push(...links.filter((link) => !/[?&](?:sort|days|list)=|\/(?:stores|analytics)\?.*&/.test(link)));
  }
  return pages;
}
const inTest = (path: string) => /^\/test(?=[/?]|$)/.test(path);
const isShared = (path: string) => /^(?:\/test)?\/(?:features\/(?:who|pause)|system|website|change)/.test(path);

test('no page shows a store of the other view, and its links stay in its own', async () => {
  const pages = await walk('/');
  // System, and what a setting of a feature changes, name stores of both views. Their address leads to their own view.
  const separate = [...pages].filter(([path, html]) => !isShared(path) && html.includes('<main'));
  assert.ok(separate.filter(([path]) => inTest(path)).length > 15);
  assert.ok(separate.filter(([path]) => !inTest(path)).length > 60);
  for (const [path, html] of separate) {
    const main = mainOf(html);
    assert.equal(html.includes('No real stores here.'), inTest(path), path);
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
  assert.deepEqual(await twin('/stores/s1?days=7'), ['/stores', '/test/stores']);
  assert.deepEqual(await twin('/analytics?show=new'), ['/analytics?show=new', '/test/analytics?show=new']);
  assert.deepEqual(await twin('/website/visitors?days=7'), [
    '/website/visitors?days=7',
    '/test/website/visitors?days=7',
  ]);
  assert.deepEqual(await twin('/test/errors/x2'), ['/errors', '/test/errors']);
  assert.deepEqual(await twin('/features/products'), ['/features/products', '/test/features/products']);
  assert.deepEqual(await twin('/test/nothing'), ['/', '/test']);
  assert.deepEqual(await twin('/stores/?plan=pro&store=x'), ['/stores?plan=pro', '/test/stores?plan=pro']);
  assert.deepEqual(await twin('/test/errors/'), ['/errors', '/test/errors']);
});

test('the address of a store or problem of the other view leads there', async () => {
  for (const [from, to] of [
    ['/stores/t1?days=7', '/test/stores/t1?days=7'],
    ['/test/stores/s2', '/stores/s2'],
    ['/errors/x2', '/test/errors/x2'],
    ['/test/errors/e2', '/errors/e2'],
    ['/change?action=test-store&store=t2&to=off', '/test/change?action=test-store&store=t2&to=off'],
    ['/test/data?show=open', '/test/privacy?show=open'],
  ] as const)
    assert.equal((await ask('busy', from)).to, to);
  const nobody = await ask('busy', '/test/stores/nobody');
  assert.equal(nobody.status, 404);
  assert.match(nobody.html, /href="\/test"[^>]*>To Home/);
});

test('a change in Test is saved there, and a store that is marked moves to it', async () => {
  const save = async (path: string) =>
    ask('quiet', path, { version: version((await ask('quiet', path)).html), reason: 'Trying' });
  const { status, to } = await save('/test/change?action=statistics&store=t2');
  assert.equal(status, 303);
  assert.match(to ?? '', /^\/test\/stores\/t2\?saved=/);
  assert.match((await ask('quiet', to ?? '')).html, /Saved\.[\s\S]*turned off statistics/);
  const marked = (await save('/change?action=test-store&store=s3&to=on')).to ?? '';
  assert.match(marked, /^\/stores\/s3\?saved=/);
  assert.equal((await ask('quiet', marked)).to, `/test${marked}`);
  const unmark = async (id: string) => (await ask('quiet', `/test/change?action=test-store&store=${id}&to=off`)).html;
  assert.match(await unmark('t1'), /Moves from Test to Live/);
  assert.match(await unmark('t2'), /Stays in Test/);
  // Not marked anymore.
  assert.doesNotMatch((await ask('quiet', '/change?action=test-store&store=s5&to=off')).html, /Moves from|Stays in/);
  const known = (await ask('quiet', '/test/change?action=test-store&store=t7&to=on')).html;
  assert.doesNotMatch(known, /Moves from/);
});

test('a store that removed Insignia is marked and unmarked on its page, and moves between Live and Test', async () => {
  const page = async (path: string) => {
    const { html } = await ask('busy', path);
    const row = /<li[^>]*>(?:(?!<\/li>)[\s\S])*>Test store<[\s\S]*?<\/li>/.exec(mainOf(html))?.[0] ?? '';
    return { text: textOf(mainOf(html)), link: hrefs(row)[0] ?? '' };
  };
  const press = async (link: string, says: RegExp) => {
    const { html } = await ask('busy', link);
    assert.match(textOf(html), says);
    assert.doesNotMatch(html, /Gets the features|Loses the features|statistics/);
    return (await ask('busy', link, { version: version(html), reason: 'Ours' })).to ?? '';
  };
  const live = await page('/stores/s51');
  assert.match(live.text, /Removed Insignia on .*More Test store, links, changes by us Test store No Mark/);
  assert.doesNotMatch(live.text, /Number of products|Turn off statistics/);
  const marked = await press(
    live.link,
    /Moves from Live to Test\. If it installs Insignia again before its data is deleted, it gets the features/,
  );
  assert.equal((await ask('busy', marked)).to, `/test${marked}`);
  const own = await page('/test/stores/s51');
  assert.match(own.text, /Test store Marked by us Unmark/);
  const unmarked = await press(own.link, /Moves from Test to Live/);
  assert.equal((await ask('busy', unmarked)).to, unmarked.replace('/test', ''));
  assert.match((await page('/stores/s51')).text, /Test store No Mark/);
});

test('turning statistics off finds only a store of the view, and says where the other is', async () => {
  const choose = (path: string) => ask('busy', path);
  const { status, html } = await choose('/test/choose?action=statistics&domain=canal-street-caps');
  assert.equal(status, 200);
  assert.match(html, /href="\/choose\?action=statistics[^"]*domain=canal-street-caps"[^>]*>1 in Live</);
  assert.match((await choose('/choose?action=statistics&domain=canal-street-caps')).to ?? '', /^\/change\?/);
  assert.match((await choose('/choose?action=statistics&domain=insignia-demo')).html, />1 in Test</);
  assert.match((await choose('/test/choose?action=statistics&domain=insignia-demo')).to ?? '', /^\/test\/change\?/);
});

type Form = [string, string][];
/** The buttons of a page that do something at once. */
async function forms(path: string): Promise<Form[]> {
  const found = mainOf((await ask('busy', path)).html).match(/<form method="post" action="\/press"[\s\S]*?<\/form>/g);
  return (found ?? []).map((form) =>
    [...form.matchAll(/name="([^"]*)" value="([^"]*)"/g)].map(([, name = '', value = '']) => [
      name,
      value.replaceAll('&#34;', '"').replaceAll('&quot;', '"'),
    ]),
  );
}
const problemsOf = (form: Form) => form.filter(([name]) => name === 'problem').length;
async function press(form: Form) {
  const response = await fetch(`${app.base}/press`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: 'sample=busy', origin: app.base },
    body: new URLSearchParams(form),
  });
  const to = new URL(response.headers.get('location') ?? '', app.base);
  return {
    path: to.pathname,
    saved: to.searchParams.get('saved')?.split(',') ?? [],
    missed: to.searchParams.get('missed'),
    to,
  };
}

test('one press marks every message of a group as sent, and tells when someone was first', async () => {
  const at = '/stores/s1';
  const group = async () => (await forms(at)).find((form) => problemsOf(form) > 1) ?? [];
  const form = await group();
  const several = problemsOf(form);
  assert.ok(several > 1);
  const first = await press(form);
  assert.deepEqual([first.path, first.saved.length, first.missed], [at, several, null]);
  assert.match((await ask('busy', first.to.pathname + first.to.search)).html, /Undo/);
  const second = await press(form);
  assert.deepEqual([second.path, second.saved.length, second.missed], [at, 0, String(several)]);
  // Only what needs no question, and only back to a page of ours.
  const other = await press([
    ['action', 'test-store'],
    ['store', 's1'],
    ['to', 'on'],
    ['back', 'https://example.com/'],
  ]);
  assert.deepEqual([other.to.origin, other.path, other.saved.length], [app.base, '/', 0]);
});

test('what is sent from a detail returns to the page it was opened from', async () => {
  const detail = async (referer: string) => {
    const { html } = await ask('busy', '/stores/s1');
    const link = / href="(\/errors\/[^"]*)"/.exec(html)?.[1] ?? '';
    const page = await fetch(app.base + link, { headers: { cookie: 'sample=busy', referer: app.base + referer } });
    return / name="back" value="([^"]*)"/.exec(mainOf(await page.text()))?.[1]?.replace(/&(?:amp|#38);/g, '&');
  };
  assert.equal(await detail('/stores/s1?days=7&saved=c1'), '/stores/s1?days=7');
  assert.equal(await detail('/errors?show=needs'), '/errors?show=needs');
  assert.equal((await ask('busy', '/stores/s2?from=//')).status, 200);
});

test('a report that was passed on leaves the count and stands under Handled, also for a bug', async () => {
  const text = async (path: string) => textOf(mainOf((await ask('busy', path)).html));
  const count = async (path: string, words: RegExp) => Number(words.exec(await text(path))?.[1] ?? 0);
  const numbers = async () => [
    await count('/', /(\d+) to do\./),
    await count('/', /All errors (\d+)/),
    await count('/errors', / Handled (\d+)/),
  ];
  const passOn = async (id: string) => {
    const form = (await forms(`/errors/${id}`)).find((one) => one.some(([, value]) => value === 'sent'));
    assert.ok(form, id);
    const { saved, to } = await press(form);
    assert.equal(saved.length, 1);
    return (await ask('busy', to.pathname + to.search)).html;
  };
  const [needs = 0, open = 0, handled = 0] = await numbers();
  const erasure = decodeURIComponent(
    / href="\/errors\/([^"?]*)/.exec(mainOf((await ask('busy', '/privacy')).html))?.[1] ?? '',
  );
  const said = await passOn(erasure);
  assert.match(said, /Report sent ·/);
  assert.match(said, /Undo/);
  assert.deepEqual(await numbers(), [needs - 1, open - 1, handled + 1]);
  assert.match(await text('/'), /Report sent: 19 days left to delete a store’s data\./);

  // The worst one.
  const bug = / href="\/errors\/([^"?]*)/.exec(mainOf((await ask('busy', '/errors')).html))?.[1] ?? '';
  await passOn(bug);
  assert.deepEqual(await numbers(), [needs - 2, open - 2, handled + 2]);
  assert.match(await text(`/errors/${bug}`), /Report sent by [\s\S]* Put back in To do/);
  const again = (await forms('/errors?show=handled')).filter((form) =>
    form.some(([, value]) => value === erasure || value === bug),
  );
  for (const form of again) await press(form);
  assert.deepEqual(await numbers(), [needs, open, handled]);
});

test('the chosen appearance is in the first answer, and Device forgets it', async () => {
  const choose = async (theme: string) => {
    const response = await fetch(`${app.base}/appearance`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: app.base },
      body: new URLSearchParams({ theme, back: '/system' }),
    });
    assert.equal(response.headers.get('location'), '/system');
    return response.headers.get('set-cookie') ?? '';
  };
  assert.match(await choose('dark'), /^theme=dark;.*Max-Age=31536000/);
  assert.match(await choose('device'), /^theme=deleted;.*Expires=Thu, 01 Jan 1970/);
  assert.equal(await choose('pink'), '');
  const page = async (theme: string) => (await fetch(app.base, { headers: { cookie: `theme=${theme}` } })).text();
  assert.match(await page('dark'), /<html[^>]* data-theme="dark"/);
  assert.doesNotMatch(await page('pink'), /<html[^>]* data-theme/);
});

test('a store leads back to the list with its filter, also after another period', async () => {
  const from = '/stores?plan=pro&sort=name';
  const read = async (path: string, referer = app.base + from) => {
    const page = await fetch(app.base + path, { headers: { cookie: 'sample=busy', referer } });
    return (await page.text()).replace(/&(?:amp|#38);/g, '&');
  };
  const html = await read('/stores/s2');
  const back = / href="([^"]*)" aria-label="Back to Stores"/;
  assert.equal(back.exec(html)?.[1], from);
  const week = / href="(\/stores\/s2\?[^"]*)"[^>]*>7 days</.exec(html)?.[1] ?? '';
  assert.equal(back.exec(await read(week, app.base + '/stores/s2'))?.[1], from);
});

test('a filter shows as something to take off, and one that fits nobody says which', async () => {
  const main = async (path: string) => mainOf((await ask('busy', path)).html).replace(/&(?:amp|#38);/g, '&');
  const html = await main('/stores?plan=pro&installed=new');
  assert.match(html, /href="\/stores\?installed=new"[^>]*aria-label="Remove filter: Plan: Pro"/);
  assert.match(html, /href="\/stores\?plan=pro"[^>]*aria-label="Remove filter: Installed in the last 90 days"/);
  const none = (await main('/stores?plan=free&store=insignia-demo')).replace(/<[^>]*>/g, ' ');
  assert.match(none, /No stores found/);
  assert.match(none, /Filter: “Plan: Free”, “insignia-demo”/);
  assert.match(none, /Show all stores/);
  assert.match(
    await main('/stores?store=insignia-demo'),
    / href="\/test\/stores\?store=insignia-demo"[^>]*>1 in Test</,
  );
  assert.equal((await ask('busy', '/stores?store=ink-and&go=1')).to, '/stores/s21');
});

test('a page of Test that fails says so', async () => {
  const { status, html } = await ask('offline', '/test/errors');
  assert.equal(status, 500);
  assert.match(html, /This page can’t be shown now/);
  assert.match(html, /href="\/test\/errors"[^>]*>Try again/);
});

test("a store's page links to its events in PostHog, in both views, but not without statistics", async () => {
  const link = async (path: string) =>
    /<a href="(https:\/\/eu\.posthog\.com[^"]*)"[^>]*>/.exec(mainOf((await ask('busy', path)).html))?.[1];
  assert.match((await link('/stores/s1')) ?? '', /activity\/explore#q=.*s1/);
  assert.match((await link('/test/stores/t1')) ?? '', /activity\/explore#q=.*t1/);
  const off = version((await ask('busy', '/change?action=statistics&store=s1&to=off')).html);
  assert.equal(
    (await ask('busy', '/change?action=statistics&store=s1&to=off', { version: off, reason: 'Asked' })).status,
    303,
  );
  const { status, html } = await ask('busy', '/stores/s1');
  assert.equal(status, 200);
  assert.match(html, /Shopify Partners/);
  assert.equal(await link('/stores/s1'), undefined);
});

const TOOLS = 'm5.production-tools';

test('a feature is given to ticked stores only as it was shown, and leads back to the same filter', async () => {
  const from = '/stores?group=g1&sort=name';
  const address = (feature: string) =>
    `/give?${new URLSearchParams({ feature, store: 's5,s17,s23,s34', group: 'g1', from })}`;
  const { html } = await ask('busy', address(TOOLS));
  const text = textOf(html);
  assert.match(text, /2 stores get it/);
  assert.match(text, /in the Pro plan/);
  assert.match(text, /1 store is skipped[\s\S]*turned off by us on \d/);
  assert.match(text, /Give it to 2 stores/);
  const shown = {
    feature: TOOLS,
    store: 's5,s17,s23,s34',
    group: 'g1',
    from,
    shown: TOOLS,
    version: version(html),
    until: '',
  };
  assert.equal((await ask('busy', '/give', { ...shown, feature: 'm5.logo-later' })).status, 422, 'another feature');
  assert.equal((await ask('busy', '/give', { ...shown, until: '' })).status, 422, 'no day');
  const saved = await ask('busy', '/give', { ...shown, until: '', none: 'yes' });
  assert.match(saved.to ?? '', /^\/stores\?group=g1&sort=name&saved=/);
  assert.match(
    textOf((await ask('busy', saved.to ?? '')).html),
    /You gave “Many orders at once” to 2 stores, without an end date/,
  );
  const late = await ask('busy', '/give', { ...shown, none: 'yes' });
  assert.equal(late.status, 409);
  assert.match(textOf(late.html), /this has changed[\s\S]*Nothing to give/);
  assert.doesNotMatch(late.html, /Give it to/);
  const paused = await ask('busy', '/give?feature=m5.logo-later&store=s5,s7,s9');
  assert.match(textOf(paused.html), /This feature is paused[\s\S]*1 store gets it after resume/);
  const back = await ask('busy', '/give?action=take-back&feature=m5.logo-later&store=s7');
  assert.match(textOf(back.html), /This feature is paused[\s\S]*1 store won’t get it back after resume/);
  const store = (await ask('busy', '/stores/s4')).html;
  assert.match(textOf(store), /Artwork after the order Off · not in Free, paused by us Give /);
  assert.match(store, /href="\/give\?action=give&(?:amp;|#38;)feature=m5\.logo-later&(?:amp;|#38;)store=s4"/);
});

test('an error that is gone after a change leads to the list, with what was saved', async () => {
  const gone = await ask('busy', '/errors/nothing?saved=c1');
  assert.deepEqual([gone.status, gone.to], [302, '/errors?saved=c1']);
  assert.equal((await ask('busy', '/errors/nothing')).status, 404);
});

test('ticked stores that can’t be changed together say why', async () => {
  const many = Array.from({ length: 101 }, (_, at) => `s${at}`).join(',');
  const says = async (path: string) => textOf(mainOf((await ask('quiet', path)).html));
  for (const page of ['/give', '/groups']) {
    assert.match(await says(`${page}?store=${many}`), /At most 100 stores/);
    assert.match(await says(page), /No store is ticked/);
    assert.match(await says(`${page}?store=s2,t1`), /isn’t in this view/);
  }
  assert.equal((await ask('quiet', `/give?feature=${TOOLS}&store=t1`)).to, `/test/give?feature=${TOOLS}&store=t1`);
});

test('“Tick all” takes the stores that aren’t shown too, and never one that left', async () => {
  const { html } = await ask('stopped', '/stores');
  const all = /value="([^"]*)" data-all/.exec(html)?.[1]?.split(',') ?? [];
  assert.equal(all.length, 9);
  const busy = (await ask('busy', '/stores')).html;
  const [every = '', hidden = ''] = [/value="([^"]*)" data-all/, /value="([^"]*)" data-count/].map(
    (one) => one.exec(busy)?.[1],
  );
  const rows = [...busy.matchAll(/name="store" value="(s\d+)"/g)].map(([, id = '']) => id);
  assert.deepEqual([...rows, ...hidden.split(',')].sort(), every.split(',').sort());
  assert.ok(!every.split(',').includes('s52'), 'wharf-nine removed Insignia');
});

test('a group is made, offers its gifts to a store that joins, and leaves the filter when it is deleted', async () => {
  const save = async (form: Record<string, string>) =>
    ask('stopped', '/groups', { from: '/stores?plan=free', ...form });
  assert.equal((await save({ store: 's7', to: 'new', name: ' ' })).status, 422);
  const taken = await save({ store: 's7', to: 'new', name: 'launch partners' });
  assert.equal(taken.status, 409);
  assert.match(taken.html, /This name already exists/);
  const made = await save({ store: 's7', to: 'new', name: 'Try-out' });
  const id = /saved=made%3A(\w+)/.exec(made.to ?? '')?.[1] ?? '';
  assert.match(textOf((await ask('stopped', made.to ?? '')).html), /Group “Try-out” made/);
  // Canal Street Caps was given one feature.
  const offer = await save({ store: 's4', to: id });
  assert.match(offer.to ?? '', /^\/groups\?added=/);
  assert.match(
    textOf((await ask('stopped', offer.to ?? '')).html),
    /Artwork after the order[\s\S]*Give it to the new one too/,
  );
  const gone = await save({ delete: id, from: `/stores?plan=free&group=${id}` });
  assert.match(gone.to ?? '', /^\/stores\?plan=free&saved=deleted/);
  assert.equal((await save({ delete: id })).to, '/stores?plan=free');
});
