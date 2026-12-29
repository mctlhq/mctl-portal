import {
  createBackendPlugin,
  coreServices,
} from '@backstage/backend-plugin-api';
import { createRouter } from './router';
import { MctlApiDomainsClient } from './mctlApiClient';
// eslint-disable-next-line @backstage/no-relative-monorepo-imports -- shared helper of another plugin
import { isPostgresClient } from '../../tenant-backend/src/membershipLookup';
// eslint-disable-next-line @backstage/no-relative-monorepo-imports -- shared helper of another plugin
import { readMctlApiUrl, unavailableHandler } from '../../work-items-backend/src/mctlApiUrl';

/**
 * Registers the plugin's HTTP auth policies. Only `/health` is public; every
 * other route (notably `/domains*`) falls back to the Backstage default of
 * requiring authentication. Exported so a unit test can assert that the
 * previously-present unauthenticated `/domains` policies are not reintroduced.
 */
export function registerAuthPolicies(httpRouter: {
  addAuthPolicy: (policy: { path: string; allow: 'unauthenticated' | 'user-cookie' }) => void;
}): void {
  httpRouter.addAuthPolicy({ path: '/health', allow: 'unauthenticated' });
}

/**
 * No migration or drop of the old local domains table (formerly owned by
 * CustomDomainStore, now deleted — see store.ts's removal in this same
 * change) happens here, deliberately: mctlhq/mctl-portal#117 (the issue
 * this plugin change closes) states its list has been empty for every team
 * since before mctl-api's own registry (internal/domains) existed — no
 * domain was ever successfully registered through the old CNAME-only path.
 * There is therefore nothing to migrate; the table is left physically in
 * place in the Backstage database so a revert restores the exact prior
 * behavior with no schema state to reconstruct. Dropping the now-dead table
 * is a separate, lower-risk follow-up once this gateway has been stable in
 * production. (Its name is deliberately not spelled out here — see the
 * "gateway migration guard" test in router.test.ts, which greps this
 * plugin's source for that literal string to pin that it is gone.)
 */

export const customDomainsPlugin = createBackendPlugin({
  pluginId: 'custom-domains',
  register(env) {
    env.registerInit({
      deps: {
        logger: coreServices.logger,
        httpRouter: coreServices.httpRouter,
        database: coreServices.database,
        httpAuth: coreServices.httpAuth,
        userInfo: coreServices.userInfo,
        config: coreServices.rootConfig,
      },
      async init({ logger, httpRouter, database, httpAuth, userInfo, config }) {
        const api = readMctlApiUrl(config, 'customDomains.baseUrl');
        if (api.error !== undefined) {
          logger.error(`Custom Domains plugin disabled: ${api.error}`);
          httpRouter.use(unavailableHandler('domains_unconfigured', 'custom domains are not configured'));
          registerAuthPolicies(httpRouter);
          return;
        }
        const { baseUrl } = api;
        const knex = await database.getClient();
        const isPostgres = isPostgresClient(knex);

        const token = config.getOptionalString('customDomains.token');
        const domainsClient = new MctlApiDomainsClient({ baseUrl, token, logger });

        const router = createRouter({
          logger,
          domains: domainsClient,
          httpAuth,
          userInfo,
          db: knex,
          isPostgres,
        });
        httpRouter.use(router);
        registerAuthPolicies(httpRouter);

        logger.info(`Custom Domains plugin initialized as a gateway to mctl-api (${baseUrl})`);
      },
    });
  },
});
