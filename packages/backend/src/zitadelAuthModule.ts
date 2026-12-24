import {
  createBackendModule,
  coreServices,
  LoggerService,
  RootConfigService,
} from '@backstage/backend-plugin-api';
import { NotAllowedError } from '@backstage/errors';
import {
  oidcAuthenticator,
  OidcAuthResult,
} from '@backstage/plugin-auth-backend-module-oidc-provider';
import {
  AuthProvidersExtensionPoint,
  authProvidersExtensionPoint,
  createOAuthProviderFactory,
  OAuthAuthenticatorResult,
  SignInResolver,
} from '@backstage/plugin-auth-node';
import {
  GITHUB_LOGIN_CLAIM,
  readGithubLogin,
} from '@internal/plugin-oidc-provider-backend';
import {
  createZitadelCustomerResolver,
  ZitadelCustomerError,
  ZitadelCustomerResolver,
} from '@internal/plugin-tenant-backend';

/**
 * The GitHub login a ZITADEL sign-in maps to, or null when it maps to none.
 *
 * The portal knows people by GitHub login (catalog Users, tenant
 * membership), so a ZITADEL user is mapped through the `mctl:github_login`
 * claim, which ZITADEL emits for the portal's clients from metadata only the
 * IaC writes (mctlhq/mctl-portal#150). The ID token is read when the result
 * has one: openid-client has verified it (signature, issuer, audience,
 * nonce). A token response without an ID token falls back to the userinfo
 * response, which the backend fetched from the issuer with this session's
 * access token. ZITADEL documents an ID token on the refresh grant too, and
 * puts the same reserved claims (urn:zitadel:iam:user:resourceowner:id) in
 * userinfo when the scope was requested, so either source classifies the
 * account. A refresh reuses the scopes of the original sign-in: a session
 * opened before the resourceowner scope was configured cannot be classified
 * and has to sign in again, once.
 *
 * No other claim is ever used in its place: e-mail, preferred_username and
 * sub are not GitHub logins, and guessing one would sign a person in as
 * someone else.
 */
export function githubLoginOf(profile: OidcAuthResult): string | null {
  const claims = identityClaims(profile);
  return claims ? readGithubLogin(claims) : null;
}

// The claims a sign-in is judged on: the verified ID token when there is
// one, otherwise userinfo. An undecodable ID token yields null, so "the
// claim is unusable" always means "not mapped" rather than a 500.
function identityClaims(
  profile: OidcAuthResult,
): Record<string, unknown> | null {
  if (profile.tokenset?.id_token) {
    try {
      return profile.tokenset.claims() as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return (profile.userinfo ?? {}) as Record<string, unknown>;
}

// The ZITADEL subject, for correlating a refused sign-in with the ZITADEL
// audit log. Logged only; never used to decide who someone is.
function subjectOf(profile: OidcAuthResult): string {
  const sub = identityClaims(profile)?.sub;
  return typeof sub === 'string' && sub ? sub : 'unknown';
}

/** The claim naming the organization a ZITADEL user belongs to. */
export const RESOURCE_OWNER_CLAIM = 'urn:zitadel:iam:user:resourceowner:id';

// Claims only mctl-api's identity hook sets, and only for the customers
// organization. Any of them marks the token as a customer's even when the
// organization claim says otherwise. `mctl:github_login` is not among them:
// staff tokens carry it too.
const CUSTOMER_MARKERS = ['mctl:org', 'mctl:idp', 'mctl:github_id', 'mctl:refused'];

/**
 * Who a ZITADEL sign-in is: `staff` (an organization other than customers,
 * mapped by GitHub login as before), `customer` (a self-service account,
 * mapped by principal through mctl-api), or `unknown` when the organization
 * could not be observed. Unknown is never staff: a customer whose token lost
 * the organization claim would otherwise sign in by a login that GitHub can
 * hand to someone else.
 */
export function accountKindOf(
  claims: Record<string, unknown> | null,
  customersOrgId: string | undefined,
): 'staff' | 'customer' | 'unknown' {
  if (!claims || !customersOrgId) return 'unknown';
  if (CUSTOMER_MARKERS.some(k => k in claims)) return 'customer';
  const owner = claims[RESOURCE_OWNER_CLAIM];
  if (typeof owner !== 'string' || !owner) return 'unknown';
  return owner === customersOrgId ? 'customer' : 'staff';
}

export interface CustomerSignInOptions {
  /** ZITADEL id of the customers organization; unset refuses every sign-in. */
  organizationId?: string;
  /**
   * ZITADEL id of the customers organization's GitHub IdP. With
   * organizationId it turns on the customer entry, auth provider
   * `zitadel-customer` (mctl-web#158); unset, there is none.
   */
  githubIdpId?: string;
  /**
   * ZITADEL id of the customers organization's Google IdP (mctl-api#1079).
   * With organizationId it turns on a second customer entry, auth provider
   * `zitadel-customer-google`; unset (the default), there is none. Who the
   * person signs in as is still decided by mctl-api from the verified token,
   * which keys a Google customer on its Google subject.
   */
  googleIdpId?: string;
  /** mctl-api surface-principals/zitadel; unset refuses every customer. */
  resolve?: ZitadelCustomerResolver;
}

// Staff and partner accounts: whoever adds them works in mctl-gitops.
const NOT_A_MEMBER =
  'This account is not a member of any MCTL tenant. ' +
  'Register a team at mctl.ai or ask a team owner to add you to ' +
  "the tenant's members in mctl-gitops. " +
  'Access is available about a minute after you are added.';

// Self-service customers cannot reach mctl-gitops, and neither can the owner
// of their workspace, so send them to support.
const CUSTOMER_NOT_A_MEMBER =
  'This account is not a member of any MCTL workspace. ' +
  'Create a workspace at mctl.ai. If you should have access to an ' +
  'existing one, you or its owner can contact MCTL support. ' +
  'Access is available about a minute after you are added.';

const SESSION_EXPIRED = 'Your session has expired. Sign in again.';

// The refusals that mean the person took "Sign in with GitHub" but has an
// MCTL account of another organization (staff, a tenant's partner users):
// the GitHub account is already that account's (customer_conflict), or the
// token is not a customer's (not_a_customer). They name the other entry and
// nothing else; every other refusal keeps the generic text.
const WRONG_ENTRY: Record<string, string> = {
  customer_conflict:
    'This GitHub account is linked to an MCTL account. Use Sign in with MCTL account.',
  // The same refusal for a token of the Google entry (mctl:idp=google).
  'google:customer_conflict':
    'This Google account is linked to an MCTL account. Use Sign in with MCTL account.',
  not_a_customer:
    'This is not an MCTL customer account. ' +
    'If you have an MCTL staff or partner account, use Sign in with MCTL account.',
};

const UNAVAILABLE =
  'Signing in is unavailable right now. Try again in a few minutes.';

/**
 * Signs a ZITADEL user in only as an existing catalog User, never a user
 * created from the sign-in itself:
 * - staff: the User of their mapped GitHub login, the same entity,
 *   membership and ownership as a GitHub sign-in
 *   (createCatalogOnlySignInResolver);
 * - customers: the User named by their principal (lowercased, as TenantSync
 *   names principal-keyed members), which mctl-api resolves from the ID
 *   token by the GitHub id the identity hook proved.
 */
export function createZitadelSignInResolver(
  logger: Pick<LoggerService, 'info' | 'warn'>,
  customers: CustomerSignInOptions = {},
): SignInResolver<OAuthAuthenticatorResult<OidcAuthResult>> {
  return async ({ result }, ctx) => {
    const profile = result.fullProfile;
    const kind = accountKindOf(identityClaims(profile), customers.organizationId);
    const sub = subjectOf(profile);

    if (kind === 'unknown') {
      logger.warn(
        `ZITADEL sign-in refused: the organization of sub=${sub} could not be observed${
          customers.organizationId ? '' : ' (no customers organization configured)'
        }`,
      );
      // Configured, the usual cause is a session opened before the
      // resourceowner scope was requested: retrying its refresh never helps.
      throw new NotAllowedError(
        customers.organizationId ? SESSION_EXPIRED : UNAVAILABLE,
      );
    }

    let name: string;
    if (kind === 'customer') {
      name = await customerEntityName(profile, sub, customers.resolve, logger);
    } else {
      const login = githubLoginOf(profile);
      if (!login) {
        logger.warn(
          `ZITADEL sign-in refused: no valid ${GITHUB_LOGIN_CLAIM} claim ` +
            `for sub=${sub}`,
        );
        throw new NotAllowedError(
          'Your MCTL account is not mapped to a portal user yet. ' +
            'Ask a platform admin to declare your GitHub login for it.',
        );
      }
      name = login;
    }

    try {
      const signInResult = await ctx.signInWithCatalogUser({
        entityRef: { name },
      });
      logger.info(`ZITADEL signInWithCatalogUser OK for ${name}`);
      return signInResult;
    } catch (e: any) {
      if (e?.name === 'NotFoundError') {
        logger.warn(`ZITADEL sign-in refused for ${name}: no catalog User`);
        throw new NotAllowedError(
          kind === 'customer' ? CUSTOMER_NOT_A_MEMBER : NOT_A_MEMBER,
        );
      }
      throw e;
    }
  };
}

// The catalog name of a customer: their principal, lowercased.
async function customerEntityName(
  profile: OidcAuthResult,
  sub: string,
  resolve: ZitadelCustomerResolver | undefined,
  logger: Pick<LoggerService, 'info' | 'warn'>,
): Promise<string> {
  if (!resolve) {
    logger.warn(`ZITADEL customer sign-in refused for sub=${sub}: mctl-api is not configured`);
    throw new NotAllowedError(UNAVAILABLE);
  }
  // mctl-api verifies the ID token itself; a token response without one
  // (a refresh) cannot be resolved, and userinfo is no substitute.
  const idToken = profile.tokenset?.id_token;
  if (!idToken) {
    logger.warn(`ZITADEL customer sign-in refused for sub=${sub}: no ID token`);
    throw new NotAllowedError(SESSION_EXPIRED);
  }
  try {
    const { principalId } = await resolve(idToken, 'signin');
    return principalId.toLowerCase();
  } catch (e) {
    if (e instanceof ZitadelCustomerError && e.kind === 'refused') {
      logger.warn(`ZITADEL customer sign-in refused for sub=${sub}: ${e.code ?? 'refused'}`);
      const google = identityClaims(profile)?.['mctl:idp'] === 'google';
      throw new NotAllowedError(
        (e.code && ((google && WRONG_ENTRY[`google:${e.code}`]) || WRONG_ENTRY[e.code])) ??
          'This MCTL account cannot sign in to the portal. ' +
            'Contact MCTL support if you think this is a mistake.',
      );
    }
    logger.warn(`ZITADEL customer sign-in for sub=${sub} could not be resolved: ${e}`);
    throw new NotAllowedError(UNAVAILABLE);
  }
}

/**
 * The auth provider id of the ZITADEL sign-in, which is also its route
 * (/api/auth/oidc). It must equal ZITADEL_AUTH_PROVIDER_ID in
 * packages/app/src/signIn.ts: a mismatch is a 404 at sign-in that no type
 * check sees. Both sides pin it to 'oidc' in their tests.
 */
export const ZITADEL_AUTH_PROVIDER_ID = 'oidc';

/**
 * The auth provider id of the customer entry, "Sign in with GitHub"
 * (mctl-web#158), and its route (/api/auth/zitadel-customer). It must equal
 * ZITADEL_CUSTOMER_AUTH_PROVIDER_ID in packages/app/src/signIn.ts; both
 * tests pin it.
 */
export const ZITADEL_CUSTOMER_AUTH_PROVIDER_ID = 'zitadel-customer';

/**
 * The auth provider id of the Google customer entry, "Sign in with Google"
 * (mctl-api#1079), and its route (/api/auth/zitadel-customer-google). It
 * must equal ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID in
 * packages/app/src/signIn.ts; both tests pin it. It is a provider of its
 * own, not the GitHub entry with another IdP scope, for the reason
 * registerZitadelProvider gives: the auth backend persists granted scopes
 * per provider and would force one IdP's scope onto the other's sign-in.
 */
export const ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID = 'zitadel-customer-google';

/**
 * The scope that makes ZITADEL name the user's organization in the token.
 * The sign-in resolver cannot classify a token without it (accountKindOf),
 * so the customer entry always sends it; the staff provider reads it from
 * auth.providers.oidc.<env>.additionalScopes. The zitadel-customer section
 * must not list it (or any scope) again: it would only be sent twice.
 */
export const SCOPE_RESOURCE_OWNER = 'urn:zitadel:iam:user:resourceowner';

/** The prefixes of the ZITADEL reserved scopes the customer entry sends. */
export const SCOPE_ORG_ID_PREFIX = 'urn:zitadel:iam:org:id:';
export const SCOPE_IDP_ID_PREFIX = 'urn:zitadel:iam:org:idp:id:';

// A ZITADEL resource id is digits. Anything else would be written into a
// scope string, where a space starts another scope.
const ZITADEL_ID = /^\d+$/;

/**
 * The scopes that send a sign-in to the customers organization and straight
 * on to its GitHub IdP, as mctl.ai does (mctl-web
 * cloudflare-worker/zitadel.js), plus the resource-owner scope the resolver
 * needs, or null when either id is missing or is not a ZITADEL id: then
 * there is no customer entry at all.
 */
export function customerGitHubScopes(customers: {
  organizationId?: unknown;
  githubIdpId?: unknown;
}): string[] | null {
  return customerScopes(customers.organizationId, customers.githubIdpId);
}

/**
 * customerGitHubScopes for the Google entry: the customers organization and
 * its Google IdP, or null when either is missing or not a ZITADEL id, or
 * when the Google IdP is the GitHub IdP's id (a misconfiguration that would
 * send "Sign in with Google" to GitHub).
 */
export function customerGoogleScopes(customers: {
  organizationId?: unknown;
  githubIdpId?: unknown;
  googleIdpId?: unknown;
}): string[] | null {
  if (customers.googleIdpId === customers.githubIdpId) return null;
  return customerScopes(customers.organizationId, customers.googleIdpId);
}

function customerScopes(organizationId: unknown, idpId: unknown): string[] | null {
  // Strings only, as the sign-in page's gate (customerEntryEnabled):
  // RegExp.test would coerce a number and accept it.
  if (typeof organizationId !== 'string' || typeof idpId !== 'string') return null;
  if (!ZITADEL_ID.test(organizationId) || !ZITADEL_ID.test(idpId)) return null;
  return [
    SCOPE_RESOURCE_OWNER,
    SCOPE_ORG_ID_PREFIX + organizationId,
    SCOPE_IDP_ID_PREFIX + idpId,
  ];
}

/**
 * The customer entry works only with
 * `auth.providers.zitadel-customer.<auth.environment>` (the auth backend
 * maps provider config per environment, `development` when unset), which
 * the sign-in page cannot see: it shows the entry on the ids alone. Says so
 * at startup when the ids are set without that section, since the card
 * would then fail. Both come from the same mctl-gitops change and must land
 * together.
 */
export function checkCustomerEntryRoute(
  config: Pick<RootConfigService, 'has' | 'getOptionalString'>,
  customers: Pick<CustomerSignInOptions, 'organizationId' | 'githubIdpId' | 'googleIdpId'>,
  logger: Pick<LoggerService, 'error'>,
): void {
  const env = config.getOptionalString('auth.environment') ?? 'development';
  for (const [scopes, providerId, button] of [
    [customerGitHubScopes(customers), ZITADEL_CUSTOMER_AUTH_PROVIDER_ID, 'Sign in with GitHub'],
    [customerGoogleScopes(customers), ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID, 'Sign in with Google'],
  ] as const) {
    if (!scopes) continue;
    const section = `auth.providers.${providerId}.${env}`;
    if (config.has(section)) continue;
    logger.error(
      `zitadelCustomers ids are set but ${section} is not: the sign-in page ` +
        `offers "${button}" and its route fails`,
    );
  }
}

/**
 * Registers the ZITADEL sign-in with the auth backend, and the customer
 * entry next to it when customerGitHubScopes allows one.
 *
 * The customer entry is a provider of its own rather than extra scopes on
 * `oidc`: the auth backend persists the scopes a provider was granted in a
 * cookie and adds them to its next start, so customer scopes requested
 * through `oidc` would be forced on the next staff sign-in from the same
 * browser. It reads its own `auth.providers.zitadel-customer` (the same
 * ZITADEL client) and adds the two scopes in code, so they never come from,
 * or reach, the staff provider's config. It uses the same sign-in resolver:
 * the entry only chooses where ZITADEL sends the person, and who they sign
 * in as is still decided from the verified token's organization.
 */
export function registerZitadelProvider(
  providers: Pick<AuthProvidersExtensionPoint, 'registerProvider'>,
  logger: Pick<LoggerService, 'info' | 'warn'>,
  customers: CustomerSignInOptions = {},
): void {
  const signInResolver = createZitadelSignInResolver(logger, customers);
  providers.registerProvider({
    providerId: ZITADEL_AUTH_PROVIDER_ID,
    factory: createOAuthProviderFactory({
      authenticator: oidcAuthenticator,
      signInResolver,
    }),
  });
  const githubScopes = customerGitHubScopes(customers);
  if (!githubScopes) {
    if (customers.githubIdpId) {
      logger.warn(
        'ZITADEL customer sign-in entry not offered: zitadelCustomers.organizationId ' +
          'and zitadelCustomers.githubIdpId must both be ZITADEL ids',
      );
    }
    return;
  }
  providers.registerProvider({
    providerId: ZITADEL_CUSTOMER_AUTH_PROVIDER_ID,
    factory: createOAuthProviderFactory({
      authenticator: oidcAuthenticator,
      signInResolver,
      additionalScopes: githubScopes,
    }),
  });
  logger.info(`ZITADEL customer sign-in entry offered as ${ZITADEL_CUSTOMER_AUTH_PROVIDER_ID}`);

  // The Google entry only ever stands next to the GitHub one.
  const googleScopes = customerGoogleScopes(customers);
  if (!googleScopes) {
    if (customers.googleIdpId) {
      logger.warn(
        'ZITADEL Google customer sign-in entry not offered: zitadelCustomers.googleIdpId ' +
          'must be a ZITADEL id other than githubIdpId',
      );
    }
    return;
  }
  providers.registerProvider({
    providerId: ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID,
    factory: createOAuthProviderFactory({
      authenticator: oidcAuthenticator,
      signInResolver,
      additionalScopes: googleScopes,
    }),
  });
  logger.info(`ZITADEL Google customer sign-in entry offered as ${ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID}`);
}

/**
 * The portal UI sign-in through ZITADEL, as auth provider `oidc`.
 *
 * Two independent switches:
 * - `auth.providers.oidc`: without it the auth backend registers no routes
 *   for the provider. With it, /api/auth/oidc/start works for anyone who
 *   calls it, whatever the sign-in page shows.
 * - `auth.signIn`: which buttons the sign-in page shows. For ZITADEL it
 *   changes only what is offered. `zitadel` also turns the GitHub sign-in
 *   off on the backend (githubSignInResolverFor in githubAuthModule.ts).
 * Who can sign in through ZITADEL is decided only by
 * createZitadelSignInResolver.
 *
 * The customer entry, `zitadel-customer`, exists only with both
 * zitadelCustomers ids, and its routes only with
 * `auth.providers.zitadel-customer` as well; the sign-in page shows it on
 * the same ids (packages/app/src/signIn.ts).
 *
 * `@backstage/plugin-auth-backend-module-oidc-provider` is pinned exactly in
 * package.json, to the version that matches the Backstage release in use
 * (0.4.16 for 1.51.1). A caret range resolves a newer release that brings a
 * second copy of `plugin-auth-node`; restore the exact pin if a
 * `versions:bump` turns it back into a range.
 */
export const zitadelAuthModule = createBackendModule({
  pluginId: 'auth',
  moduleId: 'zitadel-provider',
  register(reg) {
    reg.registerInit({
      deps: {
        providers: authProvidersExtensionPoint,
        logger: coreServices.logger,
        config: coreServices.rootConfig,
      },
      async init({ providers, logger, config }) {
        const customers = customerSignInOptions(config, logger);
        registerZitadelProvider(providers, logger, customers);
        checkCustomerEntryRoute(config, customers, logger);
      },
    });
  },
});

/**
 * `zitadelCustomers.organizationId` names the customers organization; the
 * portal's client must ask for `urn:zitadel:iam:user:resourceowner`
 * (auth.providers.oidc.<env>.additionalScopes) so tokens carry it. Without
 * it no ZITADEL sign-in is accepted, since staff could not be told from
 * customers. mctl-api is reached with the work-items surface credentials,
 * as tenant-backend does. `zitadelCustomers.githubIdpId` is the customers
 * organization's GitHub IdP, for the customer entry (registerZitadelProvider).
 */
export function customerSignInOptions(
  config: Pick<RootConfigService, 'getOptionalString'>,
  logger: Pick<LoggerService, 'warn' | 'error'>,
): CustomerSignInOptions {
  const organizationId = config.getOptionalString('zitadelCustomers.organizationId') || undefined;
  const githubIdpId = config.getOptionalString('zitadelCustomers.githubIdpId') || undefined;
  const googleIdpId = config.getOptionalString('zitadelCustomers.googleIdpId') || undefined;
  const baseUrl = config.getOptionalString('workItems.baseUrl');
  const surfaceToken = config.getOptionalString('workItems.surfaceToken');
  if (!organizationId) {
    logger.warn('zitadelCustomers.organizationId is not set: every ZITADEL sign-in is refused');
  }
  return {
    organizationId,
    githubIdpId,
    googleIdpId,
    resolve:
      baseUrl && surfaceToken
        ? createZitadelCustomerResolver({ baseUrl, surfaceToken, logger })
        : undefined,
  };
}
