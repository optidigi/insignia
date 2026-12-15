/**
 * Read-only production promote check. Given a commit, prints a checklist and the exact pins to set in infra
 * `apps/insignia/prod.env`. It never writes anything and never connects to a database: the
 * production ledger and queue schema version are the operator-supplied output of read-only queries. Exits 1 on any
 * mismatch.
 * Usage: deployment/m5-runtime/README.md, "Promote to production".
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import tar from 'tar-stream';
import { parseEurQualification } from '../../apps/web/src/server/buyer/lean-primary-market.ts';
import { resolveRuntimeReleaseProfile, SHOPIFY_APPS } from '../../packages/shopify/src/runtime-release-profile.ts';
import { releaseProfileNames } from './profiles.mts';

/** The six images `images.yml` publishes per commit as `sha-<commit>`. */
export const IMAGES = ['web', 'worker', 'verifier', 'heartbeat', 'inspector-host', 'site'] as const;
type ImageName = (typeof IMAGES)[number];
const REPOSITORY = 'ghcr.io/optidigi/insignia';
/** What the infra tracker's DERIVE_VERIFIER_MANIFEST_SHA256 hashes inside VERIFIER_IMAGE. */
const VERIFIER_MANIFEST_PATH = '/srv/insignia/verifier/manifest.json';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export type Check = { label: string; ok: boolean; details: string[] };

/** One version per line: `psql -At -c 'SELECT version FROM schema_migrations ORDER BY version'`. */
export function parseLedger(text: string): string[] {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.every((line) => /^[0-9]{1,20}$/.test(line)))
    throw new Error('The ledger must be one version per line: run the query with psql -At');
  return lines;
}

/** One line: `psql -At -c 'SELECT version FROM pgboss.version'`. */
export function parseQueueVersion(text: string): number {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1 || !/^[0-9]{1,4}$/.test(lines[0] ?? ''))
    throw new Error('The queue version must be one number: run the query with psql -At');
  return Number(lines[0]);
}

/** The commit's `QUEUE_SCHEMA_VERSION`: the only pg-boss schema its web and worker start on. */
export function commitQueueSchemaVersion(source: string): number {
  const match = /^export const QUEUE_SCHEMA_VERSION = ([0-9]+);$/m.exec(source);
  if (!match) throw new Error('QUEUE_SCHEMA_VERSION not found in apps/worker/src/queue-contract.ts');
  return Number(match[1]);
}

export function checkPromotion(input: {
  commit: string;
  /** File names in packages/database/migrations at the commit. */
  migrations: string[];
  /** Applied production versions. */
  ledger: string[];
  /** The commit's QUEUE_SCHEMA_VERSION. */
  queueSchemaVersion: number;
  /** Production's `pgboss.version`. */
  queueVersion: number;
  releaseProfile: string;
  /** INSIGNIA_EUR_NL_QUALIFICATION as it will be set; empty means EUR is off. */
  eurQualification: string;
  /** Manifest digest per image; absent when `sha-<commit>` does not exist. */
  images: ReadonlyMap<ImageName, string>;
  verifierManifestSha256: string | undefined;
}): { checks: Check[]; pins?: string[] } {
  const checks: Check[] = [];
  const tag = `sha-${input.commit}`;
  const missingImages = IMAGES.filter((name) => !input.images.has(name)).map(
    (name) => `insignia-${name}:${tag} not found`,
  );
  checks.push({
    label: `images ${tag}`,
    ok: !missingImages.length,
    details: missingImages.length ? missingImages : IMAGES.map((name) => `insignia-${name} ${input.images.get(name)}`),
  });
  checks.push(
    input.verifierManifestSha256
      ? { label: 'verifier manifest', ok: true, details: [`sha256 ${input.verifierManifestSha256}`] }
      : {
          label: 'verifier manifest',
          ok: false,
          details: [`could not read ${VERIFIER_MANIFEST_PATH} from the verifier image`],
        },
  );

  const applied = new Set(input.ledger);
  const versions = new Map(input.migrations.map((name) => [name.slice(0, name.indexOf('_')), name]));
  const pending = [...versions]
    .filter(([version]) => !applied.has(version))
    .map(([, name]) => name)
    .sort();
  const unknown = input.ledger.filter((version) => !versions.has(version));
  const ledgerDetails = [
    ...(pending.length ? [`not applied (apply in this order): ${pending.join(', ')}`] : []),
    ...(unknown.length ? [`applied but not in this commit: ${unknown.join(', ')}`] : []),
  ];
  checks.push({
    label: 'production ledger',
    ok: !ledgerDetails.length,
    details: ledgerDetails.length ? ledgerDetails : [`${applied.size} applied, equal to the commit's migrations`],
  });

  // Web and worker refuse to start on any other queue schema, and pg-boss never migrates it at start.
  checks.push(
    input.queueVersion === input.queueSchemaVersion
      ? { label: 'production queue schema', ok: true, details: [`${input.queueVersion}, as this commit needs`] }
      : {
          label: 'production queue schema',
          ok: false,
          details: [
            `production has ${input.queueVersion}, this commit needs ${input.queueSchemaVersion}: apply the queue schema first (runtime README)`,
          ],
        },
  );

  let profile: ReturnType<typeof resolveRuntimeReleaseProfile> | undefined;
  try {
    if (releaseProfileNames().includes(input.releaseProfile))
      profile = resolveRuntimeReleaseProfile(input.releaseProfile);
  } catch {}
  if (!profile)
    checks.push({
      label: 'release profile',
      ok: false,
      details: [`${input.releaseProfile} is not a reviewed release profile in this commit`],
    });
  else if (profile.app.appId !== SHOPIFY_APPS.production.appId)
    checks.push({
      label: 'release profile',
      ok: false,
      details: [`${input.releaseProfile} belongs to the staging app, not production`],
    });
  else
    checks.push({
      label: 'release profile',
      ok: true,
      details: [`${input.releaseProfile}: app version ${profile.activeVersionRef}`],
    });

  checks.push(eurCheck(input.eurQualification, profile));
  const ok = checks.every((check) => check.ok);
  const at = (name: ImageName) => `${REPOSITORY}-${name}@${input.images.get(name)}`;
  return {
    checks,
    ...(ok && {
      pins: [
        `WEB_IMAGE=${at('web')}`,
        `WORKER_IMAGE=${at('worker')}`,
        `SIGNER_IMAGE=${at('worker')}`,
        `VERIFIER_IMAGE=${at('verifier')}`,
        `VERIFIER_MANIFEST_SHA256=${input.verifierManifestSha256}`,
        `HEARTBEAT_IMAGE=${at('heartbeat')}`,
        `INSPECTOR_IMAGE=${at('inspector-host')}`,
        `INSIGNIA_RELEASE_PROFILE=${input.releaseProfile}`,
        `# apps/insignia-site/prod.env: IMAGE=${at('site')}`,
      ],
    }),
  };
}

/** #792: the EUR value must name the profile's app version and Function source, or every EUR quote fails. */
function eurCheck(raw: string, profile: ReturnType<typeof resolveRuntimeReleaseProfile> | undefined): Check {
  const label = 'EUR qualification';
  let record: ReturnType<typeof parseEurQualification>;
  try {
    // The parser web runs at startup: a value it refuses would stop production web.
    record = parseEurQualification(raw);
  } catch {
    return { label, ok: false, details: ['not a valid EUR qualification value (web would refuse to start)'] };
  }
  if (!record)
    return raw === ''
      ? { label, ok: true, details: ['empty: EUR is disabled'] }
      : { label, ok: false, details: ['EUR qualification has not been admitted (web would keep EUR disabled)'] };
  if (!profile) return { label, ok: false, details: ['no reviewed release profile to compare with'] };
  const details = [
    ...(record.activeVersionRef === profile.activeVersionRef
      ? []
      : [`activeVersionRef ${record.activeVersionRef}, profile expects ${profile.activeVersionRef}`]),
    ...(record.functionsSourceCommit === profile.functionsSourceCommit
      ? []
      : [`functionsSourceCommit ${record.functionsSourceCommit}, profile expects ${profile.functionsSourceCommit}`]),
  ];
  return details.length
    ? { label, ok: false, details }
    : { label, ok: true, details: [`names ${profile.activeVersionRef} / ${profile.functionsSourceCommit}`] };
}

const MANIFEST_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(',');

/** GHCR reads (GET only). App packages are private, so `token` is a GitHub token with read:packages. */
export function readRegistry(input: { fetch?: typeof fetch; token?: string } = {}) {
  const get = input.fetch ?? fetch;
  const tokens = new Map<string, Promise<string>>();
  const bearer = (name: ImageName) => {
    let token = tokens.get(name);
    if (!token) {
      token = (async () => {
        const response = await get(`https://ghcr.io/token?scope=repository:optidigi/insignia-${name}:pull`, {
          headers: input.token ? { authorization: `Basic ${Buffer.from(`x:${input.token}`).toString('base64')}` } : {},
        });
        const body = (await response.json().catch(() => ({}))) as { token?: unknown };
        if (!response.ok || typeof body.token !== 'string')
          throw new Error(`GHCR refused a pull token for insignia-${name}: set GHCR_TOKEN (read:packages)`);
        return body.token;
      })();
      tokens.set(name, token);
    }
    return token;
  };
  const request = async (name: ImageName, path: string, accept?: string) => {
    const headers: Record<string, string> = { authorization: `Bearer ${await bearer(name)}` };
    if (accept) headers.accept = accept;
    const response = await get(`https://ghcr.io/v2/optidigi/insignia-${name}/${path}`, { headers });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GHCR ${response.status} for insignia-${name}/${path}`);
    return response;
  };
  const manifest = async (name: ImageName, reference: string) => {
    const response = await request(name, `manifests/${reference}`, MANIFEST_TYPES);
    return response && Buffer.from(await response.arrayBuffer());
  };
  return {
    /** The digest infra pins: sha256 of the manifest bytes, as images.yml computes it. */
    async manifestDigest(name: ImageName, tag: string): Promise<string | undefined> {
      const bytes = await manifest(name, tag);
      return bytes && `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    },
    /** Same result as the infra tracker's image_file_sha256: sha256 of one file in the image, from the newest
     * layer that holds it; undefined when it is missing or empty. */
    async fileSha256(name: ImageName, tag: string, path: string): Promise<string | undefined> {
      let parsed = JSON.parse(String((await manifest(name, tag)) ?? 'null')) as {
        layers?: { digest: string }[];
        manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[];
      } | null;
      const platform = parsed?.manifests?.find(
        (m) => m.platform?.os === 'linux' && m.platform.architecture === 'amd64',
      );
      if (platform) parsed = JSON.parse(String(await manifest(name, platform.digest)));
      const wanted = path.replace(/^\/+/, '');
      const slash = wanted.lastIndexOf('/');
      const whiteout = `${wanted.slice(0, slash + 1)}.wh.${wanted.slice(slash + 1)}`;
      for (const layer of [...(parsed?.layers ?? [])].reverse()) {
        const response = await request(name, `blobs/${layer.digest}`);
        if (!response?.body) throw new Error(`GHCR layer ${layer.digest} of insignia-${name} unavailable`);
        const found = await findInLayer(Readable.fromWeb(response.body as never), wanted, whiteout);
        if (found === null) return undefined;
        if (found !== undefined) return found === EMPTY_SHA256 ? undefined : found;
      }
      return undefined;
    },
  };
}

/** sha256 of `wanted` in one gzip tar layer; null when the layer deletes it; undefined when absent. */
async function findInLayer(body: Readable, wanted: string, whiteout: string): Promise<string | null | undefined> {
  const extract = tar.extract();
  let result: string | null | undefined;
  extract.on('entry', (header, stream, next) => {
    const name = header.name.replace(/^\.?\/+/, '');
    if (result === undefined && name === wanted && header.type === 'file') {
      const hash = createHash('sha256');
      stream.on('data', (chunk: unknown) => {
        hash.update(chunk as Buffer);
      });
      stream.on('end', () => {
        result = hash.digest('hex');
        next();
      });
      return;
    }
    if (result === undefined && name === whiteout) result = null;
    stream.on('end', next);
    stream.resume();
  });
  await pipeline(body, createGunzip(), extract);
  return result;
}

async function main() {
  const { values } = parseArgs({
    options: {
      commit: { type: 'string' },
      'release-profile': { type: 'string' },
      'eur-qualification': { type: 'string' },
      ledger: { type: 'string' },
      'queue-version': { type: 'string' },
    },
  });
  const commit = values.commit ?? '';
  const usage =
    'Usage: node scripts/release/promote-check.mts --commit <40-hex sha> --release-profile <INSIGNIA_RELEASE_PROFILE> --eur-qualification <INSIGNIA_EUR_NL_QUALIFICATION or ""> --ledger <file or - for stdin> --queue-version <file>';
  if (
    !/^[0-9a-f]{40}$/.test(commit) ||
    values['release-profile'] === undefined ||
    values['eur-qualification'] === undefined ||
    values.ledger === undefined ||
    values['queue-version'] === undefined
  ) {
    console.error(usage);
    process.exit(2);
  }
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  // The profiles are this checkout's, so they must be the commit's.
  if (git('rev-parse', 'HEAD') !== commit) {
    console.error(`Run this from a checkout of ${commit} (git worktree add <dir> ${commit}).`);
    process.exit(2);
  }
  if (git('status', '--porcelain', '--untracked-files=no')) {
    console.error('The checkout has uncommitted changes; run this from a clean checkout of the commit.');
    process.exit(2);
  }
  const migrations = git('ls-tree', '--name-only', commit, 'packages/database/migrations/')
    .split('\n')
    .map((path) => path.slice(path.lastIndexOf('/') + 1))
    .filter((name) => /^[0-9]+_.*\.sql$/.test(name));
  const ledger = parseLedger(readFileSync(values.ledger === '-' ? 0 : values.ledger, 'utf8'));
  const queueVersion = parseQueueVersion(readFileSync(values['queue-version'], 'utf8'));
  const queueSchemaVersion = commitQueueSchemaVersion(git('show', `${commit}:apps/worker/src/queue-contract.ts`));
  const registry = readRegistry({ token: process.env.GHCR_TOKEN });
  const images = new Map<ImageName, string>();
  for (const name of IMAGES) {
    const digest = await registry.manifestDigest(name, `sha-${commit}`);
    if (digest) images.set(name, digest);
  }
  const verifierManifestSha256 = images.has('verifier')
    ? await registry.fileSha256('verifier', `sha-${commit}`, VERIFIER_MANIFEST_PATH)
    : undefined;
  const result = checkPromotion({
    commit,
    migrations,
    ledger,
    queueSchemaVersion,
    queueVersion,
    releaseProfile: values['release-profile'],
    eurQualification: values['eur-qualification'],
    images,
    verifierManifestSha256,
  });
  for (const check of result.checks) {
    console.log(`[${check.ok ? 'ok' : 'FAIL'}] ${check.label}`);
    for (const detail of check.details) console.log(`       ${detail}`);
  }
  if (!result.pins) {
    console.log('\nNot ready to promote: fix every FAIL above and run this again.');
    process.exit(1);
  }
  console.log(
    "\nAll checks pass. You may move :stable to this staging-verified commit. Production migrations, other production database writes, activating a production Shopify version and installs or reinstalls on production stores still need the owner's go. Pins for apps/insignia/prod.env:",
  );
  for (const pin of result.pins) console.log(pin);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  });
