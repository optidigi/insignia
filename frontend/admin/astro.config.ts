import { fileURLToPath } from 'node:url';
import node from '@astrojs/node';
import preact from '@astrojs/preact';
import { defineConfig } from 'astro/config';

export default defineConfig({
  output: 'server',
  adapter: node({ mode: 'standalone' }),
  integrations: [
    preact(),
    {
      name: 'insignia-polaris-hydration',
      hooks: {
        'astro:config:setup': ({ addClientDirective }) => {
          addClientDirective({
            name: 'polaris',
            entrypoint: fileURLToPath(new URL('./src/shared/polaris-hydration.ts', import.meta.url)),
          });
        },
      },
    },
  ],
  server: { host: '127.0.0.1' },
  vite: {
    // These transitive runtime dependencies otherwise become bare imports
    // in dist, where pnpm's isolated installation cannot resolve them.
    ssr: { noExternal: ['cookie', 'picomatch', 'send', 'zod', 'semver', '@noble/curves'] },
  },
});
