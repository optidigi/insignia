import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QUEUE_SCHEMA_VERSION } from '../../apps/worker/dist/queue-contract.js';
import { PINNED_NODE_VERSION } from '../runtime/node-runtime.mts';
import { array, errorMessage, object, required } from '../runtime/validation.mts';
import { exportWorkerImage } from './image-artifact.mts';
import type { ImageCommandOptions } from './image-observations.mts';
import {
  assembleImageInventoryProbe,
  assembleImageProcessProbe,
  finalizeImageFixture,
  qualifyFixtureDatabase,
  qualifyImageConfiguration,
  qualifyImageRuntime,
  runImageCommand,
} from './image-observations.mts';

const root = resolve(import.meta.dirname, '../..');
const health = `/usr/local/bin/node -e "fetch('http://127.0.0.1:4301/ready').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"`;

// This script is sent over Docker exec stdin; no executable mount or image modification.
const processProbe = assembleImageProcessProbe();

test('actual built worker image qualifies OS isolation, frozen inventory, readiness, SIGTERM and restart on disposable PG18', {
  timeout: 420_000,
}, async (t) => {
  // Reserve 120 seconds: 2 logs * (5s command + 5s write), 4 removals *
  // (10s command + 5s write), 15s context cleanup and 5s receipt = 100s,
  // leaving 20s for child shutdown and scheduling inside the 420s test deadline.
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(300_000)]);
  const evidence = process.env.M5_IMAGE_EVIDENCE_DIR
    ? resolve(process.env.M5_IMAGE_EVIDENCE_DIR)
    : await mkdtemp(join(tmpdir(), 'insignia-m5-image-evidence-'));
  if (process.env.M5_IMAGE_EVIDENCE_DIR) await mkdir(evidence);
  console.log(`M5 image evidence: ${evidence}`);
  const receipt: {
    status: string;
    controls: string[];
    limitations: string[];
    sourceHead?: string;
    sourceTree?: string;
    dockerfileSha256?: string;
    imageId?: string;
    image?: unknown;
    databaseEndpoint?: unknown;
    queueInstall?: unknown;
    database?: unknown;
    artifact?: unknown;
    failure?: string;
    logs?: unknown;
    cleanup?: unknown;
    contextCleanupFailure?: string;
  } = {
    status: 'NOT_RUN',
    controls: [],
    limitations: [
      'Disposable CI only; production topology, deployment, backup/rollback, native providers, uninstall authority and privacy effects are NOT_RUN.',
      'Network control observes one internal IPv4 network, no default route and failed TCP to documentation-only 192.0.2.1:443; it does not attest host-gateway services, DNS filtering or arbitrary host topology.',
      'Local image ID is recorded; no registry image is pushed and no registry digest is claimed. An exported image-tar hash is recorded only when CI artifact export is configured and succeeds.',
    ],
  };
  const prefix = `insignia-m5-image-${randomUUID().replaceAll('-', '')}`;
  const networkName = `${prefix}-net`;
  const databaseName = `${prefix}-db`;
  const workerName = `${prefix}-worker`;
  const imageTag = `${prefix}:qualification`;
  let commandNumber = 0;
  let context: string | undefined;
  let dockerReady = false;
  const owned = { network: false, database: false, worker: false, image: false };

  async function run(
    command: string,
    args: string[],
    { input, env = process.env, timeout = 60_000, signal: commandSignal = signal }: ImageCommandOptions = {},
  ) {
    const log = join(evidence, `${String(++commandNumber).padStart(3, '0')}.log`);
    const result = await runImageCommand(command, args, { input, cwd: root, env, timeout, signal: commandSignal });
    await writeFile(
      log,
      `${JSON.stringify({ command, args, code: result.code, signal: result.signal, aborted: result.aborted, timedOut: result.timedOut })}\n${result.stdout}\n${result.stderr}`,
      { signal: AbortSignal.timeout(5000) },
    );
    commandSignal.throwIfAborted();
    assert.equal(result.timedOut, false, `command deadline exceeded; raw log ${log}`);
    assert.equal(result.code, 0, `${command} failed; raw log ${log}: ${result.stderr.slice(-2000)}`);
    return result.stdout.trim();
  }
  const docker = (args: string[], options?: ImageCommandOptions) => run('docker', args, options);
  const inspect = async (name: string) => object(required(array(JSON.parse(await docker(['inspect', name])))[0]));
  async function healthy(name: string) {
    for (let attempt = 0; attempt < 90; attempt++) {
      const value = await inspect(name);
      if (object(object(value.State).Health ?? {}).Status === 'healthy') return value;
      assert.equal(object(value.State).Running, true, `${name} stopped before readiness`);
      await delay(500, undefined, { signal });
    }
    throw new Error(`${name} did not become healthy within 45 seconds`);
  }
  try {
    await docker(['version']);
    dockerReady = true;
    receipt.status = 'FAIL';
    assert.equal(process.version, PINNED_NODE_VERSION);
    assert.equal(process.platform, 'linux', 'native host-to-owned bridge routing qualification is Linux only');
    assert.ok(
      process.env.M5_WORKER_PACKAGE_ENTRY,
      'M5_WORKER_PACKAGE_ENTRY is required; no skipped image qualification',
    );
    const postgresImage = process.env.POSTGRES_IMAGE;
    assert.ok(postgresImage, 'POSTGRES_IMAGE is required: the PostgreSQL pin of .github/workflows/ci.yml');
    const packageEntry = resolve(process.env.M5_WORKER_PACKAGE_ENTRY);
    const packageRoot = dirname(dirname(packageEntry));
    const { collectWorkerInventory } = await import('../../scripts/runtime/worker-inventory.mts');
    const expectedInventory = collectWorkerInventory(packageEntry);
    assert.deepEqual(expectedInventory, JSON.parse(await readFile(join(packageRoot, 'worker-inventory.json'), 'utf8')));
    await writeFile(join(evidence, 'expected-inventory.json'), JSON.stringify(expectedInventory));
    receipt.sourceHead = await run('git', ['rev-parse', 'HEAD']);
    receipt.sourceTree = await run('git', ['rev-parse', 'HEAD^{tree}']);
    receipt.dockerfileSha256 = createHash('sha256')
      .update(await readFile(join(root, 'scripts/worker/Dockerfile')))
      .digest('hex');
    context = await mkdtemp(join(tmpdir(), `${prefix}-context-`));
    // Preserve portable pnpm relative links; fs.cp's default resolves link targets.
    await cp(packageRoot, join(context, 'worker-package'), { recursive: true, verbatimSymlinks: true });
    assert.deepEqual(collectWorkerInventory(join(context, 'worker-package/dist/main.js')), expectedInventory);
    await cp(join(root, 'scripts/worker/Dockerfile'), join(context, 'Dockerfile'));
    const iid = join(context, 'image-id');
    owned.image = true;
    // No attestations: the image must stay one platform manifest, so its native ID is a digest
    // that the exported archive contains. Without attestations BuildKit defaults to Docker
    // media types, so request the OCI manifest that qualification reads.
    await run(
      'bash',
      [
        'scripts/ci/docker-build.sh',
        '--network=none',
        '--provenance=false',
        '--sbom=false',
        '--output',
        `type=image,name=${imageTag},oci-mediatypes=true`,
        '--iidfile',
        iid,
        context,
      ],
      { timeout: 180_000 },
    );
    const imageId = (await readFile(iid, 'utf8')).trim();
    receipt.imageId = imageId;
    receipt.image = await inspect(imageId);
    qualifyImageConfiguration(receipt.image);
    receipt.controls.push('built-image-identity');

    owned.network = true;
    const networkId = await docker(['network', 'create', '--internal', networkName]);
    let network: unknown = required(array(JSON.parse(await docker(['network', 'inspect', networkName])))[0]);
    owned.database = true;
    const databaseContainerId = await docker([
      'create',
      '--name',
      databaseName,
      '--network',
      networkName,
      '--network-alias',
      'fixture-db',
      '--env',
      'POSTGRES_USER=insignia_test',
      '--env',
      'POSTGRES_PASSWORD=synthetic-owner',
      '--env',
      'POSTGRES_DB=insignia_image_test',
      '--health-cmd',
      'pg_isready -h 127.0.0.1 -U insignia_test -d insignia_image_test',
      '--health-interval',
      '1s',
      '--health-timeout',
      '3s',
      '--health-retries',
      '30',
      postgresImage,
    ]);
    await docker(['start', databaseName]);
    const database = await healthy(databaseName);
    network = JSON.parse(await docker(['network', 'inspect', networkName]))[0];
    const ownerUrl = qualifyFixtureDatabase({
      container: database,
      network,
      expectedContainerId: databaseContainerId,
      expectedName: databaseName,
      expectedNetworkId: networkId,
      expectedNetworkName: networkName,
    });
    receipt.databaseEndpoint = { containerId: databaseContainerId, networkId, ownerUrl };
    await writeFile(join(evidence, 'database-endpoint-observations.json'), JSON.stringify({ database, network }), {
      signal,
    });
    await run(
      join(root, 'node_modules/.bin/dbmate'),
      ['--no-dump-schema', '--migrations-dir', join(root, 'packages/database/migrations'), 'up'],
      {
        env: { PATH: process.env.PATH, DATABASE_URL: ownerUrl },
      },
    );
    const ownerEnvironment = {
      PATH: process.env.PATH,
      DATABASE_URL: ownerUrl,
      INSIGNIA_QUEUE_OWNER_INSTALL: 'explicit-reviewed-owner-operation',
    };
    receipt.queueInstall = JSON.parse(
      await run(process.execPath, [join(root, 'scripts/database/install-queue.mts')], {
        env: ownerEnvironment,
        timeout: 45_000,
      }),
    );
    receipt.database = JSON.parse(
      await run(process.execPath, [join(root, 'scripts/worker/database-fixture-probe.mts')], {
        env: ownerEnvironment,
        timeout: 45_000,
      }),
    );
    receipt.controls.push(`PG18-owner-install-schema${QUEUE_SCHEMA_VERSION}-restricted-consume-role`);
    owned.worker = true;
    await docker([
      'create',
      '--pull=never',
      '--name',
      workerName,
      '--network',
      networkName,
      '--read-only',
      '--user',
      'node',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--restart=unless-stopped',
      '--stop-timeout=40',
      '--health-cmd',
      health,
      '--health-interval',
      '1s',
      '--health-timeout',
      '3s',
      '--health-retries',
      '30',
      '--env',
      'DATABASE_URL=postgres://image_worker:synthetic-worker@fixture-db:5432/insignia_image_test?sslmode=disable',
      '--env',
      'APP_URL=https://synthetic.example',
      '--env',
      'SHOPIFY_CLIENT_ID=synthetic-client',
      '--env',
      'SHOPIFY_CLIENT_SECRET=synthetic-secret',
      '--env',
      'INSIGNIA_CREDENTIAL_KEY_ID=synthetic-k1',
      '--env',
      `INSIGNIA_CREDENTIAL_KEY_BASE64=${Buffer.alloc(32, 7).toString('base64')}`,
      imageId,
    ]);
    await docker(['start', workerName]);
    const inventorySource = await readFile(join(root, 'scripts/runtime/worker-inventory.mts'), 'utf8');
    async function qualifyRunning(label: string) {
      const container = await healthy(workerName);
      assert.equal(object(object(container.HostConfig).RestartPolicy).Name, 'unless-stopped');
      const process = JSON.parse(
        await docker(['exec', '-i', workerName, '/usr/local/bin/node', '--input-type=module'], { input: processProbe }),
      );
      const inventory = JSON.parse(
        await docker(['exec', '-i', workerName, '/usr/local/bin/node', '--input-type=module'], {
          input: assembleImageInventoryProbe(inventorySource),
        }),
      );
      qualifyImageRuntime({ imageId, container, network, process, inventory, expectedInventory });
      await docker([
        'exec',
        workerName,
        '/usr/local/bin/node',
        '--input-type=module',
        '-e',
        "for(const route of ['ready','live']) {const r=await fetch('http://127.0.0.1:4301/'+route); if(r.status!==200)throw new Error(route+' unhealthy');}",
      ]);
      await writeFile(
        join(evidence, `${label}-observations.json`),
        JSON.stringify({ container, network, process, inventory }),
      );
      receipt.controls.push(`${label}-PID1-OS-isolation-inventory-live-ready`);
      return container;
    }
    const startup = await qualifyRunning('startup');
    await docker(['stop', '--time', '40', workerName]);
    const stopped = await inspect(workerName);
    assert.equal(object(stopped.State).Running, false);
    assert.equal(object(stopped.State).ExitCode, 0, 'SIGTERM clean exit, no timeout SIGKILL');
    await writeFile(join(evidence, 'sigterm-observations.json'), JSON.stringify(stopped));
    receipt.controls.push('SIGTERM-exit0');
    await docker(['start', workerName]);
    const restarted = await qualifyRunning('restart');
    assert.notEqual(
      object(restarted.State).StartedAt,
      object(startup.State).StartedAt,
      'restart must launch a new process',
    );
    if (process.env.M5_IMAGE_ARTIFACT_DIR) {
      assert.equal(process.env.CI, 'true', 'worker image artifact export is CI only');
      receipt.artifact = await exportWorkerImage({
        directory: resolve(process.env.M5_IMAGE_ARTIFACT_DIR),
        sourceHead: receipt.sourceHead,
        sourceTree: receipt.sourceTree,
        imageId,
        run: docker,
        signal,
      });
    }
    receipt.status = 'PASS';
  } catch (error) {
    receipt.failure = errorMessage(error);
    throw error;
  } finally {
    // Every log and removal has its own deadline; an aborted body must still
    // preserve logs and launch every owned removal. Any failure is fatal.
    const finalized = await finalizeImageFixture({
      containerNames: dockerReady
        ? (
            [
              [workerName, owned.worker],
              [databaseName, owned.database],
            ] satisfies [string, boolean][]
          )
            .filter(([, exists]) => exists)
            .map(([name]) => name)
        : [],
      cleanupCommands: (
        [
          [owned.worker, ['rm', '--force', '--volumes', workerName]],
          [owned.database, ['rm', '--force', '--volumes', databaseName]],
          [owned.network, ['network', 'rm', networkName]],
          [owned.image, ['image', 'rm', imageTag]],
        ] satisfies [boolean, string[]][]
      )
        .filter(([exists]) => exists)
        .map(([, args]) => args),
      run: docker,
    });
    receipt.logs = finalized.logs;
    receipt.cleanup = finalized.cleanup;
    if (finalized.status !== 'PASS') receipt.status = 'FAIL';
    if (context) {
      try {
        await run(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            "import { rm } from 'node:fs/promises'; await rm(process.argv[1], { recursive: true, force: true });",
            context,
          ],
          { timeout: 10_000, signal: AbortSignal.timeout(15_000) },
        );
      } catch (error) {
        receipt.status = 'FAIL';
        receipt.contextCleanupFailure = errorMessage(error);
      }
    }
    await writeFile(join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2), {
      signal: AbortSignal.timeout(5000),
    });
    assert.ok(
      finalized.status === 'PASS' && !receipt.contextCleanupFailure,
      'fixture logs and owned cleanup must pass',
    );
  }
});
