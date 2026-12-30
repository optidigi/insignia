import { createHash } from 'node:crypto';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

process.chdir(import.meta.dirname);
const options = { bundle: true, jsx: 'automatic', jsxImportSource: 'preact', minify: true } as const;
rmSync('dist', { recursive: true, force: true });
cpSync('public', 'dist', { recursive: true });
const browser = await build({
  ...options,
  write: false,
  entryPoints: [
    'src/landing.tsx',
    'src/designer.tsx',
    'src/navigation.tsx',
    'src/site.css',
    { in: 'src/designer-frame.css', out: 'designer' },
  ],
  outdir: 'dist',
  external: ['/assets/*'],
});
// Cloudflare lets browsers keep scripts and styles for hours, so their addresses change with their contents.
const hash = createHash('sha256');
for (const file of browser.outputFiles) hash.update(file.contents);
const version = hash.digest('hex').slice(0, 10);
const write = (file: string, text: string) => writeFileSync(file, text.replaceAll('__BUILD__', version));
for (const file of browser.outputFiles) write(file.path, file.text);

// Render the same components to static HTML. Keep the Designer out of the landing bundle.
const server = await build({
  ...options,
  entryPoints: ['src/render.tsx'],
  platform: 'node',
  format: 'esm',
  write: false,
});
const { pageHtml, pathsFor }: typeof import('./src/render') = await import(
  'data:text/javascript;base64,' + Buffer.from(server.outputFiles[0].contents).toString('base64')
);
for (const lang of ['en', 'nl']) {
  for (const page of ['home', 'privacy', 'terms', 'support'] as const) {
    const path = pathsFor(lang)[page];
    const file = (path === '/' ? '/index' : path) + '.html';
    const article = ['privacy', 'terms'].includes(page) ? readFileSync('public' + file, 'utf8') : null;
    write('dist' + file, pageHtml(page, lang, article));
  }
}
