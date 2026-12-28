import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { errorCode, object, required } from './validation.mts';
import { workspaceOutputs } from './workspace-outputs.mts';

const root = resolve(import.meta.dirname, '../..');

/** The dashboard's own command: alone in its folder, without a login, and without the made-up stores of its sample. */
async function dashboardStaysClosed(directory: string, port: number) {
  const moved = join(dirname(dirname(directory)), 'dashboard-alone');
  renameSync(directory, moved);
  const names = readdirSync(moved, { recursive: true, encoding: 'utf8' }).filter((name) =>
    /\.(mjs|js|html)$/.test(name),
  );
  assert.ok(names.includes('server/entry.mjs'));
  for (const name of names)
    assert.doesNotMatch(readFileSync(join(moved, name), 'utf8'), /Made-up data|-sample\.myshopify\.com/, name);
  const migrations = readdirSync(join(root, 'packages/database/migrations')).sort();
  const newest = required(required(migrations.at(-1)).split('_')[0]);
  assert.ok(names.some((name) => readFileSync(join(moved, name), 'utf8').includes(newest)));
  const address = `http://127.0.0.2:${port}`;
  const settings = {
    INSIGNIA_DASHBOARD_ACCESS_TEAM: 'example.cloudflareaccess.com',
    INSIGNIA_DASHBOARD_ACCESS_AUDIENCE: 'a'.repeat(64),
    INSIGNIA_DASHBOARD_OPERATORS: 'owner@example.com',
    INSIGNIA_DASHBOARD_ORIGIN: 'https://dashboard.example.com',
    DATABASE_URL: 'postgresql://insignia_dashboard@127.0.0.2:9/none',
  };
  try {
    for (const [env, status] of [
      [{}, 503],
      [settings, 403],
    ] as const) {
      const dashboard = spawn(process.execPath, [join(moved, 'server/entry.mjs')], {
        cwd: moved,
        env: { PATH: process.env.PATH, NODE_ENV: 'production', HOST: '127.0.0.2', PORT: String(port), ...env },
        stdio: 'ignore',
      });
      try {
        let live: Response | undefined;
        for (let attempt = 0; attempt < 100 && !live; attempt++) {
          assert.equal(dashboard.exitCode, null);
          live = await fetch(`${address}/live`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
          if (!live) await delay(100);
        }
        assert.deepEqual(await live?.json(), { status: 'live' });
        for (const path of ['/', '/?sample=busy', '/merchants', '/change?action=retry&problem=x', '/nothing'])
          for (const cookie of ['', 'sample=busy']) {
            const page = await fetch(address + path, { headers: { cookie } });
            assert.equal(page.status, status, path);
            assert.equal(page.headers.get('cache-control'), 'no-store');
            assert.match(required(page.headers.get('content-security-policy')), /default-src 'none'/);
            assert.doesNotMatch(await page.text(), /<html/);
          }
      } finally {
        const stopped = new Promise((done) => dashboard.once('exit', done));
        dashboard.kill('SIGTERM');
        await stopped;
      }
    }
  } finally {
    renameSync(moved, directory);
  }
}

test('current compiled web package survives relocation and serves HTTP on the configured interface and port', {
  timeout: 180_000,
}, async () => {
  const suppliedPackage = process.env.M5_WEB_PACKAGE && resolve(process.env.M5_WEB_PACKAGE);
  const scratch = mkdtempSync(join(suppliedPackage ? dirname(suppliedPackage) : tmpdir(), 'insignia-web-package-'));
  const destination = suppliedPackage || join(scratch, 'original');
  const relocated = join(scratch, 'relocated');
  let moved = false;
  let server: import('node:child_process').ChildProcess | undefined;
  try {
    if (!suppliedPackage) {
      const packaged = spawnSync('bash', ['scripts/runtime/build-web.sh', destination], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(packaged.status, 0, packaged.stderr + packaged.stdout);
    }
    renameSync(destination, relocated);
    moved = true;
    assert.deepEqual(
      readFileSync(join(relocated, 'dist/server/entry.mjs')),
      readFileSync(join(root, 'apps/web/dist/server/entry.mjs')),
    );
    for (const name of readdirSync(join(root, 'packages/database/migrations'))) {
      assert.deepEqual(
        readFileSync(join(relocated, 'migrations', name)),
        readFileSync(join(root, 'packages/database/migrations', name)),
      );
    }
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        if (lstatSync(path).isSymbolicLink()) {
          assert.ok(!relative(relocated, realpathSync(path)).startsWith('..'), `Escaped package: ${path}`);
        } else if (lstatSync(path).isDirectory()) walk(path);
      }
    };
    walk(relocated);
    assert.deepEqual(readdirSync(relocated).sort(), [
      'dashboard',
      'dist',
      'migrations',
      'node_modules',
      'package.json',
    ]);
    for (const name of readdirSync(join(relocated, 'node_modules/.pnpm'))) {
      const scope = join(relocated, 'node_modules/.pnpm', name, 'node_modules/@insignia');
      if (!existsSync(scope)) continue;
      try {
        for (const child of readdirSync(scope)) {
          const directory = realpathSync(join(scope, child));
          const outputs = workspaceOutputs(object(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))));
          assert.ok(
            readdirSync(directory).every((entry) => [...outputs, 'node_modules', 'package.json'].includes(entry)),
          );
          assert.ok(!existsSync(join(directory, 'src')) && !existsSync(join(directory, 'examples')));
        }
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    }
    const imported = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { shopifyApi } from '@shopify/shopify-api'; import {createAdminTranslator} from '@insignia/ui-localization/admin'; import {createCustomerTranslator} from '@insignia/ui-localization/customer'; import {containFit} from '@insignia/ui-visualizer/geometry'; if ([shopifyApi,createAdminTranslator,createCustomerTranslator,containFit].some(value => typeof value !== 'function')) process.exit(1)",
      ],
      { cwd: relocated, encoding: 'utf8', env: { PATH: process.env.PATH } },
    );
    assert.equal(imported.status, 0, imported.stderr);
    const portProbe = createServer();
    await new Promise<void>((resolvePort) => portProbe.listen(0, '127.0.0.2', resolvePort));
    const probeAddress = portProbe.address();
    assert(probeAddress && typeof probeAddress !== 'string');
    const port = probeAddress.port;
    await new Promise((close) => portProbe.close(close));
    await dashboardStaysClosed(join(relocated, 'dashboard'), port);
    let logs = '';
    server = spawn(process.execPath, ['dist/server/entry.mjs'], {
      cwd: relocated,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        HOST: '127.0.0.2',
        PORT: String(port),
        SHOPIFY_CLIENT_ID: '11111111111111111111111111111111',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    required(server.stdout).on('data', (data) => {
      logs += data;
    });
    required(server.stderr).on('data', (data) => {
      logs += data;
    });
    let response: Response | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      assert.equal(server.exitCode, null, logs);
      try {
        response = await fetch(`http://127.0.0.2:${port}/live`, { signal: AbortSignal.timeout(1000) });
        break;
      } catch {
        await delay(100);
      }
    }
    assert.ok(response, logs);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'live' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    // The shell can be healthy while an externalized server dependency is absent.
    const unavailable = await fetch(`http://127.0.0.2:${port}/api/admin/products`);
    assert.equal(unavailable.status, 503, 'Cold admin API must reach its configured-unavailable guard');
    assert.equal(object(await unavailable.json()).error, 'Admin service unavailable');
    for (const route of [
      '/admin/home',
      '/admin/products',
      '/admin/products/111/config',
      '/admin/methods',
      '/admin/settings/translations',
    ]) {
      const page = await fetch(`http://127.0.0.2:${port}${route}?apiKey=22222222222222222222222222222222`);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('cache-control'), 'private, no-store');
      assert.ok(
        required(page.headers.get('content-security-policy')).includes('frame-ancestors https://admin.shopify.com'),
      );
      const html = await page.text();
      assert.ok(html.includes('<meta name="shopify-api-key" content="11111111111111111111111111111111">'));
      assert.ok(
        !html.includes('22222222222222222222222222222222'),
        `${route}: browser input must not supply the client key`,
      );
      assert.match(html, /shopifycloud\/polaris-2\.0\.js/);
      if (route.endsWith('/config')) assert.match(html, /component-url="[^"]*SelectedProductContainer/);
      for (const match of html.matchAll(/(?:src|href|component-url|renderer-url)="(\/_astro\/[^"#]+)"/g)) {
        const asset = await fetch(`http://127.0.0.2:${port}${match[1]}`);
        assert.equal(asset.status, 200, `Packaged route asset missing: ${match[1]}`);
        const bytes = await asset.text();
        assert.doesNotMatch(
          bytes,
          /\/__preview\/(?:catalog|methods|upload)/,
          'Production UI must not contain demo transport',
        );
      }
    }
    const artworkPage = await fetch(`http://127.0.0.2:${port}/artwork-upload`);
    assert.equal(artworkPage.status, 200);
    const artworkHtml = await artworkPage.text();
    const artworkAssets = [...artworkHtml.matchAll(/(?:src|href)="(\/_astro\/[^"#]+)"/g)];
    assert.ok(
      artworkAssets.some((match) => match[1]?.endsWith('.js')),
      'Selected Designer must have its own built script',
    );
    for (const match of artworkAssets) {
      const asset = await fetch(`http://127.0.0.2:${port}${match[1]}`);
      assert.equal(asset.status, 200, `Designer artifact missing: ${match[1]}`);
      assert.doesNotMatch(await asset.text(), /\/__preview\/(?:catalog|methods|upload)|src\/scenarios/);
    }
    await assert.rejects(fetch(`http://127.0.0.1:${port}/live`, { signal: AbortSignal.timeout(1000) }));
    for (const key of [undefined, '<malformed>']) {
      const stopped = new Promise((done) => required(server).once('exit', done));
      server.kill('SIGTERM');
      await stopped;
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        HOST: '127.0.0.2',
        PORT: String(port),
      };
      if (key !== undefined) env.SHOPIFY_CLIENT_ID = key;
      server = spawn(process.execPath, ['dist/server/entry.mjs'], { cwd: relocated, env, stdio: 'ignore' });
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        assert.equal(server.exitCode, null);
        try {
          ready = (await fetch(`http://127.0.0.2:${port}/live`, { signal: AbortSignal.timeout(1000) })).ok;
          if (ready) break;
        } catch {}
        await delay(100);
      }
      assert.ok(ready, 'Invalid admin configuration must not hide process health');
      for (const route of ['/admin/products', '/admin/products/111/config']) {
        const page = await fetch(`http://127.0.0.2:${port}${route}?apiKey=22222222222222222222222222222222`);
        assert.equal(page.status, 503);
        assert.equal(page.headers.get('cache-control'), 'private, no-store');
        assert.ok(
          required(page.headers.get('content-security-policy')).includes('frame-ancestors https://admin.shopify.com'),
        );
        assert.match(required(page.headers.get('content-type')), /^text\/html/);
        const html = await page.text();
        assert.match(html, /<s-page[^>]*heading="Application unavailable"/);
        assert.match(html, /<s-banner[^>]*tone="critical"[^>]*heading="Insignia could not open"/);
        assert.match(
          html,
          /<s-button\b[^>]*href="https:\/\/admin\.shopify\.com"[^>]*target="_top"[^>]*>Return to Shopify Admin<\/s-button>/,
        );
        assert.match(html, /shopifycloud\/polaris-2\.0\.js/);
        assert.match(html, /<html\b[^>]*data-admin-ready="true"/);
        assert.doesNotMatch(html, /shopify-api-key|shopifycloud\/app-bridge|<s-app-nav|id="admin-route-skeleton"/);
        assert.ok(
          !html.includes('22222222222222222222222222222222'),
          `${route}: browser input must not supply a client key`,
        );
      }
    }
  } finally {
    if (server && server.exitCode === null) {
      const stopped = new Promise((done) => required(server).once('exit', done));
      server.kill('SIGTERM');
      await stopped;
    }
    if (suppliedPackage && moved) renameSync(relocated, suppliedPackage);
    rmSync(scratch, { recursive: true, force: true });
  }
});
