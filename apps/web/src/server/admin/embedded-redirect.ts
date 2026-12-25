import { SHOP_DOMAIN } from '@insignia/application';

/**
 * App Bridge needs `shop`/`host` when the browser denies it session storage. Bearer and session
 * material and unknown parameters are never forwarded.
 */
const EMBEDDED_HINTS = {
  host: /^[A-Za-z0-9+/_=-]{1,1024}$/,
  shop: SHOP_DOMAIN,
  embedded: /^1$/,
  locale: /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/,
} as const;

export function embeddedHintQuery(url: URL): string {
  const query = new URLSearchParams();
  for (const [name, rule] of Object.entries(EMBEDDED_HINTS)) {
    const values = url.searchParams.getAll(name);
    if (values.length === 1 && values[0] && values[0].length <= (name === 'host' ? 1024 : 128) && rule.test(values[0]))
      query.set(name, values[0]);
  }
  return query.size ? `?${query}` : '';
}

export function adminRedirect(url: URL, pathname: `/admin/${string}`): Response {
  return new Response(null, {
    status: 302,
    headers: {
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      Location: pathname + embeddedHintQuery(url),
    },
  });
}
