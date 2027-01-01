import { readFile, writeFile } from 'node:fs/promises';
import preact from '@astrojs/preact';
import type { AstroIntegration } from 'astro';
import { defineConfig } from 'astro/config';

/** Names the scripts of the interactive parts in the head, so that they load in one step instead of two. */
const preloadScripts: AstroIntegration = {
  name: 'preload-scripts',
  hooks: {
    'astro:build:done': async ({ dir, pages }) => {
      for (const { pathname } of pages) {
        const page = new URL((pathname || 'index') + '.html', dir);
        const html = await readFile(page, 'utf8');
        const files = new Set(
          Array.from(
            html.matchAll(/(?:(?:component|renderer)-url|type="module" src)="\/([^"]+)"/g),
            ([, file]) => file,
          ),
        );
        for (const file of files) {
          const script = await readFile(new URL(file, dir), 'utf8');
          for (const [, name] of script.matchAll(/(?:from|import)"\.\/([^"]+)"/g)) files.add('_astro/' + name);
        }
        const links = Array.from(files, (file) => `<link rel="modulepreload" href="/${file}">`).join('');
        await writeFile(page, html.replace('</head>', links + '</head>'));
      }
    },
  },
};

export default defineConfig({
  integrations: [preact(), preloadScripts],
  server: { host: '127.0.0.1', port: 4690 },
  // nginx serves /privacy from privacy.html.
  trailingSlash: 'never',
  build: { format: 'file' },
  // The default drops the space at a line break before a link or strong word.
  compressHTML: true,
  devToolbar: { enabled: false },
});
