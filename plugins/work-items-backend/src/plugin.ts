import { createBackendPlugin, coreServices } from '@backstage/backend-plugin-api';
import { createRouter } from './router';
import { MctlApiWorkItemsClient } from './mctlApiClient';
import { readMctlApiUrl, unavailableHandler } from './mctlApiUrl';

/** Only `/health` is public; everything else requires a Backstage session. */
export function registerAuthPolicies(httpRouter: {
  addAuthPolicy: (policy: { path: string; allow: 'unauthenticated' | 'user-cookie' }) => void;
}): void {
  httpRouter.addAuthPolicy({ path: '/health', allow: 'unauthenticated' });
}

/**
 * The plugin's whole configuration surface. The surface:portal token is the
 * only credential read; there is no fallback to an admin token, and
 * actionsEnabled is false unless explicitly set.
 */
export function readWorkItemsConfig(config: {
  getOptionalString(key: string): string | undefined;
  getOptionalBoolean(key: string): boolean | undefined;
}) {
  return {
    api: readMctlApiUrl(config, 'workItems.baseUrl'),
    surfaceToken: config.getOptionalString('workItems.surfaceToken') || undefined,
    actionsEnabled: config.getOptionalBoolean('workItems.actionsEnabled') ?? false,
    executionCanvasUrlTemplate: config.getOptionalString('workItems.executionCanvasUrlTemplate'),
  };
}

export const workItemsPlugin = createBackendPlugin({
  pluginId: 'work-items',
  register(env) {
    env.registerInit({
      deps: {
        logger: coreServices.logger,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        userInfo: coreServices.userInfo,
        config: coreServices.rootConfig,
      },
      async init({ logger, httpRouter, httpAuth, userInfo, config }) {
        // The surface:portal token only. Never fall back to an admin credential.
        // Checked before any other key is read: a throw from one of those
        // would abort init and take the whole backend down.
        const api = readMctlApiUrl(config, 'workItems.baseUrl');
        if (api.error !== undefined) {
          logger.error(`Work Items plugin disabled: ${api.error}`);
          httpRouter.use(unavailableHandler('work_items_unconfigured', 'work items are not configured'));
          registerAuthPolicies(httpRouter);
          return;
        }
        const { baseUrl } = api;
        const { surfaceToken, actionsEnabled, executionCanvasUrlTemplate } = readWorkItemsConfig(config);
        const client = new MctlApiWorkItemsClient({
          baseUrl,
          surfaceToken,
          executionCanvasUrlTemplate,
          logger,
        });
        httpRouter.use(createRouter({ logger, workItems: client, httpAuth, userInfo, actionsEnabled }));
        registerAuthPolicies(httpRouter);
        if (!surfaceToken) {
          logger.warn('workItems.surfaceToken is unset; work item routes answer 503');
        }
        logger.info(`Work Items plugin initialized (mctl-api ${baseUrl}, actionsEnabled=${actionsEnabled})`);
      },
    });
  },
});
