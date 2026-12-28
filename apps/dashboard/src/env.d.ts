declare namespace App {
  interface Locals {
    data: import('./data/types.ts').DashboardData;
    /** The address of who is signed in. */
    operator: string;
    /** The other made-up situations to look at. The real dashboard has none. */
    samples?: { name: string; href: string; current: boolean }[];
  }
}
/** Set by astro.config.ts; the last two for the real build only. */
declare const __SAMPLE__: boolean;
declare const __COMMIT__: string;
declare const __MIGRATIONS__: string[];
