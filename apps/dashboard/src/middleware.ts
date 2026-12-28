import { defineMiddleware } from 'astro:middleware';
import { createSampleData, SAMPLES, type SampleName } from './data/sample.ts';
import type { DashboardData } from './data/types.ts';

const samples = new Map<SampleName, DashboardData>();
const isSample = (name: string | null | undefined): name is SampleName => !!name && Object.hasOwn(SAMPLES, name);

function sampleData(name: SampleName): DashboardData {
  let data = samples.get(name);
  if (!data) {
    data = createSampleData(name);
    samples.set(name, data);
  }
  return data;
}

/** Everything a page may do. Astro refuses a form that another site posts. */
const POLICY =
  "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export const onRequest = defineMiddleware(async (context, next) => {
  const asked = context.url.searchParams.get('sample');
  if (isSample(asked)) context.cookies.set('sample', asked, { path: '/', httpOnly: true, sameSite: 'strict' });
  const chosen = isSample(asked) ? asked : context.cookies.get('sample')?.value;
  const name = isSample(chosen) ? chosen : 'busy';
  context.locals.sample = name;
  context.locals.operator = 'shamil@example.com';
  context.locals.data = sampleData(name);
  const response = await next();
  if (import.meta.env.PROD) response.headers.set('Content-Security-Policy', POLICY);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
});
