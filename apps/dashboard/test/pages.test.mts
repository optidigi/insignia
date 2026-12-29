import assert from 'node:assert/strict';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

/** The pages themselves, built as `pnpm dev:dashboard` does and asked as a browser would. */
const app = new URL('..', import.meta.url).pathname;
let folder: string;
let server: ChildProcess;
let base: string;

before(async () => {
  // Inside the app, because the sample build finds its packages from there.
  folder = await mkdtemp(join(app, 'dist-sample-test-'));
  const astro = join(app, 'node_modules/astro/bin/astro.mjs');
  await promisify(execFile)(
    process.execPath,
    [astro, 'build', '--config', 'astro.sample.config.ts', '--outDir', folder],
    { cwd: app },
  );
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as { port: number };
  free.close();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(folder, 'server/entry.mjs')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: 'ignore',
  });
  for (let tries = 0; tries < 100; tries++) {
    if (await fetch(base).catch(() => null)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The sample did not start');
});
after(async () => {
  server?.kill();
  await rm(folder, { recursive: true, force: true });
});

const ask = async (sample: string, path: string, form?: Record<string, string>) => {
  const response = await fetch(base + path, {
    redirect: 'manual',
    headers: { cookie: `sample=${sample}`, ...(form && { origin: base }) },
    ...(form && { method: 'POST', body: new URLSearchParams(form) }),
  });
  return { status: response.status, to: response.headers.get('location'), html: await response.text() };
};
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
  const form = { version: version((await ask('busy', mark)).html), reason: 'Ours' };
  assert.equal((await ask('busy', mark, form)).status, 303);
  const second = await ask('busy', mark, form);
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

test('Analytics stays useful without PostHog, and before the first merchant leads to the test stores', async () => {
  const stopped = (await ask('stopped', '/analytics')).html;
  assert.match(stopped, /PostHog doesn’t answer now/);
  assert.match(stopped, /Stuck longest/);
  const launch = (await ask('launch', '/analytics?days=7')).html;
  assert.match(launch, /No merchants yet/);
  assert.match(launch, /Our own 25 test stores/);
  assert.match(launch, /href="\/analytics\?days=7&#38;stores=test"|href="\/analytics\?days=7&amp;stores=test"/);
  const own = (await ask('launch', '/analytics?stores=test')).html;
  assert.match(own, /Only our own test stores/);
  assert.match(own, /Busiest stores/);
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
