import preact from '@astrojs/preact';
import { defineConfig } from 'astro/config';

export default defineConfig({
  integrations: [preact()],
  server: { host: '127.0.0.1', port: 4690 },
  // nginx serves /privacy from privacy.html.
  trailingSlash: 'never',
  build: { format: 'file' },
  // The default drops the space at a line break before a link or strong word.
  compressHTML: true,
  devToolbar: { enabled: false },
});
