import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  ARCHIVE_SWEEP_LIMIT,
  archiveSettledCollection,
  assertFreshRecord,
  inspectPriorBridgeHandoverSettlement,
  inspectPriorCollectorSettlement,
  SETTLED_DIRECTORY,
  settlePriorCollections,
} from './launch.mts';

/** Journal operation orders, as the launcher's protocol table defines them. */
const v1Operations = [
  'READ_DURABLE_TENANT_OPEN',
  'AUTHENTICATE_EXISTING_MANAGEMENT_SESSION',
  'ActiveAppReleaseFromApiKey',
  'AppVersions',
  'AppVersionByTag',
  'CLIENT_CREDENTIALS_ONCE',
  'READ_NATIVE_INSTALLATION_OPEN',
  'READ_ORIGINAL_FUNCTION_OWNERSHIP',
  'READ_NATIVE_INSTALLATION_CLOSE',
  'AppVersions',
  'READ_DURABLE_TENANT_CLOSE',
  'APPEND_TRUSTED_RELEASE_ONCE',
];
const v3Operations = [
  'READ_DURABLE_TENANT_OPEN',
  'CLIENT_CREDENTIALS_ONCE',
  'READ_NATIVE_INSTALLATION_OPEN',
  'READ_ORIGINAL_FUNCTION_OWNERSHIP',
  'READ_NATIVE_INSTALLATION_CLOSE',
  'READ_DURABLE_TENANT_CLOSE',
  'APPEND_TRUSTED_RELEASE_ONCE',
];
type Protocol = 'v1' | 'v3';
type Outcome = 'ack' | 'stopped-before-append' | 'unsettled-before-append' | 'unresolved-append';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const phaseName = (recordId: string) => `m5-trusted-release-collector-native-run-20261011-${recordId}`;
const intentName = (recordId: string) => `m5-trusted-release-launch-intent-${recordId}`;

function collectorReceipt(protocol: Protocol, outcome: Outcome) {
  const ack = outcome === 'ack';
  return {
    version: `m5-owner-trusted-release-collector-${protocol}`,
    classification: ack ? 'TRUSTED_RELEASE_COLLECT_APPEND_ACK' : 'TRUSTED_RELEASE_COLLECT_STOPPED',
    appendAttempted: ack,
    appendAcknowledged: ack,
    ambiguousWrite: false,
    retryAuthorized: false,
    signingAttempted: false,
    staffAuthorityGranted: false,
    ...(protocol === 'v1' ? { sdkInternalHttpAttempts: 'NOT_ASSERTED' } : {}),
    deployedWasmServerDigest: 'UNAVAILABLE_NOT_ASSERTED',
  };
}
function launcherReceipt(collector: ReturnType<typeof collectorReceipt>) {
  return {
    version: 'm5-owner-trusted-release-launch-v1',
    classification: collector.classification,
    ambiguousWrite: collector.ambiguousWrite,
    appendAttempted: collector.appendAttempted,
    appendAcknowledged: collector.appendAcknowledged,
    retryAuthorized: false,
  };
}

/** One collection as the launcher and collector leave it: a child phase and its launcher intent. */
async function collection(
  root: string,
  recordId: string,
  {
    protocol = 'v3',
    outcome = 'ack',
    intent = true,
    launcher,
  }: { protocol?: Protocol; outcome?: Outcome; intent?: boolean; launcher?: Record<string, unknown> | null } = {},
) {
  const phase = join(root, phaseName(recordId));
  await mkdir(phase, { mode: 0o700 });
  const write = (dir: string, name: string, value: unknown) =>
    writeFile(join(dir, name), JSON.stringify(value), { mode: 0o600 });
  const legacy = protocol === 'v1';
  await write(phase, 'invocation.json', {
    version: `m5-owner-collector-invocation-${protocol}`,
    recordId,
    ...(legacy ? { sdkReadMethods: 4 } : {}),
    ownerOAuthPosts: 1,
    ownerAdminSelectedReads: 3,
    appendCalls: 1,
    maximumDurationMs: 300000,
    ...(legacy ? { sdkInternalHttpAttempts: 'NOT_ASSERTED' } : {}),
    retryAuthorized: false,
  });
  const operations = legacy ? v1Operations : v3Operations;
  const reserved = outcome === 'ack' || outcome === 'unresolved-append' ? operations : operations.slice(0, 3);
  for (let index = 0; index < reserved.length; index++) {
    const append = index === operations.length - 1;
    await write(phase, `reservation-${String(index + 1).padStart(2, '0')}.json`, {
      version: `m5-owner-collector-reservation-${protocol}`,
      ordinal: index + 1,
      operation: reserved[index],
      reservedAt: '2026-11-20T00:00:00.000Z',
      ...(append ? { recordId, inputDigest: '0'.repeat(64) } : {}),
    });
  }
  // The legacy shape carried the large app-wide observations (about 37 KB in production).
  await write(phase, 'observations.json', {
    recordId,
    inputDigest: '0'.repeat(64),
    ...(legacy
      ? {
          activeObservation: { versions: Array.from({ length: 200 }, (_, n) => ({ id: n, tag: 'x'.repeat(80) })) },
          moduleObservation: { modules: Array.from({ length: 100 }, (_, n) => ({ id: n, digest: 'f'.repeat(64) })) },
        }
      : {}),
    readiness: {},
  });
  const collector = collectorReceipt(protocol, outcome === 'stopped-before-append' ? outcome : 'ack');
  const settled = outcome === 'ack' || outcome === 'stopped-before-append';
  if (settled) await write(phase, 'receipt.json', collector);
  if (intent) {
    const dir = join(root, intentName(recordId));
    await mkdir(dir, { mode: 0o700 });
    await write(dir, 'intent.json', {
      version: 'm5-owner-trusted-release-launch-intent-v1',
      recordId,
      childPhase: phaseName(recordId),
      maximumSeconds: 300,
      at: '2026-11-20T00:00:00.000Z',
      retryAuthorized: false,
    });
    const receipt = launcher === undefined ? (settled ? launcherReceipt(collector) : null) : launcher;
    if (receipt) await write(dir, 'receipt.json', receipt);
  }
}
async function journal(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'insignia-archive-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const listing = async (dir: string) => (await readdir(dir)).sort();
async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const name of await listing(dir))
    for (const file of await listing(join(dir, name)))
      files[`${name}/${file}`] = await readFile(join(dir, name, file), 'utf8');
  return files;
}

test('settled collections move to settled/ unchanged and later scans no longer read them', async () => {
  await journal(async (root) => {
    for (const n of [1, 2, 3]) await collection(root, id(n));
    const before = await snapshot(root);
    const first = await settlePriorCollections(root);
    assert.deepEqual(
      { ...first, scanMs: 0, archiveMs: 0 },
      {
        scanned: 3,
        archived: 3,
        archiveFailed: false,
        scanMs: 0,
        archiveMs: 0,
      },
    );
    assert.deepEqual(await listing(root), [SETTLED_DIRECTORY]);
    // Moved, never rewritten or deleted: the archive keeps every byte for audit and retention.
    assert.deepEqual(await snapshot(join(root, SETTLED_DIRECTORY)), before);
    assert.deepEqual(await inspectPriorCollectorSettlement(root), []);
    const second = await settlePriorCollections(root);
    assert.equal(second.scanned, 0);
    assert.equal(second.archived, 0);
    // The offline bridge handover still audits archived history with the same rules.
    assert.equal((await inspectPriorBridgeHandoverSettlement(root)).length, 3);
  });
});

test('an unresolved append in the root still refuses the launch and nothing is archived', async () => {
  await journal(async (root) => {
    await collection(root, id(1));
    await collection(root, id(2), { outcome: 'unresolved-append' });
    await assert.rejects(settlePriorCollections(root), /prior_settlement_unknown/);
    assert.ok(!(await listing(root)).includes(SETTLED_DIRECTORY));
    await rm(join(root, phaseName(id(2))), { recursive: true });
    await rm(join(root, intentName(id(2))), { recursive: true });
    assert.equal((await settlePriorCollections(root)).archived, 1);
    // After the archive exists, a new unresolved collection blocks exactly as before.
    await collection(root, id(3), { outcome: 'unresolved-append' });
    await assert.rejects(settlePriorCollections(root), /prior_settlement_unknown/);
    assert.equal(await archiveSettledCollection(root, id(3)), false);
    assert.deepEqual(await listing(root), [intentName(id(3)), phaseName(id(3)), SETTLED_DIRECTORY].sort());
  });
});

test('the sweep moves only collections whose phase and launcher intent prove settlement, legacy included', async () => {
  await journal(async (root) => {
    await collection(root, id(1), { protocol: 'v1' });
    await collection(root, id(2), { protocol: 'v1', outcome: 'stopped-before-append' });
    await collection(root, id(3));
    // Pre-append stop without a collector receipt: admitted by the scan, but not settled.
    await collection(root, id(4), { outcome: 'unsettled-before-append' });
    // Settled child with no launcher intent: nothing proves how the launcher ended.
    await collection(root, id(5), { intent: false });
    // Settled child whose launcher receipt disagrees with it.
    const mismatched = launcherReceipt(collectorReceipt('v3', 'stopped-before-append'));
    await collection(root, id(6), { launcher: mismatched });
    // Settled child whose launcher receipt is missing.
    await collection(root, id(7), { launcher: null });
    // A wrapper timeout over a proven no-append stop settles; over an append it does not.
    const timeout = { ...mismatched, classification: 'OWNER_PROCESS_TIMEOUT' };
    await collection(root, id(8), { outcome: 'stopped-before-append', launcher: timeout });
    await collection(root, id(9), { launcher: timeout });
    const result = await settlePriorCollections(root);
    assert.equal(result.scanned, 9);
    assert.equal(result.archived, 4);
    assert.equal(result.archiveFailed, false);
    assert.deepEqual(
      await listing(join(root, SETTLED_DIRECTORY)),
      [1, 2, 3, 8].flatMap((n) => [intentName(id(n)), phaseName(id(n))]).sort(),
    );
    const kept = [4, 5, 6, 7, 9];
    assert.deepEqual(
      (await listing(root)).filter((name) => name.startsWith('m5-trusted-release-collector-native-run-')),
      kept.map((n) => phaseName(id(n))).sort(),
    );
    const again = await settlePriorCollections(root);
    assert.equal(again.scanned, kept.length);
    assert.equal(again.archived, 0);
  });
});

test('a crash between the two moves leaves a checkable state and the next sweep finishes it', async () => {
  await journal(async (root) => {
    await collection(root, id(1));
    await collection(root, id(2));
    const archive = join(root, SETTLED_DIRECTORY);
    // Crash after the first collection's intent moved, before its phase did.
    let calls = 0;
    const crashing = await settlePriorCollections(root, {
      async rename(from, to) {
        if (++calls === 2) throw Object.assign(new Error('simulated crash'), { code: 'EIO' });
        await rename(from, to);
      },
    });
    assert.equal(crashing.archived, 0);
    assert.equal(crashing.archiveFailed, true);
    const half = (await listing(archive)).join();
    assert.ok(half.startsWith('m5-trusted-release-launch-intent-'));
    // The phase is still in the root, so every launch keeps inspecting it with the full checks.
    assert.equal((await inspectPriorCollectorSettlement(root)).length, 2);
    assert.equal((await inspectPriorBridgeHandoverSettlement(root)).length, 2);
    const resumed = await settlePriorCollections(root);
    assert.equal(resumed.archived, 2);
    assert.deepEqual(await listing(root), [SETTLED_DIRECTORY]);
    assert.equal((await listing(archive)).length, 4);

    // The other order: the phase reached settled/ but its intent did not (lost directory entry).
    await collection(root, id(3));
    await rename(join(root, phaseName(id(3))), join(archive, phaseName(id(3))));
    assert.equal((await inspectPriorBridgeHandoverSettlement(root)).length, 3);
    const stray = await settlePriorCollections(root);
    assert.equal(stray.scanned, 0);
    assert.equal(stray.archiveFailed, false);
    assert.deepEqual(await listing(root), [SETTLED_DIRECTORY]);
    assert.equal((await listing(archive)).length, 6);

    // The same crash on the archive-on-settle path.
    await collection(root, id(4));
    await assert.rejects(
      archiveSettledCollection(root, id(4), {
        async rename(from, to) {
          if (from.endsWith(phaseName(id(4)))) throw new Error('simulated crash');
          await rename(from, to);
        },
      }),
    );
    assert.deepEqual(await listing(root), [phaseName(id(4)), SETTLED_DIRECTORY]);
    assert.equal((await settlePriorCollections(root)).archived, 1);
    assert.deepEqual(await listing(root), [SETTLED_DIRECTORY]);
  });
});

test('archiving is idempotent and a stray intent with an unproven phase stays put', async () => {
  await journal(async (root) => {
    await collection(root, id(1));
    assert.equal(await archiveSettledCollection(root, id(1)), true);
    assert.equal(await archiveSettledCollection(root, id(1)), false);
    const state = await snapshot(join(root, SETTLED_DIRECTORY));
    for (let run = 0; run < 3; run++) {
      const result = await settlePriorCollections(root);
      assert.deepEqual([result.scanned, result.archived, result.archiveFailed], [0, 0, false]);
    }
    assert.deepEqual(await snapshot(join(root, SETTLED_DIRECTORY)), state);
    // An intent whose archived phase no longer proves settlement is not moved.
    await collection(root, id(2));
    await rename(join(root, phaseName(id(2))), join(root, SETTLED_DIRECTORY, phaseName(id(2))));
    await rm(join(root, SETTLED_DIRECTORY, phaseName(id(2)), 'receipt.json'));
    await settlePriorCollections(root);
    assert.ok((await listing(root)).includes(intentName(id(2))));
  });
});

test('a record ID is fresh only while neither the root nor settled/ has seen it', async () => {
  await journal(async (root) => {
    const archive = join(root, SETTLED_DIRECTORY);
    await mkdir(archive, { mode: 0o700 });
    await assertFreshRecord(root, id(9));
    // Child phase still in the root.
    await collection(root, id(1));
    await assert.rejects(assertFreshRecord(root, id(1)), /fresh_intent_required/);
    // Child phase archived (its intent left in the root, as after a lost directory entry).
    await collection(root, id(2));
    await rename(join(root, phaseName(id(2))), join(archive, phaseName(id(2))));
    await assert.rejects(assertFreshRecord(root, id(2)), /fresh_intent_required/);
    // Only the launcher intent archived (as after a crash between the two moves).
    await collection(root, id(3));
    await rename(join(root, intentName(id(3))), join(archive, intentName(id(3))));
    await rm(join(root, phaseName(id(3))), { recursive: true });
    await assert.rejects(assertFreshRecord(root, id(3)), /fresh_intent_required/);
    await assertFreshRecord(root, id(9));
  });
});

test('the bridge handover check refuses an archived intent whose receipt is corrupt', async () => {
  await journal(async (root) => {
    for (const n of [1, 2]) await collection(root, id(n));
    assert.equal((await settlePriorCollections(root)).archived, 2);
    assert.equal((await inspectPriorBridgeHandoverSettlement(root)).length, 2);
    await writeFile(join(root, SETTLED_DIRECTORY, intentName(id(1)), 'receipt.json'), '{"version":', { mode: 0o600 });
    await assert.rejects(inspectPriorBridgeHandoverSettlement(root), /prior_settlement_unknown/);
  });
});

test('the bridge handover check refuses an archived intent whose archived phase is gone', async () => {
  await journal(async (root) => {
    for (const n of [1, 2]) await collection(root, id(n));
    assert.equal((await settlePriorCollections(root)).archived, 2);
    await rm(join(root, SETTLED_DIRECTORY, phaseName(id(1))), { recursive: true });
    await assert.rejects(inspectPriorBridgeHandoverSettlement(root), /prior_settlement_unknown/);
  });
});

test('the own collection stays put when its journal is malformed even though both receipts match', async () => {
  await journal(async (root) => {
    await collection(root, id(1));
    // Collector and launcher receipts still agree; only the journal is wrong.
    const observations = join(root, phaseName(id(1)), 'observations.json');
    const value = JSON.parse(await readFile(observations, 'utf8'));
    await writeFile(observations, JSON.stringify({ ...value, inputDigest: '1'.repeat(64) }), { mode: 0o600 });
    const before = await snapshot(root);
    assert.equal(await archiveSettledCollection(root, id(1)), false);
    assert.deepEqual(
      (await listing(root)).filter((name) => name !== SETTLED_DIRECTORY),
      [intentName(id(1)), phaseName(id(1))].sort(),
    );
    const after = await snapshot(root);
    for (const [file, content] of Object.entries(before)) assert.equal(after[file], content);
  });
});

test('both parent directories are fsynced after the last move', async () => {
  await journal(async (root) => {
    for (const n of [1, 2]) await collection(root, id(n));
    const events: string[] = [];
    await settlePriorCollections(root, {
      async rename(from, to) {
        events.push(`rename:${from}`);
        await rename(from, to);
      },
      async syncDirectory(path) {
        events.push(`sync:${path}`);
      },
    });
    const lastMove = events.findLastIndex((event) => event.startsWith('rename:'));
    assert.equal(events.filter((event) => event.startsWith('rename:')).length, 4);
    for (const dir of [root, join(root, SETTLED_DIRECTORY)])
      assert.ok(events.lastIndexOf(`sync:${dir}`) > lastMove, `${dir} synced after the last move`);

    await collection(root, id(3));
    events.length = 0;
    assert.equal(
      await archiveSettledCollection(root, id(3), {
        async syncDirectory(path) {
          events.push(`sync:${path}`);
        },
      }),
      true,
    );
    assert.deepEqual(events.sort(), [`sync:${root}`, `sync:${join(root, SETTLED_DIRECTORY)}`].sort());
  });
});

test('each launch archives at most the sweep limit', async () => {
  await journal(async (root) => {
    for (let n = 1; n <= 5; n++) await collection(root, id(n));
    const counts = [];
    for (let run = 0; run < 4; run++) counts.push((await settlePriorCollections(root, { limit: 2 })).archived);
    assert.deepEqual(counts, [2, 2, 1, 0]);
    assert.ok(ARCHIVE_SWEEP_LIMIT >= 256);
  });
});

test('with 1,500 settled collections the scan reads nothing once the sweep has run', async (t) => {
  await journal(async (root) => {
    const total = 1500;
    for (let start = 1; start <= total; start += 50)
      await Promise.all(
        Array.from({ length: Math.min(50, total - start + 1) }, (_, k) =>
          collection(root, id(start + k), { protocol: (start + k) % 10 === 0 ? 'v3' : 'v1' }),
        ),
      );
    const sweeps = [];
    let remaining = total;
    while (remaining > 0) {
      const result = await settlePriorCollections(root);
      assert.equal(result.archiveFailed, false);
      assert.ok(result.archived > 0 && result.archived <= ARCHIVE_SWEEP_LIMIT);
      remaining -= result.archived;
      sweeps.push(
        `${result.scanned} scanned in ${Math.round(result.scanMs)} ms, ${result.archived} archived in ${Math.round(result.archiveMs)} ms`,
      );
    }
    t.diagnostic(sweeps.join('; '));
    const started = performance.now();
    const steady = await settlePriorCollections(root);
    const elapsed = performance.now() - started;
    t.diagnostic(`steady state: ${Math.round(elapsed)} ms`);
    assert.equal(steady.scanned, 0);
    assert.equal(steady.archived, 0);
    assert.ok(elapsed < 250, `steady-state scan took ${elapsed} ms`);
    assert.equal((await listing(join(root, SETTLED_DIRECTORY))).length, 2 * total);
  });
});
