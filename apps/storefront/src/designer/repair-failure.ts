import { type CustomerMessage, customerMessage } from '@insignia/ui-localization/customer';
import type { PortFailure } from '../../../../frontend/designer/src/port-failure';

/**
 * A failed repair action's copy, worded like the Designer's own failures (#371). `retry`: repeating the confirmation
 * can succeed, so Retry takes its place.
 */
export function repairFailureView({ code }: PortFailure): { message: CustomerMessage; retry: boolean } {
  return code === 'CART_BUSY'
    ? { message: customerMessage('customer:recovery.cartBusy'), retry: true }
    : { message: customerMessage('customer:recovery.cartCommitFailed'), retry: false };
}
