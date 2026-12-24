import { CustomerDeletionConflictError } from './customerDeletionSchema';
import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import knexLib, { Knex } from 'knex';
import {
  createRouter,
  staticTokenEquals,
  RouterOptions,
  MEMBERS_MANAGED_IN_GITOPS_CODE,
  MEMBERS_SOURCE_OF_TRUTH,
  MEMBER_REMOVED_RESYNC_NOTE,
} from './router';
import { CreatorPrincipalError } from './creatorPrincipal';
import {
  CustomerHasTenantError,
  TenantExistsError,
  TenantStore,
} from './tenantStore';
import { ZitadelCustomerError } from './zitadelCustomer';

// /backstage/catalog.yaml serves PII (contact emails, member lists) and is
// gated on a Bearer landing token. Query-string tokens must not work.
describe('staticTokenEquals', () => {
  const token = 'k'.repeat(48);

  it('accepts the exact configured token', () => {
    expect(staticTokenEquals(token, token)).toBe(true);
  });

  it.each([
    ['wrong value of same length', 'x'.repeat(48)],
    ['prefix of the token', token.slice(0, 47)],
    ['token with suffix', `${token}k`],
    ['empty string', ''],
  ])('rejects %s', (_name, provided) => {
    expect(staticTokenEquals(provided, token)).toBe(false);
  });

  it('rejects when the caller sends nothing', () => {
    expect(staticTokenEquals(undefined, token)).toBe(false);
  });

  it('rejects everything when no token is configured (never open by accident)', () => {
    expect(staticTokenEquals(token, undefined)).toBe(false);
    expect(staticTokenEquals('', undefined)).toBe(false);
    expect(staticTokenEquals(undefined, undefined)).toBe(false);
    expect(staticTokenEquals(undefined, '')).toBe(false);
  });
});

describe('GET /backstage/catalog.yaml', () => {
  const token = 'catalog-secret-token';
  let server: Server | undefined;

  const noopLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  };
  noopLogger.child.mockReturnValue(noopLogger);

  function startApp(landingPageToken: string | undefined): Promise<string> {
    const options = {
      logger: noopLogger,
      // Only the catalog handler is exercised; auth services must not be hit.
      httpAuth: {
        credentials: jest.fn().mockRejectedValue(new Error('no creds')),
      },
      userInfo: { getUserInfo: jest.fn() },
      store: {
        listAll: jest.fn().mockResolvedValue([
          {
            name: 'labs',
            displayName: 'Labs',
            contactEmail: 'owner@example.com',
          },
        ]),
        listAllMembers: jest
          .fn()
          .mockResolvedValue([
            { tenantName: 'labs', userId: 'alice', role: 'owner' },
          ]),
      },
      argoClient: {},
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
      landingPageToken,
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, () => {
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
      });
    });
  }

  afterEach(async () => {
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
  });

  it('returns 503 when no landing token is configured', async () => {
    const base = await startApp(undefined);
    const res = await fetch(`${base}/backstage/catalog.yaml`);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('owner@example.com');
  });

  it('returns 401 without a token', async () => {
    const base = await startApp(token);
    const res = await fetch(`${base}/backstage/catalog.yaml`);
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('owner@example.com');
  });

  it('returns 401 for a wrong query token and a wrong bearer token', async () => {
    const base = await startApp(token);
    const byQuery = await fetch(`${base}/backstage/catalog.yaml?token=wrong`);
    expect(byQuery.status).toBe(401);
    const byHeader = await fetch(`${base}/backstage/catalog.yaml`, {
      headers: { authorization: 'Bearer wrong' },
    });
    expect(byHeader.status).toBe(401);
  });

  it('rejects the correct token in the query string', async () => {
    const base = await startApp(token);
    const res = await fetch(
      `${base}/backstage/catalog.yaml?token=${encodeURIComponent(token)}`,
    );
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('owner@example.com');
  });

  it('serves catalog YAML for the correct bearer token', async () => {
    const base = await startApp(token);
    const res = await fetch(`${base}/backstage/catalog.yaml`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('owner@example.com');
  });
});

describe('landing-page token is not platform admin', () => {
  const token = 'landing-secret-token';
  let server: Server | undefined;
  const submitWorkflow = jest.fn().mockResolvedValue('create-tenant-abc');

  const noopLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  };
  noopLogger.child.mockReturnValue(noopLogger);

  function startApp(): Promise<string> {
    const options = {
      logger: noopLogger,
      httpAuth: {
        credentials: jest.fn().mockRejectedValue(new Error('no creds')),
      },
      userInfo: { getUserInfo: jest.fn() },
      store: {
        listAll: jest.fn().mockResolvedValue([
          {
            name: 'labs',
            displayName: 'Labs',
            contactEmail: 'owner@example.com',
          },
        ]),
        findByName: jest.fn().mockImplementation(async (name: string) =>
          name === 'labs'
            ? {
                name: 'labs',
                displayName: 'Labs',
                contactEmail: 'owner@example.com',
              }
            : undefined,
        ),
        upsert: jest.fn().mockResolvedValue(undefined),
        addMember: jest.fn().mockResolvedValue(undefined),
        listAllMembers: jest.fn().mockResolvedValue([]),
        listMembers: jest
          .fn()
          .mockResolvedValue([{ userId: 'alice', role: 'owner' }]),
        getMemberByTenant: jest.fn(),
      },
      argoClient: { submitWorkflow },
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
      landingPageToken: token,
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, () => {
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
      });
    });
  }

  afterEach(async () => {
    submitWorkflow.mockClear();
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
  });

  it('allows POST /tenants and GET /tenants/:name without PII', async () => {
    const base = await startApp();
    const created = await fetch(`${base}/tenants`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ tenantName: 'acme', displayName: 'Acme' }),
    });
    // A landing call that names no creator is refused (it would skip
    // admission); the name check below stays open to the landing page.
    expect(created.status).toBe(400);
    expect(submitWorkflow).not.toHaveBeenCalled();

    const check = await fetch(`${base}/tenants/labs`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(check.status).toBe(200);
    const body = await check.json();
    expect(body.tenant).toEqual({ name: 'labs' });
    expect(JSON.stringify(body)).not.toContain('owner@example.com');
  });

  it('cannot list tenants, members, or delete', async () => {
    const base = await startApp();
    const headers = { authorization: `Bearer ${token}` };
    expect((await fetch(`${base}/tenants`, { headers })).status).toBe(403);
    expect(
      (await fetch(`${base}/tenants/labs/members`, { headers })).status,
    ).toBe(403);
    expect(
      (await fetch(`${base}/tenants/labs`, { method: 'DELETE', headers }))
        .status,
    ).toBe(403);
  });
});

// POST /tenants keys the owner entry by principal (mctl-api#377): a request
// naming a creator gets the creator's principal from mctl-api first, and is
// refused with nothing written when it cannot.
describe('POST /tenants resolves the creator principal', () => {
  const token = 'landing-secret-token';
  const PID = 'prn_01M39HRB7JRXZ2PHW5VVB695YZ';
  let server: Server | undefined;
  const submitWorkflow = jest.fn().mockResolvedValue('create-tenant-abc');
  const upsert = jest.fn().mockResolvedValue(undefined);
  const addMember = jest.fn().mockResolvedValue(undefined);
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  };

  function startApp(
    resolveCreatorPrincipal?: (login: string) => Promise<string>,
    admission: RouterOptions['claimSignupAdmission'] = jest.fn().mockResolvedValue(undefined),
  ): Promise<string> {
    const options = {
      logger,
      httpAuth: {
        credentials: jest.fn().mockRejectedValue(new Error('no creds')),
      },
      userInfo: { getUserInfo: jest.fn() },
      store: {
        findByName: jest.fn().mockResolvedValue(undefined),
        upsert,
        addMember,
      },
      argoClient: { submitWorkflow },
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
      landingPageToken: token,
      resolveCreatorPrincipal,
      claimSignupAdmission: admission,
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, () => {
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
      });
    });
  }

  const create = (base: string, extra: Record<string, unknown>) =>
    fetch(`${base}/tenants`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        tenantName: 'acme',
        displayName: 'Acme',
        ...extra,
      }),
    });

  const params = () => submitWorkflow.mock.calls[0][0].parameters as string[];

  afterEach(async () => {
    submitWorkflow.mockClear();
    upsert.mockClear();
    addMember.mockClear();
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
  });

  it('legacy GitHub landing cannot bypass central signup capacity', async () => {
    const admission = jest.fn().mockRejectedValue(new Error('No funded slot'));
    const base = await startApp(async () => PID, admission);
    expect((await create(base, { creatorUserId: 'alice' })).status).toBe(503);
    expect(admission).toHaveBeenCalledWith(expect.objectContaining({ principal_id: PID, tenant: 'acme' }));
    expect(upsert).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('fixes the legacy landing workspace envelope despite oversized input', async () => {
    const admission = jest.fn().mockResolvedValue(undefined);
    const base = await startApp(async () => PID, admission);
    expect((await create(base, { creatorUserId: 'alice', quotaMemoryReq: '8Gi', quotaCpuReq: '8', quotaMemoryLim: '16Gi' })).status).toBe(202);
    expect(admission).toHaveBeenCalledWith(expect.objectContaining({ workspace_profile: 'starter', memory: '512Mi', cpu: '500m', memory_limit: '1Gi', pvcs: '1' }));
    expect(params()).toEqual(expect.arrayContaining(['workspace_profile=starter', 'quota_memory_req=512Mi', 'quota_memory_lim=1Gi']));
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ quotas: expect.objectContaining({ 'requests.storage': '10Gi', 'requests.memory': '512Mi' }) }));
  });

  it('passes the creator principal to create-tenant', async () => {
    const resolve = jest.fn().mockResolvedValue(PID);
    const base = await startApp(resolve);
    expect((await create(base, { creatorUserId: 'Octo-Cat' })).status).toBe(
      202,
    );
    expect(resolve).toHaveBeenCalledWith('Octo-Cat');
    expect(params()).toContain('creator_user_id=Octo-Cat');
    expect(params()).toContain(`creator_principal_id=${PID}`);
  });

  it('refuses a landing call that names no creator (old code skipped admission and took quotas from the body)', async () => {
    const resolve = jest.fn();
    const admission = jest.fn().mockResolvedValue(undefined);
    const base = await startApp(resolve, admission);
    const res = await create(base, { quotaCpuLim: '64', quotaPods: '500' });
    expect(res.status).toBe(400);
    expect(resolve).not.toHaveBeenCalled();
    expect(admission).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a creator that is not a GitHub login', async () => {
    const resolve = jest.fn().mockResolvedValue(PID);
    const base = await startApp(resolve);
    for (const creatorUserId of [
      'octo cat',
      'a:b',
      'x'.repeat(40),
      `${'a-'.repeat(20)}a`,
      42,
    ]) {
      expect((await create(base, { creatorUserId })).status).toBe(400);
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('refuses a named creator when resolution is not configured', async () => {
    const base = await startApp(undefined);
    expect((await create(base, { creatorUserId: 'octocat' })).status).toBe(503);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('not configured'),
    );
    expect(submitWorkflow).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(addMember).not.toHaveBeenCalled();
  });

  it('refuses when the principal cannot be resolved', async () => {
    const base = await startApp(
      jest.fn().mockRejectedValue(new CreatorPrincipalError(503, 'down')),
    );
    expect((await create(base, { creatorUserId: 'octocat' })).status).toBe(503);
    expect(submitWorkflow).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('treats an unexpected resolver error as unresolved', async () => {
    const base = await startApp(jest.fn().mockRejectedValue(new Error('boom')));
    expect((await create(base, { creatorUserId: 'octocat' })).status).toBe(503);
    expect(submitWorkflow).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('answers 403 for a disabled or refused creator', async () => {
    const base = await startApp(
      jest
        .fn()
        .mockRejectedValue(
          new CreatorPrincipalError(403, 'not allowed', 'principal_disabled'),
        ),
    );
    const res = await create(base, { creatorUserId: 'octocat' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('principal_disabled');
    expect(submitWorkflow).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
});

// Callers are identified by the x-test-caller header: "service" for a
// Backstage service credential, "user:<id>" for a signed-in user.
describe('tenant data is scoped to members, admins and real users', () => {
  let server: Server | undefined;
  const submitWorkflow = jest.fn().mockResolvedValue('wf');
  const TENANT = {
    name: 'labs',
    displayName: 'Labs',
    contactEmail: 'owner@example.com',
  };
  const MEMBERS: Record<string, string> = {
    'labs:carol': 'viewer',
    'admins:root': 'owner',
  };

  const noopLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  };
  noopLogger.child.mockReturnValue(noopLogger);

  function startApp(): Promise<string> {
    const options = {
      logger: noopLogger,
      httpAuth: {
        credentials: jest.fn(async (req: any, opts?: { allow?: string[] }) => {
          const caller = String(req.headers['x-test-caller'] ?? '');
          let type = '';
          if (caller === 'service') type = 'service';
          else if (caller.startsWith('user:')) type = 'user';
          if (!type || (opts?.allow && !opts.allow.includes(type))) {
            throw new Error('not allowed');
          }
          return type === 'user'
            ? {
                principal: {
                  type,
                  userEntityRef: `user:default/${caller.slice(5)}`,
                },
              }
            : { principal: { type, subject: 'plugin:scaffolder' } };
        }),
      },
      userInfo: {
        getUserInfo: jest.fn(async (c: any) => ({
          userEntityRef: c.principal.userEntityRef,
          ownershipEntityRefs: [c.principal.userEntityRef],
        })),
      },
      store: {
        listAll: jest.fn().mockResolvedValue([TENANT]),
        findByName: jest.fn(async (name: string) =>
          name === 'labs' ? TENANT : undefined,
        ),
        upsert: jest.fn().mockResolvedValue(undefined),
        addMember: jest.fn().mockResolvedValue(undefined),
        listMembers: jest
          .fn()
          .mockResolvedValue([{ userId: 'carol', role: 'viewer' }]),
        getMemberByTenant: jest.fn(async (tenant: string, userId: string) => {
          const role = MEMBERS[`${tenant}:${userId}`];
          return role ? { tenantName: tenant, userId, role } : undefined;
        }),
      },
      argoClient: { submitWorkflow },
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
      landingPageToken: undefined,
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
      });
    });
  }

  afterEach(async () => {
    submitWorkflow.mockClear();
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
  });

  it('does not treat a service credential as platform admin', async () => {
    const base = await startApp();
    const headers = {
      'x-test-caller': 'service',
      'content-type': 'application/json',
    };
    expect((await fetch(`${base}/tenants`, { headers })).status).toBe(403);
    expect(
      (await fetch(`${base}/tenants/labs/members`, { headers })).status,
    ).toBe(403);
    expect(
      (await fetch(`${base}/tenants/labs`, { method: 'DELETE', headers }))
        .status,
    ).toBe(403);
    const created = await fetch(`${base}/tenants`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tenantName: 'acme', displayName: 'Acme' }),
    });
    expect(created.status).toBe(403);
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('lists tenants only for platform admins', async () => {
    const base = await startApp();
    expect(
      (
        await fetch(`${base}/tenants`, {
          headers: { 'x-test-caller': 'user:stranger' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/tenants`, {
          headers: { 'x-test-caller': 'user:carol' },
        })
      ).status,
    ).toBe(403);
    const admin = await fetch(`${base}/tenants`, {
      headers: { 'x-test-caller': 'user:root' },
    });
    expect(admin.status).toBe(200);
    expect((await admin.json()).tenants).toEqual([TENANT]);
  });

  it('shows a non-member only that a tenant exists', async () => {
    const base = await startApp();
    const res = await fetch(`${base}/tenants/labs`, {
      headers: { 'x-test-caller': 'user:stranger' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tenant).toEqual({ name: 'labs' });
    expect(JSON.stringify(body)).not.toContain('owner@example.com');
  });

  it('shows members and admins the full tenant', async () => {
    const base = await startApp();
    for (const caller of ['user:carol', 'user:root']) {
      const res = await fetch(`${base}/tenants/labs`, {
        headers: { 'x-test-caller': caller },
      });
      expect((await res.json()).tenant).toEqual(TENANT);
    }
  });
});

describe('rate limits', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
  });

  // Unauthenticated callers get a cheap 401, so the second call shows
  // whether the limiter ran in front of the handler.
  function startApp(): Promise<string> {
    const options = {
      logger: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        child: jest.fn(),
      },
      httpAuth: {
        credentials: jest.fn().mockRejectedValue(new Error('no creds')),
      },
      userInfo: { getUserInfo: jest.fn() },
      store: {
        listAll: jest.fn().mockResolvedValue([]),
        listAllMembers: jest.fn().mockResolvedValue([]),
      },
      argoClient: {},
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
      rateLimits: { read: 1, write: 1 },
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, () =>
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`),
      );
    });
  }

  it.each([
    ['GET', '/check-user?username=octocat'],
    ['GET', '/tenants'],
    ['GET', '/tenants/labs'],
    ['POST', '/tenants'],
    ['DELETE', '/tenants/labs'],
    ['GET', '/me/tenant'],
    ['GET', '/tenants/labs/members'],
    ['POST', '/tenants/labs/members'],
    ['DELETE', '/tenants/labs/members/alice'],
    ['PUT', '/tenants/labs/members/alice/role'],
  ])('%s %s is limited', async (method, route) => {
    const base = await startApp();
    const call = () =>
      fetch(`${base}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
    expect((await call()).status).not.toBe(429);
    expect((await call()).status).toBe(429);
  });

  it.each(['/health', '/config'])('%s is not limited', async route => {
    const base = await startApp();
    for (let i = 0; i < 3; i++)
      expect((await fetch(`${base}${route}`)).status).toBe(200);
  });
});

// Stage C2: the landing page creates a workspace for a self-service customer
// from the site's ZITADEL ID token. mctl-api resolves it (purpose create);
// the owner entry is keyed by principal, never by the login the token names.
describe('self-service customers create their workspace by principal', () => {
  const token = 'landing-secret-token';
  const BOB = 'prn_01M45DR1GWC87109EH88VBJX25';
  let server: Server | undefined;
  const submitWorkflow = jest.fn().mockResolvedValue('create-tenant-abc');
  const upsert = jest.fn().mockResolvedValue(undefined);
  const addMember = jest.fn().mockResolvedValue(undefined);
  const createCustomerTenant = jest.fn().mockImplementation(async (_tenant, _owner, admit?: () => Promise<void>) => { if (admit) await admit(); });
  const isTenantDeleting = jest.fn().mockResolvedValue(false);
  const deleteTenant = jest.fn().mockResolvedValue(undefined);
  const memberTenant: Record<string, string> = {};
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  };
  // Bob registered the login `alice` after Alice, a login-keyed member of
  // labs, gave it up.
  const bob = { principalId: BOB, provider: 'github', githubId: '77', githubLogin: 'alice' };
  // A Google customer (mctl-api#1079): no GitHub login to create with.
  const gail = { principalId: BOB, provider: 'google', googleSub: '108234567890123456789' };

  function startApp(
    resolveZitadelCustomer?: (
      idToken: string,
      purpose: string,
    ) => Promise<unknown>,
    caller?: string,
    workflowBaseUrl?: string,
    admission: RouterOptions['claimSignupAdmission'] | null = jest.fn().mockResolvedValue(undefined),
  ): Promise<string> {
    const options = {
      logger,
      httpAuth: {
        credentials: jest.fn(async (_req: any, opts?: { allow?: string[] }) => {
          if (caller && opts?.allow?.includes('user')) {
            return {
              principal: {
                type: 'user',
                userEntityRef: `user:default/${caller}`,
              },
            };
          }
          throw new Error('no creds');
        }),
      },
      userInfo: {
        getUserInfo: jest.fn(async (c: any) => ({
          ownershipEntityRefs: [c.principal.userEntityRef],
        })),
      },
      store: {
        isTenantDeleting,
        findByName: jest.fn(async (name: string) =>
          name === 'labs' ? { name } : undefined,
        ),
        upsert,
        addMember,
        createCustomerTenant,
        delete: deleteTenant,
        getMemberTenant: jest.fn(async (userId: string) =>
          memberTenant[userId]
            ? { tenantName: memberTenant[userId], role: 'owner' }
            : undefined,
        ),
        getMemberByTenant: jest.fn(async (tenant: string, userId: string) =>
          tenant === 'admins' && userId === 'root'
            ? { role: 'owner' }
            : undefined,
        ),
      },
      argoClient: { submitWorkflow },
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
      landingPageToken: token,
      resolveCreatorPrincipal: jest
        .fn()
        .mockResolvedValue('prn_01M39HRB7JRXZ2PHW5VVB695YZ'),
      resolveZitadelCustomer,
      claimSignupAdmission: admission ?? undefined,
      workflowBaseUrl,
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
      });
    });
  }

  const post = (
    base: string,
    path: string,
    body: Record<string, unknown>,
    landing = true,
  ) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        ...(landing ? { authorization: `Bearer ${token}` } : {}),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const create = (
    base: string,
    extra: Record<string, unknown>,
    landing = true,
  ) =>
    post(
      base,
      '/tenants',
      {
        tenantName: 'bobs',
        displayName: 'Bobs',
        contactEmail: 'alice@example.com',
        ...extra,
      },
      landing,
    );
  const params = () => submitWorkflow.mock.calls[0][0].parameters as string[];

  afterEach(async () => {
    submitWorkflow.mockReset().mockResolvedValue('create-tenant-abc');
    upsert.mockClear();
    addMember.mockClear();
    createCustomerTenant.mockReset().mockImplementation(async (_tenant, _owner, admit?: () => Promise<void>) => { if (admit) await admit(); });
    deleteTenant.mockClear();
    isTenantDeleting.mockReset().mockResolvedValue(false);
    for (const k of Object.keys(memberTenant)) delete memberTenant[k];
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
  });

  it.each([undefined, '', 'invalid', `${'x'.repeat(250)}@example.com`])(
    'refuses a customer without a valid private contact: %s',
    async contactEmail => {
      const base = await startApp(jest.fn().mockResolvedValue(bob));
      const response = await create(base, {
        creatorIdToken: 'site-id-token',
        contactEmail,
      });
      expect(response.status).toBe(400);
      expect(createCustomerTenant).not.toHaveBeenCalled();
      expect(submitWorkflow).not.toHaveBeenCalled();
    },
  );

  it('uses the configured workflow hostname in the acceptance response', async () => {
    const base = await startApp(
      jest.fn().mockResolvedValue(bob),
      undefined,
      'https://workflows.example.test/',
    );
    const response = await create(base, { creatorIdToken: 'site-id-token' });
    expect(response.status).toBe(202);
    expect((await response.json()).workflowUrl).toBe(
      'https://workflows.example.test/workflows/argo-workflows/create-tenant-abc',
    );
  });

  it('fixes the customer workspace envelope before admission and persistence', async () => {
    const admission = jest.fn().mockResolvedValue(undefined);
    const base = await startApp(jest.fn().mockResolvedValue(bob), undefined, undefined, admission);
    expect((await create(base, { creatorIdToken: 'site-id-token', quotaMemoryReq: '8Gi', quotaCpuLim: '16' })).status).toBe(202);
    expect(admission).toHaveBeenCalledWith(expect.objectContaining({ workspace_profile: 'starter', memory: '512Mi', cpu_limit: '2', pvcs: '1' }));
    expect(params()).toEqual(expect.arrayContaining(['workspace_profile=starter', 'quota_memory_req=512Mi', 'quota_cpu_lim=2']));
    expect(createCustomerTenant).toHaveBeenCalledWith(expect.objectContaining({ quotas: expect.objectContaining({ 'requests.storage': '10Gi', 'persistentvolumeclaims': '1' }) }), expect.anything(), expect.any(Function));
  });

  it('keys the owner by principal and passes the login only for display', async () => {
    const resolve = jest.fn().mockResolvedValue(bob);
    const base = await startApp(resolve);
    expect(
      (await create(base, { creatorIdToken: 'site-id-token' })).status,
    ).toBe(202);
    expect(resolve).toHaveBeenCalledWith('site-id-token', 'create');
    expect(params()).toEqual(
      expect.arrayContaining([
        'creator_user_id=alice',
        `creator_principal_id=${BOB}`,
        'creator_catalog_key=principal',
      ]),
    );
    expect(params().filter(p => p.startsWith('contact_email='))).toEqual([
      'contact_email=',
    ]);
    // Written with the tenant, before the workflow: not upsert + addMember.
    expect(createCustomerTenant).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'bobs' }),
      expect.objectContaining({
        tenantName: 'bobs',
        userId: BOB.toLowerCase(),
        role: 'owner',
        catalogKey: 'principal',
        principalId: BOB,
        login: 'alice',
      }),
      expect.any(Function),
    );
    expect(createCustomerTenant.mock.invocationCallOrder[0]).toBeLessThan(
      submitWorkflow.mock.invocationCallOrder[0],
    );
    expect(upsert).not.toHaveBeenCalled();
    expect(addMember).not.toHaveBeenCalled();
  });

  it('keeps the legacy landing creator login-keyed', async () => {
    const base = await startApp(jest.fn());
    expect((await create(base, { creatorUserId: 'carol' })).status).toBe(202);
    expect(params()).toContain('creator_catalog_key=login');
    expect(addMember).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'carol', catalogKey: 'login' }),
    );
  });

  it('refuses a customer who already has a workspace without submitting a workflow', async () => {
    createCustomerTenant.mockRejectedValue(
      new CustomerHasTenantError('This account already has a workspace'),
    );
    const base = await startApp(jest.fn().mockResolvedValue(bob));
    const r = await create(base, { creatorIdToken: 'site-id-token' });
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('creator_has_tenant');
    expect(upsert).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a Google customer a workspace, at availability and creation, before any state', async () => {
    const base = await startApp(jest.fn().mockResolvedValue(gail));
    const availability = await post(base, '/tenants/availability', { name: 'gails', creatorIdToken: 'site-id-token' });
    expect(availability.status).toBe(403);
    expect((await availability.json()).code).toBe('google_customer_not_admitted');
    const created = await create(base, { creatorIdToken: 'site-id-token' });
    expect(created.status).toBe(403);
    expect((await created.json()).code).toBe('google_customer_not_admitted');
    expect(createCustomerTenant).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses creation and availability for a name frozen by deletion', async () => {
    isTenantDeleting.mockResolvedValue(true);
    const base = await startApp(jest.fn().mockResolvedValue(bob));
    const availability = await post(base, '/tenants/availability', { name: 'bobs', creatorIdToken: 'site-id-token' });
    expect(await availability.json()).toEqual({ name: 'bobs', available: false, reason: 'name_taken' });
    const created = await create(base, { creatorIdToken: 'site-id-token' });
    expect(created.status).toBe(409);
    expect((await created.json()).code).toBe('name_taken');
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('gives a taken name the code name_taken, as availability does', async () => {
    const base = await startApp(jest.fn().mockResolvedValue(bob));
    const r = await post(base, '/tenants', {
      tenantName: 'labs',
      displayName: 'Labs',
      creatorIdToken: 'site-id-token',
    });
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('name_taken');
    expect(createCustomerTenant).not.toHaveBeenCalled();
  });

  it('refuses a name taken since the existence check without submitting a workflow', async () => {
    createCustomerTenant.mockRejectedValue(
      new TenantExistsError("Tenant 'bobs' already exists"),
    );
    const base = await startApp(jest.fn().mockResolvedValue(bob));
    const r = await create(base, { creatorIdToken: 'site-id-token' });
    expect(r.status).toBe(409);
    // The same reason POST /tenants/availability gives.
    expect((await r.json()).code).toBe('name_taken');
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('retries an uncertain submission with the same central claim after releasing the local row', async () => {
    submitWorkflow.mockRejectedValueOnce(new Error('submission transport failed'));
    const admission = jest.fn().mockResolvedValue(undefined);
    const base = await startApp(jest.fn().mockResolvedValue(bob), undefined, undefined, admission);
    expect((await create(base, { creatorIdToken: 'site-id-token' })).status).toBe(500);
    expect(deleteTenant).toHaveBeenCalledWith('bobs');
    expect((await create(base, { creatorIdToken: 'site-id-token' })).status).toBe(202);
    expect(admission).toHaveBeenCalledTimes(2);
    expect(admission.mock.calls[0]).toEqual(admission.mock.calls[1]);
  });

  it('a definite DB conflict may lose to another in-flight request sharing the claim', async () => {
    const admission = jest.fn().mockResolvedValue(undefined);
    const base = await startApp(jest.fn().mockResolvedValue(bob), undefined, undefined, admission);
    let completeWorkflow!: (name: string) => void;
    let signalSubmission!: () => void;
    const submitted = new Promise<void>(resolve => { signalSubmission = resolve; });
    submitWorkflow.mockImplementationOnce(() => { signalSubmission(); return new Promise<string>(resolve => { completeWorkflow = resolve; }); });
    const winner = create(base, { creatorIdToken: 'site-id-token' });
    await submitted;
    createCustomerTenant.mockRejectedValueOnce(new TenantExistsError('Concurrent request owns the row'));
    const loser = await create(base, { creatorIdToken: 'site-id-token' });
    expect(loser.status).toBe(409);
    completeWorkflow('create-tenant-winner');
    expect((await winner).status).toBe(202);
    expect(admission).toHaveBeenCalledTimes(1);
    expect(deleteTenant).not.toHaveBeenCalled();
  });

  it.each([
    [
      'mctl-api refuses the customer',
      new ZitadelCustomerError('refused', 'no', 'principal_disabled'),
      403,
    ],
    [
      'mctl-api is unavailable',
      new ZitadelCustomerError('unavailable', 'down'),
      503,
    ],
    ['the resolver throws something else', new Error('boom'), 503],
  ])('writes nothing when %s', async (_name, err, status) => {
    const base = await startApp(jest.fn().mockRejectedValue(err));
    expect(
      (await create(base, { creatorIdToken: 'site-id-token' })).status,
    ).toBe(status);
    expect(upsert).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('logs a resolver failure it does not model', async () => {
    logger.error.mockClear();
    const base = await startApp(
      jest.fn().mockRejectedValue(new TypeError('boom')),
    );
    expect(
      (await create(base, { creatorIdToken: 'site-id-token' })).status,
    ).toBe(503);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('TypeError: boom'),
    );
  });

  it('writes nothing when customer resolution is not configured', async () => {
    const base = await startApp(undefined);
    expect(
      (await create(base, { creatorIdToken: 'site-id-token' })).status,
    ).toBe(503);
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a token together with a login, or a token that is not a string', async () => {
    const resolve = jest.fn().mockResolvedValue(bob);
    const base = await startApp(resolve);
    expect(
      (await create(base, { creatorIdToken: 't', creatorUserId: 'alice' }))
        .status,
    ).toBe(400);
    expect((await create(base, { creatorIdToken: ['t'] })).status).toBe(400);
    expect(resolve).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('accepts creatorIdToken from the landing page only', async () => {
    const resolve = jest.fn().mockResolvedValue(bob);
    const base = await startApp(resolve, 'root');
    expect(
      (await create(base, { creatorIdToken: 'site-id-token' }, false)).status,
    ).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('lets a portal admin name only themself as creator', async () => {
    const base = await startApp(jest.fn(), 'root');
    expect(
      (await create(base, { creatorUserId: 'someone-else' }, false)).status,
    ).toBe(400);
    expect(submitWorkflow).not.toHaveBeenCalled();
    expect((await create(base, { creatorUserId: 'Root' }, false)).status).toBe(
      202,
    );
    expect(params()).toEqual(
      expect.arrayContaining([
        'creator_user_id=Root',
        'creator_catalog_key=login',
      ]),
    );
  });

  describe('new tenant names are at most 31 characters', () => {
    const name31 = `a${'b'.repeat(30)}`;
    const name32 = `a${'b'.repeat(31)}`;

    it('creates a 31-character tenant and refuses a 32-character one', async () => {
      expect(name31).toHaveLength(31);
      expect(name32).toHaveLength(32);
      const base = await startApp(jest.fn().mockResolvedValue(bob));
      const refused = await create(base, { tenantName: name32, creatorIdToken: 'site-id-token' });
      expect(refused.status).toBe(400);
      expect(createCustomerTenant).not.toHaveBeenCalled();
      expect(submitWorkflow).not.toHaveBeenCalled();
      const accepted = await create(base, { tenantName: name31, creatorIdToken: 'site-id-token' });
      expect(accepted.status).toBe(202);
      expect(createCustomerTenant).toHaveBeenCalledTimes(1);
    });

    it('reports a 31-character name available and refuses a 32-character one', async () => {
      const base = await startApp(jest.fn().mockResolvedValue(bob));
      const ok = await post(base, '/tenants/availability', { name: name31, creatorIdToken: 't' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ name: name31, available: true });
      expect((await post(base, '/tenants/availability', { name: name32, creatorIdToken: 't' })).status).toBe(400);
    });
  });

  describe('POST /tenants/availability', () => {
    it('answers for a resolvable customer and a free name', async () => {
      const resolve = jest.fn().mockResolvedValue(bob);
      const base = await startApp(resolve);
      const r = await post(base, '/tenants/availability', {
        name: 'bobs',
        creatorIdToken: 'site-id-token',
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ name: 'bobs', available: true });
      expect(resolve).toHaveBeenCalledWith('site-id-token', 'create');
    });

    it('reports a taken name and an existing workspace', async () => {
      const base = await startApp(jest.fn().mockResolvedValue(bob));
      expect(
        await (
          await post(base, '/tenants/availability', {
            name: 'labs',
            creatorIdToken: 't',
          })
        ).json(),
      ).toEqual({ name: 'labs', available: false, reason: 'name_taken' });
      memberTenant[BOB.toLowerCase()] = 'first';
      expect(
        await (
          await post(base, '/tenants/availability', {
            name: 'bobs',
            creatorIdToken: 't',
          })
        ).json(),
      ).toEqual({
        name: 'bobs',
        available: false,
        reason: 'creator_has_tenant',
      });
    });

    it('answers a refused customer before the name', async () => {
      const base = await startApp(
        jest
          .fn()
          .mockRejectedValue(
            new ZitadelCustomerError('refused', 'no', 'customer_conflict'),
          ),
      );
      const r = await post(base, '/tenants/availability', {
        name: 'bobs',
        creatorIdToken: 't',
      });
      expect(r.status).toBe(403);
      expect((await r.json()).code).toBe('customer_conflict');
    });

    it('validates its input and serves the landing page only', async () => {
      const resolve = jest.fn().mockResolvedValue(bob);
      const base = await startApp(resolve, 'root');
      expect(
        (
          await post(base, '/tenants/availability', {
            name: 'Bad_Name',
            creatorIdToken: 't',
          })
        ).status,
      ).toBe(400);
      expect(
        (await post(base, '/tenants/availability', { name: 'bobs' })).status,
      ).toBe(400);
      expect(
        (
          await post(
            base,
            '/tenants/availability',
            { name: 'bobs', creatorIdToken: 't' },
            false,
          )
        ).status,
      ).toBe(403);
      expect(resolve).not.toHaveBeenCalled();
    });
  });
  it('does not reserve central capacity for a customer already owning another tenant', async () => {
    const admission = jest.fn().mockResolvedValue(undefined);
    const base = await startApp(async () => bob, undefined, undefined, admission);
    createCustomerTenant.mockRejectedValueOnce(new CustomerHasTenantError('A different workspace exists'));
    expect((await create(base, { creatorIdToken: 'site-id-token' })).status).toBe(409);
    expect(admission).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
  it('refuses customer provisioning when admission is not configured', async () => {
    const base = await startApp(async () => bob, undefined, undefined, null);
    const response = await create(base, { creatorIdToken: 'customer-token' });
    expect(response.status).toBe(503);
    expect(createCustomerTenant).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
  it('refuses customer provisioning when the central reservation fails', async () => {
    const admission = jest.fn().mockRejectedValue(new Error('capacity exhausted'));
    const base = await startApp(async () => bob, undefined, undefined, admission);
    const response = await fetch(`${base}/tenants`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tenantName: 'new-team', displayName: 'New Team', creatorIdToken: 'customer-token', contactEmail: 'test@example.com' }) });
    expect(response.status).toBe(503);
    expect(admission).toHaveBeenCalledWith(expect.objectContaining({ principal_id: BOB, tenant: 'new-team' }));
    expect(createCustomerTenant).toHaveBeenCalledTimes(1);
    expect(upsert).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

});


describe('POST /internal/tenants/:name/cleanup', () => {
  let server: Server;
  let base: string;
  const cleanup = jest.fn();
  beforeEach(async () => {
    cleanup.mockReset().mockResolvedValue(undefined);
    const app = express();
    app.use(createRouter({
      logger: { warn: jest.fn(), info: jest.fn() } as any,
      httpAuth: { credentials: jest.fn(async (req: express.Request) => {
        const subject = req.header('x-test-service');
        if (!subject) throw new Error('No service credential');
        return { principal: { type: 'service', subject } };
      }) } as any,
      userInfo: {} as any, store: {} as any, argoClient: {} as any,
      argoNamespace: 'argo-workflows', getGithubToken: async () => 'unused',
      cleanupDeletedTenant: cleanup,
    }));
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  const post = (service?: string, name = 'acme', body = {}) => fetch(`${base}/internal/tenants/${name}/cleanup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(service ? { 'x-test-service': service } : {}) }, body: JSON.stringify(body),
  });
  it.each([undefined, 'plugin:tenant-management', 'external:landing', 'external:other'])('refuses %s without touching state', async service => {
    expect((await post(service)).status).toBe(403);
    expect(cleanup).not.toHaveBeenCalled();
  });
  it.each(['mctl-api', 'external:mctl-api'])('accepts only the workflow caller %s', async service => {
    const res = await post(service);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenant: 'acme', cleaned: true, scope: 'workspace' });
    expect(cleanup).toHaveBeenCalledWith('acme', undefined, undefined);
  });
  it('reports an unobserved cleanup as incomplete', async () => {
    cleanup.mockRejectedValueOnce(new Error('GitHub read failed'));
    expect((await post('external:mctl-api')).status).toBe(503);
  });
  it('refuses protected tenants and malformed customer identities', async () => {
    expect((await post('external:mctl-api', 'admins')).status).toBe(400);
    expect((await post('external:mctl-api', 'acme', { principal_id: 'not-a-principal', login: 'alice' })).status).toBe(400);
    expect((await post('external:mctl-api', 'acme', { login: 'alice' })).status).toBe(400);
    expect((await post('external:mctl-api', 'acme', { principal_id: 'prn_01M45DR1GWC87109EH88VBJX25', login: 'not a login' })).status).toBe(400);
    expect((await post('external:mctl-api', 'acme', { principal_id: 'prn_01M45DR1GWC87109EH88VBJX25' })).status).toBe(400);
    expect((await post('external:mctl-api', 'acme', { login: '' })).status).toBe(400);
    expect(cleanup).not.toHaveBeenCalled();
  });
  // mctl-api#1079: a Google customer has a principal and no login.
  it('cleans up a customer without a login by principal', async () => {
    const pid = 'prn_01M45DR1GWC87109EH88VBJX25';
    const res = await post('external:mctl-api', 'acme', { principal_id: pid, login: '' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenant: 'acme', cleaned: true, scope: 'customer' });
    expect(cleanup).toHaveBeenCalledWith('acme', pid, '');
  });
});


describe('customer lifecycle private route', () => {
 let server: Server;
 let base: string;
 const pid = 'prn_01M45DR1GWC87109EH88VBJX25';
 const freeze = jest.fn();
 const release = jest.fn();
 const cancel = jest.fn();
 beforeEach(async () => {
  freeze.mockReset().mockResolvedValue(undefined); release.mockReset().mockResolvedValue(undefined); cancel.mockReset().mockResolvedValue(undefined);
  const app = express();
  app.use(createRouter({
   logger: { warn: jest.fn(), info: jest.fn() } as any,
   httpAuth: { credentials: async (req: express.Request) => ({ principal: { type: 'service', subject: req.header('x-test-service') } }) } as any,
   userInfo: {} as any, store: { freezeCustomerDeletion: freeze, releaseCustomerDeletion: release, cancelCustomerDeletion: cancel } as any,
   argoClient: {} as any, argoNamespace: 'argo-workflows', getGithubToken: async () => 'unused',
  }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 });
 afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
 const post = (stage = 'prepare', service = 'external:mctl-api', body = { principal_id: pid, login: 'alice' }) => fetch(`${base}/internal/tenants/acme/customer-deletion/${stage}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-service': service }, body: JSON.stringify(body) });
 it.each(['plugin:tenant-management', 'external:other'])('refuses %s without changes', async subject => {
  expect((await post('prepare', subject)).status).toBe(403); expect(freeze).not.toHaveBeenCalled();
 });
 it('dispatches only validated lifecycle stages', async () => {
  expect((await post('prepare','mctl-api')).status).toBe(200); expect(freeze).toHaveBeenCalledWith('acme',pid,'alice');
  expect((await post()).status).toBe(200);
  expect((await post('release')).status).toBe(200); expect(release).toHaveBeenCalledWith('acme',pid);
  expect((await post('cancel','external:mctl-api',{principal_id:pid,login:''})).status).toBe(200); expect(cancel).toHaveBeenCalledWith('acme',pid);
  expect((await post('bogus')).status).toBe(400);
  expect((await post('prepare','external:mctl-api',{ principal_id: 'invalid', login: 'alice' })).status).toBe(400);
 });
 // mctl-api#1079: a Google customer has no login; its stages name the principal alone.
 it('prepares and releases a customer without a login', async () => {
  expect((await post('prepare','external:mctl-api',{principal_id:pid,login:''})).status).toBe(200); expect(freeze).toHaveBeenCalledWith('acme',pid,'');
  expect((await post('release','external:mctl-api',{principal_id:pid,login:''})).status).toBe(200); expect(release).toHaveBeenCalledWith('acme',pid);
  expect((await post('prepare','external:mctl-api',{principal_id:pid,login:'not a login'})).status).toBe(400);
  expect((await post('prepare','external:mctl-api',{principal_id:pid} as any)).status).toBe(400);
  expect(freeze).toHaveBeenCalledTimes(1);
 });
 it('distinguishes invariant conflicts from unavailable storage', async () => {
  freeze.mockRejectedValueOnce(new CustomerDeletionConflictError('ownership conflict'));
  expect((await post()).status).toBe(409);
  freeze.mockRejectedValueOnce(new Error('database unavailable'));
  expect((await post()).status).toBe(503);
 });
});

// A landing JWT is accepted only while it carries a numeric, unexpired exp.
describe('landing JWT expiry', () => {
  const secret = 'landing-secret-token';
  let server: Server | undefined;
  afterEach(async () => {
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
  });
  const sign = (payload: object) => {
    const { createHmac } = require('crypto');
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
    return `${h}.${p}.${sig}`;
  };
  function startApp(): Promise<string> {
    const options = {
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), child: jest.fn() },
      httpAuth: { credentials: jest.fn().mockRejectedValue(new Error('no creds')) },
      userInfo: { getUserInfo: jest.fn() },
      store: { findByName: jest.fn().mockResolvedValue(undefined) },
      argoClient: {},
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
      landingPageToken: secret,
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, () => resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`));
    });
  }
  const check = (base: string, jwt: string) =>
    fetch(`${base}/tenants/acme`, { headers: { authorization: `Bearer ${jwt}` } });
  const now = () => Math.floor(Date.now() / 1000);

  it('accepts a JWT that expires in the future', async () => {
    const base = await startApp();
    expect((await check(base, sign({ iss: 'mctl-landing', iat: now(), exp: now() + 60 }))).status).toBe(404);
  });

  it.each([
    ['no exp (old code accepted it forever)', { iss: 'mctl-landing', iat: 1 }],
    ['a string exp', { iss: 'mctl-landing', exp: '9999999999' }],
    ['an expired exp', { iss: 'mctl-landing', exp: 1 }],
  ])('refuses a JWT with %s', async (_label, payload) => {
    const base = await startApp();
    expect((await check(base, sign(payload))).status).toBe(401);
  });
});

// Membership is decided in mctl-gitops (tenant.members in the tenant's
// values.yaml) and mirrored into tenant_members, which decides access in the
// portal. A portal-side write would be access no gitops reviewer saw
// (mctl-portal#193), so invite and change-role refuse and write nothing, for
// everyone. Removal is refused too, except for a platform admin: the sync is
// add-only, so that route is the only supported way to revoke portal access.
// A real store on SQLite, so "unchanged" is read from the table.
describe('tenant members are read-only in the portal', () => {
  let server: Server | undefined;
  let knex: Knex | undefined;
  afterEach(async () => {
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise(r => closing.close(r));
    }
    await knex?.destroy();
    knex = undefined;
  });

  let refusalLog: jest.Mock | undefined;
  let errorLog: jest.Mock | undefined;
  let memberStore: TenantStore | undefined;

  const rows = () =>
    knex!('tenant_members')
      .select('tenant_name', 'user_id', 'role', 'invited_by', 'catalog_key')
      .orderBy(['tenant_name', 'user_id']);

  async function startApp(): Promise<string> {
    knex = knexLib({
      client: 'better-sqlite3',
      connection: ':memory:',
      useNullAsDefault: true,
    });
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      child: jest.fn(),
    };
    refusalLog = logger.info;
    errorLog = logger.error;
    const store = new TenantStore(
      { getClient: async () => knex } as any,
      logger as any,
    );
    await store.init();
    memberStore = store;
    // As TenantSync leaves it: every row comes from a values.yaml. bob is in
    // two tenants (the sync allows it), and carol is in the admins tenant
    // without being its owner, so she is not a platform admin.
    for (const [tenant, userId, role] of [
      ['admins', 'carol', 'developer'],
      ['admins', 'root', 'owner'],
      ['labs', 'alice', 'owner'],
      ['labs', 'bob', 'developer'],
      ['shop', 'bob', 'viewer'],
    ]) {
      await store.seedMember(tenant, { userId, role, catalogKey: 'login' });
    }
    const options = {
      logger,
      httpAuth: {
        credentials: jest.fn(async (req: any) => {
          const caller = String(req.headers['x-test-caller'] ?? '');
          if (!caller) throw new Error('no creds');
          return {
            principal: { type: 'user', userEntityRef: `user:default/${caller}` },
          };
        }),
      },
      userInfo: {
        getUserInfo: jest.fn(async (c: any) => ({
          userEntityRef: c.principal.userEntityRef,
          ownershipEntityRefs: [c.principal.userEntityRef],
        })),
      },
      store,
      argoClient: {},
      argoNamespace: 'argo-workflows',
      getGithubToken: jest.fn(),
    } as unknown as RouterOptions;
    const app = express();
    app.use(express.json());
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', () =>
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`),
      );
    });
  }

  const SEEDED = 5;

  // Refused for every caller, a platform admin included.
  const WRITES: Array<[string, string, string, unknown]> = [
    ['POST', '/tenants/labs/members', 'GET', { userId: 'mallory', role: 'owner' }],
    ['POST', '/tenants/labs/members', 'GET', { userId: 'bob', role: 'owner' }],
    ['PUT', '/tenants/labs/members/bob/role', '', { role: 'owner' }],
    ['PUT', '/tenants/labs/members/alice/role', '', { role: 'viewer' }],
  ];
  const REMOVAL: [string, string, string, unknown] = [
    'DELETE',
    '/tenants/labs/members/bob',
    '',
    undefined,
  ];

  async function expectRefused(
    caller: string,
    [method, route, allow, body]: [string, string, string, unknown],
  ) {
    const base = await startApp();
    const before = await rows();
    expect(before).toHaveLength(SEEDED);

    const res = await fetch(`${base}${route}`, {
      method,
      headers: {
        'x-test-caller': caller,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe(allow);
    const answer = await res.json();
    expect(answer.code).toBe(MEMBERS_MANAGED_IN_GITOPS_CODE);
    expect(answer.error).toContain('mctl-gitops');
    expect(answer.error).toContain(
      'platform-gitops/tenants/<tenant>/values.yaml',
    );
    expect(answer.managedIn).toBe(MEMBERS_SOURCE_OF_TRUTH);
    expect(answer.removed).toBeUndefined();
    expect(await rows()).toEqual(before);
  }

  // The tenant's own owner and a platform admin are who the old handlers let
  // through; invite and change-role refuse both now.
  describe.each(['alice', 'root'])('for caller %s', caller => {
    it.each(WRITES)(
      '%s %s is refused and the table is unchanged',
      async (...write) => {
        await expectRefused(caller, write);
      },
    );
  });

  // Not a platform admin: the tenant's owner, the member themself, a
  // stranger, and a member of the admins tenant who is not its owner.
  it.each(['alice', 'bob', 'mallory', 'carol'])(
    'DELETE of a member is refused for %s, who is not a platform admin, and the table is unchanged',
    async caller => {
      await expectRefused(caller, REMOVAL);
    },
  );

  it('names what revokes portal access: the tenant_members row, removed by a platform admin', async () => {
    const base = await startApp();
    const res = await fetch(`${base}/tenants/labs/members/bob`, {
      method: 'DELETE',
      headers: { 'x-test-caller': 'alice' },
    });
    expect(res.status).toBe(405);
    const { error } = await res.json();
    expect(error).toContain(
      'Removing an entry does not revoke portal access by itself',
    );
    expect(error).toContain('platform admin');
    expect(error).toContain('tenant_members row');
    expect(error).toContain('DELETE /tenants/<tenant>/members/<userId>');
    expect(error).toContain('platform admins only');
  });

  describe('a platform admin removes a member', () => {
    const remove = (base: string, route: string, caller = 'root') =>
      fetch(`${base}${route}`, {
        method: 'DELETE',
        headers: { 'x-test-caller': caller },
      });

    it('deletes exactly that row and says the sync re-adds a member still in the file', async () => {
      const base = await startApp();
      const before = await rows();
      expect(before).toHaveLength(SEEDED);

      const res = await remove(base, '/tenants/labs/members/bob');

      expect(res.status).toBe(200);
      const answer = await res.json();
      expect(answer.removed).toEqual({ tenantName: 'labs', userId: 'bob' });
      expect(answer.message).toBe(MEMBER_REMOVED_RESYNC_NOTE);
      expect(answer.message).toContain('the next sync adds the row back');
      expect(answer.message).toContain(
        'platform-gitops/tenants/<tenant>/values.yaml',
      );
      expect(answer.managedIn).toBe(MEMBERS_SOURCE_OF_TRUTH);
      // bob's row in labs is gone; his row in shop and everyone else stay.
      expect(await rows()).toEqual(
        before.filter(
          (r: any) => !(r.tenant_name === 'labs' && r.user_id === 'bob'),
        ),
      );
      expect(await rows()).toHaveLength(SEEDED - 1);
      expect(
        (await rows()).some(
          (r: any) => r.tenant_name === 'shop' && r.user_id === 'bob',
        ),
      ).toBe(true);
    });

    it('takes the member list and the role away from the removed member', async () => {
      const base = await startApp();
      expect((await remove(base, '/tenants/labs/members/bob')).status).toBe(200);
      const list = await fetch(`${base}/tenants/labs/members`, {
        headers: { 'x-test-caller': 'bob' },
      });
      expect(list.status).toBe(403);
    });

    it('logs who removed whom', async () => {
      const base = await startApp();
      expect((await remove(base, '/tenants/labs/members/bob')).status).toBe(200);
      const lines = refusalLog!.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes('removed member'));
      expect(lines).toEqual([
        expect.stringContaining(
          'Platform admin root removed member "bob" of tenant "labs"',
        ),
      ]);
    });

    it('matches the stored lowercase id when the caller sends another case', async () => {
      const base = await startApp();
      const res = await remove(base, '/tenants/labs/members/BoB');
      expect(res.status).toBe(200);
      expect((await res.json()).removed).toEqual({
        tenantName: 'labs',
        userId: 'bob',
      });
      expect(await rows()).toHaveLength(SEEDED - 1);
    });

    // Nothing deleted is not a revocation: a wrong tenant or a wrong id must
    // not read as success, and must not touch the member's other rows.
    it.each([
      ['/tenants/labs/members/nobody'],
      ['/tenants/nosuch/members/bob'],
      ['/tenants/labs/members/root'],
    ])('answers 404 for %s and removes nothing', async route => {
      const base = await startApp();
      const before = await rows();
      const res = await remove(base, route);
      expect(res.status).toBe(404);
      const answer = await res.json();
      expect(answer.code).toBe('member_not_found');
      expect(answer.error).toContain('nothing was removed');
      expect(answer.removed).toBeUndefined();
      expect(await rows()).toEqual(before);
    });

    it('does not last when the member is still in the file: the next sync adds the row back', async () => {
      const base = await startApp();
      const before = await rows();
      expect((await remove(base, '/tenants/labs/members/bob')).status).toBe(200);
      // What TenantSync does on its next pass for an entry still in values.yaml.
      await memberStore!.seedMember('labs', {
        userId: 'bob',
        role: 'developer',
        catalogKey: 'login',
      });
      expect(await rows()).toEqual(before);
    });

    it('keeps the audit line on one log line when the member id carries a newline', async () => {
      const base = await startApp();
      const res = await remove(
        base,
        '/tenants/labs/members/x%0A%5Btenant-backend%5D%20forged',
      );
      expect(res.status).toBe(404);
      const lines = refusalLog!.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes('asked to remove'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toMatch(/[\r\n]/);
      expect(lines[0]).toContain('"x\\n[tenant-backend] forged"');
    });

    // A failed delete is not a removal: 500, never the 200 or the 404.
    it('answers 500 and reports no removal when the delete fails', async () => {
      const base = await startApp();
      const before = await rows();
      jest
        .spyOn(memberStore!, 'removeMember')
        .mockRejectedValueOnce(new Error('db down'));
      const res = await remove(base, '/tenants/labs/members/bob');
      expect(res.status).toBe(500);
      expect((await res.json()).removed).toBeUndefined();
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringContaining('Removing member "bob" of tenant "labs"'),
      );
      expect(await rows()).toEqual(before);
    });
  });

  it('keeps the refusal on one log line when the tenant name carries a newline', async () => {
    const base = await startApp();
    const res = await fetch(
      `${base}/tenants/labs%0A%5Btenant-backend%5D%20forged/members`,
      {
        method: 'POST',
        headers: {
          'x-test-caller': 'alice',
          'content-type': 'application/json',
        },
        body: '{}',
      },
    );
    expect(res.status).toBe(405);
    const lines = refusalLog!.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('member change on tenant'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n]/);
    expect(lines[0]).toContain('"labs\\n[tenant-backend] forged"');
  });

  it('still answers 401, not the refusal, to a caller with no credentials', async () => {
    const base = await startApp();
    for (const [method, route] of [...WRITES, REMOVAL]) {
      const res = await fetch(`${base}${route}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'DELETE' ? undefined : '{}',
      });
      expect(res.status).toBe(401);
    }
    expect(await rows()).toHaveLength(SEEDED);
  });

  it('still lists the members for a member and for an admin', async () => {
    const base = await startApp();
    for (const caller of ['bob', 'root']) {
      const res = await fetch(`${base}/tenants/labs/members`, {
        headers: { 'x-test-caller': caller },
      });
      expect(res.status).toBe(200);
      const { members } = await res.json();
      expect(
        members.map((m: any) => [m.userId, m.role, m.invitedBy]),
      ).toEqual([
        ['alice', 'owner', 'system'],
        ['bob', 'developer', 'system'],
      ]);
    }
  });

  it('still refuses the member list to a non-member', async () => {
    const base = await startApp();
    const res = await fetch(`${base}/tenants/labs/members`, {
      headers: { 'x-test-caller': 'mallory' },
    });
    expect(res.status).toBe(403);
  });

  it("still reports the caller's own tenant and role", async () => {
    const base = await startApp();
    const res = await fetch(`${base}/me/tenant`, {
      headers: { 'x-test-caller': 'bob' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.role).toBe('developer');
    expect(body.tenants).toEqual([
      { tenantName: 'labs', role: 'developer' },
      { tenantName: 'shop', role: 'viewer' },
    ]);
  });
});
