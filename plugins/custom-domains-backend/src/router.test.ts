import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import * as fs from 'fs';
import * as path from 'path';
import type { Knex } from 'knex';
import { authorizeForTeam, createRouter, isWorkflowCaller, resolveCallerId, RouterOptions } from './router';
import { MctlApiError } from './mctlApiClient';

// Mirrors getTenantMember's real query shape: db('tenant_members')
// [.withSchema(...) on Postgres].where({ tenant_name, user_id }).first()
function fakeDb(memberships: Record<string, { role: string }>): Knex {
  const db = jest.fn((_table: string) => {
    const builder: any = {
      withSchema: jest.fn().mockReturnThis(),
      where(cond: { tenant_name: string; user_id: string }) {
        builder._cond = cond;
        return builder;
      },
      async first() {
        const key = `${builder._cond.tenant_name}:${builder._cond.user_id}`;
        const role = memberships[key]?.role;
        return role
          ? { tenant_name: builder._cond.tenant_name, user_id: builder._cond.user_id, role }
          : undefined;
      },
    };
    return builder;
  });
  return db as unknown as Knex;
}

// Pins the express-promise-router contract: getTenantMember/isAdminUser
// (authorizeForTeam) hit this db and are awaited outside any try/catch on
// every route. Under plain express.Router, a rejection here (a dropped
// Knex pool connection, a query timeout) hangs the request with no
// response written and raises an unhandled rejection at the process
// level — this fakeDb reproduces that failure so a test can assert the
// router actually forwards it to a response instead.
function rejectingDb(): Knex {
  const db = jest.fn(() => ({
    withSchema: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    first: jest.fn().mockRejectedValue(new Error('connection terminated unexpectedly')),
  }));
  return db as unknown as Knex;
}

// authorizeForTeam gates every /domains* route below. This exercises the
// admin bypass and the case-mismatch handling directly, without any
// Express req/res.
describe('authorizeForTeam', () => {
  it('grants an admins-tenant owner access to a team they are not a member of', async () => {
    const db = fakeDb({ 'admins:alice': { role: 'owner' } });
    const result = await authorizeForTeam(db, false, 'alice', 'acme', 'read');
    expect(result).toEqual({ ok: true });
  });

  it('grants a genuine team member access', async () => {
    const db = fakeDb({ 'acme:carol': { role: 'viewer' } });
    const result = await authorizeForTeam(db, false, 'carol', 'acme', 'read');
    expect(result).toEqual({ ok: true });
  });

  it('denies a non-admin who is not a member of the team', async () => {
    const db = fakeDb({});
    const result = await authorizeForTeam(db, false, 'bob', 'acme', 'read');
    expect(result).toEqual({
      ok: false,
      status: 403,
      error: "Access denied: not a member of team 'acme'",
    });
  });

  it('resolves a case-mismatched userId against a lowercase stored user_id (T10)', async () => {
    // GitHub login 'Alice' vs. tenant_members.user_id 'alice'.
    const db = fakeDb({ 'acme:alice': { role: 'viewer' } });
    const result = await authorizeForTeam(db, false, 'Alice', 'acme', 'read');
    expect(result).toEqual({ ok: true });
  });
});

describe('resolveCallerId', () => {
  it('returns the userId extracted from ownershipEntityRefs', async () => {
    const httpAuth = { credentials: jest.fn().mockResolvedValue({ principal: 'user' }) } as any;
    const userInfo = {
      getUserInfo: jest.fn().mockResolvedValue({ ownershipEntityRefs: ['user:default/alice'] }),
    } as any;
    const result = await resolveCallerId({} as any, httpAuth, userInfo);
    expect(result).toEqual({ userId: 'alice' });
  });

  it('returns 401 when no valid user credential is present', async () => {
    const httpAuth = { credentials: jest.fn().mockRejectedValue(new Error('no creds')) } as any;
    const userInfo = { getUserInfo: jest.fn() } as any;
    const result = await resolveCallerId({} as any, httpAuth, userInfo);
    expect(result).toEqual({ status: 401, error: 'Authentication required' });
  });

  it('returns 401 when the credential carries no user:default ownership ref', async () => {
    const httpAuth = { credentials: jest.fn().mockResolvedValue({ principal: 'user' }) } as any;
    const userInfo = {
      getUserInfo: jest.fn().mockResolvedValue({ ownershipEntityRefs: ['group:default/acme'] }),
    } as any;
    const result = await resolveCallerId({} as any, httpAuth, userInfo);
    expect(result).toEqual({ status: 401, error: 'Authentication required' });
  });
});

describe('isWorkflowCaller', () => {
  it('accepts the workflow external-access identity', async () => {
    const httpAuth = {
      credentials: jest.fn().mockResolvedValue({ principal: { type: 'service', subject: 'external:mctl-api' } }),
    } as any;
    expect(await isWorkflowCaller({} as any, httpAuth)).toBe(true);
  });

  it('accepts the bare configured subject form', async () => {
    const httpAuth = {
      credentials: jest.fn().mockResolvedValue({ principal: { type: 'service', subject: 'mctl-api' } }),
    } as any;
    expect(await isWorkflowCaller({} as any, httpAuth)).toBe(true);
  });

  it('rejects other backend plugins\' plugin-to-plugin credentials', async () => {
    const httpAuth = {
      credentials: jest.fn().mockResolvedValue({ principal: { type: 'service', subject: 'plugin:vault-secrets' } }),
    } as any;
    expect(await isWorkflowCaller({} as any, httpAuth)).toBe(false);
  });

  it('rejects a service credential with no subject', async () => {
    const httpAuth = { credentials: jest.fn().mockResolvedValue({ principal: 'service' }) } as any;
    expect(await isWorkflowCaller({} as any, httpAuth)).toBe(false);
  });

  it('rejects when no service credential is present', async () => {
    const httpAuth = { credentials: jest.fn().mockRejectedValue(new Error('no creds')) } as any;
    expect(await isWorkflowCaller({} as any, httpAuth)).toBe(false);
  });
});

// Full-router tests: gates T1-T9 end to end (case-mismatch T10 is covered
// directly above against authorizeForTeam). The data layer is now a
// DomainsClient (mctl-api gateway) rather than a local CustomDomainStore,
// injected the same way — a plain object of jest mocks via RouterOptions.
describe('createRouter tenant ownership gating', () => {
  let server: Server | undefined;

  const noopLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  };
  noopLogger.child.mockReturnValue(noopLogger);

  beforeEach(() => {
    noopLogger.info.mockClear();
    noopLogger.warn.mockClear();
    noopLogger.error.mockClear();
  });

  // Simulates httpAuth.credentials(): 'user' resolves only for allow:['user'],
  // 'service' only for allow:['service'], 'none' always rejects (anonymous).
  function makeHttpAuth(as: 'user' | 'service' | 'none') {
    return {
      credentials: jest.fn(async (_req: unknown, opts: { allow: string[] }) => {
        if (as !== 'none' && opts.allow.includes(as)) {
          // Service credentials carry the workflow's external-access
          // subject, matching what isWorkflowCaller's allowlist expects.
          return as === 'service'
            ? { principal: { type: 'service', subject: 'external:mctl-api' } }
            : { principal: as };
        }
        throw new Error('no matching credential');
      }),
    };
  }

  function makeUserInfo(userId: string | undefined) {
    return {
      getUserInfo: jest.fn().mockResolvedValue({
        ownershipEntityRefs: userId ? [`user:default/${userId}`] : [],
      }),
    };
  }

  function startApp(opts: {
    as: 'user' | 'service' | 'none';
    userId?: string;
    memberships?: Record<string, { role: string }>;
    domains?: Partial<Record<string, jest.Mock>>;
    db?: Knex;
  }): Promise<{ base: string; domains: Record<string, jest.Mock> }> {
    const domains = {
      list: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'new-id', status: 'pending' }),
      verify: jest.fn().mockResolvedValue({ verified: false, expected_record: 'x', expected_value: 'y' }),
      remove: jest.fn().mockResolvedValue({ status: 'deleted' }),
      ...opts.domains,
    };
    const options = {
      logger: noopLogger,
      domains,
      httpAuth: makeHttpAuth(opts.as),
      userInfo: makeUserInfo(opts.userId),
      db: opts.db ?? fakeDb(opts.memberships ?? {}),
      isPostgres: false,
    } as unknown as RouterOptions;
    const app = express();
    app.use(createRouter(options));
    return new Promise(resolve => {
      server = app.listen(0, () => {
        resolve({
          base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`,
          domains,
        });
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

  // T3: anonymous call rejected before any upstream call.
  it('rejects an anonymous GET /domains with 401 before any upstream call', async () => {
    const { base, domains } = await startApp({ as: 'none' });
    const res = await fetch(`${base}/domains?team=acme`);
    expect(res.status).toBe(401);
    expect(domains.list).not.toHaveBeenCalled();
  });

  // T1: member of team gets the unchanged response.
  it('allows a member of the team to list its domains (T1)', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'viewer' } },
    });
    const res = await fetch(`${base}/domains?team=acme`);
    expect(res.status).toBe(200);
    expect(domains.list).toHaveBeenCalledWith('acme', undefined);
  });

  // T2: authenticated non-member is denied without an upstream call.
  it('denies a non-member GET /domains with 403 (T2)', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'bob',
      memberships: { 'other-co:bob': { role: 'viewer' } },
    });
    const res = await fetch(`${base}/domains?team=acme`);
    expect(res.status).toBe(403);
    expect(domains.list).not.toHaveBeenCalled();
  });

  // T4: admins-tenant owner succeeds without an acme membership row.
  it('allows an admins-tenant owner to list a team they do not belong to (T4)', async () => {
    const { base } = await startApp({
      as: 'user',
      userId: 'alice',
      memberships: { 'admins:alice': { role: 'owner' } },
    });
    const res = await fetch(`${base}/domains?team=acme`);
    expect(res.status).toBe(200);
  });

  // T5: non-member POST is denied and nothing is created upstream.
  it('denies POST /domains from a non-member with 403 and no upstream create (T5)', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'bob',
      memberships: {},
    });
    const res = await fetch(`${base}/domains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: 'acme', service: 'web', domain: 'example.com' }),
    });
    expect(res.status).toBe(403);
    expect(domains.create).not.toHaveBeenCalled();
  });

  // POST /domains forwards actor as the authenticated caller, not anything
  // spoofable from the request body.
  it('forces the create actor to the authenticated caller regardless of the request body', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
    });
    const res = await fetch(`${base}/domains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        team: 'acme',
        service: 'web',
        domain: 'example.com',
        created_by: 'someone-else',
      }),
    });
    expect(res.status).toBe(201);
    expect(domains.create).toHaveBeenCalledWith(
      expect.objectContaining({ team: 'acme', service: 'web', domain: 'example.com', actor: 'carol' }),
    );
  });

  // A JSON body can hand `team` any shape, unlike a query param (which
  // Express's parser already guarantees is a string or undefined). An
  // array value for `team` would otherwise reach authorizeForTeam's Knex
  // `.where({ tenant_name: team, ... })` unvalidated — reject it (and any
  // non-string field) with 400 before authorizeForTeam or the upstream
  // create ever run.
  it('rejects a non-string team in the POST /domains body with 400, no upstream call', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
    });
    const res = await fetch(`${base}/domains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: ['acme', 'victim-team'], service: 'web', domain: 'example.com' }),
    });
    expect(res.status).toBe(400);
    expect(domains.create).not.toHaveBeenCalled();
  });

  it('rejects a non-string service or domain in the POST /domains body with 400, no upstream call', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
    });
    const res = await fetch(`${base}/domains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: 'acme', service: { $ne: null }, domain: 42 }),
    });
    expect(res.status).toBe(400);
    expect(domains.create).not.toHaveBeenCalled();
  });

  // T6: non-member verify is denied; no upstream verify call happens.
  it('denies POST /domains/:id/verify from a non-member with 403 (T6)', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'bob',
      memberships: { 'other-co:bob': { role: 'viewer' } },
    });
    const res = await fetch(`${base}/domains/d1/verify?team=acme`, { method: 'POST' });
    expect(res.status).toBe(403);
    expect(domains.verify).not.toHaveBeenCalled();
  });

  // Roles: the plugin calls mctl-api with its own credential, so this route
  // check is the only place the caller's role is applied.
  it.each`
    role          | action      | status | call
    ${'viewer'}   | ${'list'}   | ${200} | ${'list'}
    ${'viewer'}   | ${'add'}    | ${403} | ${'create'}
    ${'viewer'}   | ${'verify'} | ${403} | ${'verify'}
    ${'viewer'}   | ${'delete'} | ${403} | ${'remove'}
    ${'developer'} | ${'add'}    | ${201} | ${'create'}
    ${'developer'} | ${'verify'} | ${200} | ${'verify'}
    ${'developer'} | ${'delete'} | ${403} | ${'remove'}
    ${'owner'}    | ${'add'}    | ${201} | ${'create'}
    ${'owner'}    | ${'verify'} | ${200} | ${'verify'}
    ${'owner'}    | ${'delete'} | ${200} | ${'remove'}
    ${'unknown'}  | ${'add'}    | ${403} | ${'create'}
    ${'unknown'}  | ${'delete'} | ${403} | ${'remove'}
  `('answers $status to role $role for $action', async ({ role, action, status, call }) => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role } },
      domains: { list: jest.fn().mockResolvedValue([{ id: 'd1', team: 'acme' }]) },
    });
    const requests: Record<string, [string, RequestInit?]> = {
      list: ['/domains?team=acme'],
      add: [
        '/domains',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ team: 'acme', service: 'web', domain: 'example.org' }),
        },
      ],
      verify: ['/domains/d1/verify?team=acme', { method: 'POST' }],
      delete: ['/domains/d1?team=acme', { method: 'DELETE' }],
    };
    const [route, init] = requests[action];
    const res = await fetch(`${base}${route}`, init);
    expect(res.status).toBe(status);
    expect(domains[call]).toHaveBeenCalledTimes(status < 300 ? 1 : 0);
  });

  it('lets an admins-tenant owner delete a domain of a team they are not in', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'alice',
      memberships: { 'admins:alice': { role: 'owner' } },
      domains: { list: jest.fn().mockResolvedValue([{ id: 'd1', team: 'acme' }]) },
    });
    const res = await fetch(`${base}/domains/d1?team=acme`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(domains.remove).toHaveBeenCalledWith('d1', 'acme');
  });

  // T7: own-tenant delete flow is unchanged, once the id genuinely appears
  // in that team's own domain list (the ownership check added below).
  it('allows a member to delete their own tenant domain (T7)', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: { list: jest.fn().mockResolvedValue([{ id: 'd1', team: 'acme' }]) },
    });
    const res = await fetch(`${base}/domains/d1?team=acme`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(domains.remove).toHaveBeenCalledWith('d1', 'acme');
  });

  // T8: a nonexistent id surfaces mctl-api's own 404 unchanged, once the
  // ownership check itself has already been satisfied (the id is genuinely
  // in the caller's team's list, but mctl-api rejects the delete anyway —
  // e.g. a race where it was already removed).
  it('returns 404 for DELETE of a nonexistent id, per mctl-api\'s own 404 (T8)', async () => {
    const { base } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: {
        list: jest.fn().mockResolvedValue([{ id: 'missing', team: 'acme' }]),
        remove: jest.fn().mockRejectedValue(new MctlApiError(404, 'domain not found')),
      },
    });
    const res = await fetch(`${base}/domains/missing?team=acme`, { method: 'DELETE' });
    expect(res.status).toBe(404);
  });

  // Cross-tenant IDOR guard: a genuine member of the team they name must
  // still be denied when the id in the URL belongs to a different team's
  // domain. Before this check, authorizeForTeam only proved the caller
  // belongs to the team they *named* — not that they may touch this
  // specific id — and mctl-api's own ?team= check cannot be relied on to
  // catch the mismatch, because this plugin's bearer token is an
  // admin-tier service credential that clears mctl-api's per-team check
  // entirely (see MctlApiDomainsClient's doc comment on `verify`/`remove`).
  it('denies DELETE of an id that does not belong to the caller-supplied team, even for a genuine member of that team', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      // carol really is a member of acme, but acme's own domain list does
      // not contain 'team-b-domain' — it belongs to some other team.
      domains: { list: jest.fn().mockResolvedValue([{ id: 'd1', team: 'acme' }]) },
    });
    const res = await fetch(`${base}/domains/team-b-domain?team=acme`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(domains.remove).not.toHaveBeenCalled();
  });

  it('denies verify of an id that does not belong to the caller-supplied team, even for a genuine member of that team', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: { list: jest.fn().mockResolvedValue([{ id: 'd1', team: 'acme' }]) },
    });
    const res = await fetch(`${base}/domains/team-b-domain/verify?team=acme`, { method: 'POST' });
    expect(res.status).toBe(404);
    expect(domains.verify).not.toHaveBeenCalled();
  });

  // Regression for the P1 the ownership check itself introduced: the
  // domainBelongsToTeam call must be inside the try/catch, not above it, so
  // a rejection from domains.list is mapped to a 502 by
  // respondToDomainsError rather than left for the router to forward
  // unhandled. This is belt-and-suspenders with the express-promise-router
  // swap below (which guarantees a response even for an await NOT wrapped
  // in a local try/catch) — the two protections are independent, and this
  // test would still fail without the try/catch even under
  // express-promise-router, because an unhandled rejection there reaches
  // Express's generic error handler, not this route's own 502 JSON body.
  it('returns 502 (not a hang/unhandled rejection) when the ownership check itself fails upstream on verify', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: { list: jest.fn().mockRejectedValue(new MctlApiError(502, 'mctl-api upstream error 500 at /api/v1/domains')) },
    });
    const res = await fetch(`${base}/domains/d1/verify?team=acme`, { method: 'POST' });
    expect(res.status).toBe(502);
    expect(domains.verify).not.toHaveBeenCalled();
  });

  it('returns 502 (not a hang/unhandled rejection) when the ownership check itself fails upstream on delete', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: { list: jest.fn().mockRejectedValue(new MctlApiError(502, 'mctl-api upstream error 500 at /api/v1/domains')) },
    });
    const res = await fetch(`${base}/domains/d1?team=acme`, { method: 'DELETE' });
    expect(res.status).toBe(502);
    expect(domains.remove).not.toHaveBeenCalled();
  });

  // Same workflow tier applies to GET /domains per the reviewed proposal
  // decision (wft-add-custom-domain.yaml historically called this route).
  it('allows a service credential to list domains without tenant membership', async () => {
    const { base } = await startApp({ as: 'service', memberships: {} });
    const res = await fetch(`${base}/domains?team=acme`);
    expect(res.status).toBe(200);
  });

  it('denies a non-member user deleting another tenant domain even with an explicit ?team=', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'bob',
      memberships: { 'other-co:bob': { role: 'viewer' } },
    });
    const res = await fetch(`${base}/domains/d1?team=acme`, { method: 'DELETE' });
    expect(res.status).toBe(403);
    expect(domains.remove).not.toHaveBeenCalled();
  });

  it('rejects verify/delete missing the now-required team query param with 400, no upstream call', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
    });
    const verifyRes = await fetch(`${base}/domains/d1/verify`, { method: 'POST' });
    expect(verifyRes.status).toBe(400);
    const deleteRes = await fetch(`${base}/domains/d1`, { method: 'DELETE' });
    expect(deleteRes.status).toBe(400);
    expect(domains.verify).not.toHaveBeenCalled();
    expect(domains.remove).not.toHaveBeenCalled();
  });

  // T5 (upstream failure gating, distinct from the T5 gating test above):
  // an upstream 5xx/network failure on GET /domains must surface as a
  // readable 502, never a silent 200 with an empty array.
  it('returns 502 (not 200 with an empty array) when mctl-api fails on GET /domains', async () => {
    const { base } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: { list: jest.fn().mockRejectedValue(new MctlApiError(502, 'mctl-api upstream error 500 at /api/v1/domains')) },
    });
    const res = await fetch(`${base}/domains?team=acme`);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toContain('mctl-api');
  });

  it('returns 502 when the upstream call throws a plain (non-MctlApiError) failure', async () => {
    const { base } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: { list: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) },
    });
    const res = await fetch(`${base}/domains?team=acme`);
    expect(res.status).toBe(502);
  });

  // T6: a 409 from mctl-api on POST /domains reaches the caller as 409 with
  // mctl-api's own message, not collapsed into a generic 500.
  it('surfaces an upstream 409 on POST /domains as 409 with mctl-api\'s message', async () => {
    const { base } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: {
        create: jest.fn().mockRejectedValue(new MctlApiError(409, 'mctl-api 409 at /api/v1/domains: domain already registered')),
      },
    });
    const res = await fetch(`${base}/domains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: 'acme', service: 'web', domain: 'example.com' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('domain already registered');
  });

  // A MctlApiError in the 400-499 range reflects a client-caused condition
  // (a conflict, a validation failure), not a platform problem — it belongs
  // at `warn`, not `error`, so alerting on `error`-level logs does not page
  // on-call for something no operator can act on.
  it('logs an upstream 409 at warn, not error', async () => {
    const { base } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: {
        create: jest.fn().mockRejectedValue(new MctlApiError(409, 'mctl-api 409 at /api/v1/domains: domain already registered')),
      },
    });
    const res = await fetch(`${base}/domains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: 'acme', service: 'web', domain: 'example.com' }),
    });
    expect(res.status).toBe(409);
    expect(noopLogger.warn).toHaveBeenCalledTimes(1);
    expect(noopLogger.error).not.toHaveBeenCalled();
  });

  // A MctlApiError with a 502 status (or any 5xx-class collapse) reflects an
  // upstream/platform problem and belongs at `error`.
  it('logs an upstream 502 at error, not warn', async () => {
    const { base } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
      domains: {
        create: jest.fn().mockRejectedValue(new MctlApiError(502, 'mctl-api upstream error 500 at /api/v1/domains')),
      },
    });
    const res = await fetch(`${base}/domains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: 'acme', service: 'web', domain: 'example.com' }),
    });
    expect(res.status).toBe(502);
    expect(noopLogger.error).toHaveBeenCalledTimes(1);
    expect(noopLogger.warn).not.toHaveBeenCalled();
  });

  // Express 4's default `qs` query parser can hand `service` an array
  // (repeated ?service=a&service=b) rather than a string or undefined.
  it('rejects a non-string ?service= on GET /domains with 400, no upstream call', async () => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      memberships: { 'acme:carol': { role: 'owner' } },
    });
    const res = await fetch(`${base}/domains?team=acme&service=a&service=b`);
    expect(res.status).toBe(400);
    expect(domains.list).not.toHaveBeenCalled();
  });

  // T7 (activate retirement): the route stays registered but always answers
  // 410 and never reaches the domains client, for either caller tier.
  it.each(['user', 'service'] as const)(
    'POST /domains/:id/activate is retired (410, no client call) for a %s caller',
    async as => {
      const { base, domains } = await startApp({
        as,
        userId: as === 'user' ? 'carol' : undefined,
        memberships: as === 'user' ? { 'acme:carol': { role: 'owner' } } : {},
      });
      const res = await fetch(`${base}/domains/d1/activate`, { method: 'POST' });
      expect(res.status).toBe(410);
      expect(domains.list).not.toHaveBeenCalled();
      expect(domains.create).not.toHaveBeenCalled();
      expect(domains.verify).not.toHaveBeenCalled();
      expect(domains.remove).not.toHaveBeenCalled();
    },
  );

  // Pins the express-promise-router contract itself, not just the
  // domainBelongsToTeam try/catch above. authorizeForTeam and
  // resolveCallerId hit this db and are awaited outside any try/catch on
  // every route — under plain express.Router (Express 4), a rejection
  // there hangs the request with no response and raises an unhandled
  // rejection at the process level, rather than reaching Express's default
  // error handler. This test fails by timing out if router.ts's
  // `Router_()` (express-promise-router) is reverted to plain
  // `Router()`, which is exactly the regression claude-review flagged:
  // every other fix in this PR shipped with a test that fails for the
  // right reason, and this swap did not until now.
  it.each([
    { label: 'GET /domains', method: 'GET' as const, path: '/domains?team=acme', body: undefined },
    { label: 'DELETE /domains/:id', method: 'DELETE' as const, path: '/domains/d1?team=acme', body: undefined },
    {
      label: 'POST /domains',
      method: 'POST' as const,
      path: '/domains',
      body: JSON.stringify({ team: 'acme', service: 'web', domain: 'example.com' }),
    },
    {
      label: 'POST /domains/:id/verify',
      method: 'POST' as const,
      path: '/domains/d1/verify?team=acme',
      body: undefined,
    },
  ])('answers 500 rather than hanging when the membership lookup itself rejects ($label)', async ({ method, path: route, body }) => {
    const { base, domains } = await startApp({
      as: 'user',
      userId: 'carol',
      db: rejectingDb(),
    });
    const res = await fetch(`${base}${route}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body,
    });
    expect(res.status).toBe(500);
    expect(domains.list).not.toHaveBeenCalled();
    expect(domains.create).not.toHaveBeenCalled();
    expect(domains.verify).not.toHaveBeenCalled();
    expect(domains.remove).not.toHaveBeenCalled();
  });
});

// T8 (guard): pins that the store-backed implementation (Node's dns module,
// the custom_domains table) is fully gone from this plugin's source, not
// just from the files this change happened to touch.
describe('gateway migration guard (T8)', () => {
  const srcDir = path.join(__dirname);

  function readAllSources(): string {
    return fs
      .readdirSync(srcDir)
      .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map(f => fs.readFileSync(path.join(srcDir, f), 'utf8'))
      .join('\n');
  }

  it('never imports Node\'s dns module', () => {
    expect(readAllSources()).not.toMatch(/from ['"]dns['"]/);
  });

  it('never references the retired custom_domains table', () => {
    expect(readAllSources()).not.toContain('custom_domains');
  });
});
