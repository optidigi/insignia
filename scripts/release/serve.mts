/** Privileged exact-app collector receiver. Launch only after frozen qualification;
 * private startup stdin is supplied by the operator, never the merchant runtime. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, lstat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DurableCore } from '../../packages/database/dist/index.js';
import { OWNER_PACKET_SECRETS, parseOwnerPrivatePacket } from './collector-native.mts';
import { createQualifiedReleaseLauncher } from './launch.mts';
import { VERIFIER_SOCKET_DIRECTORY } from './paths.mts';
import { readPrivatePacket } from './private-pipe.mts';
import { assertProfileAppIdentity, releaseProfile } from './profiles.mts';
import { createReleaseVerificationServer, releaseVerificationRejectionReason } from './server.mts';
import { currentTenantBinding } from './tenant-binding.mts';
import { required } from './validation.mts';

const DIRECTORY = VERIFIER_SOCKET_DIRECTORY;
const SOCKET = `${DIRECTORY}/collector.sock`;
async function main() {
  // Store credentials and append authority stay solely with this process and its
  // qualified child. No secret value is a command argument, log or disk packet.
  const emit = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir'] as const) console[name] = () => {};
  let privateInput: Buffer | undefined,
    core: DurableCore | undefined,
    server: ReturnType<typeof createReleaseVerificationServer> | undefined;
  try {
    const profileName = process.argv[2];
    assert.ok(profileName && process.argv.length === 3);
    const profile = releaseProfile(profileName);
    assertProfileAppIdentity(profile, process.env);
    // One secret-free timing line per collection: durations, journal counts and the closed outcome.
    const launchQualifiedTrustedRelease = await createQualifiedReleaseLauncher({
      onTiming(timing) {
        emit(`${JSON.stringify(timing)}\n`);
      },
    });
    const info = await lstat(DIRECTORY);
    assert.ok(
      info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700,
    );
    privateInput = await readPrivatePacket(process.stdin);
    const packet = parseOwnerPrivatePacket(new TextDecoder('utf-8', { fatal: true }).decode(privateInput));
    const require = createRequire(new URL('../../worker/package.json', import.meta.url));
    const { Pool }: typeof import('pg') = require('pg');
    const { createDurableCore }: typeof import('../../packages/database/dist/index.js') = await import(
      pathToFileURL(require.resolve('@insignia/database')).href
    );
    core = createDurableCore(
      new Pool({
        connectionString: packet.databaseUrl,
        connectionTimeoutMillis: 5000,
        query_timeout: 5000,
        options: '-c statement_timeout=5000ms -c lock_timeout=5000ms',
      }),
    );
    server = createReleaseVerificationServer({
      profileName,
      // The web sees only a bare 503; the operator log names the refused stage and a safe reason code.
      onRejected(rejection) {
        emit(`${JSON.stringify({ classification: 'RELEASE_VERIFICATION_REJECTED', ...rejection })}\n`);
      },
      async readBinding(requested) {
        return (await currentTenantBinding(required(core).tenants, requested, profile.app.appClientId)).binding;
      },
      records: required(core).trustedReleaseRecords,
      async collect(request) {
        // Fresh intent ID is independent of all prior sealed runs. The existing
        // launcher requalifies source and prior settlement before reserving IO.
        const recordId = randomUUID();
        const bytes = Buffer.from(JSON.stringify({ ...packet, recordId }));
        const result = await launchQualifiedTrustedRelease(bytes, request, profileName);
        return { ...result, recordId };
      },
    });
    await new Promise<void>((resolve, reject) => {
      required(server).once('error', reject);
      required(server).listen(SOCKET, () => resolve());
    });
    await chmod(SOCKET, 0o600);
    emit('{"classification":"PRIVATE_COLLECTOR_LISTENING_NOT_NATIVE_QUALIFICATION"}\n');
    await new Promise<void>((resolve) => {
      process.once('SIGTERM', () => resolve());
      process.once('SIGINT', () => resolve());
    });
    await new Promise<void>((resolve, reject) =>
      required(server).close((error) => (error ? reject(error) : resolve())),
    );
    server = undefined;
    for (const name of OWNER_PACKET_SECRETS) Reflect.set(packet, name, undefined);
  } catch (error) {
    // Only a secret-free reason code (see releaseVerificationRejectionReason), never a message.
    emit(
      `${JSON.stringify({ classification: 'PRIVATE_COLLECTOR_STOPPED', reason: releaseVerificationRejectionReason(error) })}\n`,
    );
    process.exitCode = 1;
  } finally {
    privateInput?.fill(0);
    if (server)
      await new Promise<void>((resolve, reject) =>
        required(server).close((error) => (error ? reject(error) : resolve())),
      );
    await core?.close();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
