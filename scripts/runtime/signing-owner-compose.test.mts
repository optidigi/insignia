import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { array, object } from './validation.mts';

const overlay = new URL('../../deployment/m5-runtime/signing-owner-compose.yaml', import.meta.url);
// Stands in for the live stack, which Optidigi/infra owns and tests. Synthetic values only; starts no service.
const stack = `name: synthetic
services:
  web:
    image: synthetic-web
    command: [node, entry.mjs]
    read_only: true
    environment: { NODE_ENV: production }
    volumes:
      - { type: bind, source: /synthetic/signer-socket, target: /run/insignia/signer, read_only: true }
  signer:
    image: synthetic-signer
    volumes:
      - { type: bind, source: /synthetic/wrap-keys.json, target: /run/insignia/signing-wrap-keys.json, read_only: true }
`;

test('the owner signing overlay adds only its plan and journal mounts to web', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'signing-compose-'));
  try {
    await writeFile(join(directory, 'stack.yaml'), stack);
    const source = await readFile(overlay, 'utf8');
    await writeFile(join(directory, 'owner.yaml'), source);
    const plan = join(directory, 'plan.json'),
      runRoot = join(directory, 'private-journal');
    const standalone = process.env.INSIGNIA_TEST_COMPOSE_BIN;
    const render = (...files: string[]) =>
      object(
        JSON.parse(
          execFileSync(
            standalone ?? 'docker',
            [
              ...(standalone ? [] : ['compose']),
              ...files.flatMap((file) => ['-f', file]),
              'config',
              '--format',
              'json',
            ],
            {
              cwd: directory,
              encoding: 'utf8',
              timeout: 10_000,
              env: {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                COMPOSE_DISABLE_ENV_FILE: '1',
                INSIGNIA_SIGNING_OWNER_PLAN: plan,
                INSIGNIA_SIGNING_OWNER_RUN_ROOT: runRoot,
              },
            },
          ),
        ),
      );
    const { services: ordinaryServices, ...ordinary } = render('stack.yaml');
    const { services: ownerServices, ...owner } = render('stack.yaml', 'owner.yaml');
    assert.deepEqual(owner, ordinary);
    const { web: ordinaryWeb, ...ordinaryOthers } = object(ordinaryServices);
    const { web: ownerWeb, ...ownerOthers } = object(ownerServices);
    assert.deepEqual(ownerOthers, ordinaryOthers);
    const { volumes: before, ...ordinaryRest } = object(ordinaryWeb);
    const { volumes: after, ...ownerRest } = object(ownerWeb);
    assert.deepEqual(ownerRest, ordinaryRest);
    assert.deepEqual(array(after).slice(0, array(before).length), before);
    const added = array(after)
      .slice(array(before).length)
      .map((item) => {
        const { bind, ...volume } = object(item);
        // Compose 2 omits a false create_host_path in JSON; the source text is checked below.
        assert.equal(object(bind).create_host_path ?? false, false);
        return { ...volume, read_only: volume.read_only === true };
      });
    assert.deepEqual(added, [
      { type: 'bind', source: plan, target: '/run/insignia/signing-owner-plan.json', read_only: true },
      { type: 'bind', source: runRoot, target: '/var/lib/insignia/signing-owner', read_only: false },
    ]);
    assert.equal(source.match(/create_host_path: false/g)?.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
