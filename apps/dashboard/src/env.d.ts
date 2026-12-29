declare namespace App {
  interface Locals {
    data: import('./data/types.ts').DashboardData;
    view: import('./lib/view.ts').View;
    /** Each link and redirect to a page of ours goes through this, so that it stays in the view. */
    inView: (path: string) => string;
    /** The address of who is signed in. */
    operator: string;
    /** Whose data this is. Every page says it. */
    environment: import('./lib/environment.ts').Environment;
    /** The other made-up situations to look at. The real dashboard has none. */
    samples?: { name: string; href: string; current: boolean }[];
  }
}
/** Set by astro.config.ts; the last two for the real build only. */
declare const __SAMPLE__: boolean;
declare const __COMMIT__: string;
declare const __MIGRATIONS__: string[];
