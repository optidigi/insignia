import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectPolarisPresentation } from './polaris.mts';

test('merchant closure resolves aliases, reexports and dynamic imports', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polaris-control-'));
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@ui/*': ['src/*'] }, moduleResolution: 'Bundler', module: 'ESNext' },
      }),
    );
    await writeFile(join(root, 'src/page.astro'), '---\nimport "@ui/barrel";\n---\n<s-page />');
    await writeFile(join(root, 'src/barrel.ts'), 'export * from "./lazy";');
    await writeFile(join(root, 'src/lazy.ts'), 'export const load = () => import("./control");');
    await writeFile(
      join(root, 'src/control.ts'),
      'export const view = (element: HTMLElement) => { element.innerHTML = "<b>Save</b>"; };',
    );
    const inspect = () =>
      inspectPolarisPresentation({
        root,
        tsconfig: 'tsconfig.json',
        merchantEntries: ['src/page.astro'],
        buyerEntries: [],
      });
    assert.ok((await inspect()).violations.some((v) => v.includes('raw HTML')));
    await writeFile(join(root, 'src/control.ts'), 'export const view = () => <s-button />;');
    assert.deepEqual((await inspect()).violations, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('storefront closure rejects merchant runtime imports and pin mismatches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polaris-buyer-'));
  try {
    await writeFile(join(root, 'tsconfig.json'), '{}');
    await writeFile(join(root, 'buyer.ts'), 'export const load = () => import("@shopify/app-bridge");');
    await writeFile(
      join(root, 'layout.astro'),
      '<script src="https://cdn.shopify.com/shopifycloud/polaris-1.2.js"></script>',
    );
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@shopify/polaris-types': '1.1.0' } }),
    );
    const result = await inspectPolarisPresentation({
      root,
      tsconfig: 'tsconfig.json',
      merchantEntries: ['layout.astro'],
      buyerEntries: ['buyer.ts'],
      versionManifest: 'package.json',
      runtimeLayout: 'layout.astro',
    });
    assert.ok(result.violations.some((v) => v.includes('buyer')));
    assert.ok(result.violations.some((v) => v.includes('runtime')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspace declaration exports cannot hide authored merchant or buyer presentation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polaris-workspace-'));
  try {
    await mkdir(join(root, 'shared/src'), { recursive: true });
    await mkdir(join(root, 'shared/dist'), { recursive: true });
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@shared': ['shared/dist/index.d.ts'] },
          moduleResolution: 'Bundler',
          module: 'ESNext',
        },
      }),
    );
    await writeFile(
      join(root, 'shared/tsconfig.json'),
      JSON.stringify({ compilerOptions: { rootDir: 'src', outDir: 'dist' }, include: ['src'] }),
    );
    await writeFile(join(root, 'shared/dist/index.d.ts'), 'export declare const View: unknown;');
    await writeFile(
      join(root, 'shared/src/index.tsx'),
      'export const View = () => <div dangerouslySetInnerHTML={{__html: "<b>Raw</b>"}} />;',
    );
    await writeFile(join(root, 'entry.ts'), 'export {View} from "@shared";');
    const merchant = await inspectPolarisPresentation({
      root,
      tsconfig: 'tsconfig.json',
      merchantEntries: ['entry.ts'],
      buyerEntries: [],
    });
    assert(merchant.violations.some((value) => value.includes('raw HTML')));
    await writeFile(join(root, 'shared/src/index.tsx'), 'export const View = () => <s-button>Merchant</s-button>;');
    const buyer = await inspectPolarisPresentation({
      root,
      tsconfig: 'tsconfig.json',
      merchantEntries: [],
      buyerEntries: ['entry.ts'],
    });
    assert(buyer.violations.some((value) => value.includes('buyer')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('merchant templates cannot bypass components through raw HTML sinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polaris-html-'));
  try {
    await writeFile(join(root, 'tsconfig.json'), '{}');
    for (const source of [
      'export const view = () => <div dangerouslySetInnerHTML={{__html: "<button>Save</button>"}} />;',
      'export const view = (element: HTMLElement) => { element.innerHTML = "<button>Save</button>"; };',
      'export const view = (element: HTMLElement) => element.insertAdjacentHTML("beforeend", "<button>Save</button>");',
      'export const view = () => createElement("div", {dangerouslySetInnerHTML: {__html: "<button>Save</button>"}});',
      "export const view=<div {...{['dangerouslySetInnerHTML']:{__html:payload}}}/>;",
      "host['insertAdjacentHTML']('beforeend',payload);",
    ]) {
      await writeFile(join(root, 'view.tsx'), source);
      const result = await inspectPolarisPresentation({
        root,
        tsconfig: 'tsconfig.json',
        merchantEntries: ['view.tsx'],
        buyerEntries: [],
      });
      assert(
        result.violations.some((value) => value.includes('raw HTML')),
        source,
      );
    }
    await writeFile(join(root, 'view.astro'), '<div set:html={"<button>Save</button>"} />');
    const astro = await inspectPolarisPresentation({
      root,
      tsconfig: 'tsconfig.json',
      merchantEntries: ['view.astro'],
      buyerEntries: [],
    });
    assert(astro.violations.some((value) => value.includes('raw HTML')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
