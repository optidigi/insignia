import { USAGE_SCREENS } from '@insignia/contracts';
import { createDurableCore, reportPoolClientErrors } from '@insignia/database';
import { createUsageTracking, databasePoolErrorReporter } from '@insignia/observability';
import { Pool } from 'pg';
import { webObservability } from './observability.ts';
import { beforeStop } from './publication-drain.ts';

/** Its own single connection, so that tracking never takes one from a request. Opened by the first event. */
export const webUsage = createUsageTracking({
  env: process.env,
  store: () =>
    createDurableCore(
      reportPoolClientErrors(
        new Pool({
          connectionString: process.env.DATABASE_URL,
          max: 1,
          connectionTimeoutMillis: 5000,
          query_timeout: 5000,
          statement_timeout: 5000,
        }),
        databasePoolErrorReporter(webObservability.logger, 'web-usage'),
      ),
    ).storeAnalytics,
  logger: webObservability.logger,
});
beforeStop(webUsage.stop);

/** The name an admin page reports itself by. None while tracking is off, and then the page reports nothing. */
export const usageScreen = (titleKey: string) =>
  webUsage.enabled ? USAGE_SCREENS.find((screen) => titleKey === `admin-shell:titles.${screen}`) : undefined;
