import { designerDay } from '@insignia/contracts';
import type { StoreAnalyticsRepository } from '@insignia/database';
import type { TrackUsage } from '@insignia/observability';

/** Per pass, well below what the sender lets wait. */
const MAX_DAYS = 50;

/** Sends each store's finished days of Designer use. A day is taken out first: it may get lost, never sent twice. */
export function createDesignerDays(input: {
  store: Pick<StoreAnalyticsRepository, 'takeDesignerDay'>;
  /** Without a project key it sends nothing, and the days still go. */
  track: TrackUsage;
}) {
  return {
    async runOnce(): Promise<void> {
      for (let sent = 0; sent < MAX_DAYS; sent++) {
        const taken = await input.store.takeDesignerDay();
        if (!taken) return;
        const { shopId, day, counts } = taken;
        input.track({ shopId }, 'designer_day_counted', designerDay(counts), {
          once: day,
          at: new Date(`${day}T12:00:00Z`),
        });
      }
    },
  };
}
