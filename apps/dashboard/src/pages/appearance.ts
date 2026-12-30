import type { APIRoute } from 'astro';
import { ownPath } from '../lib/back.ts';
import { isTheme, writeTheme } from '../lib/theme.ts';

export const POST: APIRoute = async ({ request, cookies, locals, redirect }) => {
  const form = await request.formData();
  const theme = form.get('theme');
  if (isTheme(theme)) writeTheme(cookies, theme);
  return redirect(ownPath(String(form.get('back') ?? '')) ?? locals.inView('/'), 303);
};
