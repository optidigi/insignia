import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  qualifyVerifierArtifact,
  readVerifierStartup,
  VERIFIER_NODE_VERSION,
} from '../../deployment/release-verifier/artifact.mts';
import { jsonRecord, requiredEnv } from './validation.mts';

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('relocated immutable verifier qualifies exact reviewed bytes without git and rejects tamper or omitted code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insignia-verifier-artifact-'));
  try {
    await mkdir(join(root, 'scripts'), { mode: 0o700 });
    await writeFile(join(root, 'scripts/receiver.mjs'), 'export {};', { mode: 0o400 });
    const manifest = {
      version: 'insignia-release-verifier-artifact-v1',
      sourceHead: '1'.repeat(40),
      sourceTree: '2'.repeat(40),
      nodeVersion: VERIFIER_NODE_VERSION,
      files: { 'scripts/receiver.mjs': { kind: 'file', mode: 0o400, sha256: sha('export {};') } },
    };
    const bytes = JSON.stringify(manifest);
    await writeFile(join(root, 'manifest.json'), bytes, { mode: 0o600 });
    assert.equal((await qualifyVerifierArtifact(root, sha(bytes))).sourceTree, '2'.repeat(40));
    await assert.rejects(qualifyVerifierArtifact(root, '3'.repeat(64)));
    const wrongVersion = JSON.stringify({ ...manifest, version: 'unreviewed-v2' });
    await writeFile(join(root, 'manifest.json'), wrongVersion);
    await assert.rejects(qualifyVerifierArtifact(root, sha(wrongVersion)));
    await writeFile(join(root, 'manifest.json'), bytes);
    await chmod(join(root, 'scripts/receiver.mjs'), 0o600);
    await writeFile(join(root, 'scripts/receiver.mjs'), 'tampered');
    await chmod(join(root, 'scripts/receiver.mjs'), 0o400);
    await assert.rejects(qualifyVerifierArtifact(root, sha(bytes)));
    await rm(join(root, 'scripts/receiver.mjs'));
    await assert.rejects(qualifyVerifierArtifact(root, sha(bytes)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verifier startup accepts only private exact-role configuration, never arbitrary targets, extra authority or weak modes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insignia-verifier-private-'));
  try {
    const path = join(root, 'startup.json');
    const config = {
      databaseUrl:
        'postgres://insignia_runtime:synthetic@insignia-rewrite-m5-019-database:5432/insignia_rewrite?sslmode=disable',
      clientSecret: 'synthetic',
      appendPassword: 'a'.repeat(64),
      credentialKeyBase64: Buffer.alloc(32, 9).toString('base64'),
      credentialKeyId: 'synthetic-key',
    };
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    assert.deepEqual(await readVerifierStartup(path), config);
    const renamed = { ...config, databaseUrl: config.databaseUrl.replace('/insignia_rewrite?', '/insignia?') };
    await writeFile(path, JSON.stringify(renamed));
    assert.deepEqual(await readVerifierStartup(path), renamed);
    for (const value of [
      { ...config, databaseUrl: config.databaseUrl.replace('insignia_runtime', 'insignia_rewrite') },
      { ...renamed, databaseUrl: renamed.databaseUrl.replace('insignia_runtime', 'insignia') },
      { ...config, databaseUrl: config.databaseUrl.replace('/insignia_rewrite?', '/unrelated?') },
      { ...config, databaseUrl: config.databaseUrl.replace('insignia-rewrite-m5-019-database', 'example.com') },
      { ...config, arbitrarySource: 'self-asserted' },
      { ...config, credentialKeyBase64: 'short' },
      { ...config, credentialKeyId: undefined },
    ]) {
      await writeFile(path, JSON.stringify(value));
      await assert.rejects(readVerifierStartup(path));
    }
    await writeFile(path, JSON.stringify(config));
    await chmod(path, 0o644);
    await assert.rejects(readVerifierStartup(path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('actual packaged collector relocates with production dependencies and no Shopify CLI, git or authentication', {
  skip: !process.env.M5_WORKER_PACKAGE_ENTRY && 'Actual portable worker is supplied by runtime CI',
}, async () => {
  const { packageVerifier } = await import('./package-release-verifier.mts');
  const { spawnSync } = await import('node:child_process');
  const { rename, readFile } = await import('node:fs/promises');
  const scratch = await mkdtemp(join(tmpdir(), 'insignia-verifier-package-'));
  try {
    const original = join(scratch, 'original'),
      relocated = join(scratch, 'relocated');
    const receipt = await packageVerifier({
      workerPackage: join(requiredEnv('M5_WORKER_PACKAGE_ENTRY'), '../..'),
      destination: original,
      sourceHead: '1'.repeat(40),
      sourceTree: '2'.repeat(40),
    });
    await rename(original, relocated);
    const probe = spawnSync(
      join(relocated, 'bin/node'),
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         import {existsSync} from 'node:fs';
         import {readFile} from 'node:fs/promises';
         import http from 'node:http';
         import https from 'node:https';
         import {syncBuiltinESMExports} from 'node:module';
         const deny=()=>{throw Error('offline import cannot access network')};
         globalThis.fetch=deny;http.request=deny;http.get=deny;https.request=deny;https.get=deny;
         syncBuiltinESMExports();
         const {qualifyLaunchInputs}=await import('./scripts/release/launch.mts');
         const identity=JSON.parse(await readFile('identity.json','utf8'));
         const result=await qualifyLaunchInputs(identity);
         // Per-shop verification only: no Shopify CLI, developer session or App Management reader is packaged.
         assert.equal(existsSync('sdk'),false);
         for(const name of ['management-worker','management-process','management-active','version-inventory','profile-readback'])
           assert.equal(existsSync('scripts/release/'+name+'.mts'),false);
         await import('./scripts/release/collector-native.mts');
         await import('./scripts/release/serve.mts');
         console.log(JSON.stringify({sourceTree:result.reviewedTree,imports:'OFFLINE_IMPORT_ONLY_NOT_AUTHENTICATED'}));`,
      ],
      {
        cwd: relocated,
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(jsonRecord(probe.stdout).sourceTree, '2'.repeat(40));
    assert.equal(jsonRecord(probe.stdout).imports, 'OFFLINE_IMPORT_ONLY_NOT_AUTHENTICATED');
    const identity = jsonRecord(await readFile(join(relocated, 'identity.json'), 'utf8'));
    assert.equal(identity.manifestSha256, receipt.manifestSha256);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
