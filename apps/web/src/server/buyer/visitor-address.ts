import { createHmac } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

/**
 * Our Cloudflare rule overwrites `X-Insignia-Client-Chain` with Shopify app proxy's
 * X-Forwarded-For. Use the last entry; missing or malformed fails open.
 */
const CLIENT_CHAIN_HEADER = 'x-insignia-client-chain';

export function visitorAddress(request: Request): string | null {
  const header = request.headers.get(CLIENT_CHAIN_HEADER);
  if (!header || header.length > 2048) return null;
  const last = header.split(',').at(-1)?.trim() ?? '';
  return normalize(last);
}

/** Of a request that came through Cloudflare without Shopify in between. */
export const connectingAddress = (request: Request) => normalize(request.headers.get('cf-connecting-ip') ?? '');

function normalize(value: string): string | null {
  if (isIPv4(value)) return value;
  if (!isIPv6(value)) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value)?.[1];
  if (mapped && isIPv4(mapped)) return mapped;
  const [head = '', tail = ''] = value.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  if (right.some((part) => part.includes('.')) || left.some((part) => part.includes('.'))) return null;
  const groups = value.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  return `${groups
    .slice(0, 4)
    .map((part) => Number.parseInt(part, 16).toString(16))
    .join(':')}::/64`;
}

/** Only a keyed hash of the address leaves this function; the address is never stored or logged. */
export function createVisitorKey(appSecret: string, addressOf = visitorAddress) {
  if (!appSecret) throw new Error('Visitor key secret unavailable');
  const key = createHmac('sha256', appSecret).update('insignia-visitor-address-v1').digest();
  return (request: Request): Uint8Array | null => {
    const address = addressOf(request);
    return address ? createHmac('sha256', key).update(address).digest() : null;
  };
}
