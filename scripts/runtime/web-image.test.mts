import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runImageCommand } from '../worker/image-observations.mts';
import { PINNED_NODE_VERSION } from './node-runtime.mts';
import { array, errorMessage, object, required, text } from './validation.mts';
import { ownedWebAddress } from './web-address.mts';

const root = resolve(import.meta.dirname, '../..');

test('actual disposable web image serves HTTP, stops, restarts and exports exact qualified bytes', {
  timeout: 360_000,
}, async (t) => {
  assert.equal(process.env.CI, 'true', 'Actual image control is CI only');
  assert.ok(process.env.M5_WEB_PACKAGE, 'M5_WEB_PACKAGE required');
  assert.ok(process.env.M5_WEB_IMAGE_EVIDENCE_DIR, 'M5_WEB_IMAGE_EVIDENCE_DIR required');
  const commit = required(process.env.INSIGNIA_COMMIT);
  const evidence = resolve(process.env.M5_WEB_IMAGE_EVIDENCE_DIR);
  await mkdir(evidence);
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(280_000)]);
  const prefix = `insignia-web-${randomUUID().replaceAll('-', '')}`;
  const imageTag = `${prefix}:qualification`;
  const network = `${prefix}-network`;
  const container = `${prefix}-web`;
  const context = await mkdtemp(join(tmpdir(), prefix));
  const receipt: {
    status: string;
    controls: string[];
    limitations: string[];
    sourceHead?: string;
    sourceTree?: string;
    dockerfileSha256?: string;
    imageId?: string;
    artifact?: unknown;
    cleanup?: unknown;
  } = {
    status: 'FAIL',
    controls: [],
    limitations: ['Disposable CI image only; no database, provider, production deployment or registry push.'],
  };
  let commandNumber = 0;
  const cleanup: string[][] = [];
  const artifact = join(evidence, 'web-image.tar');
  async function run(
    command: string,
    args: string[],
    { timeout = 60_000, cleanupCommand = false }: { timeout?: number; cleanupCommand?: boolean } = {},
  ) {
    const commandSignal = cleanupCommand ? AbortSignal.timeout(timeout + 2000) : signal;
    const result = await runImageCommand(command, args, { cwd: root, timeout, signal: commandSignal });
    await writeFile(
      join(evidence, `${String(++commandNumber).padStart(3, '0')}.log`),
      `${JSON.stringify({ command, args, code: result.code, timedOut: result.timedOut, aborted: result.aborted })}\n${result.stdout}\n${result.stderr}`,
      { signal: AbortSignal.timeout(5000) },
    );
    assert.equal(result.timedOut, false, `${command} exceeded deadline`);
    assert.equal(result.code, 0, `${command} ${args[0]} failed: ${result.stderr}`);
    return result.stdout.trim();
  }
  const docker = (args: string[], options?: Parameters<typeof run>[2]) => run('docker', args, options);
  const inspect = async () => object(required(array(JSON.parse(await docker(['inspect', container])))[0]));
  async function healthy() {
    for (let attempt = 0; attempt < 90; attempt++) {
      const value = await inspect();
      assert.equal(object(value.State).Running, true, 'Web stopped before health');
      if (object(object(value.State).Health).Status === 'healthy') return value;
      await delay(500, undefined, { signal });
    }
    throw new Error('Web health deadline exceeded');
  }
  let success = false;
  try {
    await docker(['version']);
    receipt.sourceHead = await run('git', ['rev-parse', 'HEAD']);
    receipt.sourceTree = await run('git', ['rev-parse', 'HEAD^{tree}']);
    receipt.dockerfileSha256 = createHash('sha256')
      .update(await readFile(join(root, 'scripts/runtime/Dockerfile.web')))
      .digest('hex');
    await cp(resolve(process.env.M5_WEB_PACKAGE), join(context, 'web-package'), {
      recursive: true,
      verbatimSymlinks: true,
    });
    await cp(join(root, 'scripts/runtime/Dockerfile.web'), join(context, 'Dockerfile'));
    cleanup.push(['image', 'rm', '--force', imageTag]);
    await run(
      'bash',
      [
        'scripts/ci/docker-build.sh',
        '--network=none',
        `--build-arg=INSIGNIA_COMMIT=${commit}`,
        '--tag',
        imageTag,
        context,
      ],
      { timeout: 180_000 },
    );
    const image = object(required(array(JSON.parse(await docker(['image', 'inspect', imageTag])))[0]));
    receipt.imageId = text(image.Id);
    assert.equal(object(image.Config).User, 'node');
    assert.deepEqual(object(image.Config).Cmd, ['/usr/local/bin/node', '/srv/insignia/web/dist/server/entry.mjs']);
    assert.ok(!object(image.Config).Entrypoint || array(object(image.Config).Entrypoint).length === 0);
    assert.equal(
      await docker(['run', '--rm', '--network=none', '--entrypoint', '/usr/local/bin/node', imageTag, '--version']),
      PINNED_NODE_VERSION,
    );
    cleanup.push(['network', 'rm', network]);
    await docker(['network', 'create', '--internal', network]);
    cleanup.push(['container', 'rm', '--force', container]);
    await docker([
      'run',
      '--detach',
      '--init',
      '--env',
      'SHOPIFY_CLIENT_ID=11111111111111111111111111111111',
      '--name',
      container,
      '--network',
      network,
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--health-cmd',
      '/usr/local/bin/node -e "fetch(\'http://127.0.0.1:3000/live\').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"',
      '--health-interval',
      '1s',
      '--health-timeout',
      '3s',
      '--health-retries',
      '15',
      imageTag,
    ]);
    const running = await healthy();
    assert.ok(array(object(running.Config).Env).includes(`INSIGNIA_COMMIT=${commit}`));
    assert.equal(object(running.HostConfig).ReadonlyRootfs, true);
    assert.deepEqual(running.Mounts, [], 'no executable or writable mounts');
    assert.equal(object(running.HostConfig).Init, true, 'Container init must forward termination to Node');
    assert.deepEqual(object(running.HostConfig).CapDrop, ['ALL']);
    assert.equal(object(running.Config).User, 'node');
    const address = ownedWebAddress(running.NetworkSettings, network);
    const response = await fetch(address, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'live' });
    for (const route of ['/admin/products', '/admin/products/111/config']) {
      const page = await fetch(new URL(route, address), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('cache-control'), 'private, no-store');
      assert.ok(
        required(page.headers.get('content-security-policy')).includes('frame-ancestors https://admin.shopify.com'),
      );
      assert.ok(
        (await page.text()).includes('<meta name="shopify-api-key" content="11111111111111111111111111111111">'),
      );
    }

    await docker(['stop', '--time', '10', container]);
    const stopped = await inspect();
    assert.equal(object(stopped.State).Running, false);
    assert.equal(object(stopped.State).OOMKilled, false);
    assert.ok([0, 143].includes(Number(object(stopped.State).ExitCode)), 'Web must stop without forced SIGKILL');
    await assert.rejects(fetch(address, { signal: AbortSignal.timeout(1000) }));
    await docker(['start', container]);
    await healthy();
    const restarted = await fetch(address, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    assert.equal(restarted.status, 200);
    assert.deepEqual(await restarted.json(), { status: 'live' });
    receipt.controls = [
      'pinned-image-build',
      'nonprivileged-direct-node',
      'readonly-dropcaps',
      'owned-internal-ipv4-http-no-published-ports',
      'sigterm-stop',
      'restart-http',
    ];
    await docker(['image', 'save', '--platform=linux/amd64', '--output', artifact, text(image.Id)]);
    const hash = createHash('sha256');
    let sizeBytes = 0;
    for await (const bytes of createReadStream(artifact, { signal })) {
      assert(Buffer.isBuffer(bytes));
      hash.update(bytes);
      sizeBytes += bytes.length;
    }
    receipt.artifact = { file: 'web-image.tar', sha256: hash.digest('hex'), sizeBytes };
    success = true;
  } finally {
    const failures = [];
    for (const args of cleanup.reverse()) {
      try {
        await docker(args, { timeout: 10_000, cleanupCommand: true });
      } catch (error) {
        failures.push(errorMessage(error));
      }
    }
    try {
      await rm(context, { recursive: true, force: true });
    } catch (error) {
      failures.push(errorMessage(error));
    }
    receipt.cleanup = { passed: failures.length === 0, failures };
    receipt.status = success && failures.length === 0 ? 'PASS' : 'FAIL';
    if (receipt.status !== 'PASS') await rm(artifact, { force: true });
    await writeFile(join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2), {
      signal: AbortSignal.timeout(5000),
    });
    assert.deepEqual(failures, [], 'Owned web image/container/network cleanup failed');
  }
});
