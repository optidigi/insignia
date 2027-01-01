import { SiteEventSchema, SiteReportSchema, UsageEventSchema } from '@insignia/contracts';

type Project = 'app' | 'website';
type Ask = (project: Project, query: string) => Promise<unknown[][]>;
/** By event and property: what it can be. */
type Events = Map<string, Map<string, string[]>>;
/** What we read of a schema. */
type Field = { type: string; options: string[]; values: Set<unknown>; unwrap(): Field };
type Listed = { shape: { name: { value: string }; properties: { shape: Record<string, Field> } } };

/** What stands for any number: most only have to arrive, but a day also gives every total that is 0. */
const numberCode = (event: string) => (event === 'designer_day_counted' ? 'above 0' : 'a number');
function codes(event: string, fields: Record<string, Field>) {
  const values = (field: Field): string[] => {
    if (field.type === 'optional') return values(field.unwrap());
    if (field.type === 'boolean') return ['true', 'false'];
    if (field.type === 'number') return [numberCode(event)];
    return field.type === 'enum' ? field.options : [...field.values].map(String);
  };
  return new Map(Object.entries(fields).map(([key, field]) => [key, values(field)]));
}
const list = (options: readonly unknown[]): Events =>
  new Map(
    (options as Listed[]).map(({ shape: { name, properties } }) => [name.value, codes(name.value, properties.shape)]),
  );

/** Our server sends the website's counts to the app's project. Only what follows a visitor after a yes is elsewhere. */
function expected(): Record<Project, Events> {
  const site = list(SiteEventSchema.options);
  const website: Events = new Map();
  for (const [name, fields] of site)
    if (!['site_page_opened', 'site_consent_chosen'].includes(name)) website.set(name.replace('site_', 'web_'), fields);
  const { event: _, ...context } = SiteReportSchema.shape;
  site.set('site_page_opened', codes('site_page_opened', context as unknown as Record<string, Field>));
  const app = new Map([...list(UsageEventSchema.options), ...site]);
  // Not in our schemas.
  for (const name of ['$exception', 'statistics_pulse']) app.set(name, new Map());
  const posthogs = ['$pageview', '$pageleave', '$autocapture', '$web_vitals', '$dead_click', '$rageclick'];
  for (const name of ['web_sections_read', ...posthogs]) website.set(name, new Map());
  return { app, website };
}

const MOST_VALUES = 10_000;

/** Compares what we list with what PostHog has. Names no store and no visitor. */
export async function usageArrivals(ask: Ask, since?: string): Promise<string[]> {
  if (since && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(since))
    throw new Error('Give a time like 2027-01-31T20:00:00Z');
  const after = since ? `timestamp >= toDateTime('${since}')` : 'true';
  const lines: string[] = [];
  for (const [project, events] of Object.entries(expected()) as [Project, Events][]) {
    const counts = await ask(
      project,
      `select event, count(), formatDateTime(toTimeZone(max(timestamp), 'UTC'), '%Y-%m-%d %H:%i UTC')
       from events where ${after} group by event order by event limit 1000`,
    );
    const arrived = new Map(counts.map(([name, count, last]) => [String(name), `${count}, last ${last}`]));
    const keys = new Set([...events.values()].flatMap((fields) => [...fields.keys()]));
    const values = await ask(
      project,
      `select distinct event, pair.1, pair.2 from (
         select event, arrayJoin([${[...keys].map((key) => `('${key}', toString(properties.${key}))`)}]) as pair
         from events where ${after} and event in (${[...events.keys()].map((name) => `'${name}'`)})
       ) where pair.2 is not null limit ${MOST_VALUES}`,
    );
    if (values.length >= MOST_VALUES)
      lines.push(`PostHog gave ${MOST_VALUES} codes and no more, so some that arrived can be missing below.`, '');
    const seen = new Set<string>();
    const unknown = [...arrived.keys()].filter((name) => !events.has(name));
    for (const [name, key, value] of values.map((row) => row.map(String)) as [string, string, string][]) {
      const all = events.get(name)?.get(key) ?? [];
      const number = all.includes(numberCode(name));
      if (!number) seen.add(`${name} ${key} ${value}`);
      else if (numberCode(name) !== 'above 0' || Number(value) > 0) seen.add(`${name} ${key} ${numberCode(name)}`);
      if (all.length && !number && !all.includes(value)) unknown.push(`${name} ${key}: ${value}`);
    }
    const without: string[] = [];
    for (const [name, fields] of events) {
      if (!arrived.has(name)) continue;
      const missing = [...fields].map(([key, all]) => [key, all.filter((code) => !seen.has(`${name} ${key} ${code}`))]);
      const numbers = missing.filter(([, all]) => all?.includes(numberCode(name))).map(([key]) => key);
      if (numbers.length) without.push(`${name}, ${numberCode(name)}: ${numbers.join(', ')}`);
      for (const [key, all] of missing)
        if (all?.length && !numbers.includes(key)) without.push(`${name} ${key}: ${(all as string[]).join(', ')}`);
    }
    // Anyone can send to the website's project: show nothing that could be more than a name.
    const shown = project === 'app' ? unknown : unknown.filter((name) => /^[$a-z_]{1,40}$/.test(name));
    const hidden = unknown.length - shown.length;
    for (const [title, found] of [
      [
        `${project.toUpperCase()}, ${since ? `since ${since}` : 'ever'}. Arrived`,
        [...events.keys()].flatMap((name) => (arrived.get(name) ? [`${name}: ${arrived.get(name)}`] : [])),
      ],
      ['Never arrived', [...events.keys()].filter((name) => !arrived.has(name))],
      ['Arrived, but never with', without],
      ['Arrived, but not on our list', hidden ? [...shown, `${hidden} more, not shown`] : shown],
    ] as [string, string[]][])
      lines.push(`${title}:`, ...(found.length ? found : ['nothing']).map((line) => `  ${line}`), '');
  }
  return lines;
}

// Read from standard input in the dashboard's container: see the runtime README.
if (process.argv[1] === '-') {
  const { POSTHOG_ERRORS_KEY, POSTHOG_PROJECT_ID, POSTHOG_SITE_PROJECT_ID } = process.env;
  const ask: Ask = async (project, query) => {
    const id = project === 'app' ? POSTHOG_PROJECT_ID : POSTHOG_SITE_PROJECT_ID;
    const response = await fetch(`https://eu.posthog.com/api/projects/${id}/query/`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${POSTHOG_ERRORS_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh: 'force_blocking', query: { kind: 'HogQLQuery', query } }),
    });
    const { results, detail } = (await response.json()) as { results?: unknown[][]; detail?: string };
    if (!results) throw new Error(`PostHog answered ${response.status}: ${detail}`);
    return results;
  };
  console.log((await usageArrivals(ask, process.argv[2])).join('\n'));
}
