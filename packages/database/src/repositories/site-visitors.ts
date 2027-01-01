import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';

export function createSiteVisitorsRepository(db: Kysely<Database>) {
  return {
    /** Gives a visitor who says yes a random number. */
    async agree(consent: { version: number; language: 'en' | 'nl'; recordings: boolean }): Promise<string> {
      const { version, language, recordings } = consent;
      const made = await sql<{ visitor_id: string }>`
        INSERT INTO site_visitors (question_version, language, recordings)
        VALUES (${version}, ${language}, ${recordings}) RETURNING visitor_id::text`.execute(db);
      return made.rows[0]!.visitor_id;
    },
    /** Whether this visitor's yes still stands, for just this. */
    async holds(visitorId: string, consent: { version: number; recordings: boolean }): Promise<boolean> {
      const found = await sql`SELECT 1 FROM site_visitors WHERE visitor_id=${visitorId}::uuid
        AND withdrawn_at IS NULL AND deleted_at IS NULL
        AND question_version=${consent.version} AND recordings=${consent.recordings}`.execute(db);
      return found.rows.length > 0;
    },
    async withdraw(visitorId: string): Promise<void> {
      await sql`UPDATE site_visitors
        SET withdrawn_at=clock_timestamp(), delete_at=least(delete_at, clock_timestamp()+interval '1 day')
        WHERE visitor_id=${visitorId}::uuid AND withdrawn_at IS NULL`.execute(db);
    },
    /** Visitors whom PostHog has to delete now. Each comes back after an hour until `deleted`. */
    async claimDeletions(limit: number): Promise<string[]> {
      const claimed = await sql<{ visitor_id: string }>`
        UPDATE site_visitors SET delete_at=clock_timestamp()+interval '1 hour'
        WHERE visitor_id IN (SELECT visitor_id FROM site_visitors
          WHERE deleted_at IS NULL AND delete_at<=clock_timestamp() ORDER BY delete_at LIMIT ${limit}
          FOR UPDATE SKIP LOCKED)
        RETURNING visitor_id::text`.execute(db);
      return claimed.rows.map((row) => row.visitor_id);
    },
    async deleted(visitorIds: readonly string[]): Promise<void> {
      await sql`UPDATE site_visitors SET deleted_at=clock_timestamp()
        WHERE visitor_id=ANY(${visitorIds}::uuid[])`.execute(db);
    },
    /** The proof of a yes is kept for a year after PostHog's deletion. */
    async forget(): Promise<void> {
      await sql`DELETE FROM site_visitors WHERE deleted_at<clock_timestamp()-interval '1 year'`.execute(db);
    },
  };
}
export type SiteVisitorsRepository = ReturnType<typeof createSiteVisitorsRepository>;
