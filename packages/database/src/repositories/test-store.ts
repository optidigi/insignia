import { sql } from 'kysely';

/** Shopify's last answer about the store of `s`. Once its data is erased, also whether we had marked it. */
export const isDevelopmentStore = sql<boolean>`coalesce((SELECT g.development_store FROM installation_generations g
  WHERE g.shop_id=s.shop_id AND g.development_store IS NOT NULL ORDER BY g.generation DESC LIMIT 1), false)`;
export const isMarkedTest = sql<boolean>`EXISTS (SELECT 1 FROM test_stores t WHERE t.shop_id=s.shop_id)`;
/** The one definition (docs/architecture/owners-dashboard.md). Early access to a feature needs our own mark. */
export const isTestStore = sql<boolean>`(${isMarkedTest} OR ${isDevelopmentStore})`;
