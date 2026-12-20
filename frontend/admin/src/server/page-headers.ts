const cdn = 'https://cdn.shopify.com';
const foundations = `${cdn}/shopifycloud/admin-ui-foundations`;
// Astro inlines its island runtime and the `client:polaris` bootstrap; the policy allows those two scripts by hash.
const inlineScripts = `'sha256-7Kx2FI/YDPBd7xu2wdR0JpTXl3VRA74S2DMe071cLSA=' 'sha256-xKBggZ2csD5Lp4tQr9izOLUTCZc1Nf4gged/rUHQ2+Y='`;

/**
 * Sets the privacy and Content-Security-Policy headers of one demo admin document, and returns the API key App
 * Bridge needs, or null without a usable one. The `unavailable` document shows no images and submits nothing.
 */
export function demoPageHeaders(headers: Headers, kind?: 'unavailable'): string | null {
  const unavailable = kind === 'unavailable';
  const policy = [
    "default-src 'none'",
    `script-src 'self' ${cdn} ${inlineScripts}`,
    `style-src 'self' 'unsafe-inline' ${cdn}`,
    `font-src ${cdn}`,
    !unavailable && "img-src 'self' https: data: blob:",
    `connect-src ${unavailable ? '' : "'self' "}${foundations}/icons/ ${foundations}/experimental/`,
    'frame-ancestors https://admin.shopify.com https://*.myshopify.com',
    "base-uri 'none'",
    `form-action ${unavailable ? "'none'" : "'self'"}`,
  ];
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Content-Security-Policy', policy.filter(Boolean).join('; '));
  headers.set('Referrer-Policy', 'no-referrer');
  const apiKey = process.env.SHOPIFY_CLIENT_ID;
  return apiKey && /^[A-Za-z0-9_-]{1,128}$/.test(apiKey) ? apiKey : null;
}
