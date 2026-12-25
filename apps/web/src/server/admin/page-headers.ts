import { adminFrameAncestors } from './frame-ancestors.ts';

const cdn = 'https://cdn.shopify.com';
const foundations = `${cdn}/shopifycloud/admin-ui-foundations`;
// Astro inlines its island runtime and the `client:polaris` bootstrap; the policy allows those two
// scripts by hash.
const inlineScripts = `'sha256-jhGSUCvcMvCYqWDeLC25tZj/9bI8dLUE6SEdoepo1gE=' 'sha256-xKBggZ2csD5Lp4tQr9izOLUTCZc1Nf4gged/rUHQ2+Y='`;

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
