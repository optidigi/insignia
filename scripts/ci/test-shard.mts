import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// `node --test-shard` deals the sorted files round-robin. For the storefront that put the five slowest browser
// files in shard 3/3, which ran about twice as long as 1/3 and 2/3 and was the shard with the Firefox timeouts
// (#921). Seconds of test time per file, from passing CI run 49069740863; unlisted browser files count 5 and
// other files 1. Refresh these when one shard runs much longer than the others.
const weights: Record<string, number> = {
  'buyer-browser.test.mts': 134,
  'designer-draft-resume-browser.test.mts': 72,
  'designer-load-on-intent-browser.test.mts': 67,
  'designer-close-browser.test.mts': 63,
  'designer-focus-browser.test.mts': 46,
  'opening-prewarm-browser.test.mts': 44,
  'designer-names-browser.test.mts': 30,
  'designer-cart-refusal-browser.test.mts': 23,
  'buyer-session-tabs-browser.test.mts': 19,
  'designer-error-codes-browser.test.mts': 18,
  'theme-liquid-browser.test.mts': 16,
  'theme-integration-browser.test.mts': 14,
  'acceptance-recovery-browser.test.mts': 11,
  'selected-designer-browser.test.mts': 10,
};

export function weightOf(file: string) {
  const name = basename(file);
  return weights[name] ?? (name.includes('browser') ? 5 : 1);
}

/** Files of shard `index` (1-based) of `total`, heaviest first: each file goes to the lightest shard so far. */
export function shardFiles(files: string[], index: number, total: number) {
  if (!Number.isInteger(total) || total < 1 || !Number.isInteger(index) || index < 1 || index > total)
    throw new Error(`Invalid shard ${index}/${total}`);
  const loads: number[] = Array.from({ length: total }, () => 0);
  const ordered = [...new Set(files)].sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));
  return ordered.filter((file) => {
    const target = loads.indexOf(Math.min(...loads));
    loads[target] = (loads[target] ?? 0) + weightOf(file);
    return target === index - 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [shard = '', ...files] = process.argv.slice(2);
  const match = /^(\d+)\/(\d+)$/.exec(shard);
  if (!match || files.length === 0) throw new Error('Usage: node scripts/ci/test-shard.mts <i/n> <test file>...');
  const selected = shardFiles(files, Number(match[1]), Number(match[2]));
  if (selected.length === 0) throw new Error(`Shard ${shard} selected no test files`);
  process.stdout.write(`${selected.join('\n')}\n`);
}
