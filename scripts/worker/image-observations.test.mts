import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PINNED_NODE_VERSION } from '../runtime/node-runtime.mts';
import { required } from '../runtime/validation.mts';
import {
  assembleImageInventoryProbe,
  assembleImageProcessProbe,
  finalizeImageFixture,
  qualifyFixtureDatabase,
  qualifyImageConfiguration,
  qualifyImageRuntime,
  runImageCommand,
} from './image-observations.mts';

test('slow failed finalization still launches every owned removal in its own real child', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'm5-finalization-launch-'));
  const timeoutScale = 0.04;
  const commands = [
    ['rm', 'worker'],
    ['rm', 'database'],
    ['network-rm', 'network'],
    ['image-rm', 'image'],
  ];
  try {
    const result = await finalizeImageFixture({
      timeoutScale,
      containerNames: ['worker', 'database'],
      cleanupCommands: commands,
      async run(args, options) {
        const child = await runImageCommand(
          process.execPath,
          [
            '-e',
            "require('node:fs').writeFileSync(process.argv[1], 'child actually launched'); setTimeout(()=>{},10000)",
            join(directory, args.join('-')),
          ],
          options,
        );
        // Scale the actual runner's separately bounded raw-log-write allowance.
        await delay(5000 * timeoutScale);
        required(required(options).signal).throwIfAborted();
        assert.equal(child.timedOut, false);
      },
    });
    assert.equal(result.status, 'FAIL', 'these timed-out children are expected negatives');
    const markers = await readdir(directory);
    for (const args of commands)
      assert.ok(markers.includes(args.join('-')), `owned removal never launched: ${args.join(' ')}`);
    assert.deepEqual(
      result.cleanup.map((item) => item.status),
      ['FAIL', 'FAIL', 'FAIL', 'FAIL'],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('failed fixture logs make qualification fail while both owned cleanups still execute', async () => {
  // External Docker CLI boundary fixture only; this never qualifies a real image.
  const result = await finalizeImageFixture({
    containerNames: ['worker', 'database'],
    cleanupCommands: [
      ['rm', 'worker'],
      ['rm', 'database'],
    ],
    async run(args, options) {
      const child = await runImageCommand(
        process.execPath,
        ['-e', "if(process.argv[1]==='logs')process.exit(7); console.log('owned-cleanup')", ...args],
        options,
      );
      assert.equal(child.code, 0);
      assert.match(child.stdout, /owned-cleanup/);
    },
  });
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(
    result.logs.map((log) => [log.name, log.status]),
    [
      ['worker', 'FAIL'],
      ['database', 'FAIL'],
    ],
  );
  assert.deepEqual(
    result.cleanup.map((item) => item.status),
    ['PASS', 'PASS'],
  );
});

test('a cancelled fixture child is killed and awaited before its late work can run', async () => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 100);
  try {
    const result = await runImageCommand(
      process.execPath,
      ['-e', "setTimeout(()=>console.log('late-database-work'),300)"],
      { signal: abort.signal, timeout: 1000 },
    );
    assert.equal(result.aborted, true);
    assert.equal(result.signal, 'SIGKILL');
    assert.ok(!result.stdout.includes('late-database-work'));
  } finally {
    clearTimeout(timer);
  }
});

test('command deadline kills a hanging fixture and an expired signal launches no work', async () => {
  const result = await runImageCommand(process.execPath, ['-e', 'setTimeout(()=>{},300)'], { timeout: 20 });
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGKILL');
  await assert.rejects(
    runImageCommand(process.execPath, ['-e', "console.log('must-not-launch')"], { signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  );
});

test('a Node test deadline reaches finalization after cancelling its in-flight child', async () => {
  const helper = new URL('./image-observations.mts', import.meta.url).href;
  const program = `
import { test } from 'node:test';
import { runImageCommand } from ${JSON.stringify(helper)};
test('synthetic database wait', { timeout: 80 }, async t => {
  try {
    await runImageCommand(process.execPath, ['-e', 'setTimeout(()=>{},1000)'], { signal: t.signal });
  } finally { console.log('finalization-after-cancelled-child'); }
});`;
  const child = await runImageCommand(process.execPath, ['--input-type=module', '-e', program], { timeout: 700 });
  assert.equal(child.code, 1, 'the nested timeout is an expected negative, not a passing runtime test');
  assert.equal(child.timedOut, false, 'the deadline must cancel work rather than keep the child alive');
  assert.match(child.stdout, /finalization-after-cancelled-child/);
});

test('the container probes parse and the database fixture resolves its imports before requiring an endpoint', () => {
  const source = readFileSync(new URL('../../scripts/runtime/worker-inventory.mts', import.meta.url), 'utf8');
  for (const program of [assembleImageInventoryProbe(source), assembleImageProcessProbe()]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: program, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
  }
  const fixture = fileURLToPath(new URL('./database-fixture-probe.mts', import.meta.url));
  const child = spawnSync(process.execPath, [fixture], { encoding: 'utf8', env: {} });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /Error: Disposable fixture database endpoint required/);
});

const imageId = `sha256:${'a'.repeat(64)}`;

function databaseObservation() {
  // Minimal actual attempt1 no-binding/address shape; IDs/names are synthetic here.
  const containerId = 'c'.repeat(64);
  const networkId = 'd'.repeat(64);
  return {
    expectedContainerId: containerId,
    expectedName: 'owned-db',
    expectedNetworkId: networkId,
    expectedNetworkName: 'owned-net',
    container: {
      Id: containerId,
      Name: '/owned-db',
      HostConfig: { PortBindings: {}, PublishAllPorts: false },
      NetworkSettings: {
        Ports: Object.fromEntries<string | unknown>([]),
        Networks: Object.fromEntries<{ NetworkID: string; IPAddress?: string; IPPrefixLen?: number }>([
          ['owned-net', { NetworkID: networkId, IPAddress: '172.19.0.2', IPPrefixLen: 16 }],
        ]),
      },
    },
    network: {
      Id: networkId,
      Name: 'owned-net',
      Driver: 'bridge',
      Internal: true,
      EnableIPv6: false,
      IPAM: { Config: [{ Subnet: '172.19.0.0/16', Gateway: '172.19.0.1' }] },
      Containers: { [containerId]: { Name: 'owned-db', IPv4Address: '172.19.0.2/16' } },
    },
  };
}

test('fixture provisioning selects only the exact owned internal DB address without published ports', () => {
  assert.equal(
    qualifyFixtureDatabase(databaseObservation()),
    'postgres://insignia_test:synthetic-owner@172.19.0.2:5432/insignia_image_test?sslmode=disable',
  );
});

test('fixture provisioning rejects requested/actual publication, foreign identity/network and unsafe address/subnet drift', () => {
  const mutations: ((v: ReturnType<typeof databaseObservation>) => void)[] = [
    (v) => {
      v.container.HostConfig.PortBindings = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] };
    }, // actual attempt1 request
    (v) => {
      v.container.NetworkSettings.Ports = { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '5432' }] };
    },
    (v) => {
      v.container.HostConfig.PublishAllPorts = true;
    },
    (v) => {
      v.container.Id = 'e'.repeat(64);
    },
    (v) => {
      v.container.Name = '/foreign-db';
    },
    (v) => {
      v.network.Id = 'e'.repeat(64);
    },
    (v) => {
      v.network.Name = 'foreign-net';
    },
    (v) => {
      v.network.Internal = false;
    },
    (v) => {
      v.network.Driver = 'overlay';
    },
    (v) => {
      v.network.EnableIPv6 = true;
    },
    (v) => {
      v.container.NetworkSettings.Networks.extra = { NetworkID: 'foreign' };
    },
    (v) => {
      required(v.container.NetworkSettings.Networks['owned-net']).NetworkID = 'foreign';
    },
    (v) => {
      required(v.network.Containers[v.expectedContainerId]).IPv4Address = '172.19.0.3/16';
    },
    (v) => {
      required(v.network.IPAM.Config[0]).Subnet = '172.20.0.0/16';
    },
    (v) => {
      required(v.network.IPAM.Config[0]).Subnet = '172.19.0.0/8';
    },
    (v) => {
      required(v.container.NetworkSettings.Networks['owned-net']).IPPrefixLen = 24;
    },
  ];
  for (const address of [
    '8.8.8.8',
    '127.0.0.1',
    '169.254.1.2',
    '::1',
    'fixture-db',
    '172.19.0.2@evil',
    '172.19.0.0',
    '172.19.255.255',
    '172.19.0.1',
    '10.0.0.2',
  ])
    mutations.push((v) => {
      required(v.container.NetworkSettings.Networks['owned-net']).IPAddress = address;
    });
  for (const mutate of mutations) {
    const value = databaseObservation();
    mutate(value);
    assert.throws(() => qualifyFixtureDatabase(value));
  }
});
function observation() {
  const CapAdd: string[] | null = null;
  const rootWriteError: string | null = 'EROFS';
  const mounts: { Destination: string }[] = [];
  return {
    imageId,
    container: {
      Image: imageId,
      Path: '/usr/local/bin/node',
      Args: ['/srv/insignia/worker/dist/main.js'],
      Config: { User: 'node' },
      HostConfig: {
        ReadonlyRootfs: true,
        Privileged: false,
        CapDrop: ['ALL'],
        CapAdd: structuredClone<string[] | null>(CapAdd),
        SecurityOpt: ['no-new-privileges:true'],
        PortBindings: {},
      },
      Mounts: mounts,
      NetworkSettings: {
        Networks: Object.fromEntries<{ NetworkID: string }>([['isolated', { NetworkID: 'network-id' }]]),
      },
    },
    network: { Id: 'network-id', Internal: true, EnableIPv6: false },
    process: {
      argv: ['/usr/local/bin/node', '/srv/insignia/worker/dist/main.js'],
      uid: [1000, 1000, 1000, 1000],
      gid: [1000, 1000, 1000, 1000],
      capabilities: [
        '0000000000000000',
        '0000000000000000',
        '0000000000000000',
        '0000000000000000',
        '0000000000000000',
      ],
      noNewPrivileges: 1,
      rootWriteError: structuredClone<string | null>(rootWriteError),
      defaultRoute: false,
      externalConnect: false,
      nodeExecutableSha256: 'frozen-node-hash',
    },
    inventory: {
      node: PINNED_NODE_VERSION,
      nodeExecutableSha256: 'frozen-node-hash',
      packages: [{ name: '@insignia/worker' }],
    },
    expectedInventory: {
      node: PINNED_NODE_VERSION,
      nodeExecutableSha256: 'frozen-node-hash',
      packages: [{ name: '@insignia/worker' }],
    },
  };
}

test('image qualification rejects a writable root even with otherwise restricted runtime observations', () => {
  const value = observation();
  value.container.HostConfig.ReadonlyRootfs = false;
  assert.throws(() => qualifyImageRuntime(value), /root filesystem/);
});

test('image qualification requires the frozen executable and actual OS isolation', () => {
  assert.doesNotThrow(() => qualifyImageRuntime(observation()));
  const failures: ((v: ReturnType<typeof observation>) => void)[] = [
    (v) => {
      v.container.Image = `sha256:${'b'.repeat(64)}`;
    },
    (v) => {
      required(v.inventory.packages[0]).name = 'unreviewed';
    },
    (v) => {
      v.process.nodeExecutableSha256 = 'unreviewed';
    },
    (v) => {
      v.process.uid = [0, 0, 0, 0];
    },
    (v) => {
      v.process.capabilities[1] = '0000000000000001';
    },
    (v) => {
      v.process.noNewPrivileges = 0;
    },
    (v) => {
      v.process.rootWriteError = null;
    },
    (v) => {
      v.process.argv.unshift('/bin/sh');
    },
    (v) => {
      v.container.Path = '/bin/sh';
    },
    (v) => {
      v.container.HostConfig.CapAdd = ['NET_ADMIN'];
    },
    (v) => {
      v.container.HostConfig.SecurityOpt = [];
    },
    (v) => {
      v.container.HostConfig.Privileged = true;
    },
    (v) => {
      v.container.Mounts = [{ Destination: '/srv/insignia/worker' }];
    },
    (v) => {
      v.container.HostConfig.PortBindings = { '4301/tcp': [{}] };
    },
    (v) => {
      v.network.Internal = false;
    },
    (v) => {
      v.network.EnableIPv6 = true;
    },
    (v) => {
      v.container.NetworkSettings.Networks.extra = { NetworkID: 'external' };
    },
    (v) => {
      v.process.defaultRoute = true;
    },
    (v) => {
      v.process.externalConnect = true;
    },
  ];
  for (const mutate of failures) {
    const value = observation();
    mutate(value);
    assert.throws(() => qualifyImageRuntime(value));
  }
});

test('image launcher rejects an inherited entrypoint wrapper and accepts direct Node', () => {
  const image = {
    Config: {
      User: 'node',
      Cmd: ['/usr/local/bin/node', '/srv/insignia/worker/dist/main.js'],
      Entrypoint: ['docker-entrypoint.sh'],
    },
  };
  assert.throws(() => qualifyImageConfiguration(image));
  image.Config.Entrypoint = [];
  assert.doesNotThrow(() => qualifyImageConfiguration(image));
});
