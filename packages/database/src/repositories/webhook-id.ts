export function canonicalWebhookId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n;
}
export const WEBHOOK_ID_SOURCE_UNAVAILABLE = 'WEBHOOK_ID_SOURCE_UNAVAILABLE';
/** Keeps `id` and `order_id` numbers as their exact source text. */
export function parseWebhookBody(text: string) {
  return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
    // Node 24 keeps the numeric source here, before a rounded Number is used.
    if ((key === 'id' || key === 'order_id') && typeof value === 'number') {
      const source = context?.source;
      if (source === undefined) throw new Error(WEBHOOK_ID_SOURCE_UNAVAILABLE);
      if (!canonicalWebhookId(source)) throw new Error('INVALID_WEBHOOK_ID_LITERAL');
      return source;
    }
    return value;
  });
}
