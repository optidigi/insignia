declare namespace App {
  interface Locals {
    data: import('./data/types.ts').DashboardData;
    /** The address of who is signed in. */
    operator: string;
    /** The name of the sample shown, null with real data. */
    sample: string | null;
  }
}
