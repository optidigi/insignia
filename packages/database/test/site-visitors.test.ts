import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSiteVisitorsRepository } from '../src/repositories/site-visitors.js';
import { openTestDatabase } from './support/postgres.js';

describe.runIf(Boolean(process.env.DATABASE_URL))('visitors of the marketing site', () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  let visitors: ReturnType<typeof createSiteVisitorsRepository>;
  beforeAll(async () => {
    db = await openTestDatabase();
    visitors = createSiteVisitorsRepository(db);
  });
  afterAll(async () => db?.destroy());
  beforeEach(() => sql`DELETE FROM site_visitors`.execute(db));
  const agree = () => visitors.agree({ version: 1, language: 'nl', recordings: true });
  const pass = (time: string) =>
    sql`UPDATE site_visitors SET agreed_at=agreed_at-${time}::interval, delete_at=delete_at-${time}::interval,
      withdrawn_at=withdrawn_at-${time}::interval, deleted_at=deleted_at-${time}::interval`.execute(db);
  const kept = async () =>
    (await sql<{ visitor_id: string }>`SELECT visitor_id::text FROM site_visitors`.execute(db)).rows.map(
      (row) => row.visitor_id,
    );

  it('deletes who withdrew a day later, once PostHog took the request, and keeps the proof for a year', async () => {
    const [left, stayed] = [await agree(), await agree()];
    await visitors.withdraw(left);
    expect(await visitors.claimDeletions(10)).toEqual([]);
    await pass('1 day');
    // A second withdrawal doesn't put it off.
    await visitors.withdraw(left);
    expect(await visitors.claimDeletions(10)).toEqual([left]);
    expect(await visitors.claimDeletions(10)).toEqual([]);
    await pass('1 hour');
    expect(await visitors.claimDeletions(10)).toEqual([left]);
    await visitors.deleted([left]);
    await pass('2 hours');
    expect(await visitors.claimDeletions(10)).toEqual([]);
    await visitors.forget();
    expect((await kept()).sort()).toEqual([left, stayed].sort());
    await sql`UPDATE site_visitors SET deleted_at=deleted_at-interval '1 year'`.execute(db);
    await visitors.forget();
    expect(await kept()).toEqual([stayed]);
  });

  it('knows what a visitor agreed to, until they withdraw', async () => {
    const visitor = await agree();
    expect(await visitors.holds(visitor, { version: 1, recordings: true })).toBe(true);
    expect(await visitors.holds(visitor, { version: 1, recordings: false })).toBe(false);
    expect(await visitors.holds(visitor, { version: 2, recordings: true })).toBe(false);
    await visitors.withdraw(visitor);
    expect(await visitors.holds(visitor, { version: 1, recordings: true })).toBe(false);
  });

  it('deletes everyone 13 months after the yes', async () => {
    const visitor = await agree();
    await pass('12 months');
    expect(await visitors.claimDeletions(10)).toEqual([]);
    await pass('33 days');
    expect(await visitors.claimDeletions(10)).toEqual([visitor]);
  });
});
