import type { DurableCore } from '@insignia/database';
/**
 * This fixture is NOT a durability, retention or retry-budget proof; webhook-retention.test.mts
 * covers that.
 */
export const queueBoundaryHandoff: Pick<DurableCore['webhooks'], 'withQueueHandoff'> = {
  async withQueueHandoff(_id, confirm) {
    return confirm('unconfirmed');
  },
};
