import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { classifyStatusDocs } from './status-docs.mts';

const state = 'docs/delivery/state.md';
const root = resolve(import.meta.dirname, '../..');
type Fixture = {
  cwd: string;
  git: (...args: string[]) => string;
  put: (file: string, body: string) => void;
  commit: (stage?: boolean) => string;
  base: string;
  update: (file: string) => void;
};
function fixture(run: (fixture: Fixture) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'insignia-status-ci-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (file: string, body: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), body);
  };
  const commit = (stage = true) => {
    if (stage) git('add', '-A');
    git(
      '-c',
      'user.name=CI fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'Synthetic status fixture',
    );
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '--initial-branch=main');
    put(state, '# Delivery state\n\n[Receipt](receipt1.json). Working behavior is recorded here.\n');
    put('docs/delivery/receipt1.json', '{}\n');
    put('docs/delivery/receipt2.json', '{}\n');
    const base = commit();
    const update = (file: string) =>
      put(
        file,
        `${readFileSync(join(cwd, file), 'utf8').replaceAll('receipt1.json', 'receipt2.json')}\nNext independent task: verify the current local preview.\n`,
      );
    run({ cwd, git, put, commit, base, update });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('executable, workflow, source-tree and evidence-data edits require full checks', () => {
  const mutations: ((fixture: Fixture) => void)[] = [
    ({ put }) => put('scripts/ci/changed.mts', 'export const changed=true;\n'),
    ({ put }) => put('frontend/designer/src/designer.tsx', 'export const changed=true;\n'),
    ({ put }) => put('frontend/docs/notes/new.md', 'Source-tree Markdown\n'),
    ({ put }) => put('deployment/m5-runtime/README.md', 'Packaged documentation\n'),
    ({ put }) => put('.github/workflows/changed.yml', 'name: changed\n'),
    ({ put }) => put('.github/actions/changed/action.yml', 'name: changed\n'),
    ({ put }) => put('docs/delivery/receipt1.json', '{"runtimeInput":"changed"}\n'),
    ({ git }) => git('rm', '-q', 'docs/delivery/receipt2.json'),
  ];
  for (const mutation of mutations)
    fixture((f) => {
      f.update(state);
      mutation(f);
      assert.equal(classifyStatusDocs({ cwd: f.cwd, base: f.base, head: f.commit() }).route, 'full');
    });
});
test('other Markdown outside source trees selects the docs route', () => {
  const mutations: ((fixture: Fixture) => void)[] = [
    ({ put }) => put('docs/delivery/authority/owner.md', 'Owner policy changes.\n'),
    ({ put }) => put('docs/delivery/other.md', 'A new document\n'),
    ({ put }) => put('docs/delivery/evidence/m8-context-runtime/WORKLIST.md', 'Retired competing status\n'),
    ({ put }) => put('.agents/skills/note.md', 'Skill note\n'),
    ({ put }) => put('README.md', 'Readme\n'),
    ({ put }) => put(state, '# Current state\n\nRun `node scripts/ci/absent.mts`.\n'),
  ];
  for (const mutation of mutations)
    fixture((f) => {
      f.update(state);
      mutation(f);
      assert.equal(classifyStatusDocs({ cwd: f.cwd, base: f.base, head: f.commit() }).route, 'docs');
    });
  fixture(({ cwd, put, base, commit }) => {
    put('docs/notes.md', 'shpat_SYNTHETIC_NOT_A_REAL_SECRET\n');
    assert.throws(() => classifyStatusDocs({ cwd, base, head: commit() }), /STATUS_SECRET_REFUSED/);
  });
});
test('Markdown renames and deletes take the docs route; file-mode changes never qualify', () => {
  const mutations: [(fixture: Fixture) => void, boolean, string][] = [
    [(f) => f.git('mv', state, 'docs/delivery/renamed.md'), true, 'docs'],
    [(f) => f.git('rm', state), true, 'docs'],
    [(f) => f.git('update-index', '--chmod=+x', state), false, 'full'],
  ];
  for (const [mutation, stage, route] of mutations)
    fixture((f) => {
      mutation(f);
      assert.equal(classifyStatusDocs({ cwd: f.cwd, base: f.base, head: f.commit(stage) }).route, route);
    });
});
test('missing, invalid, absent and noncommit refs fail closed without using caller file lists', () =>
  fixture(({ cwd, base, git }) => {
    for (const bad of ['', undefined, 'main', '0'.repeat(40), '$(touch unexpected)', 'a'.repeat(39)]) {
      assert.equal(classifyStatusDocs({ cwd, base, head: bad, files: [state] }).route, 'full');
      assert.equal(classifyStatusDocs({ cwd, base: bad, head: base }).route, 'full');
    }
    const blob = git('rev-parse', `${base}:${state}`);
    assert.equal(classifyStatusDocs({ cwd, base, head: blob }).route, 'full');
    assert.equal(classifyStatusDocs({ cwd, base, head: base }).route, 'full');
  }));
test('prose about bearer values passes; an Authorization bearer token is refused', () => {
  fixture(({ cwd, put, base, commit }) => {
    put(
      state,
      '# Current progress\n\nRedacted fixtures exclude bearer tokens; a guest capability is a bearer value.\n',
    );
    assert.equal(classifyStatusDocs({ cwd, base, head: commit() }).route, 'docs');
  });
  fixture(({ cwd, put, base, commit }) => {
    put(state, '# Current progress\n\nAuthorization: Bearer SYNTHETICxNOTxAxREALxTOKEN0123\n');
    assert.throws(() => classifyStatusDocs({ cwd, base, head: commit() }), /STATUS_SECRET_REFUSED/);
  });
});
test('likely credentials are refused without printing their value', () =>
  fixture(({ cwd, put, base, commit }) => {
    const sentinel = 'shpat_SYNTHETIC_NOT_A_REAL_SECRET';
    put(state, `${readFileSync(join(cwd, state), 'utf8')}\n${sentinel}\n`);
    assert.throws(
      () => classifyStatusDocs({ cwd, base, head: commit() }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === `STATUS_SECRET_REFUSED ${JSON.stringify(state)}` &&
        !error.message.includes(sentinel),
    );
  }));

test('a Markdown path with a control character takes the full route', () =>
  fixture(({ put, cwd, base, commit }) => {
    put('a\n::warning::injected\n.md', 'shpat_SYNTHETIC_NOT_A_REAL_SECRET\n');
    assert.equal(classifyStatusDocs({ cwd, base, head: commit() }).route, 'full');
  }));

test('the real CLI records explicit docs-only scope without emitting document contents', () =>
  fixture(({ cwd, base, update, commit }) => {
    update(state);
    const head = commit();
    const output = join(cwd, 'github-output');
    const summary = join(cwd, 'github-summary');
    const stdout = execFileSync(process.execPath, [join(root, 'scripts/ci/status-docs.mts')], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI_BASE_SHA: base,
        CI_HEAD_SHA: head,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(readFileSync(output, 'utf8'), 'route=docs\n');
    assert.match(readFileSync(summary, 'utf8'), /suites were \*\*not selected\*\*/);
    assert.equal(stdout.trim(), 'CI route: docs (PROSE_ONLY)');
  }));
