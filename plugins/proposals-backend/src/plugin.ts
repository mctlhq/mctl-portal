import {
  createBackendPlugin,
  coreServices,
} from '@backstage/backend-plugin-api';
import { buildGitopsClient } from './gitops-client';
import { createRouter, createUnconfiguredRouter } from './router';

export const proposalsPlugin = createBackendPlugin({
  pluginId: 'proposals',
  register(env) {
    env.registerInit({
      deps: {
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        userInfo: coreServices.userInfo,
      },
      async init({ config, logger, httpRouter, httpAuth, userInfo }) {
        // Without the config there is no GitHub client and nothing to write
        // to. The routes still exist, to say so.
        if (!config.has('mctl.proposals.gitopsRepo')) {
          logger.warn(
            '[proposals-backend] mctl.proposals.gitopsRepo not configured — plugin disabled',
          );
          // No auth policy: these stay behind the default sign-in check.
          httpRouter.use(createUnconfiguredRouter());
          return;
        }
        const gitops = buildGitopsClient(config, logger);

        const router = createRouter({ logger, httpAuth, userInfo, gitops });
        httpRouter.use(router);
        httpRouter.addAuthPolicy({ path: '/health', allow: 'unauthenticated' });

        logger.info(
          `[proposals-backend] Initialized. Repo: ${config.getString(
            'mctl.proposals.gitopsRepo',
          )} basePath: ${
            config.getOptionalString('mctl.proposals.basePath') ??
            'platform-gitops/agents-state'
          }`,
        );
      },
    });
  },
});
