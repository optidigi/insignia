import { designerDay } from '@insignia/contracts';
import type { StoreAnalyticsRepository } from '@insignia/database';
import type { Observability, TrackUsage } from '@insignia/observability';

/** Per pass, well below what the sender lets wait. */
const MAX_DAYS = 50;

/** A quiet store never gets here. If 1 in 20 shoppers adds something, 100 openings without one are chance once in 170. */
const isStuck = ({ opened, added_to_cart, error_open_failed }: ReturnType<typeof designerDay>) =>
  (opened >= 100 && added_to_cart === 0) || (error_open_failed >= 20 && error_open_failed > opened);

/** Sends each store's finished days of Designer use. A day is taken out first: it may get lost, never sent twice. */
export function createDesignerDays(input: {
  store: Pick<StoreAnalyticsRepository, 'takeDesignerDay'>;
  /** Without a project key it sends nothing, and the days still go. */
  track: TrackUsage;
  logger: Pick<Observability['logger'], 'error'>;
}) {
  return {
    async runOnce(): Promise<void> {
      for (let sent = 0; sent < MAX_DAYS; sent++) {
        const taken = await input.store.takeDesignerDay();
        if (!taken) return;
        const { shopId, day, counts } = taken;
        const totals = designerDay(counts);
        input.track({ shopId }, 'designer_day_counted', totals, {
          once: day,
          at: new Date(`${day}T12:00:00Z`),
        });
        if (isStuck(totals)) input.logger.error('designer_day_stuck', { shopId });
      }
    },
  };
}
