/** Writes the currency decimals that the Rust Functions are tested against; `--check` compares instead. */
import { readFileSync, writeFileSync } from 'node:fs';
import { CURRENCY_EXPONENTS, CURRENCY_MATRIX_VERSION } from '../src/currency.ts';

const matrix = {
  version: CURRENCY_MATRIX_VERSION,
  exponents: Object.fromEntries([...CURRENCY_EXPONENTS].sort(([a], [b]) => a.localeCompare(b))),
};
const serialized = `${JSON.stringify(matrix, null, 2)}\n`;
const target = new URL('currency-matrix-v2.json', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== serialized)
    throw Error('currency-matrix-v2.json differs from production TypeScript');
} else writeFileSync(target, serialized);
