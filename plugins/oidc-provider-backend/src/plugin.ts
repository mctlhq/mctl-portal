import {
  createBackendPlugin,
  coreServices,
} from '@backstage/backend-plugin-api';
import { KeyStore } from './keyStore';
import { OidcStore } from './oidcStore';
import { createRouter, ForwardAuthHost, OidcClient, MembershipLookup } from './router';
import { readUpstreamConfig } from './upstreamConfig';
// Shared membership helpers of the tenant plugin (same database).
// eslint-disable-next-line @backstage/no-relative-monorepo-imports
import { isPostgresClient, oidcUserExists } from '../../tenant-backend/src/membershipLookup';

export const oidcProviderPlugin = createBackendPlugin({
  pluginId: 'oidc-provider',
  register(env) {
    env.registerInit({
      deps: {
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        database: coreServices.database,
        httpRouter: coreServices.httpRouter,
        lifecycle: coreServices.lifecycle,
      },
      async init({ config, logger, database, httpRouter, lifecycle }) {
        // ── Config ─────────────────────────────────────────────────────
        const issuer = config.getString('oidcProvider.issuer');
        const clientsConfig = config.getConfigArray('oidcProvider.clients');
        const clients: OidcClient[] = clientsConfig.map(c => ({
          clientId: c.getString('clientId'),
          clientSecret: c.getString('clientSecret'),
          redirectUris: c.getStringArray('redirectUris'),
        }));

        // Where a person without a session signs in, and that upstream's
        // client: GitHub unless oidcProvider.upstream says otherwise.
        const { upstream, githubClientId, githubClientSecret, zitadel } = readUpstreamConfig(config);

        // Aliases of forward-auth protected hosts beyond the canonical
        // <tenant>-<service> host (e.g. a friendly hostname).
        const forwardAuthHosts: ForwardAuthHost[] = (
          config.getOptionalConfigArray('oidcProvider.forwardAuth.hosts') ?? []
        ).map(h => ({
          tenant: h.getString('tenant').toLowerCase(),
          service: h.getString('service').toLowerCase(),
          host: h.getString('host').toLowerCase(),
        }));

        // ── Membership lookup ──────────────────────────────────────────
        // pluginDivisionMode=schema: all plugins share the same PG database
        // but each has its own schema (= pluginId). The tenant-management
        // plugin's schema is "tenant-management". We cross-query using
        // knex withSchema().
        const dbClient = await database.getClient();
        const isPostgres = isPostgresClient(dbClient);
        const tmSchema = 'tenant-management';

        const membershipLookup: MembershipLookup = {
          async getUserGroups(userId: string): Promise<string[]> {
            const id = userId.toLowerCase();
            const rows = isPostgres
              ? await dbClient('tenant_members')
                  .withSchema(tmSchema)
                  .select('tenant_name')
                  .whereRaw('LOWER(user_id) = ?', [id])
              : await dbClient('tenant_members')
                  .select('tenant_name')
                  .whereRaw('LOWER(user_id) = ?', [id]);
            return rows.map((r: any) => r.tenant_name);
          },
          userExists: userId => oidcUserExists(dbClient, userId),
          async getUserRole(userId: string, tenantName: string): Promise<string | null> {
            const id = userId.toLowerCase();
            const tenant = tenantName.toLowerCase();
            const row = isPostgres
              ? await dbClient('tenant_members')
                  .withSchema(tmSchema)
                  .select('role')
                  .whereRaw('LOWER(user_id) = ?', [id])
                  .andWhereRaw('LOWER(tenant_name) = ?', [tenant])
                  .first()
              : await dbClient('tenant_members')
                  .select('role')
                  .whereRaw('LOWER(user_id) = ?', [id])
                  .andWhereRaw('LOWER(tenant_name) = ?', [tenant])
                  .first();
            return row?.role ? String(row.role) : null;
          },
          async tenantExists(tenantName: string): Promise<boolean> {
            const tenant = tenantName.toLowerCase();
            const row = isPostgres
              ? await dbClient('tenant_members')
                  .withSchema(tmSchema)
                  .whereRaw('LOWER(tenant_name) = ?', [tenant])
                  .first()
              : await dbClient('tenant_members')
                  .whereRaw('LOWER(tenant_name) = ?', [tenant])
                  .first();
            return !!row;
          },
          async getUserTenantRoles(userId: string): Promise<Record<string, string>> {
            const id = userId.toLowerCase();
            const rows = isPostgres
              ? await dbClient('tenant_members')
                  .withSchema(tmSchema)
                  .select('tenant_name', 'role')
                  .whereRaw('LOWER(user_id) = ?', [id])
              : await dbClient('tenant_members')
                  .select('tenant_name', 'role')
                  .whereRaw('LOWER(user_id) = ?', [id]);
            const roles: Record<string, string> = {};
            for (const r of rows as Array<{ tenant_name: string; role: string | null }>) {
              if (r.tenant_name && r.role) roles[String(r.tenant_name)] = String(r.role);
            }
            return roles;
          },
        };

        // ── OIDC persistent store ────────────────────────────────────
        const oidcStore = new OidcStore(dbClient, logger, isPostgres);
        await oidcStore.init();

        // ── Signing keys ───────────────────────────────────────────────
        // Persisted next to the store, so tokens survive a restart and
        // every replica serves the same JWKS.
        const keyStore = new KeyStore(logger, {
          db: dbClient,
          isPostgres,
          encryptionSecret: config.getOptionalString('oidcProvider.signingKeys.encryptionSecret'),
        });
        await keyStore.init();
        lifecycle.addShutdownHook(() => keyStore.close());

        // ── Router ─────────────────────────────────────────────────────
        const router = createRouter({
          logger,
          membership: membershipLookup,
          keyStore,
          issuer,
          clients,
          githubClientId,
          githubClientSecret,
          store: oidcStore,
          forwardAuthHosts,
          upstream,
          zitadel,
        });
        httpRouter.use(router);

        // All OIDC endpoints must be publicly accessible (Dex calls them server-to-server)
        httpRouter.addAuthPolicy({ path: '/', allow: 'unauthenticated' });
        httpRouter.addAuthPolicy({ path: '/github/callback', allow: 'unauthenticated' });
        httpRouter.addAuthPolicy({ path: '/openai-codex/callback', allow: 'unauthenticated' });

        logger.info(
          `[OIDC Provider] Initialized. Issuer: ${issuer}, upstream: ${upstream}, clients: ${clients.map(c => c.clientId).join(', ')}`,
        );
      },
    });
  },
});
