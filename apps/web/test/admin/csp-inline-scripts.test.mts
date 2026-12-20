import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adminPageHeaders } from '../../src/server/admin/page-headers.ts';
import { startBuilt } from '../support/built-process.mts';

// Admin pages allow inline scripts only by hash. Astro inlines its island runtime and each client directive's
// bootstrap, so an Astro or @astrojs/runtime upgrade that changes either script silently stops every island from
// hydrating. This guard derives the expected hashes from what the build actually ships (the island script from the
// resolved @astrojs/runtime, directive scripts from the built server manifest) and checks them against the headers each
// built app really sends, for the production admin and for the local demo's copy of it.

const web = fileURLToPath(new URL('../../', import.meta.url));
const repository = join(web, '../..');
const sha256 = (script: string) => `sha256-${createHash('sha256').update(script).digest('base64')}`;

function builtClientDirectives(app: string): Map<string, string> {
  const server = join(app, 'dist/server');
  const key = '"clientDirectives":';
  // Astro can bundle its manifest in the entrypoint or in a server chunk.
  for (const file of readdirSync(server, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.mjs')) continue;
    const source = readFileSync(join(server, file), 'utf8');
    const start = source.indexOf(key);
    if (start === -1) continue;
    let depth = 0;
    let end = start + key.length;
    for (; end < source.length; end++) {
      const character = source[end];
      if (character === '"') {
        for (end++; end < source.length && source[end] !== '"'; end++) if (source[end] === '\\') end++;
      } else if (character === '[') depth++;
      else if (character === ']' && --depth === 0) break;
    }
    return new Map(JSON.parse(source.slice(start + key.length, end + 1)) as [string, string][]);
  }
  assert.fail('Run the ordinary web build first: the server manifest lists no client directives');
}

async function islandScript(app: string): Promise<string> {
  const astro = createRequire(createRequire(join(app, 'package.json')).resolve('astro/package.json'));
  const module = (await import(astro.resolve('@astrojs/runtime/_internal/server/astro-island.prebuilt.js'))) as {
    default: string;
  };
  return module.default;
}

function adminPages(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.astro'))
    .map((file) => join(root, file))
    .sort();
}

const apps = [
  {
    name: 'apps/web',
    directory: web,
    frameAncestors: 'frame-ancestors https://fixture.myshopify.com https://admin.shopify.com',
    redirects: new Map([
      ['billing.astro', '/admin/settings/billing'],
      ['privacy.astro', '/admin/settings/privacy'],
      ['settings/methods.astro', '/admin/methods'],
      ['index.astro', '/admin/home'],
      ['products/[productId]/index.astro', '/admin/products/111/config'],
    ]),
    // Pages without islands, by the status they deliberately answer with.
    staticPages: new Map([
      ['unavailable.astro', 503],
      ['[...path].astro', 404],
    ]),
  },
  {
    name: 'frontend/admin',
    directory: join(repository, 'frontend/admin'),
    frameAncestors: 'frame-ancestors https://admin.shopify.com https://*.myshopify.com',
    redirects: new Map([
      ['billing.astro', '/admin/settings/billing'],
      ['settings/methods.astro', '/admin/methods'],
    ]),
    staticPages: new Map([['unavailable.astro', 503]]),
  },
];
const sample: Record<string, string> = {
  '[productId]': '111',
  '[purchaseId]': '11111111-1111-4111-8111-111111111111',
  '[methodId]': '11111111-1111-4111-8111-111111111111',
};
const query = '?host=eA&shop=fixture.myshopify.com&embedded=1&locale=en';
const environment = { PATH: process.env.PATH, SHOPIFY_CLIENT_ID: '11111111111111111111111111111111' };

const clientDirectivesUsed = (source: string) =>
  new Set((source.match(/\bclient:[\w-]+/g) ?? []).map((directive) => directive.slice('client:'.length)));

function directive(csp: string, name: string): string[] | undefined {
  return csp
    .split(';')
    .map((entry) => entry.trim().split(/\s+/))
    .find(([first]) => first?.toLowerCase() === name)
    ?.slice(1);
}

function scriptHashes(csp: string, page: string): Set<string> {
  assert.ok(!csp.includes(','), `${page} sends a single CSP policy`);
  const sources = ['script-src-elem', 'script-src', 'default-src']
    .map((name) => directive(csp, name))
    .find((found) => found !== undefined);
  assert.ok(sources, `${page} has no directive governing script elements`);
  return new Set(
    sources.filter((source) => /^'sha256-[A-Za-z0-9+/=]+'$/.test(source)).map((source) => source.slice(1, -1)),
  );
}

for (const app of apps)
  test(`every ${app.name} admin route sends a CSP that allows exactly the inline scripts it ships`, async (t) => {
    const server = await startBuilt('web', environment, { webPackage: app.directory });
    t.after(server.stop);
    const directives = builtClientDirectives(app.directory);
    const island = sha256(await islandScript(app.directory));
    const bootstrap = (name: string) => {
      const script = directives.get(name);
      assert.ok(script, `the build lists the ${name} directive`);
      return sha256(script);
    };
    // Every page allows the island runtime and the baseline polaris bootstrap, also the static ones.
    const assertPolicy = (headers: Headers, route: string, used: Set<string>) => {
      assert.equal(headers.get('cache-control'), 'private, no-store', route);
      assert.equal(headers.get('referrer-policy'), 'no-referrer', route);
      const csp = headers.get('content-security-policy');
      assert.ok(csp, `${route} sends a CSP`);
      const expected = new Set([island, ...[...new Set(['polaris', ...used])].map(bootstrap)]);
      assert.deepEqual(scriptHashes(csp, route), expected, `${route} allows exactly the shipped scripts it uses`);
      for (const folder of ['icons', 'experimental'])
        assert.ok(
          directive(csp, 'connect-src')?.includes(
            `https://cdn.shopify.com/shopifycloud/admin-ui-foundations/${folder}/`,
          ),
          `${route} lets Polaris load its ${folder}`,
        );
      assert.equal(`frame-ancestors ${directive(csp, 'frame-ancestors')?.join(' ')}`, app.frameAncestors, route);
    };

    const pages = join(app.directory, 'src/pages/admin');
    let checked = 0;
    for (const page of adminPages(pages)) {
      const file = relative(pages, page);
      const source = readFileSync(page, 'utf8');
      const route = `/admin/${file
        .replace(/\.astro$/, '')
        .replace(/(^|\/)index$/, '')
        .replace('[...path]', 'missing/page')
        .replace(/\[[A-Za-z]+\]/g, (segment) => sample[segment] ?? '1')}`;
      const response: Response = await fetch(`${server.url}${route}${query}`, { redirect: 'manual' });
      const html = await response.text();
      const redirect = app.redirects.get(file);
      if (redirect) {
        assert.equal(response.status, 302, route);
        assert.equal(response.headers.get('location'), redirect + query, route);
        assert.equal(html, '', route);
        continue;
      }
      checked++;
      const used = clientDirectivesUsed(source);
      // Without a signing owner the built signing page is a bare 404, so its policy is checked at its owner.
      if (file === 'signing.astro') {
        assert.equal(response.status, 404, route);
        assert.ok(!/<(?:script|astro-island)\b/.test(html), `${route} renders no scripts or islands`);
        assert.match(source, /adminPageHeaders\(Astro\.url, Astro\.response\.headers\);/);
        const headers = new Headers();
        adminPageHeaders(new URL(`${server.url}${route}${query}`), headers);
        assertPolicy(headers, route, used);
        continue;
      }
      const staticPage = app.staticPages.get(file);
      assert.equal(response.status, staticPage ?? 200, route);
      assertPolicy(response.headers, route, used);
      const allowed = scriptHashes(response.headers.get('content-security-policy') ?? '', route);
      const rendered = new Set<string>();
      for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
        const hash = sha256(match[1] ?? '');
        rendered.add(hash);
        assert.ok(allowed.has(hash), `${route} renders an inline script (${hash}) its CSP does not allow`);
      }
      if (staticPage) {
        assert.match(
          html,
          file === 'unavailable.astro' ? /\bdata-admin-unavailable-page\b/ : /\bdata-admin-not-found-page\b/,
          route,
        );
        continue;
      }
      assert.match(html, /<astro-island\b/, `${route} renders an island`);
      assert.ok(rendered.has(island), `${route} renders the island runtime`);
      assert.ok(used.size, `${route} declares a client directive`);
      for (const name of used) assert.ok(rendered.has(bootstrap(name)), `${route} renders the ${name} bootstrap`);
    }
    assert.ok(checked >= 12, `admin pages were found (${checked})`);
  });

test('without a usable API key pages show Unavailable, and the signing page still does not exist', async (t) => {
  const server = await startBuilt('web', { PATH: process.env.PATH });
  t.after(server.stop);
  const status = async (route: string) => (await fetch(`${server.url}${route}`)).status;
  assert.equal(await status('/admin/home'), 503);
  assert.equal(await status('/admin/signing'), 404);
});
