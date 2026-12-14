/** A Shopify numeric resource id as exact decimal text (64-bit unsigned, no sign, no leading zero). */
export function canonicalWebhookId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n;
}
export const WEBHOOK_ID_SOURCE_UNAVAILABLE = 'WEBHOOK_ID_SOURCE_UNAVAILABLE';
/** Parses a signed webhook body keeping `id` and `order_id` numbers as their exact source text. */
export function parseWebhookBody(text: string) {
  return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
    // Node 24 preserves the numeric lexeme here, before any rounded Number is consumed.
    // Object-valued/string identifiers bypass this primitive-only extraction and are checked by the caller.
    if ((key === 'id' || key === 'order_id') && typeof value === 'number') {
      const source = context?.source;
      if (source === undefined) throw new Error(WEBHOOK_ID_SOURCE_UNAVAILABLE);
      if (!canonicalWebhookId(source)) throw new Error('INVALID_WEBHOOK_ID_LITERAL');
      return source;
    }
    return value;
  });
}
