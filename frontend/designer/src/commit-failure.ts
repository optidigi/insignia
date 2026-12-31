import { EARLIER_CART_CAPACITY } from '@insignia/contracts';
import { type CustomerMessage, customerMessage } from '@insignia/ui-localization/customer';
import type { ProductConfig } from './config';
import type { PortFailure } from './port-failure';

/** `preparation`: the quote must be prepared again, so the primary action reviews again. */
export type CommitFailure =
  | {
      cause:
        | 'unknown'
        | 'unavailable'
        | 'review-required'
        | 'artwork-expired'
        | 'position-invalid'
        | 'product-unavailable'
        | 'unsupported-market'
        | 'country-required'
        | 'entitlement-denied'
        | 'capacity'
        | 'cart-lines';
      preparation: boolean;
    }
  /** `waiting` holds Retry until the server's `Retry-After` passes; the runtime owns the timer. */
  | { cause: 'busy' | 'rate-limited'; preparation: boolean; retryAfterSeconds?: number; waiting: boolean }
  | { cause: 'session-limited'; preparation: boolean; retryAfterSeconds?: number }
  /** `item` in the cart has no signable price; without it, this product has none. */
  | { cause: 'company-buyer'; preparation: boolean; item?: string }
  | { cause: 'session-quota'; preparation: boolean }
  | { cause: 'cart-busy'; preparation: false }
  /** Shopify definitely refused the cart write; `detail` is its own explanation. */
  | { cause: 'cart-rejected' | 'cart-rejected-stock'; preparation: false; detail?: string }
  /** Shopify kept part of the add, which was undone: Shopify's words would mislead. */
  | { cause: 'cart-undone-stock'; preparation: false }
  | { cause: 'cart-unconfirmed'; preparation: false };

export type CommitFailureAction =
  'retry-review' | 'retry-add' | 'edit-quantities' | 'replace-artwork' | 'edit-design' | 'close';

export function commitFailure(
  { code, reason, retryAfter, stock, detail, undone, item }: PortFailure,
  preparation: boolean,
): CommitFailure {
  const wait = retryAfter ? { retryAfterSeconds: retryAfter } : {};
  switch (code) {
    // Both only follow an accepted set; a preparation never reaches them.
    case 'CART_REJECTED':
      return preparation
        ? { cause: 'unknown', preparation }
        : undone === 'stock'
          ? { cause: 'cart-undone-stock', preparation }
          : undone === 'unconfirmed'
            ? { cause: 'cart-unconfirmed', preparation }
            : { cause: stock ? 'cart-rejected-stock' : 'cart-rejected', preparation, ...(detail ? { detail } : {}) };
    case 'CART_BUSY':
      return preparation ? { cause: 'unknown', preparation } : { cause: 'cart-busy', preparation };
    case 'CAPACITY_EXCEEDED':
      return { cause: reason === 'CART_LINES' ? 'cart-lines' : 'capacity', preparation };
    case 'SESSION_RATE_LIMITED':
      return { cause: 'session-limited', preparation, ...wait };
    case 'RATE_LIMITED':
      return reason === 'SESSION_QUOTA'
        ? { cause: 'session-quota', preparation }
        : { cause: 'rate-limited', preparation, ...wait, waiting: !!retryAfter };
    case 'BUSY':
      return { cause: 'busy', preparation, ...wait, waiting: !!retryAfter };
    case 'REVIEW_REQUIRED':
      return { cause: 'review-required', preparation };
    case 'ARTWORK_EXPIRED':
      return { cause: 'artwork-expired', preparation };
    case 'POSITION_INVALID':
      return { cause: 'position-invalid', preparation };
    case 'PRODUCT_UNAVAILABLE':
      return { cause: 'product-unavailable', preparation };
    case 'UNSUPPORTED_MARKET':
      return { cause: 'unsupported-market', preparation };
    case 'COMPANY_BUYER':
      return { cause: 'company-buyer', preparation, ...(item ? { item } : {}) };
    case 'COUNTRY_REQUIRED':
      return { cause: 'country-required', preparation };
    case 'ENTITLEMENT_DENIED':
      return { cause: 'entitlement-denied', preparation };
    case 'UNAVAILABLE':
      return { cause: 'unavailable', preparation };
    default:
      return { cause: 'unknown', preparation };
  }
}

export const isQuantityFailure = ({ cause }: CommitFailure) =>
  ['cart-undone-stock', 'cart-rejected', 'cart-rejected-stock', 'capacity', 'cart-lines'].includes(cause);

const minutes = (seconds: number) => Math.ceil(seconds / 60);

/** `detail` is Shopify's plain-text explanation. The server's English message is never shown. */
export function commitFailureView(
  failure: CommitFailure,
  formatLocale: string,
  capacity: ProductConfig['cartCapacity'] = EARLIER_CART_CAPACITY,
): { message: CustomerMessage; detail?: string; action: CommitFailureAction; waiting: boolean } {
  const retry = failure.preparation ? 'retry-review' : 'retry-add';
  const view = (message: CustomerMessage, action: CommitFailureAction = retry) => ({ message, action, waiting: false });
  switch (failure.cause) {
    case 'unknown':
      return view(
        failure.preparation
          ? customerMessage('customer:recovery.priceUnavailable')
          : customerMessage('customer:recovery.cartCommitFailed'),
      );
    case 'unavailable':
      return view(customerMessage('customer:recovery.unavailable'));
    case 'busy':
      return { ...view(customerMessage('customer:recovery.busy')), waiting: failure.waiting };
    case 'rate-limited':
      return {
        ...view(
          failure.retryAfterSeconds
            ? customerMessage('customer:recovery.rateLimitedWait', { count: minutes(failure.retryAfterSeconds) })
            : customerMessage('customer:recovery.rateLimited'),
        ),
        waiting: failure.waiting,
      };
    case 'cart-busy':
      return view(customerMessage('customer:recovery.cartBusy'));
    case 'review-required':
      return view(customerMessage('customer:recovery.reviewRequired'));
    case 'cart-undone-stock':
      return view(customerMessage('customer:recovery.cartUndoneStock'));
    case 'cart-unconfirmed':
      return view(customerMessage('customer:recovery.cartUnconfirmed'));
    case 'cart-rejected':
    case 'cart-rejected-stock':
      return {
        ...view(
          customerMessage(
            failure.cause === 'cart-rejected-stock'
              ? 'customer:recovery.cartRejectedStock'
              : 'customer:recovery.cartRejected',
          ),
        ),
        ...(failure.detail ? { detail: failure.detail } : {}),
      };
    case 'capacity':
      return view(
        customerMessage(capacity.cartQuantity ? 'customer:recovery.cartLimit' : 'customer:recovery.cartOptionLimit', {
          formattedMaxLines: new Intl.NumberFormat(formatLocale).format(capacity.variants),
          formattedMaxItems: new Intl.NumberFormat(formatLocale).format(capacity.cartQuantity ?? capacity.quantity),
        }),
        'edit-quantities',
      );
    case 'cart-lines':
      return view(customerMessage('customer:recovery.cartLineLimit'), 'edit-quantities');
    case 'artwork-expired':
      return view(customerMessage('customer:recovery.artworkExpired'), 'replace-artwork');
    case 'position-invalid':
      return view(customerMessage('customer:recovery.positionInvalid'), 'edit-design');
    case 'product-unavailable':
      return view(customerMessage('customer:recovery.productUnavailable'), 'close');
    case 'unsupported-market':
      return view(customerMessage('customer:recovery.unsupportedMarket'), 'close');
    case 'company-buyer':
      return view(
        failure.item
          ? customerMessage('customer:recovery.companyBuyerItem', { productName: failure.item })
          : customerMessage('customer:recovery.companyBuyer'),
        'close',
      );
    case 'country-required':
      return view(customerMessage('customer:recovery.countryRequired'), 'close');
    case 'entitlement-denied':
      return view(customerMessage('customer:recovery.entitlementDenied'), 'close');
    // Nothing helps until the visitor window admits a new session; without Retry-After, an hour.
    case 'session-limited':
      return view(
        customerMessage('customer:artwork.sessionLimited', { count: minutes(failure.retryAfterSeconds ?? 3600) }),
        'close',
      );
    case 'session-quota':
      return view(customerMessage('customer:recovery.sessionQuota'), 'close');
  }
}
