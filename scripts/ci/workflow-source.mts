import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The workflow tests run before anything is installed, so they read the YAML as text.

export const root = resolve(import.meta.dirname, '../..');
export const workflowSource = (name: 'ci' | 'images' | 'release') =>
  readFileSync(resolve(root, `.github/workflows/${name}.yml`), 'utf8');

export function stepsOf(source: string, job: string) {
  const start = source.indexOf(`\n  ${job}:\n`);
  assert.ok(start >= 0, `missing job ${job}`);
  const next = source.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  const block = next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
  return {
    block,
    steps: block
      .slice(block.indexOf('    steps:\n'))
      .split(/(?=^ {6}- )/m)
      .slice(1),
  };
}
/** The `run: |` script of the named step, as the runner gets it (indentation kept; bash ignores it). */
export function runOf(source: string, step: string) {
  const at = source.indexOf(`- name: ${step}\n`);
  assert.ok(at >= 0, `missing step ${step}`);
  const marker = '        run: |\n';
  const body = source.slice(source.indexOf(marker, at) + marker.length);
  const lines: string[] = [];
  for (const line of body.split('\n')) {
    if (line.trim() && !line.startsWith('          ')) break;
    lines.push(line);
  }
  return lines.join('\n');
}
