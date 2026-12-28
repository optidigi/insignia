import { defineMiddleware } from 'astro:middleware';
import { enter } from '#source';

/** Everything a page may do. */
const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export const onRequest = defineMiddleware(async (context, next) => {
  const entered = await enter(context);
  let response: Response;
  if (entered instanceof Response) response = entered;
  else {
    Object.assign(context.locals, entered);
    response = await next();
  }
  if (import.meta.env.PROD) response.headers.set('Content-Security-Policy', POLICY);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Strict-Transport-Security', 'max-age=31536000');
  // With `no-referrer` a browser sends `Origin: null` with our own forms.
  response.headers.set('Referrer-Policy', 'same-origin');
  return response;
});
