import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, test } from 'vitest';
import { createDurableCore } from '../src/index.js';

/** A core that stops before its first statement matching `pattern` until `release` is called. */
function pausedCore(pattern: RegExp) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  let reach!: (processId: number) => void;
  const reached = new Promise<number>((resolve) => {
    reach = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let paused = false;
  pool.on('connect', (client) => {
    const query = client.query.bind(client);
    client.query = ((...args: unknown[]) => {
      if (paused || !pattern.test(String(args[0]))) return Reflect.apply(query, client, args);
      paused = true;
      reach((client as unknown as { processID: number }).processID);
      return gate.then(() => Reflect.apply(query, client, args));
    }) as typeof client.query;
  });
  return { core: createDurableCore(pool), reached, release };
}

async function waitUntilBlockedBy(pool: Pool, holder: number) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const { rows } = await pool.query(
      'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',
      [holder],
    );
    if (rows[0].blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The second transaction never waited for the first');
}

type Step = 'generic' | 'private' | 'process' | 'command';

test.each<{ first: Step; pauseBefore: RegExp; second: Step }>([
  { first: 'generic', pauseBefore: /snapshot_generic_uninstall_scope\(\$1/, second: 'private' },
  { first: 'private', pauseBefore: /^select "shop_id" from "shops" where "shop_id" =/, second: 'generic' },
  { first: 'private', pauseBefore: /^select "shop_id" from "shops" where "shop_id" =/, second: 'private' },
  { first: 'generic', pauseBefore: /snapshot_generic_uninstall_scope\(\$1/, second: 'command' },
  { first: 'process', pauseBefore: /^select "current_generation" from "shops"/, second: 'private' },
])(
  'transactions around the uninstall of one shop wait for each other without a deadlock: $first, then $second',
  async ({ first, pauseBefore, second }) => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }));
    const paused = pausedCore(pauseBefore);
    const shopId = randomUUID();
    const shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
    const shopifyShopId = (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 12)}`) + 1n).toString();
    const externalInstallationId = 'gid://shopify/AppInstallation/123';
    const uninstallCapabilityDigest = randomBytes(32).toString('hex');
    const receive = (target: typeof core, isPrivate: boolean) =>
      target.webhooks.receive({
        shopDomain,
        topic: 'app/uninstalled',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(JSON.stringify({ id: shopifyShopId, myshopify_domain: shopDomain })),
        ...(isPrivate ? { uninstallCapabilityDigest } : {}),
      });
    const started: Promise<unknown>[] = [];
    try {
      await core.transactions.run((tx) =>
        core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId, externalInstallationId }),
      );
      const scope = {
        shopId,
        installationGeneration: '1',
        externalInstallationId,
        capabilityDigest: uninstallCapabilityDigest,
      };
      await core.uninstallLifecycle.reserve(scope);
      await core.uninstallLifecycle.dispatch(scope);
      const earlier = await receive(core, true);
      const run = (step: Step, target: typeof core): Promise<unknown> => {
        if (step === 'process') return target.webhooks.processUninstall(earlier.id);
        if (step !== 'command') return receive(target, step === 'private');
        // A merchant command: a foreign key shares the shop row, then the command locks it.
        return pool.query(
          `BEGIN; SELECT 1 FROM shops WHERE shop_id='${shopId}' FOR KEY SHARE;
           SELECT 1 FROM shops WHERE shop_id='${shopId}' FOR NO KEY UPDATE; COMMIT`,
        );
      };

      started.push(run(first, paused.core));
      const holder = await paused.reached;
      started.push(run(second, core));
      await waitUntilBlockedBy(pool, holder);
      paused.release();

      const received = { kind: 'received', shopId };
      const [firstResult, secondResult] = await Promise.all(started);
      expect(firstResult).toEqual(first === 'process' ? 'deactivated' : expect.objectContaining(received));
      if (second !== 'command') expect(secondResult).toMatchObject(received);
    } finally {
      paused.release();
      await Promise.allSettled(started);
      await paused.core.close();
      await core.close();
      await pool.end();
    }
  },
);
