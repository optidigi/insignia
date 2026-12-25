/**
 * Read-only production promote check. Given a commit, prints a checklist and the exact pins to set in infra
 * `apps/insignia/prod.env`. It never writes anything and never connects to a database: the
 * production ledger and queue version are operator-supplied read-only query outputs. Exits 1 on any mismatch.
 * Usage: deployment/m5-runtime/README.md, "Promote to production".
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { QUEUE_SCHEMA_VERSION } from '../../apps/worker/src/queue-contract.ts';
import { resolveRuntimeReleaseProfile, SHOPIFY_APPS } from '../../packages/shopify/src/runtime-release-profile.ts';

/** The five images `images.yml` publishes per commit as `sha-<commit>`. */
export const IMAGES = ['web', 'worker', 'heartbeat', 'inspector-host', 'site'] as const;
type ImageName = (typeof IMAGES)[number];
const REPOSITORY = 'ghcr.io/optidigi/insignia';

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

/** Exactly one non-null row from `psql -X -At -c 'SELECT version FROM pgboss.version'`. */
export function parseQueueVersion(text: string): number {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const version = lines[0];
  if (lines.length !== 1 || !version || !/^[1-9][0-9]{0,9}$/.test(version) || Number(version) > 2147483647)
    throw new Error('Expected one queue version: run the query with psql -X -At');
  return Number(version);
}

export function checkPromotion(input: {
  commit: string;
  /** File names in packages/database/migrations at the commit. */
  migrations: string[];
  /** Applied production versions. */
  ledger: string[];
  queueVersion: number;
  releaseProfile: string;
  /** Manifest digest per image; absent when `sha-<commit>` does not exist. */
  images: ReadonlyMap<ImageName, string>;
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

  checks.push({
    label: 'production queue schema',
    ok: input.queueVersion === QUEUE_SCHEMA_VERSION,
    details: [`production has ${input.queueVersion}, this commit requires ${QUEUE_SCHEMA_VERSION}`],
  });

  let profile: ReturnType<typeof resolveRuntimeReleaseProfile> | undefined;
  try {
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

  const ok = checks.every((check) => check.ok);
  const at = (name: ImageName) => `${REPOSITORY}-${name}@${input.images.get(name)}`;
  return {
    checks,
    ...(ok && {
      pins: [
        `WEB_IMAGE=${at('web')}`,
        `WORKER_IMAGE=${at('worker')}`,
        `SIGNER_IMAGE=${at('worker')}`,
        `HEARTBEAT_IMAGE=${at('heartbeat')}`,
        `INSPECTOR_IMAGE=${at('inspector-host')}`,
        `INSIGNIA_RELEASE_PROFILE=${input.releaseProfile}`,
        `# apps/insignia-site/prod.env: IMAGE=${at('site')}`,
      ],
    }),
  };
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
  const bearer = async (name: ImageName) => {
    const response = await get(`https://ghcr.io/token?scope=repository:optidigi/insignia-${name}:pull`, {
      headers: input.token ? { authorization: `Basic ${Buffer.from(`x:${input.token}`).toString('base64')}` } : {},
    });
    const body = (await response.json().catch(() => ({}))) as { token?: unknown };
    if (!response.ok || typeof body.token !== 'string')
      throw new Error(`GHCR refused a pull token for insignia-${name}: set GHCR_TOKEN (read:packages)`);
    return body.token;
  };
  return {
    /** The digest infra pins: sha256 of the manifest bytes, as images.yml computes it. */
    async manifestDigest(name: ImageName, tag: string): Promise<string | undefined> {
      const response = await get(`https://ghcr.io/v2/optidigi/insignia-${name}/manifests/${tag}`, {
        headers: { authorization: `Bearer ${await bearer(name)}`, accept: MANIFEST_TYPES },
      });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`GHCR ${response.status} for insignia-${name}:${tag}`);
      return `sha256:${createHash('sha256')
        .update(Buffer.from(await response.arrayBuffer()))
        .digest('hex')}`;
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      commit: { type: 'string' },
      'release-profile': { type: 'string' },
      ledger: { type: 'string' },
      'queue-version': { type: 'string' },
    },
  });
  const commit = values.commit ?? '';
  const usage =
    'Usage: node scripts/release/promote-check.mts --commit <40-hex sha> --release-profile <INSIGNIA_RELEASE_PROFILE> --ledger <file or - for stdin> --queue-version <file>';
  if (
    !/^[0-9a-f]{40}$/.test(commit) ||
    values['release-profile'] === undefined ||
    values.ledger === undefined ||
    values['queue-version'] === undefined
  ) {
    console.error(usage);
    process.exit(2);
  }
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  // The profiles and queue contract must come from the selected commit.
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
  const registry = readRegistry({ token: process.env.GHCR_TOKEN });
  const images = new Map<ImageName, string>();
  for (const name of IMAGES) {
    const digest = await registry.manifestDigest(name, `sha-${commit}`);
    if (digest) images.set(name, digest);
  }
  const result = checkPromotion({
    commit,
    migrations,
    ledger,
    queueVersion,
    releaseProfile: values['release-profile'],
    images,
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
    '\nAll checks pass. You may move :stable to this staging-verified commit. docs/delivery/operating-model.md says what else on production is allowed and on which basis. Pins for apps/insignia/prod.env:',
  );
  for (const pin of result.pins) console.log(pin);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  });
