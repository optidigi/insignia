import { defineConfig } from 'astro/config';
import { shared } from './astro.config.ts';

/** The screens with made-up stores, without a login or a database: `pnpm dev:dashboard`. Never deployed. */
export default defineConfig({ ...shared('sample'), outDir: './dist-sample' });
