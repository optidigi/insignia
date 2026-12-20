import { adminFrameAncestors } from './frame-ancestors.ts';

const cdn = 'https://cdn.shopify.com';
const foundations = `${cdn}/shopifycloud/admin-ui-foundations`;
// Astro inlines its island runtime and the `client:polaris` bootstrap; the policy allows those two scripts by hash.
const inlineScripts = `'sha256-7Kx2FI/YDPBd7xu2wdR0JpTXl3VRA74S2DMe071cLSA=' 'sha256-xKBggZ2csD5Lp4tQr9izOLUTCZc1Nf4gged/rUHQ2+Y='`;

/** The artwork storage origin, when ARTWORK_R2_ENDPOINT is a bare HTTPS origin. */
function storageOrigin(): string | undefined {
  try {
    const endpoint = new URL(process.env.ARTWORK_R2_ENDPOINT ?? '');
    if (
      endpoint.protocol === 'https:' &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash &&
      endpoint.pathname === '/'
    )
      return endpoint.origin;
  } catch {}
}

/**
 * Sets the privacy and Content-Security-Policy headers of one embedded admin document, and returns the API key
 * App Bridge needs, or null when this deployment has no usable one.
 *
 * `storage` pages also fetch artwork from storage. The `not-found` and `unavailable` documents show no images and
 * submit nothing; `unavailable` also calls no route of this app.
 */
export function adminPageHeaders(
  url: URL,
  headers: Headers,
  kind?: 'storage' | 'not-found' | 'unavailable',
): string | null {
  const isStatic = kind === 'not-found' || kind === 'unavailable';
  const connect = [
    kind !== 'unavailable' && "'self'",
    `${foundations}/icons/`,
    `${foundations}/experimental/`,
    kind === 'storage' && storageOrigin(),
  ];
  const policy = [
    "default-src 'none'",
    `script-src 'self' ${cdn} ${inlineScripts}`,
    `style-src 'self' 'unsafe-inline' ${cdn}`,
    `font-src ${cdn}`,
    !isStatic && "img-src 'self' https: data: blob:",
    `connect-src ${connect.filter(Boolean).join(' ')}`,
    adminFrameAncestors(url),
    "base-uri 'none'",
    `form-action ${isStatic ? "'none'" : "'self'"}`,
  ];
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Content-Security-Policy', policy.filter(Boolean).join('; '));
  headers.set('Referrer-Policy', 'no-referrer');
  const apiKey = process.env.SHOPIFY_CLIENT_ID;
  return apiKey && /^[A-Za-z0-9_-]{1,128}$/.test(apiKey) ? apiKey : null;
}
