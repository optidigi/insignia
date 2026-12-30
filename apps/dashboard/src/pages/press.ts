import type { APIRoute } from 'astro';
import { ownPath } from '../lib/back.ts';
import { readChange } from '../lib/change.ts';

/** What needs no question first: trying again, and saying that a message was sent or taking that back. */
export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const { data, operator, inView } = locals;
  const form = await request.formData();
  const texts = (name: string) => form.getAll(name).map(String);
  const [action = '', to = '', back = ''] = ['action', 'to', 'back'].map((name) => texts(name)[0]);
  const target = new URL(ownPath(back) ?? inView('/'), request.url);
  const versions = texts('version');
  const saved: string[] = [];
  let missed = 0;
  // One press is about every problem of one kind at a store.
  for (const [at, problem] of texts('problem').entries()) {
    const change = readChange(new URLSearchParams({ action, to, problem }));
    if (change?.action !== 'retry' && change?.action !== 'asked') continue;
    const answer = await data.apply(change, versions[at] ?? '', operator, null);
    if (answer === 'changed-meanwhile') missed += 1;
    else if (answer.saved) saved.push(answer.saved);
  }
  if (saved.length) target.searchParams.set('saved', saved.join(','));
  if (missed) target.searchParams.set('missed', String(missed));
  return redirect(target.pathname + target.search, 303);
};
