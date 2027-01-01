import { logSystemFailure } from '../observability.ts';
import { webRuntime } from '../runtime.ts';
import { webUsage } from '../usage.ts';
import { createSiteStatistics } from './statistics-http.ts';

export const siteStatistics = createSiteStatistics({
  usage: webUsage,
  visitors: async () => (await webRuntime()).core.siteVisitors,
  recordSystemFailure: logSystemFailure,
});
