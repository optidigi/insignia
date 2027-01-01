export type Settings = {
  /** The team's Cloudflare Access domain, and which of its applications this is. */
  access: { team: string; audience: string };
  operators: ReadonlySet<string>;
  /** The address in the browser. Only its own pages may change something. */
  origin: string;
  database: string;
  /** A key that may read error tracking and query events. */
  posthog: { key: string; project: string } | null;
  /** The same key, for the project of our own website's visitors who allowed statistics. */
  sitePosthog: { key: string; project: string } | null;
  /** Where the server's monitor writes its counts. */
  monitor: string | null;
};
const ACCESS = {
  team: /^[a-z0-9-]+\.cloudflareaccess\.com$/,
  audience: /^[a-f0-9]{64}$/,
  operators: /^[^\s@,]+@[^\s@,]+(,[^\s@,]+@[^\s@,]+)*$/,
  origin: /^https:\/\/[a-z0-9.-]+$/,
  database: /^postgres(ql)?:\/\//,
};

/** The names of what is missing or wrong, or the settings. Without all of the first five nobody gets in. */
export function readSettings(env: NodeJS.ProcessEnv): Settings | string[] {
  const names = {
    team: 'INSIGNIA_DASHBOARD_ACCESS_TEAM',
    audience: 'INSIGNIA_DASHBOARD_ACCESS_AUDIENCE',
    operators: 'INSIGNIA_DASHBOARD_OPERATORS',
    origin: 'INSIGNIA_DASHBOARD_ORIGIN',
    database: 'DATABASE_URL',
  } as const;
  const wrong: string[] = [];
  const read = (name: keyof typeof names) => {
    const value = env[names[name]] ?? '';
    if (!ACCESS[name].test(value)) wrong.push(names[name]);
    return value;
  };
  const project = (number = '') =>
    env.POSTHOG_ERRORS_KEY && /^\d+$/.test(number) ? { key: env.POSTHOG_ERRORS_KEY, project: number } : null;
  const settings: Settings = {
    access: { team: read('team'), audience: read('audience') },
    operators: new Set(read('operators').toLowerCase().split(',')),
    origin: read('origin'),
    database: read('database'),
    posthog: project(env.POSTHOG_PROJECT_ID),
    sitePosthog: project(env.POSTHOG_SITE_PROJECT_ID),
    monitor: env.INSIGNIA_DASHBOARD_MONITOR_DIR || null,
  };
  return wrong.length ? wrong : settings;
}
