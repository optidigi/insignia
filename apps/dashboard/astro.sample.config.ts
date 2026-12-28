import { defineConfig } from 'astro/config';
import { shared } from './astro.config.ts';

/** The screens with made-up stores, without a login or a database: `pnpm dev:dashboard`. Never deployed. */
export default defineConfig({
  ...shared('sample'),
  outDir: './dist-sample',
  // Astro takes the address for `localhost` unless it may believe the browser. Then it refuses our own forms.
  security: { allowedDomains: [{ hostname: '127.0.0.1' }, { hostname: 'localhost' }] },
});
