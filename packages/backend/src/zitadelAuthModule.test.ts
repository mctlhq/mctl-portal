import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ConfigReader } from '@backstage/config';
import { NotFoundError } from '@backstage/errors';
import { ZitadelCustomerError } from '@internal/plugin-tenant-backend';
// The sign-in page and the backend must agree on these; importing the app's
// own module is what keeps the two from drifting apart.
// eslint-disable-next-line @backstage/no-forbidden-package-imports
import {
  customerEntryEnabled,
  googleEntryEnabled,
  ZITADEL_CUSTOMER_AUTH_PROVIDER_ID as FRONTEND_CUSTOMER_PROVIDER_ID,
  ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID as FRONTEND_GOOGLE_PROVIDER_ID,
} from 'app/src/signIn';
import {
  accountKindOf,
  checkCustomerEntryRoute,
  createZitadelSignInResolver,
  customerGitHubScopes,
  customerGoogleScopes,
  customerSignInOptions,
  githubLoginOf,
  registerZitadelProvider,
  ZITADEL_AUTH_PROVIDER_ID,
  ZITADEL_CUSTOMER_AUTH_PROVIDER_ID,
  ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID,
} from './zitadelAuthModule';

const CUSTOMERS = '395272528420931285';
const STAFF_ORG = '111111111111111111';
const OWNER = 'urn:zitadel:iam:user:resourceowner:id';
const staff = (claims: Record<string, unknown>) => ({ [OWNER]: STAFF_ORG, ...claims });

const logger = { info: jest.fn(), warn: jest.fn() };

// Log assertions must see only the calls of their own test.
beforeEach(() => jest.clearAllMocks());

describe('registerZitadelProvider', () => {
  it('registers the sign-in as provider oidc', () => {
    // Pinned on both sides: packages/app/src/signIn.test.ts asserts the
    // frontend id is 'oidc' too. A mismatch is a 404 at sign-in.
    expect(ZITADEL_AUTH_PROVIDER_ID).toBe('oidc');
    const registerProvider = jest.fn();
    registerZitadelProvider({ registerProvider }, logger);
    expect(registerProvider).toHaveBeenCalledTimes(1);
    expect(registerProvider).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'oidc' }),
    );
  });
});

const GITHUB_IDP = '395272528420931999';
const ORG_SCOPE = `urn:zitadel:iam:org:id:${CUSTOMERS}`;
const IDP_SCOPE = `urn:zitadel:iam:org:idp:id:${GITHUB_IDP}`;
const GOOGLE_IDP = '395272528420932777';
const GOOGLE_IDP_SCOPE = `urn:zitadel:iam:org:idp:id:${GOOGLE_IDP}`;

describe('customer GitHub entry (mctl-web#158)', () => {
  // A ZITADEL stand-in that serves only discovery: the start route builds
  // the authorize URL from it without calling anything else.
  let server: Server;
  let issuer: string;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/oauth/v2/authorize`,
          token_endpoint: `${issuer}/oauth/v2/token`,
          userinfo_endpoint: `${issuer}/oidc/v1/userinfo`,
          jwks_uri: `${issuer}/oauth/v2/keys`,
        }),
      );
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));

  function registered(customers: Parameters<typeof registerZitadelProvider>[2]) {
    const registerProvider = jest.fn();
    registerZitadelProvider({ registerProvider }, logger, customers);
    return new Map<string, any>(
      registerProvider.mock.calls.map(([p]) => [p.providerId, p.factory]),
    );
  }

  // The scopes of the ZITADEL authorize redirect that /api/auth/<id>/start
  // answers with, through the real oidc authenticator and auth-node route
  // handlers. The staff provider's config is the production one: only the
  // resourceowner scope.
  async function authorizeScopes(
    factory: any,
    providerId: string,
    additionalScopes: string[] = ['urn:zitadel:iam:user:resourceowner'],
  ): Promise<string[]> {
    const handlers = factory({
      providerId,
      appUrl: 'https://app.example',
      baseUrl: 'https://app.example/api/auth',
      isOriginAllowed: () => true,
      globalConfig: { appUrl: 'https://app.example', baseUrl: 'https://app.example/api/auth', isOriginAllowed: () => true },
      config: new ConfigReader({
        production: {
          metadataUrl: `${issuer}/.well-known/openid-configuration`,
          clientId: 'portal',
          clientSecret: 'secret',
          prompt: 'auto',
          additionalScopes,
        },
      }),
      logger,
      resolverContext: {},
    });
    const req: any = {
      query: { env: 'production', scope: 'openid profile email offline_access' },
      cookies: {},
      session: {},
      method: 'GET',
      url: `/${providerId}/start?env=production`,
      get: () => undefined,
    };
    const headers: Record<string, string> = {};
    const res: any = {
      cookie: jest.fn(),
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      end: jest.fn(),
    };
    req.res = res;
    res.req = req;
    await handlers.start(req, res);
    const location = new URL(headers.Location);
    expect(location.origin + location.pathname).toBe(`${issuer}/oauth/v2/authorize`);
    return (location.searchParams.get('scope') ?? '').split(' ');
  }

  it('is provider zitadel-customer, pinned with the frontend', () => {
    // packages/app/src/signIn.test.ts pins the same id; a mismatch is a 404.
    expect(ZITADEL_CUSTOMER_AUTH_PROVIDER_ID).toBe('zitadel-customer');
    expect(FRONTEND_CUSTOMER_PROVIDER_ID).toBe(ZITADEL_CUSTOMER_AUTH_PROVIDER_ID);
  });

  // The page shows the entry on customerEntryEnabled, the backend registers
  // it on customerGitHubScopes: loosening one alone would offer a card with
  // no route, or hide a working one.
  it.each([
    [CUSTOMERS, GITHUB_IDP],
    [CUSTOMERS, undefined],
    [undefined, GITHUB_IDP],
    ['', ''],
    [CUSTOMERS, `${GITHUB_IDP} urn:zitadel:iam:org:project:roles`],
    ['customers', GITHUB_IDP],
    [CUSTOMERS, '-1'],
    [CUSTOMERS, ' 1'],
    [CUSTOMERS, '1e3'],
    ['4a2f1c3e-0000-4000-8000-000000000000', GITHUB_IDP],
    [Number(CUSTOMERS), GITHUB_IDP],
    [CUSTOMERS, 1234],
  ] as [unknown, unknown][])('page and backend agree on organizationId=%j githubIdpId=%j', (organizationId, githubIdpId) => {
    expect(customerEntryEnabled(organizationId, githubIdpId)).toBe(
      customerGitHubScopes({ organizationId, githubIdpId }) !== null,
    );
  });

  it('sends ZITADEL to the customers organization and its GitHub IdP', async () => {
    const providers = registered({ organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP });
    expect([...providers.keys()]).toEqual(['oidc', 'zitadel-customer']);
    const scopes = await authorizeScopes(providers.get('zitadel-customer'), 'zitadel-customer');
    expect(scopes).toEqual(
      expect.arrayContaining(['openid', 'urn:zitadel:iam:user:resourceowner', ORG_SCOPE, IDP_SCOPE]),
    );
  });

  it('asks for the resource owner even when its config section does not', async () => {
    const providers = registered({ organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP });
    const scopes = await authorizeScopes(providers.get('zitadel-customer'), 'zitadel-customer', []);
    expect(scopes).toEqual(
      expect.arrayContaining(['urn:zitadel:iam:user:resourceowner', ORG_SCOPE, IDP_SCOPE]),
    );
  });

  // Through a real ConfigReader: zitadel-customer is the first hyphenated
  // key this repo reads, and ConfigReader refuses key parts outside its
  // pattern, which would crash the backend once both ids are set.
  describe('checkCustomerEntryRoute', () => {
    const ids = { organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP };
    const cfg = (auth: NonNullable<ConstructorParameters<typeof ConfigReader>[0]>) =>
      new ConfigReader({ auth });
    const log = { error: jest.fn() };

    it('reads the hyphenated provider section', () => {
      const c = cfg({ environment: 'production', providers: { 'zitadel-customer': { production: { clientId: 'portal' } } } });
      expect(c.has('auth.providers.zitadel-customer.production')).toBe(true);
      expect(c.getConfig('auth.providers.zitadel-customer.production').getString('clientId')).toBe('portal');
      checkCustomerEntryRoute(c, ids, log);
      expect(log.error).not.toHaveBeenCalled();
    });

    it.each([
      ['no provider section', { environment: 'production', providers: {} }],
      ['no section for auth.environment', { environment: 'production', providers: { 'zitadel-customer': { development: {} } } }],
      ['no section for development when auth.environment is unset', { providers: { 'zitadel-customer': { production: {} } } }],
    ])('says so with %s', (_name, auth) => {
      expect(() => checkCustomerEntryRoute(cfg(auth), ids, log)).not.toThrow();
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('its route fails'));
    });

    it('is quiet without the customer entry', () => {
      checkCustomerEntryRoute(cfg({ providers: {} }), {}, log);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('checks the Google entry section too', () => {
      const google = { ...ids, googleIdpId: GOOGLE_IDP };
      const both = { environment: 'production', providers: {
        'zitadel-customer': { production: {} }, 'zitadel-customer-google': { production: {} } } };
      checkCustomerEntryRoute(cfg(both), google, log);
      expect(log.error).not.toHaveBeenCalled();
      checkCustomerEntryRoute(cfg({ environment: 'production', providers: { 'zitadel-customer': { production: {} } } }), google, log);
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('auth.providers.zitadel-customer-google.production'));
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Sign in with Google'));
    });
  });

  it('leaves the staff sign-in without organization or IdP scopes', async () => {
    const providers = registered({ organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP });
    const scopes = await authorizeScopes(providers.get('oidc'), 'oidc');
    expect(scopes).toContain('urn:zitadel:iam:user:resourceowner');
    expect(scopes.filter(s => s.startsWith('urn:zitadel:iam:org:'))).toEqual([]);
  });

  it.each([
    ['no IdP id', { organizationId: CUSTOMERS }],
    ['no organization', { githubIdpId: GITHUB_IDP }],
    ['neither', {}],
    ['a malformed IdP id', { organizationId: CUSTOMERS, githubIdpId: `${GITHUB_IDP} urn:zitadel:iam:org:project:roles` }],
    ['a malformed organization', { organizationId: 'customers', githubIdpId: GITHUB_IDP }],
  ])('is not registered with %s', (_name, customers) => {
    expect([...registered(customers).keys()]).toEqual(['oidc']);
    expect(customerGitHubScopes(customers)).toBeNull();
  });
});

describe('customer Google entry (mctl-api#1079)', () => {
  function registered(customers: Parameters<typeof registerZitadelProvider>[2]) {
    const registerProvider = jest.fn();
    registerZitadelProvider({ registerProvider }, logger, customers);
    return registerProvider.mock.calls.map(([p]) => p.providerId);
  }

  it('is provider zitadel-customer-google, pinned with the frontend', () => {
    expect(ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID).toBe('zitadel-customer-google');
    expect(FRONTEND_GOOGLE_PROVIDER_ID).toBe(ZITADEL_CUSTOMER_GOOGLE_AUTH_PROVIDER_ID);
  });

  it('sends ZITADEL to the customers organization and its Google IdP, next to GitHub', () => {
    const customers = { organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP, googleIdpId: GOOGLE_IDP };
    expect(registered(customers)).toEqual(['oidc', 'zitadel-customer', 'zitadel-customer-google']);
    expect(customerGoogleScopes(customers)).toEqual(['urn:zitadel:iam:user:resourceowner', ORG_SCOPE, GOOGLE_IDP_SCOPE]);
    // The GitHub entry keeps its own IdP.
    expect(customerGitHubScopes(customers)).toEqual(['urn:zitadel:iam:user:resourceowner', ORG_SCOPE, IDP_SCOPE]);
  });

  it.each([
    ['without a Google IdP', { organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP }, ['oidc', 'zitadel-customer']],
    ['with the GitHub IdP id as Google', { organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP, googleIdpId: GITHUB_IDP }, ['oidc', 'zitadel-customer']],
    ['with a malformed Google IdP', { organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP, googleIdpId: `${GOOGLE_IDP} openid` }, ['oidc', 'zitadel-customer']],
    ['without the GitHub entry', { organizationId: CUSTOMERS, googleIdpId: GOOGLE_IDP }, ['oidc']],
    ['without the organization', { githubIdpId: GITHUB_IDP, googleIdpId: GOOGLE_IDP }, ['oidc']],
  ])('is not registered %s', (_name, customers, ids) => {
    expect(registered(customers)).toEqual(ids);
  });

  // The page shows the Google card on googleEntryEnabled, the backend
  // registers it when both customer entries' scopes exist.
  it.each([
    [CUSTOMERS, GITHUB_IDP, GOOGLE_IDP],
    [CUSTOMERS, GITHUB_IDP, undefined],
    [CUSTOMERS, GITHUB_IDP, GITHUB_IDP],
    [CUSTOMERS, GITHUB_IDP, ''],
    [CUSTOMERS, GITHUB_IDP, `${GOOGLE_IDP} openid`],
    [CUSTOMERS, GITHUB_IDP, Number(GOOGLE_IDP)],
    [CUSTOMERS, undefined, GOOGLE_IDP],
    [undefined, GITHUB_IDP, GOOGLE_IDP],
    [CUSTOMERS, 'x', GOOGLE_IDP],
  ] as [unknown, unknown, unknown][])('page and backend agree on %j %j %j', (organizationId, githubIdpId, googleIdpId) => {
    const ids = { organizationId, githubIdpId, googleIdpId };
    expect(googleEntryEnabled(organizationId, githubIdpId, googleIdpId)).toBe(
      customerGitHubScopes(ids) !== null && customerGoogleScopes(ids) !== null,
    );
  });

  it('reads googleIdpId from config', () => {
    const o = customerSignInOptions(new ConfigReader({ zitadelCustomers: {
      organizationId: CUSTOMERS, githubIdpId: GITHUB_IDP, googleIdpId: GOOGLE_IDP } }), { warn: jest.fn(), error: jest.fn() });
    expect(o.googleIdpId).toBe(GOOGLE_IDP);
  });
});

// The shape oidcAuthenticator hands the resolver: an openid-client TokenSet
// (claims() decodes the already verified ID token) and the userinfo response.
function profile(
  idClaims: Record<string, unknown> | undefined,
  userinfo: Record<string, unknown> = {},
) {
  return {
    tokenset: {
      id_token: idClaims ? 'header.payload.signature' : undefined,
      claims: () => {
        if (!idClaims) throw new Error('id_token not present in TokenSet');
        return idClaims;
      },
    },
    userinfo,
  } as any;
}

function signInInfo(p: any) {
  return { result: { fullProfile: p }, profile: {} } as any;
}

function context(catalogUsers: string[]) {
  return {
    signInWithCatalogUser: jest.fn(
      async ({ entityRef }: { entityRef: { name: string } }) => {
        if (!catalogUsers.includes(entityRef.name)) {
          throw new NotFoundError(`User ${entityRef.name} not found`);
        }
        return { token: `catalog-token-for-${entityRef.name}` };
      },
    ),
    issueToken: jest.fn(async () => ({ token: 'fallback-token' })),
  } as any;
}

describe('githubLoginOf', () => {
  it('reads the claim from the ID token, lowercased', () => {
    expect(githubLoginOf(profile({ 'mctl:github_login': 'MashkovD' }))).toBe(
      'mashkovd',
    );
  });

  it('prefers the ID token over userinfo', () => {
    expect(
      githubLoginOf(
        profile(
          { 'mctl:github_login': 'carol' },
          { 'mctl:github_login': 'mallory' },
        ),
      ),
    ).toBe('carol');
  });

  it('does not fall back to userinfo when the ID token lacks the claim', () => {
    expect(
      githubLoginOf(profile({ sub: '1' }, { 'mctl:github_login': 'mallory' })),
    ).toBeNull();
  });

  it('reads userinfo when a refresh returned no ID token', () => {
    expect(
      githubLoginOf(profile(undefined, { 'mctl:github_login': 'carol' })),
    ).toBe('carol');
  });

  it.each([
    ['missing', {}],
    ['empty', { 'mctl:github_login': '' }],
    ['not a string', { 'mctl:github_login': ['carol'] }],
    ['not a login shape', { 'mctl:github_login': 'carol@example.com' }],
    ['too long', { 'mctl:github_login': 'a'.repeat(40) }],
  ])('maps a %s claim to no one', (_name, claims) => {
    expect(githubLoginOf(profile(claims))).toBeNull();
  });

  it('maps an undecodable ID token to no one instead of throwing', () => {
    const p = profile(undefined, { 'mctl:github_login': 'mallory' });
    p.tokenset.id_token = 'not.a.jwt';
    expect(githubLoginOf(p)).toBeNull();
  });

  it('never uses email, preferred_username or sub in place of the claim', () => {
    const claims = {
      email: 'carol@example.com',
      preferred_username: 'carol',
      sub: 'carol',
    };
    expect(githubLoginOf(profile(claims, claims))).toBeNull();
  });
});

describe('createZitadelSignInResolver', () => {
  const resolver = createZitadelSignInResolver(logger, { organizationId: CUSTOMERS });

  it('signs a mapped catalog User in as that entity', async () => {
    const ctx = context(['carol']);
    await expect(
      resolver(signInInfo(profile(staff({ 'mctl:github_login': 'Carol' }))), ctx),
    ).resolves.toEqual({ token: 'catalog-token-for-carol' });
    expect(ctx.signInWithCatalogUser).toHaveBeenCalledWith({
      entityRef: { name: 'carol' },
    });
  });

  it('refuses an unmapped account without looking anyone up', async () => {
    const ctx = context(['carol']);
    await expect(
      resolver(
        signInInfo(profile(staff({ sub: '3141', email: 'carol@example.com' }))),
        ctx,
      ),
    ).rejects.toMatchObject({
      name: 'NotAllowedError',
      message: expect.stringMatching(/not mapped/),
    });
    expect(ctx.signInWithCatalogUser).not.toHaveBeenCalled();
    expect(ctx.issueToken).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('sub=3141'),
    );
  });

  it('refuses a mapped login without a catalog User and issues no token', async () => {
    const ctx = context(['carol']);
    await expect(
      resolver(signInInfo(profile(staff({ 'mctl:github_login': 'stranger' }))), ctx),
    ).rejects.toMatchObject({
      name: 'NotAllowedError',
      message: expect.stringMatching(/not a member.*mctl-gitops/),
    });
    expect(ctx.issueToken).not.toHaveBeenCalled();
  });

  // A refresh may carry no ID token; userinfo then decides, and ZITADEL
  // puts the organization claim there when the scope was requested.
  it('signs staff in from userinfo when a refresh returned no ID token', async () => {
    const ctx = context(['carol']);
    await expect(
      resolver(signInInfo(profile(undefined, staff({ 'mctl:github_login': 'carol' }))), ctx),
    ).resolves.toEqual({ token: 'catalog-token-for-carol' });
  });

  // A session opened before the resourceowner scope was configured: its
  // refresh keeps the old scopes, so it is refused and signs in again.
  it('refuses a refresh whose userinfo carries no organization', async () => {
    const ctx = context(['carol']);
    await expect(
      resolver(signInInfo(profile(undefined, { 'mctl:github_login': 'carol' })), ctx),
    ).rejects.toMatchObject({ name: 'NotAllowedError', message: expect.stringMatching(/Sign in again/) });
    expect(ctx.signInWithCatalogUser).not.toHaveBeenCalled();
  });

  it('propagates catalog failures instead of signing in', async () => {
    const ctx = context([]);
    ctx.signInWithCatalogUser.mockRejectedValue(
      new Error('catalog unavailable'),
    );
    await expect(
      resolver(signInInfo(profile(staff({ 'mctl:github_login': 'carol' }))), ctx),
    ).rejects.toThrow('catalog unavailable');
    expect(ctx.issueToken).not.toHaveBeenCalled();
  });
});

describe('accountKindOf', () => {
  it.each([
    ['another organization', { [OWNER]: STAFF_ORG }, 'staff'],
    ['the customers organization', { [OWNER]: CUSTOMERS }, 'customer'],
    ['a hook claim on another organization', { [OWNER]: STAFF_ORG, 'mctl:github_id': '42' }, 'customer'],
    ['a hook refusal', { [OWNER]: STAFF_ORG, 'mctl:refused': 'login_reserved' }, 'customer'],
    ['no organization claim', { 'mctl:github_login': 'carol' }, 'unknown'],
    ['an empty organization claim', { [OWNER]: '' }, 'unknown'],
    ['a non-string organization claim', { [OWNER]: 42 }, 'unknown'],
  ])('reads %s', (_name, claims, kind) => {
    expect(accountKindOf(claims, CUSTOMERS)).toBe(kind);
  });

  it('is unknown when no customers organization is configured', () => {
    expect(accountKindOf({ [OWNER]: STAFF_ORG }, undefined)).toBe('unknown');
  });
});

describe('createZitadelSignInResolver for customers', () => {
  const BOB = 'prn_01M45DR1GWC87109EH88VBJX25';
  // Bob registered `alice` after Alice, a staff member signed in as
  // user:default/alice, gave it up.
  const bobClaims = {
    sub: '900',
    [OWNER]: CUSTOMERS,
    'mctl:org': 'customers',
    'mctl:idp': 'github',
    'mctl:github_id': '77',
    'mctl:github_login': 'alice',
  };
  const resolveTo = (principalId: string) =>
    jest.fn(async () => ({ principalId, provider: 'github' as const, githubId: '77', githubLogin: 'alice' }));
  // A Google customer: no GitHub claims, only its subject (mctl-api#1079).
  const gailClaims = {
    sub: '901',
    [OWNER]: CUSTOMERS,
    'mctl:org': 'customers',
    'mctl:idp': 'google',
    'mctl:google_sub': '108234567890123456789',
  };

  it('signs a Google customer in as their principal-keyed User', async () => {
    const resolve = jest.fn(async () => ({ principalId: BOB, provider: 'google' as const, googleSub: '108234567890123456789' }));
    const ctx = context([BOB.toLowerCase()]);
    await expect(
      createZitadelSignInResolver(logger, { organizationId: CUSTOMERS, resolve })(signInInfo(profile(gailClaims)), ctx),
    ).resolves.toEqual({ token: `catalog-token-for-${BOB.toLowerCase()}` });
    expect(resolve).toHaveBeenCalledWith('header.payload.signature', 'signin');
  });

  it.each([
    [gailClaims, /^This Google account is linked to an MCTL account\. Use Sign in with MCTL account\.$/],
    [bobClaims, /^This GitHub account is linked to an MCTL account\. Use Sign in with MCTL account\.$/],
  ])('names the provider of a conflicting account', async (claims, message) => {
    const resolve = jest.fn(async () => {
      throw new ZitadelCustomerError('refused', 'no', 'customer_conflict');
    });
    await expect(
      createZitadelSignInResolver(logger, { organizationId: CUSTOMERS, resolve })(signInInfo(profile(claims)), context([])),
    ).rejects.toMatchObject({ name: 'NotAllowedError', message: expect.stringMatching(message) });
  });

  it('gives a Google token the generic text for other refusals', async () => {
    const resolve = jest.fn(async () => {
      throw new ZitadelCustomerError('refused', 'no', 'not_a_customer');
    });
    await expect(
      createZitadelSignInResolver(logger, { organizationId: CUSTOMERS, resolve })(signInInfo(profile(gailClaims)), context([])),
    ).rejects.toMatchObject({ message: expect.stringMatching(/^This is not an MCTL customer account\./) });
  });

  it('signs a customer in as their principal-keyed User, never by login', async () => {
    const resolve = resolveTo(BOB);
    const ctx = context(['alice', BOB.toLowerCase()]);
    await expect(
      createZitadelSignInResolver(logger, { organizationId: CUSTOMERS, resolve })(
        signInInfo(profile(bobClaims)),
        ctx,
      ),
    ).resolves.toEqual({ token: `catalog-token-for-${BOB.toLowerCase()}` });
    expect(resolve).toHaveBeenCalledWith('header.payload.signature', 'signin');
    expect(ctx.signInWithCatalogUser).toHaveBeenCalledTimes(1);
    expect(ctx.signInWithCatalogUser).toHaveBeenCalledWith({ entityRef: { name: BOB.toLowerCase() } });
  });

  it('refuses a customer without a principal-keyed User', async () => {
    const ctx = context(['alice']);
    const refusal = await createZitadelSignInResolver(logger, {
      organizationId: CUSTOMERS,
      resolve: resolveTo(BOB),
    })(signInInfo(profile(bobClaims)), ctx).catch(e => e);
    expect(refusal).toMatchObject({
      name: 'NotAllowedError',
      message: expect.stringMatching(/not a member/),
    });
    // A customer cannot reach mctl-gitops: the text names support instead.
    expect(refusal.message).toContain('contact MCTL support');
    expect(refusal.message).not.toMatch(/gitops/i);
    expect(ctx.issueToken).not.toHaveBeenCalled();
  });

  it.each([
    ['mctl-api refuses the customer', new ZitadelCustomerError('refused', 'no', 'principal_disabled'), /cannot sign in to the portal/],
    ['mctl-api refuses without a code', new ZitadelCustomerError('refused', 'no'), /cannot sign in to the portal/],
    ['the GitHub account is an MCTL account', new ZitadelCustomerError('refused', 'no', 'customer_conflict'), /^This GitHub account is linked to an MCTL account\. Use Sign in with MCTL account\.$/],
    ['the token is not a customer', new ZitadelCustomerError('refused', 'no', 'not_a_customer'), /use Sign in with MCTL account\.$/],
    ['mctl-api is unavailable', new ZitadelCustomerError('unavailable', 'down'), /unavailable/],
    ['the call throws something else', new Error('boom'), /unavailable/],
  ])('refuses without a catalog lookup when %s', async (_name, err, message) => {
    const ctx = context(['alice']);
    const resolve = jest.fn(async () => {
      throw err;
    });
    await expect(
      createZitadelSignInResolver(logger, { organizationId: CUSTOMERS, resolve })(
        signInInfo(profile(bobClaims)),
        ctx,
      ),
    ).rejects.toMatchObject({ name: 'NotAllowedError', message: expect.stringMatching(message) });
    expect(ctx.signInWithCatalogUser).not.toHaveBeenCalled();
  });

  it('refuses a customer when mctl-api is not configured', async () => {
    const ctx = context(['alice']);
    await expect(
      createZitadelSignInResolver(logger, { organizationId: CUSTOMERS })(signInInfo(profile(bobClaims)), ctx),
    ).rejects.toMatchObject({ name: 'NotAllowedError', message: expect.stringMatching(/unavailable/) });
    expect(ctx.signInWithCatalogUser).not.toHaveBeenCalled();
  });

  it('refuses a customer refresh without an ID token instead of reading userinfo', async () => {
    const resolve = resolveTo(BOB);
    const ctx = context(['alice', BOB.toLowerCase()]);
    await expect(
      createZitadelSignInResolver(logger, { organizationId: CUSTOMERS, resolve })(
        signInInfo(profile(undefined, bobClaims)),
        ctx,
      ),
    ).rejects.toMatchObject({ name: 'NotAllowedError', message: expect.stringMatching(/Sign in again/) });
    expect(resolve).not.toHaveBeenCalled();
    expect(ctx.signInWithCatalogUser).not.toHaveBeenCalled();
  });

  it.each([
    ['carries no organization claim', { 'mctl:github_login': 'alice' }, { organizationId: CUSTOMERS }, /Sign in again/],
    ['meets no configured customers organization', staff({ 'mctl:github_login': 'alice' }), {}, /unavailable/],
  ])('refuses a token that %s rather than sign it in by login', async (_name, claims, opts, message) => {
    const ctx = context(['alice']);
    await expect(
      createZitadelSignInResolver(logger, opts)(signInInfo(profile(claims)), ctx),
    ).rejects.toMatchObject({ name: 'NotAllowedError', message: expect.stringMatching(message) });
    expect(ctx.signInWithCatalogUser).not.toHaveBeenCalled();
  });
});

describe('customerSignInOptions', () => {
  const config = (values: Record<string, string>) => ({ getOptionalString: (k: string) => values[k] });
  const log = { warn: jest.fn(), error: jest.fn() };

  it('wires the organization and the mctl-api resolver', () => {
    const o = customerSignInOptions(
      config({ 'zitadelCustomers.organizationId': CUSTOMERS, 'workItems.baseUrl': 'http://api', 'workItems.surfaceToken': 't' }),
      log,
    );
    expect(o.organizationId).toBe(CUSTOMERS);
    expect(o.githubIdpId).toBeUndefined();
    expect(o.resolve).toEqual(expect.any(Function));
  });

  it('reads the GitHub IdP of the customer entry', () => {
    const o = customerSignInOptions(
      config({ 'zitadelCustomers.organizationId': CUSTOMERS, 'zitadelCustomers.githubIdpId': GITHUB_IDP }),
      log,
    );
    expect(customerGitHubScopes(o)).toEqual(['urn:zitadel:iam:user:resourceowner', ORG_SCOPE, IDP_SCOPE]);
  });

  it('leaves both unset, and says so, without configuration', () => {
    const o = customerSignInOptions(config({ 'zitadelCustomers.organizationId': '', 'zitadelCustomers.githubIdpId': '' }), log);
    expect(o).toEqual({ organizationId: undefined, githubIdpId: undefined, resolve: undefined });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('every ZITADEL sign-in is refused'));
  });
});
