import type { PurchaseMerchant } from './artwork.js';
import { type createCustomerArtworkLinks, customerArtworkCapabilityHash } from './customer-artwork.js';

export type CustomerArtworkNotification = {
  notificationId: string;
  shopId: string;
  installationGeneration: string;
  purchaseId: string;
  orderId: string;
  /** When the paid order planned the notice; development eligibility cut-offs use it. */
  createdAt?: Date;
};
export type CustomerArtworkDeliveryOutcome =
  { kind: 'sent'; receipt: string } | { kind: 'no-effect' } | { kind: 'uncertain' };
export interface CustomerArtworkNotificationStore {
  pendingNotifications(limit: number): Promise<CustomerArtworkNotification[]>;
  deferNotification(notificationId: string): Promise<void>;
  claimNotification(notificationId: string, capabilityHash: string): Promise<boolean>;
  settleNotification(
    notificationId: string,
    state: 'SENT' | 'NO_EFFECT' | 'UNCERTAIN',
    receipt?: string,
  ): Promise<void>;
}
/** A thrown send is uncertain: never send the same email again automatically. */
export function createCustomerArtworkNotificationDelivery(input: {
  store: CustomerArtworkNotificationStore;
  links: ReturnType<typeof createCustomerArtworkLinks>;
  recipients: { read(scope: PurchaseMerchant, orderId: string): Promise<string | null> };
  sender: {
    send(message: {
      tenantScope: { shopId: string; installationGeneration: string };
      idempotencyKey: string;
      recipient: string;
      artworkUrl: string;
      expiresAt: string;
    }): Promise<CustomerArtworkDeliveryOutcome>;
  };
  /** After the email was sent and that is stored. */
  onSent?: (notice: CustomerArtworkNotification) => void;
}) {
  return {
    async deliverPending(limit = 20) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('INVALID_NOTIFICATION_LIMIT');
      const pending = await input.store.pendingNotifications(limit);
      let sent = 0,
        deferred = 0,
        uncertain = 0;
      for (const notice of pending) {
        const scope = {
          kind: 'merchant' as const,
          shopId: notice.shopId,
          installationGeneration: notice.installationGeneration,
        };
        // The recipient never comes from webhook or customer input and is never persisted.
        let recipient: string | null = null;
        try {
          recipient = await input.recipients.read(scope, notice.orderId);
        } catch {
          /* No send occurred; leave authority pending with bounded retry. */
        }
        if (
          !recipient ||
          recipient.length > 254 ||
          /[\r\n\0]/.test(recipient) ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)
        ) {
          await input.store.deferNotification(notice.notificationId);
          deferred++;
          continue;
        }
        let link: Awaited<ReturnType<typeof input.links.issue>>;
        try {
          link = await input.links.issue(
            scope,
            { purchaseId: notice.purchaseId, requestId: notice.notificationId },
            'paid-email',
          );
        } catch {
          await input.store.deferNotification(notice.notificationId);
          deferred++;
          continue;
        }
        const capability = new URLSearchParams(new URL(link.url).hash.slice(1)).get('capability');
        if (!capability) throw new Error('CUSTOMER_ARTWORK_CONFIGURATION');
        if (!(await input.store.claimNotification(notice.notificationId, customerArtworkCapabilityHash(capability))))
          continue;
        let outcome: CustomerArtworkDeliveryOutcome;
        try {
          outcome = await input.sender.send({
            tenantScope: { shopId: notice.shopId, installationGeneration: notice.installationGeneration },
            idempotencyKey: notice.notificationId,
            recipient,
            artworkUrl: link.url,
            expiresAt: link.expiresAt,
          });
        } catch {
          outcome = { kind: 'uncertain' };
        }
        if (outcome.kind === 'sent') {
          if (!outcome.receipt || outcome.receipt.length > 512 || /[\r\n\0]/.test(outcome.receipt)) {
            await input.store.settleNotification(notice.notificationId, 'UNCERTAIN');
            uncertain++;
          } else {
            await input.store.settleNotification(notice.notificationId, 'SENT', outcome.receipt);
            sent++;
            input.onSent?.(notice);
          }
        } else {
          await input.store.settleNotification(
            notice.notificationId,
            outcome.kind === 'no-effect' ? 'NO_EFFECT' : 'UNCERTAIN',
          );
          if (outcome.kind === 'no-effect') {
            await input.store.deferNotification(notice.notificationId);
            deferred++;
          } else uncertain++;
        }
      }
      return { sent, ...(deferred ? { deferred } : {}), ...(uncertain ? { uncertain } : {}) };
    },
  };
}
