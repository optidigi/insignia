import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('packages.microsoft.com apt sources are disabled, whatever their format, and others are left alone', () => {
  const apt = mkdtempSync(join(tmpdir(), 'insignia-apt-'));
  try {
    const dir = join(apt, 'sources.list.d');
    mkdirSync(dir);
    const files = {
      'microsoft-prod.list':
        'deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n',
      'azure-cli.sources': 'Types: deb\nURIs: https://packages.microsoft.com/repos/azure-cli/\nSuites: resolute\n',
      'ubuntu.sources': 'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\nSuites: resolute\n',
      'other.list':
        '# deb https://packages.microsoft.com/repos/edge stable main\ndeb https://example.invalid stable main\n',
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const repair = () =>
      execFileSync('bash', [join(root, 'scripts/ci/repair-apt-sources.sh'), apt], { encoding: 'utf8' });

    const output = repair();
    for (const name of ['microsoft-prod.list', 'azure-cli.sources'] as const) {
      assert.ok(output.includes(`::notice::disabled ${join(dir, name)} `), output);
      assert.throws(() => readFileSync(join(dir, name)), /ENOENT/);
      assert.equal(readFileSync(join(dir, `${name}.disabled`), 'utf8'), files[name]);
    }
    for (const name of ['ubuntu.sources', 'other.list'] as const) {
      assert.equal(readFileSync(join(dir, name), 'utf8'), files[name]);
    }
    // Nothing left to disable: no output, no change.
    assert.equal(repair(), '');
  } finally {
    rmSync(apt, { recursive: true, force: true });
  }
});

test('a runner with an empty Ubuntu apt source gets it back, and a configured source is left alone', () => {
  const apt = mkdtempSync(join(tmpdir(), 'insignia-apt-'));
  try {
    const sources = join(apt, 'sources.list.d/ubuntu.sources');
    const mirrors = join(apt, 'apt-mirrors.txt');
    const release = join(apt, 'os-release');
    mkdirSync(dirname(sources));
    writeFileSync(sources, '');
    writeFileSync(mirrors, 'http://mirror.example.invalid/ubuntu\tpriority:1\n');
    writeFileSync(release, 'ID=ubuntu\nVERSION_CODENAME=resolute\n');
    const repair = () => execFileSync('bash', [join(root, 'scripts/ci/repair-apt-sources.sh'), apt, release]);
    const source = (uri: string) =>
      [
        'Types: deb',
        `URIs: ${uri}`,
        'Suites: resolute resolute-updates resolute-backports resolute-security',
        'Components: main restricted universe multiverse',
        'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg',
        '',
      ].join('\n');

    repair();
    assert.equal(readFileSync(sources, 'utf8'), source(`mirror+file:${mirrors}`));

    writeFileSync(sources, 'Types: deb\n');
    repair();
    assert.equal(readFileSync(sources, 'utf8'), 'Types: deb\n');

    rmSync(sources);
    rmSync(mirrors);
    repair();
    assert.equal(readFileSync(sources, 'utf8'), source('http://archive.ubuntu.com/ubuntu'));
  } finally {
    rmSync(apt, { recursive: true, force: true });
  }
});
