import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import node from '@astrojs/node';
import tailwind from '@tailwindcss/vite';
import type { AstroUserConfig } from 'astro';
import { defineConfig } from 'astro/config';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** Which data the screens get is decided by the build, so no setting or address can bring the sample into this one. */
export const shared = (source: 'live' | 'sample') =>
  ({
    output: 'server',
    adapter: node({ mode: 'standalone' }),
    server: { host: '127.0.0.1', port: 4680 },
    // The Content-Security-Policy allows files of our own only.
    build: { inlineStylesheets: 'never' },
    devToolbar: { enabled: false },
    vite: {
      plugins: [tailwind()],
      build: { assetsInlineLimit: 0 },
      resolve: { alias: { '#source': file(`./src/${source}/enter.ts`) } },
      define: { __SAMPLE__: JSON.stringify(source === 'sample') },
    },
  }) satisfies AstroUserConfig;

const base = shared('live');
const commit = () =>
  process.env.GITHUB_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: file('.'), encoding: 'utf8' }).trim();

export default defineConfig({
  ...base,
  // Behind the proxies Astro sees http and its own port. `live/enter.ts` compares with the public address instead.
  security: { checkOrigin: false },
  vite: {
    ...base.vite,
    // One folder that runs on its own, so the web image can carry it. `pg` asks for pg-native only when told to.
    ssr: { noExternal: true, external: ['pg-native'] },
    define: {
      ...base.vite.define,
      __COMMIT__: JSON.stringify(commit()),
      __MIGRATIONS__: JSON.stringify(
        readdirSync(file('../../packages/database/migrations'))
          .filter((name) => name.endsWith('.sql'))
          .map((name) => name.split('_')[0])
          .sort(),
      ),
    },
  },
});
