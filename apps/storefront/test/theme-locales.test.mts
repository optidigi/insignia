import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Buyer-facing storefront copy and merchant-facing theme editor schema copy shipped with the theme app extension.
const localesDirectory = new URL('../../../extensions/insignia-theme/locales/', import.meta.url);
const blocksDirectory = new URL('../../../extensions/insignia-theme/blocks/', import.meta.url);
const schemaLanguages = ['nl', 'de', 'fr', 'es', 'it'];

function messages(value: unknown, prefix = ''): Map<string, string> {
  const leaves = new Map<string, string>();
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'string') leaves.set(path, child);
    else for (const [leafPath, leaf] of messages(child, path)) leaves.set(leafPath, leaf);
  }
  return leaves;
}

async function catalog(file: string): Promise<Map<string, string>> {
  return messages(JSON.parse(await readFile(new URL(file, localesDirectory), 'utf8')));
}

test('every theme storefront locale has exactly the English keys', async () => {
  const source = [...(await catalog('en.default.json')).keys()].sort();
  const files = (await readdir(localesDirectory)).filter((file) => file.endsWith('.json') && !file.includes('schema'));
  for (const file of files) assert.deepEqual([...(await catalog(file)).keys()].sort(), source, file);
});

test('English theme copy uses US spelling, and the default Customize label is the US one', async () => {
  // The English UI catalogs say "Customize", "color" and "customization"; the theme copy must match them.
  const british = /\b(customis|personalis|colour|catalogue|cancell(?!ation))/i;
  for (const file of ['en.default.json', 'en.default.schema.json']) {
    const offending = [...(await catalog(file))].filter(([, text]) => british.test(text));
    assert.deepEqual(offending, [], file);
  }
  assert.equal((await catalog('en.default.json')).get('insignia.customise'), 'Customize');
});

test('German theme copy addresses the buyer and the merchant formally (Sie)', async () => {
  const informal = /\b(du|dich|dir|dein(e|en|em|er|es)?)\b/i;
  for (const file of ['de.json', 'de.schema.json']) {
    const offending = [...(await catalog(file))].filter(([, text]) => informal.test(text));
    assert.deepEqual(offending, [], file);
  }
});

async function blockSchemas(): Promise<Map<string, unknown>> {
  const schemas = new Map<string, unknown>();
  for (const file of (await readdir(blocksDirectory)).filter((name) => name.endsWith('.liquid'))) {
    const source = await readFile(new URL(file, blocksDirectory), 'utf8');
    const match = /\{%\s*schema\s*%\}([\s\S]*?)\{%\s*endschema\s*%\}/.exec(source);
    assert.ok(match?.[1], file);
    schemas.set(file, JSON.parse(match[1]));
  }
  return schemas;
}

function references(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string' && value.startsWith('t:')) found.add(value.slice(2));
  else if (Array.isArray(value)) for (const child of value) references(child, found);
  else if (value && typeof value === 'object') for (const child of Object.values(value)) references(child, found);
  return found;
}

test('theme editor schema copy is translated for every shipped language with exactly the English keys', async () => {
  const source = await catalog('en.default.schema.json');
  const files = (await readdir(localesDirectory)).filter((file) => file.endsWith('.schema.json')).sort();
  assert.deepEqual(files, ['en.default.schema.json', ...schemaLanguages.map((l) => `${l}.schema.json`)].sort());
  for (const language of schemaLanguages) {
    const target = await catalog(`${language}.schema.json`);
    assert.deepEqual([...target.keys()].sort(), [...source.keys()].sort(), language);
    for (const [key, text] of target) assert.ok(text.trim(), `${language}: ${key}`);
  }
});

test('block schemas show only translated text, and every key they use exists', async () => {
  const source = await catalog('en.default.schema.json');
  const used = new Set<string>();
  for (const [file, schema] of await blockSchemas()) {
    const { name, settings } = schema as { name: string; settings: Record<string, unknown>[] };
    assert.match(name, /^t:/, file);
    for (const setting of settings)
      for (const field of ['label', 'info', 'content'])
        if (field in setting) assert.match(String(setting[field]), /^t:/, `${file} ${String(setting.id)} ${field}`);
    for (const option of settings.flatMap((setting) => (setting.options ?? []) as { label: string }[]))
      assert.match(option.label, /^t:/, file);
    for (const key of references(schema)) {
      assert.ok(source.has(key), `${file}: ${key}`);
      used.add(key);
    }
  }
  assert.deepEqual(
    [...source.keys()].filter((key) => !used.has(key)),
    [],
    'unused schema keys',
  );
});

test('block and embed names fit the 25-character theme editor limit in every language', async () => {
  const names = [...(await blockSchemas()).values()].map((schema) => (schema as { name: string }).name.slice(2));
  for (const file of ['en.default.schema.json', ...schemaLanguages.map((l) => `${l}.schema.json`)]) {
    const target = await catalog(file);
    for (const key of names) assert.ok([...(target.get(key) ?? '')].length <= 25, `${file}: ${target.get(key)}`);
  }
});
