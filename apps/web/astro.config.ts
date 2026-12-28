import { fileURLToPath } from 'node:url';
import node from '@astrojs/node';
import preact from '@astrojs/preact';
import { defineConfig } from 'astro/config';

// Disables the adapter's autostart, which drops a failed bind silently. Replacing
// `serverEntrypoint` via `setAdapter` is undocumented (checked on @astrojs/node 11.1.14): re-check
// on upgrades.
const nodeAdapter = node({ mode: 'middleware' });
const serverEntrypoint = fileURLToPath(new URL('./src/server/entry.ts', import.meta.url));

// The Node adapter trusts Host and X-Forwarded-* only for these, else same-origin checks fail.
// Fixed at build time; keep in sync with each deployment's APP_URL.
export const allowedDomains = [
  { hostname: 'app.insigniacustomizer.com', protocol: 'https' },
  { hostname: 'app-staging.insigniacustomizer.com', protocol: 'https' },
  { hostname: 'insignia-app.optidigi.nl', protocol: 'https' },
];

export default defineConfig({
  output: 'server',
  security: { allowedDomains },
  publicDir: '../../frontend/admin/public',
  adapter: {
    ...nodeAdapter,
    hooks: {
      ...nodeAdapter.hooks,
      'astro:config:done': (params) =>
        nodeAdapter.hooks['astro:config:done']?.({
          ...params,
          setAdapter: (adapter) => params.setAdapter({ ...adapter, serverEntrypoint }),
        }),
    },
  },
  integrations: [
    preact(),
    {
      name: 'insignia-polaris-hydration',
      hooks: {
        'astro:config:setup': ({ addClientDirective }) => {
          addClientDirective({
            name: 'polaris',
            entrypoint: fileURLToPath(new URL('../../frontend/admin/src/shared/polaris-hydration.ts', import.meta.url)),
          });
        },
      },
    },
  ],
  server: { host: '127.0.0.1' },
  // Keep compiled page scripts external so the strict script-src policy remains valid.
  vite: {
    build: { assetsInlineLimit: (filePath) => (filePath.endsWith('.js') ? false : undefined) },
    environments: {
      client: {
        // Readable places for reported crashes (server/admin/source-place.ts). The source is public.
        build: { sourcemap: 'hidden' },
        // Only this client build loads catalogs asynchronously; SSR uses the synchronous entry.
        resolve: { conditions: ['insignia-lazy-admin-locales', 'module', 'browser', 'development|production'] },
      },
    },
  },
});
