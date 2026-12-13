import type { ChildProcess } from 'node:child_process';
import { Writable } from 'node:stream';
import type { ReleaseVerificationRequest } from '../../apps/web/src/server/admin/release-verification.ts';
import { immutableImageBoundary } from './immutable-code.mts';
import { boolean, object, required, text } from './validation.mts';
export interface CollectorReceipt {
  version: string;
  classification: string;
  appendAttempted: boolean;
  appendAcknowledged: boolean;
  ambiguousWrite: boolean;
  retryAuthorized: boolean;
  signingAttempted: boolean;
  staffAuthorityGranted: boolean;
  deployedWasmServerDigest: string;
}
export interface LauncherReceipt {
  version: string;
  classification: string;
  appendAttempted: boolean;
  appendAcknowledged: boolean;
  ambiguousWrite: boolean;
  retryAuthorized: boolean;
}

/** Owner-only outer boundary. This source is NOT native qualification. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { qualifyVerifierArtifact, VERIFIER_NODE_VERSION } from '../../deployment/release-verifier/artifact.mts';
import { VERIFIER_CODE, VERIFIER_NODE, VERIFIER_STATE } from './paths.mts';
import { releaseProfile } from './profiles.mts';

export { readPrivatePacket } from './private-pipe.mts';

import { parseReleaseVerificationRequest } from '../../apps/web/src/server/admin/release-verification.ts';
import { recordPhaseName } from './collector.mts';
import { OWNER_PACKET_SECRETS, ownerPhaseForRecord, parseOwnerPrivatePacket } from './collector-native.mts';

const ROOT = VERIFIER_STATE;
const PREFIX = 'm5-trusted-release-collector-native-run-20261011';
const INTENT_PREFIX = 'm5-trusted-release-launch-intent-';
/** Proven settled collections move here, on the same filesystem as the journal root. */
export const SETTLED_DIRECTORY = 'settled';
/** At most this many already-settled collections are archived before one collection. */
export const ARCHIVE_SWEEP_LIMIT = 512;
const REPOSITORY = VERIFIER_CODE;
const SCRIPT = fileURLToPath(new URL('./collector-native.mts', import.meta.url));
const EXECUTABLE = VERIFIER_NODE;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const replyKeys = [
  'version',
  'classification',
  'appendAttempted',
  'appendAcknowledged',
  'ambiguousWrite',
  'retryAuthorized',
  'signingAttempted',
  'staffAuthorityGranted',
  'deployedWasmServerDigest',
].sort();
/** v1/v2 receipts (written before the app-wide reads were removed) also carry this field. */
const legacyReplyKeys = [...replyKeys, 'sdkInternalHttpAttempts'].sort();

async function privateDirectory(path: string) {
  const stat = await lstat(path);
  assert.ok(
    stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid?.(),
    'private_directory_required',
  );
  assert.equal(await realpath(path), resolve(path), 'private_directory_required');
}
async function privateJson(path: string, maximumBytes = 16384, canonical = false) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    assert.ok(
      stat.isFile() && (stat.mode & 0o777) === 0o600 && stat.uid === process.getuid?.() && stat.size <= maximumBytes,
      'private_record_required',
    );
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile());
    const value = object(JSON.parse(text));
    if (canonical) assert.equal(JSON.stringify(value), text, 'collector_record_not_canonical');
    return value;
  } finally {
    await handle.close();
  }
}
async function durable(path: string, value: unknown) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const parent = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
export function qualifyCollectorReceipt(input: unknown): CollectorReceipt {
  const value = object(input);
  const legacy = ['m5-owner-trusted-release-collector-v1', 'm5-owner-trusted-release-collector-v2'].includes(
    text(value.version),
  );
  assert.ok(legacy || value.version === 'm5-owner-trusted-release-collector-v3');
  assert.deepEqual(Object.keys(value).sort(), legacy ? legacyReplyKeys : replyKeys, 'closed_receipt_required');
  if (legacy) assert.equal(value.sdkInternalHttpAttempts, 'NOT_ASSERTED');
  assert.ok(
    ['TRUSTED_RELEASE_COLLECT_APPEND_ACK', 'TRUSTED_RELEASE_COLLECT_STOPPED'].includes(text(value.classification)),
  );
  for (const key of ['appendAttempted', 'appendAcknowledged', 'ambiguousWrite'])
    assert.equal(typeof value[key], 'boolean');
  assert.equal(value.retryAuthorized, false);
  assert.equal(value.signingAttempted, false);
  assert.equal(value.staffAuthorityGranted, false);
  assert.equal(value.deployedWasmServerDigest, 'UNAVAILABLE_NOT_ASSERTED');
  assert.ok(!value.appendAcknowledged || value.appendAttempted);
  if (value.classification === 'TRUSTED_RELEASE_COLLECT_APPEND_ACK')
    assert.ok(value.appendAttempted && value.appendAcknowledged && !value.ambiguousWrite);
  return {
    version: text(value.version),
    classification: text(value.classification),
    appendAttempted: boolean(value.appendAttempted),
    appendAcknowledged: boolean(value.appendAcknowledged),
    ambiguousWrite: boolean(value.ambiguousWrite),
    retryAuthorized: boolean(value.retryAuthorized),
    signingAttempted: boolean(value.signingAttempted),
    staffAuthorityGranted: boolean(value.staffAuthorityGranted),
    deployedWasmServerDigest: text(value.deployedWasmServerDigest),
  };
}
/** v1 journal order; v2 renamed/dropped two management reads; v3 (current) has no management reads. */
const operations = [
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
const MANAGEMENT_OPERATIONS = [
  'AUTHENTICATE_EXISTING_MANAGEMENT_SESSION',
  'ActiveAppReleaseFromApiKey',
  'AppVersions',
  'AppVersionByTag',
];
const protocols = {
  v1: { operations, sdkReadMethods: 4 },
  v2: {
    operations: operations
      .filter((op) => op !== 'AppVersionByTag')
      .map((op) => (op === 'ActiveAppReleaseFromApiKey' ? 'FixedActiveAppRelease' : op)),
    sdkReadMethods: 3,
  },
  v3: { operations: operations.filter((op) => !MANAGEMENT_OPERATIONS.includes(op)), sdkReadMethods: undefined },
} as const;
async function inspectPhase(path: string) {
  try {
    await privateDirectory(path);
    const invocation = await privateJson(join(path, 'invocation.json'), 16384, true);
    assert.match(text(invocation.recordId), UUID);
    assert.ok(basename(path) === PREFIX || basename(path) === recordPhaseName(text(invocation.recordId)));
    const protocol =
      invocation.version === 'm5-owner-collector-invocation-v1'
        ? 'v1'
        : invocation.version === 'm5-owner-collector-invocation-v2'
          ? 'v2'
          : 'v3';
    const { operations: phaseOperations, sdkReadMethods } = protocols[protocol];
    const appendIndex = phaseOperations.length - 1;
    assert.deepEqual(invocation, {
      version: `m5-owner-collector-invocation-${protocol}`,
      recordId: invocation.recordId,
      ...(sdkReadMethods === undefined ? {} : { sdkReadMethods }),
      ownerOAuthPosts: 1,
      ownerAdminSelectedReads: 3,
      appendCalls: 1,
      maximumDurationMs: 300000,
      ...(protocol === 'v3' ? {} : { sdkInternalHttpAttempts: 'NOT_ASSERTED' }),
      retryAuthorized: false,
    });
    const names = (await readdir(path)).filter((name) => name.startsWith('reservation-')).sort();
    assert.ok(names.length <= phaseOperations.length);
    let appendReserved = false;
    for (let index = 0; index < names.length; index++) {
      assert.equal(names[index], `reservation-${String(index + 1).padStart(2, '0')}.json`);
      const reservation = await privateJson(join(path, required(names[index])), 16384, true);
      const expectedKeys = ['version', 'ordinal', 'operation', 'reservedAt'];
      if (index === appendIndex) expectedKeys.push('recordId', 'inputDigest');
      assert.deepEqual(Object.keys(reservation).sort(), expectedKeys.sort());
      assert.equal(reservation.version, `m5-owner-collector-reservation-${protocol}`);
      assert.equal(reservation.ordinal, index + 1);
      assert.equal(reservation.operation, phaseOperations[index]);
      assert.equal(new Date(text(reservation.reservedAt)).toISOString(), reservation.reservedAt);
      if (index === appendIndex) {
        assert.equal(reservation.recordId, invocation.recordId);
        assert.match(text(reservation.inputDigest), /^[0-9a-f]{64}$/);
        const observations = await privateJson(join(path, 'observations.json'), 1048576, true);
        assert.deepEqual(
          Object.keys(observations).sort(),
          protocol === 'v3'
            ? ['inputDigest', 'readiness', 'recordId']
            : ['activeObservation', 'inputDigest', 'moduleObservation', 'readiness', 'recordId'],
        );
        assert.equal(observations.recordId, reservation.recordId);
        assert.equal(observations.inputDigest, reservation.inputDigest);
        appendReserved = true;
      }
    }
    let receipt: CollectorReceipt | undefined;
    try {
      receipt = qualifyCollectorReceipt(await privateJson(join(path, 'receipt.json'), 16384, true));
      assert.equal(receipt.version, `m5-owner-trusted-release-collector-${protocol}`);
    } catch (error) {
      if (appendReserved || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    assert.ok(!receipt?.ambiguousWrite);
    assert.ok(!receipt?.appendAttempted || appendReserved);
    // A freshness failure after reservation but before the append is settled
    // no-write only when the collector's complete closed STOP receipt proves it.
    assert.ok(!appendReserved || receipt);
    return { phase: basename(path), appendReserved, settled: Boolean(receipt) };
  } catch {
    throw new Error('prior_settlement_unknown');
  }
}
/** Only own phase names are inspected; no unrelated captures are opened. */
export async function inspectPriorCollectorSettlement(parent: string) {
  await privateDirectory(parent);
  const names = (await readdir(parent)).filter((name) => name === PREFIX || name.startsWith(`${PREFIX}-`));
  const phases = [];
  const batchSize = 4;
  for (let offset = 0; offset < names.length; offset += batchSize) {
    // Drain every check in the batch before the caller can release its exclusive launch lock.
    const checked = await Promise.allSettled(
      names.slice(offset, offset + batchSize).map(async (name) => {
        if (name !== PREFIX && !UUID.test(name.slice(PREFIX.length + 1))) throw new Error('prior_settlement_unknown');
        return inspectPhase(join(parent, name));
      }),
    );
    for (const result of checked) {
      if (result.status === 'rejected') throw result.reason;
      phases.push(result.value);
    }
  }
  return phases;
}

function launcherReceiptForCollector(collector: CollectorReceipt): LauncherReceipt {
  return {
    version: 'm5-owner-trusted-release-launch-v1',
    classification: collector.classification,
    ambiguousWrite: collector.ambiguousWrite,
    appendAttempted: collector.appendAttempted,
    appendAcknowledged: collector.appendAcknowledged,
    retryAuthorized: false,
  };
}
function qualifyLauncherReceipt(input: unknown): LauncherReceipt {
  const value = object(input);
  assert.deepEqual(Object.keys(value).sort(), [
    'ambiguousWrite',
    'appendAcknowledged',
    'appendAttempted',
    'classification',
    'retryAuthorized',
    'version',
  ]);
  assert.equal(value.version, 'm5-owner-trusted-release-launch-v1');
  assert.ok(
    ['TRUSTED_RELEASE_COLLECT_APPEND_ACK', 'TRUSTED_RELEASE_COLLECT_STOPPED', 'OWNER_PROCESS_TIMEOUT'].includes(
      text(value.classification),
    ),
  );
  for (const key of ['appendAttempted', 'appendAcknowledged', 'ambiguousWrite'])
    assert.equal(typeof value[key], 'boolean');
  assert.equal(value.retryAuthorized, false);
  assert.ok(!value.ambiguousWrite);
  assert.ok(!value.appendAcknowledged || value.appendAttempted);
  if (value.classification === 'TRUSTED_RELEASE_COLLECT_APPEND_ACK')
    assert.ok(value.appendAttempted && value.appendAcknowledged);
  if (value.classification === 'OWNER_PROCESS_TIMEOUT') assert.ok(!value.appendAttempted && !value.appendAcknowledged);
  return {
    version: text(value.version),
    classification: text(value.classification),
    appendAttempted: boolean(value.appendAttempted),
    appendAcknowledged: boolean(value.appendAcknowledged),
    ambiguousWrite: boolean(value.ambiguousWrite),
    retryAuthorized: boolean(value.retryAuthorized),
  };
}

type PhaseSettlement = Awaited<ReturnType<typeof inspectPhase>>;
const intentName = (recordId: string) => `${INTENT_PREFIX}${recordId}`;
function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
async function absent(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}
async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** One launcher intent against its own already inspected child phase: the durable launcher receipt
 * must be exactly what that phase's closed collector receipt yields, or a wrapper timeout over a
 * proven no-append stop. Throws on anything else. */
async function inspectLaunchIntent(intentPath: string, recordId: string, phasePath: string, phase: PhaseSettlement) {
  assert.match(recordId, UUID);
  assert.equal(basename(intentPath), intentName(recordId));
  await privateDirectory(intentPath);
  const intent = await privateJson(join(intentPath, 'intent.json'), 1048576);
  assert.equal(intent.version, 'm5-owner-trusted-release-launch-intent-v1');
  assert.equal(intent.recordId, recordId);
  assert.equal(intent.retryAuthorized, false);
  assert.equal(intent.childPhase, recordPhaseName(recordId));
  assert.equal(phase.phase, intent.childPhase);
  assert.equal(basename(phasePath), intent.childPhase);
  const receipt = qualifyLauncherReceipt(await privateJson(join(intentPath, 'receipt.json')));
  const collector = qualifyCollectorReceipt(await privateJson(join(phasePath, 'receipt.json'), 16384, true));
  if (receipt.classification === 'OWNER_PROCESS_TIMEOUT') {
    // The wrapper can time out after the child has durably closed without
    // appending. Its timeout remains history; only that proven no-effect
    // settlement permits handover, never replay of an unresolved append.
    assert.equal(collector.classification, 'TRUSTED_RELEASE_COLLECT_STOPPED');
    assert.ok(!collector.appendAttempted && !collector.appendAcknowledged && !collector.ambiguousWrite);
    assert.ok(!phase.appendReserved);
  } else assert.deepEqual(receipt, launcherReceiptForCollector(collector));
}

/** Stopped bridge transition only. Caller holds the existing exclusive launch
 * fence; every prior collector and launcher must have an unambiguous receipt,
 * whether it is still in the journal root or already archived under `settled/`. */
export async function inspectPriorBridgeHandoverSettlement(parent: string) {
  try {
    const archive = join(parent, SETTLED_DIRECTORY);
    const archived = !(await absent(archive));
    const locations = new Map<string, { path: string; settlement: PhaseSettlement }>();
    for (const directory of archived ? [parent, archive] : [parent])
      for (const settlement of await inspectPriorCollectorSettlement(directory)) {
        assert.ok(settlement.settled && !locations.has(settlement.phase));
        locations.set(settlement.phase, { path: join(directory, settlement.phase), settlement });
      }
    const intents = new Set<string>();
    for (const directory of archived ? [parent, archive] : [parent])
      for (const name of await readdir(directory)) {
        if (!name.startsWith(INTENT_PREFIX)) continue;
        assert.ok(!intents.has(name));
        intents.add(name);
        const recordId = name.slice(INTENT_PREFIX.length);
        assert.match(recordId, UUID);
        const location = locations.get(recordPhaseName(recordId));
        assert.ok(location);
        await inspectLaunchIntent(join(directory, name), recordId, location.path, location.settlement);
      }
    return [...locations.values()].map(({ settlement }) => settlement);
  } catch {
    throw new Error('prior_settlement_unknown');
  }
}

export interface ArchivePorts {
  /** Test seam for crash simulation; production uses `fs.rename`. */
  rename?: (from: string, to: string) => Promise<void>;
  /** Test seam to observe directory fsyncs; production fsyncs the directory. */
  syncDirectory?: (path: string) => Promise<void>;
}
async function archiveDirectory(root: string, sync: (path: string) => Promise<void>) {
  const path = join(root, SETTLED_DIRECTORY);
  try {
    await mkdir(path, { mode: 0o700 });
    await sync(root);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  await privateDirectory(path);
  return path;
}
/** Moves one collection whose child phase this lock holder has just proven settled: launcher intent
 * first, then the child phase. Every intermediate state stays checkable: until the phase leaves the
 * root every launch inspects it as before, and a stray intent is finished by the next sweep. Returns
 * false, moving nothing, when the launcher intent does not prove the same settlement. Only an I/O
 * failure of the move itself throws. The caller fsyncs both parent directories. */
async function archiveProvenCollection(
  root: string,
  archive: string,
  settlement: PhaseSettlement,
  move: (from: string, to: string) => Promise<void>,
) {
  if (!settlement.settled || settlement.phase === PREFIX) return false;
  const recordId = settlement.phase.slice(PREFIX.length + 1);
  if (!UUID.test(recordId)) return false;
  const intent = intentName(recordId);
  const inRoot = !(await absent(join(root, intent)));
  const inArchive = !(await absent(join(archive, intent)));
  // No launcher intent (nothing proves the launcher settled) or a duplicate: keep it in the root.
  if (inRoot === inArchive) return false;
  if (!(await absent(join(archive, settlement.phase)))) return false;
  try {
    await inspectLaunchIntent(
      join(inRoot ? root : archive, intent),
      recordId,
      join(root, settlement.phase),
      settlement,
    );
  } catch {
    return false;
  }
  if (inRoot) await move(join(root, intent), join(archive, intent));
  await move(join(root, settlement.phase), join(archive, settlement.phase));
  return true;
}
/** Finishes a move that stopped after the child phase was archived but before its intent was:
 * an intent left in the root whose phase is only in `settled/` and still proves the settlement. */
async function archiveStrayIntents(
  root: string,
  archive: string,
  names: string[],
  move: (from: string, to: string) => Promise<void>,
) {
  for (const name of names) {
    if (!name.startsWith(INTENT_PREFIX)) continue;
    const recordId = name.slice(INTENT_PREFIX.length);
    if (!UUID.test(recordId)) continue;
    const phase = recordPhaseName(recordId);
    if (!(await absent(join(root, phase))) || (await absent(join(archive, phase)))) continue;
    if (!(await absent(join(archive, name)))) continue;
    try {
      const settlement = await inspectPhase(join(archive, phase));
      assert.ok(settlement.settled);
      await inspectLaunchIntent(join(root, name), recordId, join(archive, phase), settlement);
    } catch {
      continue;
    }
    await move(join(root, name), join(archive, name));
  }
}

export interface PriorSettlement {
  /** Child phases still in the journal root that this launch inspected. */
  scanned: number;
  /** Proven settled collections moved to `settled/` by this call. */
  archived: number;
  /** A move or fsync failed; nothing unproven moved, and the next launch retries. */
  archiveFailed: boolean;
  scanMs: number;
  archiveMs: number;
}
/** Runs under the exclusive launch lock before a collection. The scan of the journal root is the
 * existing blocking check: an unresolved or ambiguous phase still refuses the launch. Collections it
 * proves settled (and whose launcher intent proves the same) are then moved to `settled/`, at most
 * `limit` per call, so later scans read only what is not yet settled. History is not cached: every
 * launch reads the root from disk, and nothing is deleted. */
export async function settlePriorCollections(
  root: string,
  { limit = ARCHIVE_SWEEP_LIMIT, ...ports }: ArchivePorts & { limit?: number } = {},
): Promise<PriorSettlement> {
  const started = performance.now();
  const phases = await inspectPriorCollectorSettlement(root);
  const scanned = performance.now();
  const result = { scanned: phases.length, archived: 0, archiveFailed: false };
  const move = ports.rename ?? rename;
  const sync = ports.syncDirectory ?? syncDirectory;
  try {
    const names = await readdir(root);
    const settled = phases.filter((phase) => phase.settled && phase.phase !== PREFIX);
    const stray = names.some((name) => name.startsWith(INTENT_PREFIX));
    if (settled.length > 0 || (stray && !(await absent(join(root, SETTLED_DIRECTORY))))) {
      const archive = await archiveDirectory(root, sync);
      let moved = false;
      const tracked = async (from: string, to: string) => {
        moved = true;
        await move(from, to);
      };
      try {
        for (const phase of settled) {
          if (result.archived >= limit) break;
          if (await archiveProvenCollection(root, archive, phase, tracked)) result.archived++;
        }
        if (result.archived < limit) await archiveStrayIntents(root, archive, names, tracked);
      } finally {
        if (moved) {
          await sync(root);
          await sync(archive);
        }
      }
    }
  } catch {
    result.archiveFailed = true;
  }
  return { ...result, scanMs: scanned - started, archiveMs: performance.now() - scanned };
}
/** Archives the collection this lock holder just settled, after its launcher receipt is durable.
 * Returns false, moving nothing, unless the phase and intent prove settlement with the same checks
 * the scan and bridge handover use. */
export async function archiveSettledCollection(root: string, recordId: string, ports: ArchivePorts = {}) {
  let settlement: PhaseSettlement;
  try {
    settlement = await inspectPhase(join(root, recordPhaseName(recordId)));
  } catch {
    return false;
  }
  if (!settlement.settled) return false;
  const sync = ports.syncDirectory ?? syncDirectory;
  const archive = await archiveDirectory(root, sync);
  let moved = false;
  const move = ports.rename ?? rename;
  try {
    return await archiveProvenCollection(root, archive, settlement, async (from, to) => {
      moved = true;
      await move(from, to);
    });
  } finally {
    if (moved) {
      await sync(root);
      await sync(archive);
    }
  }
}

/** A record ID is fresh only if neither the journal root nor the settled archive has seen it: its
 * child phase is in neither, and its launcher intent is not archived. (An intent still in the root
 * is refused by the launcher's exclusive `mkdir`.) Throws `fresh_intent_required` otherwise. */
export async function assertFreshRecord(root: string, recordId: string) {
  const phase = recordPhaseName(recordId);
  for (const path of [
    join(root, phase),
    join(root, SETTLED_DIRECTORY, phase),
    join(root, SETTLED_DIRECTORY, intentName(recordId)),
  ])
    if (!(await absent(path))) throw new Error('fresh_intent_required');
}

/** Real process seam; the production caller supplies only its fixed child.
 * Test ports may spawn synthetic processes, never used by executable main. */
export async function runBoundedCollectorProcess({
  verificationRequest,
  packet,
  phaseRoot,
  recordId,
  spawnChild,
  timeoutMs = 300000,
  maximumBytes = 1048576,
  profileName,
}: {
  verificationRequest?: ReleaseVerificationRequest;
  packet: Buffer;
  phaseRoot: string;
  recordId: string;
  spawnChild?: (options: {
    executable: string;
    script: string;
    env: NodeJS.ProcessEnv;
    profileName?: string;
  }) => ChildProcess;
  timeoutMs?: number;
  maximumBytes?: number;
  profileName?: string;
}): Promise<LauncherReceipt> {
  releaseProfile(profileName);
  assert.ok(timeoutMs > 0 && timeoutMs <= 300000 && maximumBytes > 0 && maximumBytes <= 1048576);
  recordPhaseName(recordId);
  if (verificationRequest)
    verificationRequest = parseReleaseVerificationRequest(verificationRequest, releaseProfile(profileName).versionId);
  const childPhase = join(phaseRoot, recordPhaseName(recordId));
  const env = {
    PATH: `${dirname(EXECUTABLE)}:/usr/bin:/bin`,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    ...(verificationRequest ? { INSIGNIA_RELEASE_VERIFICATION_FD: '3' } : {}),
  };
  const child = spawnChild
    ? spawnChild({ executable: EXECUTABLE, script: SCRIPT, env, ...(profileName ? { profileName } : {}) })
    : spawn(EXECUTABLE, [SCRIPT, ...(profileName ? [profileName] : [])], {
        cwd: REPOSITORY,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe', ...(verificationRequest ? ['pipe' as const] : [])],
      });
  const input = required(child.stdin),
    output = required(child.stdout),
    errors = required(child.stderr);
  let total = 0;
  const chunks: Buffer[] = [];
  let stopped = false,
    reason = 'PRIVATE_OWNER_COLLECTION_UNQUALIFIED';
  const kill = () => {
    try {
      process.kill(-required(child.pid), 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  };
  const stop = (why: string) => {
    if (stopped) return;
    stopped = true;
    reason = why;
    kill();
  };
  const timer = setTimeout(() => stop('OWNER_PROCESS_TIMEOUT'), timeoutMs);
  const consume = (chunk: unknown, stdout: boolean) => {
    if (!Buffer.isBuffer(chunk)) {
      stop('OWNER_PROCESS_UNQUALIFIED');
      return;
    }
    total += chunk.length;
    if (total > maximumBytes) {
      stop('OWNER_PROCESS_OUTPUT_LIMIT');
      return;
    }
    if (stdout) chunks.push(Buffer.from(chunk));
  };
  output.on('data', (chunk: unknown) => consume(chunk, true));
  errors.on('data', (chunk: unknown) => consume(chunk, false));
  input.on('error', () => stop('OWNER_PROCESS_UNQUALIFIED'));
  let code: number | null;
  try {
    const exited = new Promise<number | null>((resolveExit) => {
      child.once('error', () => {
        stop('OWNER_PROCESS_UNQUALIFIED');
        resolveExit(null);
      });
      child.once('close', (exitCode: number | null) => resolveExit(exitCode));
    });
    if (verificationRequest) {
      const requestPipe = child.stdio[3];
      assert.ok(requestPipe instanceof Writable);
      requestPipe.on('error', () => stop('OWNER_PROCESS_UNQUALIFIED'));
      requestPipe.end(JSON.stringify(verificationRequest));
    }
    input.end(packet);
    code = await exited;
  } finally {
    clearTimeout(timer);
    // A successful leader may still leave descendants; kill the group always.
    kill();
  }
  let selected: CollectorReceipt | undefined;
  if (!stopped) {
    try {
      const bytes = Buffer.concat(chunks);
      try {
        selected = qualifyCollectorReceipt(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()));
      } finally {
        bytes.fill(0);
      }
      assert.equal(code, selected.classification === 'TRUSTED_RELEASE_COLLECT_APPEND_ACK' ? 0 : 1);
      const durableReceipt = qualifyCollectorReceipt(await privateJson(join(childPhase, 'receipt.json')));
      assert.deepEqual(selected, durableReceipt);
      await inspectPhase(childPhase);
    } catch {
      selected = undefined;
    }
  }
  for (const chunk of chunks) chunk.fill(0);
  packet.fill(0);
  if (selected) return launcherReceiptForCollector(selected);
  let appendReserved = false;
  try {
    for (const name of await readdir(childPhase))
      if (/^reservation-[0-9]{2}\.json$/.test(name)) {
        const value = await privateJson(join(childPhase, name));
        if (value.operation === 'APPEND_TRUSTED_RELEASE_ONCE') appendReserved = true;
      }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) appendReserved = true;
  }
  return {
    version: 'm5-owner-trusted-release-launch-v1',
    classification: reason,
    ambiguousWrite: appendReserved,
    appendAttempted: appendReserved,
    appendAcknowledged: false,
    retryAuthorized: false,
  };
}

export const SOURCE_PATHS = [
  'scripts/release/launch.mts',
  'scripts/release/launch.test.mts',
  'scripts/release/launch-archive.test.mts',
  'scripts/release/private-pipe.mts',
  'scripts/release/paths.mts',
  'scripts/release/validation.mts',
  'scripts/release/collector-fixture.mts',
  'scripts/release/boundary-fixture.mts',
  'scripts/release/serve.mts',
  'scripts/release/server.mts',
  'apps/web/src/server/admin/release-verification.ts',
  ...[
    'collector-native',
    'collector',
    'collector.test',
    'immutable-code',
    'immutable-code.test',
    'owner-https',
    'owner-boundaries.test',
    'tenant-binding',
    'tenant-binding.test',
  ].map((name) => `scripts/release/${name}.mts`),
  'scripts/release/append.mts',
  'scripts/release/profiles.mts',
  'deployment/m8-journey/release-binding.json',
  'deployment/m8-journey/app-proxy-release-binding.json',
  'deployment/m8-journey/theme-release-binding.json',
  'deployment/m8-journey/cookie-theme-release-binding.json',
  'deployment/m8-journey/preview-theme-release-binding.json',
  'deployment/m8-journey/lean-markets-release-binding.json',
  'deployment/m8-journey/lean-privacy-release-binding.json',
  'apps/web/package.json',
  'pnpm-lock.yaml',
];
export function qualifyCodeInputPath(path: string) {
  assert.equal(resolve(path), path, 'input_path_unqualified');
  assert.ok(path === EXECUTABLE || path.startsWith(`${REPOSITORY}/`), 'input_path_unqualified');
  assert.ok(path === EXECUTABLE || /\.(?:mjs|cjs|js|ts|mts|cts|json|node|yaml)$/.test(path), 'code_input_required');
  assert.ok(
    !/^(?:\.env.*|auth\.json|session\.json|context\.json)$/.test(basename(path)),
    'private_auth_input_forbidden',
  );
}
/** The fixed private qualification is owner-frozen AFTER source/build review.
 * No caller executable/path is accepted by the production stdin protocol. */
export async function qualifyLaunchInputs(input: unknown) {
  const qualification = object(input);
  assert.deepEqual(Object.keys(qualification).sort(), ['manifestSha256', 'version']);
  assert.equal(qualification.version, 'insignia-release-verifier-identity-v1');
  const manifest = await qualifyVerifierArtifact(REPOSITORY, text(qualification.manifestSha256));
  for (const path of SOURCE_PATHS) assert.ok(Object.hasOwn(manifest.files, path), 'required_source_input_missing');
  assert.ok(manifest.files['bin/node'], 'fixed_runtime_missing');
  const require = createRequire(new URL('../../worker/package.json', import.meta.url));
  for (const name of ['database', 'shopify']) {
    const entry = await realpath(require.resolve(`@insignia/${name}`));
    assert.ok(
      entry.startsWith(`${REPOSITORY}/`) && manifest.files[entry.slice(REPOSITORY.length + 1)],
      'built_runtime_missing',
    );
  }
  return {
    reviewedHead: manifest.sourceHead,
    reviewedTree: manifest.sourceTree,
    inputInventoryDigest: qualification.manifestSha256,
  };
}

/** A collection runs only on the packaged runtime: the artifact's own `bin/node` at the exact
 * version the verifier was packaged and qualified with. */
export function assertFixedRuntime({ execPath = process.execPath, version = process.version } = {}) {
  assert.equal(execPath, EXECUTABLE, 'fixed_runtime_required');
  assert.equal(version, VERIFIER_NODE_VERSION, 'fixed_runtime_required');
}

/** One secret-free line per collection: durations, counts and the closed launcher
 * classification only. No profile, store, token or payload value. */
export interface ReleaseLaunchTiming {
  classification: 'RELEASE_VERIFICATION_TIMING';
  outcome: string;
  scanMs: number | null;
  scanned: number | null;
  archived: number;
  archiveFailed: boolean;
  collectionMs: number;
}
export type ReleaseLaunchTimingObserver = (timing: ReleaseLaunchTiming) => void;

/** Static code qualification may be reused only inside the proved read-only
 * image process. This does not cache native authority, credentials or history.
 * Writable/portable deployments retain full per-launch qualification.
 */
export async function createQualifiedReleaseLauncher({ onTiming }: { onTiming?: ReleaseLaunchTimingObserver } = {}) {
  // Every collection asserts the packaged runtime; refuse at receiver startup too, so a runtime
  // mismatch stops the container instead of failing each buyer request later.
  assertFixedRuntime();
  const boundary = async () => {
    try {
      return immutableImageBoundary(await readFile('/proc/self/mountinfo', 'utf8'), REPOSITORY);
    } catch {
      return null;
    }
  };
  const before = await boundary();
  if (!before)
    return (packet: Buffer, request?: ReleaseVerificationRequest, profileName?: string) =>
      launch(packet, request, profileName, undefined, onTiming);
  const qualified = await qualifyLaunchInputs(await privateJson(join(REPOSITORY, 'identity.json'), 16384));
  assert.equal(await boundary(), before, 'immutable_code_boundary_changed');
  return (packet: Buffer, request?: ReleaseVerificationRequest, profileName?: string) =>
    launch(
      packet,
      request,
      profileName,
      {
        qualified,
        current: async () => assert.equal(await boundary(), before, 'immutable_code_boundary_changed'),
      },
      onTiming,
    );
}
export function launchQualifiedTrustedRelease(
  packet: Buffer,
  request?: ReleaseVerificationRequest,
  profileName?: string,
) {
  return launch(packet, request, profileName);
}

async function launch(
  packetBytes: Buffer,
  verificationRequest?: ReleaseVerificationRequest,
  profileName?: string,
  code?: { qualified: Awaited<ReturnType<typeof qualifyLaunchInputs>>; current(): Promise<void> },
  onTiming?: ReleaseLaunchTimingObserver,
) {
  const started = performance.now();
  let prior: PriorSettlement | undefined;
  let archivedOwn = false,
    archiveOwnFailed = false,
    outcome = 'LAUNCH_REFUSED';
  try {
    releaseProfile(profileName);
    if (verificationRequest) {
      verificationRequest = parseReleaseVerificationRequest(verificationRequest, releaseProfile(profileName).versionId);
      assert.ok(verificationRequest.deadlineMs > Date.now() && verificationRequest.deadlineMs <= Date.now() + 300000);
    }
    assertFixedRuntime();
    await privateDirectory(ROOT);
    const packet = parseOwnerPrivatePacket(new TextDecoder('utf-8', { fatal: true }).decode(packetBytes));
    const recordId = packet.recordId;
    for (const name of OWNER_PACKET_SECRETS) Reflect.set(packet, name, undefined);
    const lock = join(ROOT, 'm5-trusted-release-launch-exclusive');
    await mkdir(lock, { mode: 0o700 }); // Crashed/active launcher never silently reclaimed.
    try {
      prior = await settlePriorCollections(ROOT);
      await assertFreshRecord(ROOT, recordId);
      if (code) await code.current();
      const qualified =
        code?.qualified ?? (await qualifyLaunchInputs(await privateJson(join(REPOSITORY, 'identity.json'), 16384)));
      const intent = join(ROOT, intentName(recordId));
      await mkdir(intent, { mode: 0o700 });
      await durable(join(intent, 'intent.json'), {
        version: 'm5-owner-trusted-release-launch-intent-v1',
        recordId,
        ...qualified,
        childPhase: basename(ownerPhaseForRecord(recordId)),
        ...(verificationRequest ? { verificationRequest } : {}),
        maximumSeconds: 300,
        maximumOutputBytes: 1048576,
        at: new Date().toISOString(),
        retryAuthorized: false,
      });
      const receipt = await runBoundedCollectorProcess({
        packet: packetBytes,
        phaseRoot: ROOT,
        recordId,
        verificationRequest,
        profileName,
        timeoutMs: verificationRequest
          ? Math.max(1, Math.min(300000, verificationRequest.deadlineMs - Date.now()))
          : 300000,
      });
      await durable(join(intent, 'receipt.json'), receipt);
      outcome = receipt.classification;
      // Still under the lock: a durably settled collection leaves the scanned root. An unsettled
      // or ambiguous one stays, and the next launch's scan refuses it as before.
      try {
        archivedOwn = await archiveSettledCollection(ROOT, recordId);
      } catch {
        archiveOwnFailed = true;
      }
      return receipt;
    } finally {
      packetBytes.fill(0);
      // Receipt/child settlement remain durably fenced. A killed owner retains
      // this exclusive directory, requiring explicit offline reconciliation.
      await rmdir(lock);
    }
  } catch (error) {
    if (outcome === 'LAUNCH_REFUSED' && prior) outcome = 'LAUNCH_FAILED';
    throw error;
  } finally {
    packetBytes.fill(0);
    try {
      onTiming?.({
        classification: 'RELEASE_VERIFICATION_TIMING',
        outcome,
        scanMs: prior ? Math.round(prior.scanMs) : null,
        scanned: prior?.scanned ?? null,
        archived: (prior?.archived ?? 0) + (archivedOwn ? 1 : 0),
        archiveFailed: Boolean(prior?.archiveFailed) || archiveOwnFailed,
        collectionMs: Math.round(performance.now() - started),
      });
    } catch {}
  }
}
// No manual entry: every collection names its store, so it runs only through the receiver (serve.mts).
