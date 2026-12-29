import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const root = new URL('..', import.meta.url).pathname;
export type App = { base: string; log: () => string; stop: () => Promise<void> };

/** Builds the dashboard and runs it on a free port. */
export async function startApp(config: string, env: Record<string, string> = {}): Promise<App> {
  // Inside the app, because the sample build finds its packages from there.
  const folder = await mkdtemp(join(root, 'dist-sample-test-'));
  const remove = () => rm(folder, { recursive: true, force: true });
  try {
    const astro = join(root, 'node_modules/astro/bin/astro.mjs');
    await promisify(execFile)(process.execPath, [astro, 'build', '--config', config, '--outDir', folder], {
      cwd: root,
    });
  } catch (error) {
    await remove();
    throw error;
  }
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as { port: number };
  free.close();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [join(folder, 'server/entry.mjs')], {
    env: { ...process.env, ...env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let said = '';
  server.stderr.on('data', (text) => {
    said += text;
  });
  const stop = async () => {
    server.kill();
    await remove();
  };
  for (let tries = 0; tries < 100; tries++) {
    if (await fetch(base).catch(() => null)) return { base, log: () => said, stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop();
  throw new Error('The dashboard did not start');
}
