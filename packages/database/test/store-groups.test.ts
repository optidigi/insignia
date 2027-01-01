import { randomUUID } from 'node:crypto';
import { decideFeature, featureStart, type KnownStore, planGrant, sharePlace } from '@insignia/application';
import type { FeatureAudience, StoreException, UsagePlan } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDashboard } from '../../../apps/dashboard/src/data/dashboard.ts';
import type { StoreFilter } from '../../../apps/dashboard/src/data/filter.ts';
import { createLiveSource } from '../../../apps/dashboard/src/live/source.ts';
import type { Database } from '../src/client/database.js';
import type { Switchboard } from '../src/index.js';
import { createStorePlanRepository } from '../src/repositories/store-plans.js';
import { type DashboardDatabase, openDashboardDatabase } from './support/dashboard-database.js';
import {
  createErasableShop,
  type ErasableShop,
  eraseShop,
  reinstallShop,
  uninstallShop,
} from './support/erasable-shop.js';
import { migrations } from './support/migrated-database.js';

const by = { operator: 'owner@example.com', reason: 'Launch' };
const feature = 'm5.logo-later';
const MAY = '2099-05-01T00:00:00.000Z';
const given = (endsAt: string | null = null): StoreException => ({ allowed: true, places: null, endsAt });
const [up = '', down = ''] = (migrations.find(({ version }) => version === '20261231000900')?.source ?? '').split(
  '-- migrate:down',
);

/** The rule from before a feature could be paused, to compare with. */
function before(
  plan: UsagePlan | null,
  store: { shopId: string; test: boolean; development: boolean; exception: 'on' | 'off' | null },
  audience: FeatureAudience | undefined,
) {
  if (plan === 'none') return [false, 'none'];
  if (store.exception === 'off') return [false, 'taken'];
  if (!plan) return [null, 'plan-unknown'];
  if (store.exception) return [true, 'given'];
  if (plan === 'pro') return [true, 'plan'];
  const share = typeof audience === 'number' ? audience : null;
  if (audience === 'everyone') return [true, 'everyone'];
  if (store.test && (audience === 'test_stores' || share !== null)) return [true, 'test_stores'];
  if (share !== null && !store.development && sharePlace(feature, store.shopId) < share) return [true, 'share'];
  return [false, 'none'];
}

describe.runIf(Boolean(process.env.DATABASE_URL))('features for many stores', { timeout: 30_000 }, () => {
  let database: DashboardDatabase;
  let db: Kysely<Database>;
  let board: Switchboard;
  beforeAll(async () => {
    database = await openDashboardDatabase();
    ({ db, board } = database);
  }, 120_000);
  afterAll(() => database?.close());
  beforeEach(async () => {
    await sql`DELETE FROM feature_settings`.execute(db);
    await sql`DELETE FROM store_exceptions`.execute(db);
    await sql`DELETE FROM operator_changes`.execute(db);
    await sql`DELETE FROM store_groups`.execute(db);
  });

  const makeStores = async (count: number, plan: UsagePlan | null = 'free') => {
    const shops: ErasableShop[] = [];
    for (let at = 0; at < count; at++) {
      const shop = await createErasableShop(db);
      if (plan) await setPlan(shop, plan);
      shops.push(shop);
    }
    return shops;
  };
  const setPlan = ({ shopId }: ErasableShop, plan: UsagePlan) =>
    sql`INSERT INTO store_plans (shop_id, plan, seen_at) VALUES (${shopId}, ${plan}, now())
      ON CONFLICT (shop_id) DO UPDATE SET plan=EXCLUDED.plan`.execute(db);
  /** As the dashboard sees them. */
  const see = (shops: readonly ErasableShop[]): Promise<KnownStore[]> =>
    Promise.all(
      shops.map(async ({ shopId }) => {
        const { rows } = await sql<{ plan: UsagePlan }>`SELECT plan FROM store_plans WHERE shop_id=${shopId}`.execute(
          db,
        );
        return { ...(await board.read(shopId)), plan: rows[0]?.plan ?? null, uninstalled: false };
      }),
    );
  const change = (
    seen: readonly KnownStore[],
    more: Partial<Parameters<Switchboard['changeStores']>[1]> = {},
  ): ReturnType<Switchboard['changeStores']> =>
    board.changeStores(by, {
      action: 'give',
      feature,
      endsAt: null,
      groupId: null,
      seen,
      seenAt: new Date(),
      ...more,
    });
  const own = async ({ shopId }: ErasableShop) => (await board.read(shopId)).exceptions[feature] ?? null;
  const ends = async (shops: readonly ErasableShop[]) =>
    (await Promise.all(shops.map(own))).map((one) => one && (one.endsAt ? Date.parse(one.endsAt) : one.allowed));
  const lines = async () =>
    (
      await sql<{ shop_id: string | null; group_id: string | null }>`
        SELECT shop_id, action, old_value, new_value, group_id FROM operator_changes ORDER BY change_id`.execute(db)
    ).rows;

  it('decides for rows from before the migration, in every combination, exactly as before', async () => {
    const stores: (Parameters<typeof before>[1] & { ended: boolean })[] = [];
    await database.owner.query(down);
    try {
      for (const exception of ['on', 'off', 'on, ended', 'off, ended', null])
        for (const test of [false, true])
          for (const development of [false, true]) {
            const { shopId } = await createErasableShop(db);
            const ended = exception?.endsWith('ended') ?? false;
            if (exception)
              await sql`INSERT INTO store_exceptions (shop_id, name, allowed, ends_at)
                VALUES (${shopId}, ${feature}, ${exception.startsWith('on')}, now() + ${ended ? '-1 hour' : null}::interval)`.execute(
                db,
              );
            if (test) await sql`INSERT INTO test_stores VALUES (${shopId})`.execute(db);
            await sql`UPDATE installation_generations SET development_store=${development}
              WHERE shop_id=${shopId}`.execute(db);
            const counts = ended || !exception ? null : exception.startsWith('on') ? 'on' : 'off';
            stores.push({ shopId, test, development, exception: counts, ended });
          }
      await sql`INSERT INTO feature_settings (feature, audience, share) VALUES (${feature}, 'share', 50)`.execute(db);
    } finally {
      await database.owner.query(up);
    }
    let compared = 0;
    for (const audience of [50, undefined, 'plan', 'test_stores', 'everyone', 1, 10, 99] as const) {
      if (audience !== 50) await sql`DELETE FROM feature_settings`.execute(db);
      if (audience !== 50 && audience !== undefined)
        await sql`INSERT INTO feature_settings (feature, audience, share) VALUES (${feature},
          ${typeof audience === 'number' ? 'share' : audience}, ${typeof audience === 'number' ? audience : null})`.execute(
          db,
        );
      for (const store of stores) {
        const switches = await board.read(store.shopId);
        for (const plan of [null, 'none', 'free', 'standard', 'pro'] as const) {
          const { allowed, reason } = decideFeature(planGrant(plan), switches, feature, new Date());
          expect([allowed, reason], JSON.stringify({ audience, plan, store })).toEqual(before(plan, store, audience));
          compared++;
        }
      }
    }
    expect(compared).toBe(8 * 20 * 5);
  });

  it('gives a group a feature with a line per store, leaves the others alone, and takes it back', async () => {
    const [one, two, pro, off, unknown] = [
      ...(await makeStores(2)),
      ...(await makeStores(1, 'pro')),
      ...(await makeStores(1)),
      ...(await makeStores(1, null)),
    ] as [ErasableShop, ErasableShop, ErasableShop, ErasableShop, ErasableShop];
    const all = [one, two, pro, off, unknown];
    await board.setException(by, off.shopId, { name: feature, from: null, to: { allowed: false, endsAt: null } });
    const made = await board.makeGroup(
      ' Launch  partners ',
      all.map(({ shopId }) => shopId),
    );
    if (typeof made !== 'object') throw new Error(made);
    const before = (await lines()).length;
    const groupId = made.id;
    const done = await change(await see(all), { endsAt: MAY, groupId });
    expect(done).toEqual({ ids: [expect.any(String), expect.any(String)] });
    expect(await ends(all)).toEqual([Date.parse(MAY), Date.parse(MAY), null, false, null]);
    const added = (await lines()).slice(before);
    expect(added.map(({ shop_id }) => shop_id).sort()).toEqual([one.shopId, two.shopId].sort());
    expect(added[0]).toMatchObject({
      action: 'store_exception',
      old_value: null,
      new_value: { allowed: true, places: null },
      group_id: groupId,
    });
    expect(await change(await see(all), { groupId }), 'it has its own exception now').toBe('unchanged');

    // Another last day, and a new name for the group: it is still the gift to that group, until the group is gone.
    expect(await change(await see([one]), { action: 'end-date', endsAt: null })).toEqual({ ids: [expect.any(String)] });
    expect(await board.renameGroup(groupId, 'Friends')).toBe('saved');
    expect(await ends([one, two])).toEqual([true, Date.parse(MAY)]);
    const [known] = await see([one]);
    const start = async () =>
      featureStart(known as KnownStore, feature, '2026-01-01', await board.history(), new Date());
    const since = (await start())?.since;
    expect(await start()).toEqual({ since: expect.any(String), group: 'Friends', resumedAt: null });
    expect(await board.deleteGroup(groupId)).toBe('saved');
    expect(await start()).toEqual({ since, group: null, resumedAt: null });
    expect(new Set((await lines()).map(({ group_id }) => group_id)), 'no line names it').toEqual(new Set([null]));

    expect(await change(await see(all), { action: 'take-back' })).toMatchObject({ ids: { length: 2 } });
    expect(await ends(all)).toEqual([null, null, null, false, null]);
    expect((await lines()).at(-1)).toMatchObject({ new_value: null, group_id: null });
  });

  it('refuses all of it when one store, the feature or the group is no longer what was seen', async () => {
    const shops = await makeStores(3);
    const [first, , last] = shops as [ErasableShop, ErasableShop, ErasableShop];
    const made = await board.makeGroup(
      'Refused',
      shops.map(({ shopId }) => shopId),
    );
    const groupId = typeof made === 'object' ? made.id : '';
    const meanwhile: Record<string, [change: () => Promise<unknown>, undo: () => Promise<unknown>]> = {
      'the plan of one': [() => setPlan(last, 'pro'), () => setPlan(last, 'free')],
      'its own exception': [
        () => board.setException(by, last.shopId, { name: feature, from: null, to: given(MAY) }),
        () => board.setException(by, last.shopId, { name: feature, from: given(MAY), to: null }),
      ],
      'who gets the feature': [
        () => board.setAudience(by, feature, { from: 'plan', to: 10, paused: false }),
        () => board.setAudience(by, feature, { from: 10, to: 'plan', paused: false }),
      ],
      'a pause': [
        () => board.setPaused(by, feature, { from: false, to: true, audience: 'plan' }),
        () => board.setPaused(by, feature, { from: true, to: false, audience: 'plan' }),
      ],
      'one that left the group': [
        () => board.changeGroup(groupId, { add: [], remove: [last.shopId] }),
        () => board.changeGroup(groupId, { add: [last.shopId], remove: [] }),
      ],
      'one that uninstalled': [
        () => uninstallShop(db, last),
        () => sql`UPDATE shops SET updated_at=updated_at`.execute(db),
      ],
    };
    for (const [what, [happens, undo]] of Object.entries(meanwhile)) {
      const seen = await see(shops);
      await happens();
      const [had, logged] = [await ends(shops), (await lines()).length];
      expect(await change(seen, { groupId }), what).toBe('changed-meanwhile');
      expect([await ends(shops), (await lines()).length], what).toEqual([had, logged]);
      await undo();
    }
    const seen = await see(shops);
    await eraseShop(db, last);
    expect(await change(seen)).toBe('gone');
    expect(await own(first)).toBeNull();
    expect(await change(await see([first]), { groupId: randomUUID() })).toBe('changed-meanwhile');
    const many = Array.from({ length: 101 }, () => ({ ...(seen[0] as KnownStore), shopId: randomUUID() }));
    await expect(change(many)).rejects.toThrow('at most 100');
  });

  it('writes one of several changes at the same moment, for all of its stores, and never blocks another', async () => {
    const shops = await makeStores(100);
    const seen = await see(shops);
    const mixed = (at: number) => [...seen.slice(at), ...seen.slice(0, at)].sort(at % 2 ? undefined : () => -1);
    const results = await Promise.all([
      ...[0, 33, 50, 71].map((at) =>
        change(mixed(at), { endsAt: at ? new Date(Date.parse(MAY) + at).toISOString() : MAY }),
      ),
      board.setAudience(by, 'm5.copy-setup', { from: 'plan', to: 'everyone', paused: false }),
    ]);
    const written = results.slice(0, 4);
    expect(written.filter((one) => typeof one === 'object')).toMatchObject([{ ids: { length: 100 } }]);
    expect(written.filter((one) => one === 'changed-meanwhile')).toHaveLength(3);
    expect(results[4]).toEqual({ id: expect.any(String) });
    expect(new Set(await ends(shops)).size, 'one end date for all').toBe(1);
    expect(await lines()).toHaveLength(101);
    // Against a change of one of them, either is first. A mixture never happens.
    const some = shops.slice(0, 5);
    const [end] = await Promise.all([own(some[2] as ErasableShop)]);
    const now = await see(some);
    const [all, single] = await Promise.all([
      change(now, { action: 'take-back' }),
      board.setException(by, (some[2] as ErasableShop).shopId, { name: feature, from: end, to: given() }),
    ]);
    expect([all, single].filter((one) => one === 'changed-meanwhile')).toHaveLength(1);
    expect(await ends(some)).toEqual(
      typeof all === 'object'
        ? some.map(() => null)
        : [expect.any(Number), expect.any(Number), true, ...Array(2).fill(expect.any(Number))],
    );
  });

  it('pauses without touching a store, and resumes to exactly what it was', async () => {
    const [shop, pro] = [...(await makeStores(1)), ...(await makeStores(1, 'pro'))] as [ErasableShop, ErasableShop];
    await change(await see([shop]), { endsAt: MAY });
    await board.setAudience(by, feature, { from: 'plan', to: 25, paused: false });
    const stored = async () =>
      (await sql`SELECT e.*, e.xmin::text FROM store_exceptions e ORDER BY shop_id, name`.execute(db)).rows;
    const decide = async (one: ErasableShop, plan: UsagePlan) =>
      decideFeature(planGrant(plan), await board.read(one.shopId), feature, new Date());
    const [rows, had] = [await stored(), await decide(shop, 'free')];
    expect(had).toEqual({ allowed: true, reason: 'given' });
    const pause = (from: boolean, to: boolean, audience: FeatureAudience = 25) =>
      board.setPaused(by, feature, { from, to, audience });
    const both = await Promise.all([pause(false, true), pause(false, true)]);
    expect(both).toEqual(expect.arrayContaining([{ id: expect.any(String) }, 'changed-meanwhile']));
    expect((await board.list()).paused).toEqual([feature]);
    expect(await decide(shop, 'free')).toEqual({ allowed: false, reason: 'paused' });
    expect(await decide(pro, 'pro')).toEqual({ allowed: true, reason: 'plan' });
    expect(await stored(), 'no write per store').toEqual(rows);

    // Whoever still saw it working, or saw another audience, saves nothing.
    expect(await board.setAudience(by, feature, { from: 25, to: 'everyone', paused: false })).toBe('changed-meanwhile');
    expect(await pause(true, false, 'plan')).toBe('changed-meanwhile');
    expect(await board.setAudience(by, feature, { from: 25, to: 'everyone', paused: true })).toMatchObject({});
    expect(await decide(shop, 'free'), 'still paused').toEqual({ allowed: false, reason: 'paused' });
    await board.setAudience(by, feature, { from: 'everyone', to: 25, paused: true });
    await expect(database.owner.query(down), 'the pause would be forgotten').rejects.toThrow('paused feature');

    expect(await pause(true, false)).toEqual({ id: expect.any(String) });
    expect([await stored(), await decide(shop, 'free')]).toEqual([rows, had]);
    const [known] = await see([shop]);
    const start = featureStart(known as KnownStore, feature, '2026-01-01', await board.history(), new Date());
    expect(Date.parse(start?.resumedAt ?? '')).toBeGreaterThan(Date.parse(start?.since ?? ''));
    await expect(database.owner.query(down), 'the log names the pause').rejects.toThrow('nobody knows');
    const { rows: log } = await sql`SELECT action, subject, old_value, new_value FROM operator_changes
      WHERE action='feature_pause' ORDER BY change_id`.execute(db);
    const line = { action: 'feature_pause', subject: feature };
    expect(log).toEqual([
      { ...line, old_value: false, new_value: true },
      { ...line, old_value: true, new_value: false },
    ]);
  });

  /** The dashboard itself, without PostHog. */
  const off = async () => ({ state: 'off' }) as const;
  const dashboard = () =>
    createDashboard(
      createLiveSource({
        facts: database.facts,
        board,
        crashes: off,
        knownCrashes: () => ({ state: 'off' }),
        designerUse: off,
        featureUse: off,
        refusals: off,
        website: off,
        eventsUrl: () => null,
        monitor: null,
        release: { commit: 'a'.repeat(40), migrations: [] },
      }),
      'live',
    );

  it('does all of it as the dashboard, with its own role and its own reading of the stores', async () => {
    const shops = await makeStores(2);
    const storeIds = shops.map(({ shopId }) => shopId);
    const made = await dashboard().makeGroup('Launch partners', storeIds);
    const groupId = typeof made === 'object' ? made.id : '';
    const give = { action: 'give', feature, storeIds, groupId, until: MAY } as const;
    const preview = await dashboard().previewStores(give);
    expect(preview).toMatchObject({ changes: 2, group: { name: 'Launch partners' }, paused: false });
    const saved = await dashboard().applyStores(give, preview?.version ?? '', by.operator);
    const ids = typeof saved === 'object' ? (saved.saved?.split(',') ?? []) : [];
    expect(await dashboard().saved(ids)).toMatchObject(
      ids.map(() => ({ change: { action: 'feature', to: 'on' }, was: null, group: 'Launch partners' })),
    );
    expect(ids).toHaveLength(2);
    const listed = async (filter: StoreFilter) =>
      (await dashboard().stores({ filter, period: 30 })).stores.map(({ id }) => id).sort();
    expect(await listed({ group: groupId })).toEqual([...storeIds].sort());
    expect(await listed({ group: groupId, feature })).toEqual([...storeIds].sort());
    expect(await dashboard().analytics({ filter: { group: groupId }, period: 30 })).toMatchObject({
      installed: 2,
      orders: { now: 0, before: 0 },
      cart: { state: 'off' },
      missing: ['shoppers', 'refusals'],
      income: { history: { state: 'filter' } },
      plans: { stores: expect.arrayContaining([{ plan: 'free', stores: [expect.anything(), expect.anything()] }]) },
    });
    expect(await dashboard().analytics({ filter: {}, period: 30 })).toMatchObject({
      income: { history: { state: 'read', since: new Date().toISOString().slice(0, 10) } },
    });
    const pause = async (to: 'on' | 'off') => {
      const change = { action: 'pause', feature, to } as const;
      const context = await dashboard().changeContext(change);
      return dashboard().apply(change, context?.version ?? '', by.operator, by.reason);
    };
    expect(await pause('on')).toEqual({ saved: expect.any(String) });
    expect(await listed({ group: groupId, feature })).toEqual([]);
    const paused = await dashboard().feature(feature);
    expect(paused.pause).toMatchObject({
      since: expect.any(String),
      stores: storeIds.map(() => ({ start: { group: 'Launch partners' }, why: 'given', given: true })),
    });
    expect(await pause('off')).toEqual({ saved: expect.any(String) });
    const newest = (await dashboard().everyChange()).slice(0, 3);
    expect(newest.map(({ change, stores }) => [change.action, stores])).toEqual([
      ['pause', 1],
      ['pause', 1],
      ['feature', 2],
    ]);
    // Only what was done about problems.
    expect(await dashboard().handled()).toEqual([]);
    const back = { ...give, action: 'take-back' } as const;
    const version = (await dashboard().previewStores(back))?.version ?? '';
    const taken = await dashboard().applyStores(back, version, by.operator);
    const lines = typeof taken === 'object' ? (taken.saved?.split(',') ?? []) : [];
    expect(await dashboard().saved(lines)).toMatchObject(
      storeIds.map(() => ({ change: { to: 'default' }, was: { on: true, until: expect.any(String) }, reason: null })),
    );
    await sql`DELETE FROM store_groups`.execute(db);
    await sql`DELETE FROM operator_changes WHERE action='feature_pause'`.execute(db);
    await expect(database.owner.query(down), 'these lines have no reason').rejects.toThrow('asks a reason');
    expect(await ends(shops)).toEqual([null, null]);
  });

  it('does not know the plan of a store that came back until Shopify answers, in the income and when giving', async () => {
    await sql`DELETE FROM plan_changes`.execute(db);
    await sql`DELETE FROM store_plans`.execute(db);
    const plans = createStorePlanRepository(db);
    const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();
    const pro = { plan: 'pro', paid: true, stopsAt: minutes(9999) } as const;
    const [stays, back] = (await makeStores(2, null)) as [ErasableShop, ErasableShop];
    await plans.see(stays.shopId, { plan: 'standard', paid: true, stopsAt: null }, minutes(-30));
    await plans.see(back.shopId, pro, minutes(-30));
    const names = [stays, back].map(({ shopDomain }) => shopDomain.replace('.myshopify.com', ''));
    const both = { filter: { stores: names }, period: 30 } as const;
    const says = async () => {
      const { income } = await dashboard().analytics(both);
      const onPro = await dashboard().stores({ ...both, filter: { ...both.filter, plan: 'pro' } });
      return {
        now: income.total,
        chart: income.history.state === 'read' && income.history.days.at(-1)?.total,
        stopping: income.stopping.map(({ store }) => store.id),
        unknown: income.unknown.map(({ id }) => id),
        onPro: [onPro.stores.map(({ id }) => id), onPro.planUnknown.map(({ id }) => id)],
        itself: (await dashboard().store(back.shopId))?.plan?.plan ?? null,
      };
    };
    const { shopId } = back;
    const known = { now: 119.98, chart: 119.98, stopping: [shopId], unknown: [], onPro: [[shopId], []], itself: 'pro' };
    expect(await says()).toEqual(known);
    await uninstallShop(db, back);
    await reinstallShop(db, back);
    expect(await says()).toEqual({
      now: 49.99,
      chart: 49.99,
      stopping: [],
      unknown: [shopId],
      onPro: [[], [shopId]],
      itself: null,
    });

    // The panel and the change read the plan apart from each other.
    const give = { action: 'give', feature, storeIds: [stays.shopId, shopId], groupId: null, until: null } as const;
    const preview = await dashboard().previewStores(give);
    expect(preview?.stores.find(({ id }) => id === shopId)?.outcome).toBe('plan-unknown');
    expect(await dashboard().applyStores(give, preview?.version ?? '', by.operator)).toEqual({
      saved: expect.any(String),
    });
    expect(await ends([stays, back])).toEqual([true, null]);

    await plans.see(back.shopId, pro, minutes(1));
    expect(await says()).toEqual(known);
  });

  it('keeps groups by name, and takes an erased store out of them', async () => {
    const shops = await makeStores(3);
    const [one, two, three] = shops.map(({ shopId }) => shopId) as [string, string, string];
    const made = await board.makeGroup('Launch partners', [one, two]);
    if (typeof made !== 'object') throw new Error(made);
    const { id } = made;
    expect(await board.makeGroup('launch PARTNERS', [])).toBe('name-taken');
    const other = await board.makeGroup('Agencies', []);
    expect(await board.renameGroup(id, 'agencies')).toBe('name-taken');
    expect(await board.renameGroup(id, 'Partners')).toBe('saved');
    expect(await board.changeGroup(id, { add: [three, three, two], remove: [one] })).toBe('saved');
    expect(await board.groups()).toEqual([
      { id: typeof other === 'object' && other.id, name: 'Agencies', storeIds: [] },
      { id, name: 'Partners', storeIds: [two, three].sort() },
    ]);
    expect(await board.changeGroup(id, { add: [one, randomUUID()], remove: [] })).toBe('gone');
    expect(await board.makeGroup('Nobody', [randomUUID()])).toBe('gone');
    for (const name of [' \0', 'x'.repeat(61)]) {
      await expect(board.makeGroup(name, [])).rejects.toThrow('1 to 60 characters');
      await expect(board.renameGroup(id, name)).rejects.toThrow('1 to 60 characters');
    }
    expect(await board.renameGroup(id, '\u0007 Our\n\0 partners\u202e ')).toBe('saved');
    expect((await board.groups())[1]?.name).toBe('Our partners');

    const [, , erased] = shops as [ErasableShop, ErasableShop, ErasableShop];
    await uninstallShop(db, erased);
    expect((await board.groups())[1]?.storeIds, 'a store that left stays').toContain(three);
    await eraseShop(db, erased);
    expect((await board.groups())[1]?.storeIds).toEqual([two]);
    expect(await board.changeGroup(id, { add: [three], remove: [] })).toBe('gone');
    expect(await board.deleteGroup(id)).toBe('saved');
    expect([
      await board.deleteGroup(id),
      await board.renameGroup(id, 'X'),
      await board.changeGroup(id, { add: [], remove: [] }),
    ]).toEqual(['gone', 'gone', 'gone']);
  });

  it('saves overlapping changes of one group, and one of two equal names, at the same moment', async () => {
    const ids = (await makeStores(100)).map(({ shopId }) => shopId);
    const orders = [ids, [...ids].reverse()];
    const made = await Promise.all(orders.map((stores) => board.makeGroup('Partners', stores)));
    expect(made).toEqual(expect.arrayContaining(['name-taken', { id: expect.any(String) }]));
    const id = (await board.groups())[0]?.id ?? '';
    const all = (how: (stores: string[]) => Parameters<Switchboard['changeGroup']>[1]) =>
      Promise.all(orders.map((stores) => board.changeGroup(id, how(stores))));
    // Several times, because two changes don't meet each time.
    for (let round = 0; round < 20; round++) {
      expect(await all((remove) => ({ add: [], remove }))).toEqual(['saved', 'saved']);
      expect(await all((add) => ({ add, remove: [] }))).toEqual(['saved', 'saved']);
    }
    expect((await board.groups())[0]?.storeIds).toEqual([...ids].sort());
    const others = await Promise.all(['A', 'B'].map((name) => board.makeGroup(name, [])));
    const renamed = await Promise.all(
      others.map((one) => board.renameGroup(typeof one === 'object' ? one.id : '', 'Friends')),
    );
    expect(renamed.sort()).toEqual(['name-taken', 'saved']);
  });

  it('never puts a store in a group behind its erasure', async () => {
    const [shop, erased] = (await makeStores(2)) as [ErasableShop, ErasableShop];
    const made = await board.makeGroup('Late', []);
    const id = typeof made === 'object' ? made.id : '';
    for (const each of [shop, erased]) await uninstallShop(db, each);
    // A fence needs an erasure request; this one is borrowed.
    await eraseShop(db, erased);
    let late: Promise<unknown> = Promise.resolve();
    await db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM shops WHERE shop_id=${shop.shopId} FOR UPDATE`.execute(tx);
      late = board.changeGroup(id, { add: [shop.shopId], remove: [] });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await sql`ALTER TABLE shop_privacy_fences DISABLE TRIGGER USER`.execute(tx);
      await sql`ALTER TABLE shop_privacy_fences ENABLE TRIGGER erase_store_switches_shop_privacy`.execute(tx);
      await sql`INSERT INTO shop_privacy_fences (shop_id, installation_generation, source_inbox_id)
        SELECT ${shop.shopId}, 1, source_inbox_id FROM shop_privacy_fences WHERE shop_id=${erased.shopId}`.execute(tx);
      await sql`ALTER TABLE shop_privacy_fences ENABLE TRIGGER USER`.execute(tx);
    });
    expect(await late).toBe('gone');
    expect((await board.groups())[0]?.storeIds).toEqual([]);
  });
});
