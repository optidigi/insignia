import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { defaultClientConditions, defineConfig } from 'vite';

// Theme schema JavaScript is classic: resolve modules beside this asset on the theme CDN. Load
// Insignia at once only where the page needs it, else after `load` when idle. A Customise button
// stays dead without the entry, hence the alert.
const needsInsigniaNow = [
  `window.Shopify?.designMode`,
  `location.hash==='#insignia-preview'`,
  `document.querySelector('insignia-buyer,insignia-theme-integration[known-required],insignia-cart-repair:not([cart-clean])')`,
  `document.querySelector('insignia-theme-integration:not([auto-placement="false"])')&&document.querySelector('form[action*="cart/add"],quick-add-component,sticky-add-to-cart,quick-add-modal,modal-opener')`,
].join('||');
const bootstrap = `(()=>{const script=document.currentScript||Array.from(document.scripts).findLast(s=>{try{return new URL(s.src).pathname.endsWith('/insignia-storefront.js')}catch{return false}});if(!script?.src)return;const entry=new URL('insignia-element.js',script.src);let started=false;const start=()=>{if(started)return;started=true;void import(entry.href).catch(()=>{for(const buyer of document.querySelectorAll('insignia-buyer:not(:defined)')){if(buyer.querySelector('[data-insignia-unavailable]'))continue;const notice=document.createElement('p');notice.setAttribute('role','alert');notice.setAttribute('data-insignia-unavailable','');notice.textContent=buyer.getAttribute('unavailable-message');buyer.append(notice)}window.dispatchEvent(new CustomEvent('insignia-load-error',{detail:{code:'ASSET_UNAVAILABLE'}}))})};const idle=()=>typeof requestIdleCallback==='function'?requestIdleCallback(start,{timeout:2000}):setTimeout(start,0);const decide=()=>{if(${needsInsigniaNow})return start();setTimeout(start,5000);if(document.readyState==='complete')idle();else addEventListener('load',idle,{once:true})};if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',decide,{once:true});else decide()})();`;

const fontsourceCss = createRequire(resolve(import.meta.dirname, '../../frontend/designer/package.json')).resolve(
  '@fontsource-variable/inter/index.css',
);
const fontsource = /\/@fontsource-variable\/inter\/index\.css$/;
const fontStylesheets = {
  'insignia-designer-font-latin.css': ['latin'],
  'insignia-designer-font-other.css': ['latin-ext', 'greek', 'greek-ext', 'cyrillic', 'cyrillic-ext', 'vietnamese'],
};

const customerChunkLanguages = ['de', 'es', 'fr', 'it', 'nl'];

const openPathModules = [
  '/src/designer/modal.ts',
  '/src/buyer.ts',
  '/src/designer/controller.ts',
  '/src/designer/frame-host.ts',
];

export default defineConfig({
  resolve: { conditions: ['insignia-lazy-customer-locales', ...defaultClientConditions] },
  plugins: [
    {
      // Shopify's CLI deploys no .woff2, and base64 faces must not block the main stylesheet, so
      // two font stylesheets carry them. Latin loads with the Designer, the rest after.
      name: 'insignia-designer-fonts',
      enforce: 'pre',
      load(id) {
        return fontsource.test(id) ? '' : null;
      },
      async generateBundle() {
        const css = await readFile(fontsourceCss, 'utf8');
        const faces = new Map(
          [...css.matchAll(/\/\* inter-([a-z-]+)-wght-normal \*\/\s*(@font-face\s*\{[^}]*\})/g)].map(
            ([, subset = '', face = '']) => [subset, face],
          ),
        );
        const assigned = Object.values(fontStylesheets).flat();
        if (faces.size !== assigned.length || assigned.some((subset) => !faces.has(subset)))
          throw new Error(`Inter subsets changed: ${[...faces.keys()]}`);
        for (const [fileName, subsets] of Object.entries(fontStylesheets)) {
          const rules = await Promise.all(
            subsets.map(async (subset) => {
              const face = faces.get(subset) ?? '';
              const file = /url\(\.\/(files\/[^)]+\.woff2)\)/.exec(face)?.[1];
              if (!file) throw new Error(`Inter ${subset} face has no file`);
              const data = (await readFile(resolve(dirname(fontsourceCss), file))).toString('base64');
              return face.replace(/url\([^)]+\)/, `url(data:font/woff2;base64,${data})`);
            }),
          );
          this.emitFile({ type: 'asset', fileName, source: `${rules.join('\n')}\n` });
        }
      },
    },
    {
      // Lets intent or a click fetch the Designer's dynamic-import chain in parallel.
      name: 'insignia-open-path-chunks',
      generateBundle(_options, bundle) {
        const chunks = new Map(
          Object.values(bundle)
            .filter((item) => item.type === 'chunk')
            .map((chunk) => [chunk.fileName, chunk]),
        );
        const closure = (roots: string[]) => {
          const seen = new Set<string>();
          const visit = (fileName: string) => {
            if (seen.has(fileName)) return;
            seen.add(fileName);
            for (const imported of chunks.get(fileName)?.imports ?? []) visit(imported);
          };
          for (const root of roots) visit(root);
          return seen;
        };
        const roots = [...chunks.values()]
          .filter(
            (chunk) =>
              chunk.fileName === 'insignia-designer-frame.js' ||
              openPathModules.some((path) => chunk.moduleIds.some((id) => id.endsWith(path))),
          )
          .map((chunk) => chunk.fileName);
        for (const path of openPathModules)
          if (![...chunks.values()].some((chunk) => chunk.moduleIds.some((id) => id.endsWith(path))))
            throw new Error(`Open path module not built: ${path}`);
        const eager = closure(['insignia-element.js']);
        const files = [...closure(roots)].filter((fileName) => !eager.has(fileName)).sort();
        const locales = Object.fromEntries(
          [...chunks.values()].flatMap((chunk) => {
            const language = chunk.moduleIds
              .map((id) => /\/catalogs\/customer-([a-z]{2})\.js$/.exec(id)?.[1])
              .find((value) => value && value !== 'en');
            return language ? [[language, chunk.fileName]] : [];
          }),
        );
        if (Object.keys(locales).sort().join() !== customerChunkLanguages.join())
          throw new Error(`Customer language chunks changed: ${Object.keys(locales)}`);
        const element = chunks.get('insignia-element.js');
        // A build given this config object also loads this file, so the hook can run twice on one
        // bundle.
        for (const [placeholder, value] of [
          ['__INSIGNIA_OPEN_PATH_CHUNKS__', files],
          ['__INSIGNIA_LOCALE_CHUNKS__', locales],
        ] as const) {
          const literal = JSON.stringify(JSON.stringify(value));
          if (element?.code.includes(literal)) continue;
          const token = new RegExp(`(["'])${placeholder}\\1`, 'g');
          if (!element || element.code.match(token)?.length !== 1) throw new Error(`${placeholder} not found`);
          element.code = element.code.replace(token, literal);
        }
      },
    },
    {
      name: 'insignia-theme-bootstrap',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'insignia-storefront.js', source: bootstrap });
      },
    },
  ],
  build: {
    lib: {
      entry: {
        element: resolve(import.meta.dirname, 'src/element.tsx'),
        designer: resolve(import.meta.dirname, 'src/designer/frame.tsx'),
      },
      formats: ['es'],
      fileName: (_format, name) => (name === 'designer' ? 'insignia-designer-frame.js' : 'insignia-element.js'),
      cssFileName: 'insignia-designer',
    },
    rolldownOptions: {
      output: {
        chunkFileNames: 'insignia-[name]-[hash].js',
        assetFileNames: (asset) =>
          asset.names.some((name) => name.endsWith('.css'))
            ? 'insignia-designer.css'
            : 'insignia-[name]-[hash][extname]',
      },
    },
    minify: true,
  },
});
