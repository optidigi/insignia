import type { APIContext } from 'astro';
import { createDashboard, type Source } from '../data/dashboard.ts';
import type { View } from '../lib/view.ts';
import { createSampleSource, SAMPLES, type SampleName } from './source.ts';

const sources = new Map<SampleName, Source>();
const isSample = (name: string | null | undefined): name is SampleName => !!name && Object.hasOwn(SAMPLES, name);

export async function enter({ url, cookies }: APIContext, view: View): Promise<Omit<App.Locals, 'view' | 'inView'>> {
  const asked = url.searchParams.get('sample');
  if (isSample(asked)) cookies.set('sample', asked, { path: '/', httpOnly: true, sameSite: 'strict' });
  const chosen = isSample(asked) ? asked : cookies.get('sample')?.value;
  const name = isSample(chosen) ? chosen : 'busy';
  const source = sources.get(name) ?? createSampleSource(name);
  sources.set(name, source);
  return {
    data: createDashboard(source, view),
    operator: 'shamil@example.com',
    environment: 'sample',
    samples: Object.entries(SAMPLES).map(([key, label]) => ({
      name: label,
      href: `/?sample=${key}`,
      current: key === name,
    })),
  };
}
