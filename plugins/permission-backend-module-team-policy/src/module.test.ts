import { AuthorizeResult, createPermission } from '@backstage/plugin-permission-common';
import { PolicyQuery, PolicyQueryUser, createConditionAuthorizer } from '@backstage/plugin-permission-node';
import { BackstageCredentials } from '@backstage/backend-plugin-api';
import { catalogConditions, permissionRules } from '@backstage/plugin-catalog-backend/alpha';
import {
  scaffolderActionConditions,
} from '@backstage/plugin-scaffolder-backend/alpha';
import { actionExecutePermission } from '@backstage/plugin-scaffolder-common/alpha';
import { TeamBasedPermissionPolicy } from './module';

// The exact same arm shape module.ts assembles for the global-admin-template
// condition, built from the same factory functions, so tests can assert
// presence/absence by deep-equality rather than reaching into serialization
// details of createCatalogConditionalDecision.
const adminTemplateArm = {
  allOf: [
    catalogConditions.isEntityKind({ kinds: ['Template'] }),
    catalogConditions.isEntityOwner({ claims: ['group:default/admins'] }),
    { not: catalogConditions.hasAnnotation({ annotation: 'mctl.me/admin-only' }) },
  ],
};

function catalogEntityPermission(
  name: string,
  action?: 'create' | 'read' | 'update' | 'delete',
) {
  return createPermission({
    name,
    attributes: action === undefined ? {} : { action },
    resourceType: 'catalog-entity',
  });
}

// Regression guard for the fail-open fixes in issue-81: the policy previously
// allowed (1) any request with no resolvable user, and (2) any non-catalog
// permission not otherwise handled. See platform-gitops/agents-state/
// mctl-portal/proposals/issue-81-team-policy-deny-requests-without-a-user/.

function fakeLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  };
}

function fakeUser(ownershipEntityRefs: string[]): PolicyQueryUser {
  const credentials: BackstageCredentials = {
    $$type: '@backstage/BackstageCredentials',
    principal: { type: 'user', userEntityRef: 'user:default/test' },
  } as BackstageCredentials;

  return {
    credentials,
    info: {
      userEntityRef: 'user:default/test',
      ownershipEntityRefs,
    },
  };
}

describe('TeamBasedPermissionPolicy', () => {
  it('denies a request with no resolvable user', async () => {
    const logger = fakeLogger();
    const policy = new TeamBasedPermissionPolicy(logger as any);

    const request: PolicyQuery = {
      permission: createPermission({ name: 'scaffolder.task.create', attributes: {} }),
    };

    const decision = await policy.handle(request, undefined);

    expect(decision).toEqual({ result: AuthorizeResult.DENY });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('scaffolder.task.create'),
    );
  });

  it('allows an admin-owner user for an arbitrary/unrecognized permission', async () => {
    const logger = fakeLogger();
    const policy = new TeamBasedPermissionPolicy(logger as any);

    const request: PolicyQuery = {
      permission: createPermission({ name: 'some.unrecognized.permission', attributes: {} }),
    };
    const user = fakeUser(['group:default/admins-owners']);

    const decision = await policy.handle(request, user);

    expect(decision).toEqual({ result: AuthorizeResult.ALLOW });
  });

  it('denies scaffolder.task.create for a viewer user', async () => {
    const logger = fakeLogger();
    const policy = new TeamBasedPermissionPolicy(logger as any);

    const request: PolicyQuery = {
      permission: createPermission({ name: 'scaffolder.task.create', attributes: {} }),
    };
    const user = fakeUser(['group:default/viewer-acme', 'group:default/acme']);

    const decision = await policy.handle(request, user);

    expect(decision).toEqual({ result: AuthorizeResult.DENY });
  });

  it('returns a conditional decision for a non-viewer member and a catalog-entity permission', async () => {
    const logger = fakeLogger();
    const policy = new TeamBasedPermissionPolicy(logger as any);

    const request: PolicyQuery = {
      permission: createPermission({
        name: 'catalog.entity.read',
        attributes: {},
        resourceType: 'catalog-entity',
      }),
    };
    const user = fakeUser(['group:default/acme']);

    const decision = await policy.handle(request, user);

    expect(decision.result).toBe(AuthorizeResult.CONDITIONAL);
  });

  it('allows a non-viewer member for a permission in ALLOWED_NON_CATALOG_PERMISSIONS', async () => {
    const logger = fakeLogger();
    const policy = new TeamBasedPermissionPolicy(logger as any);

    const request: PolicyQuery = {
      permission: createPermission({ name: 'kubernetes.resources.read', attributes: {} }),
    };
    const user = fakeUser(['group:default/acme']);

    const decision = await policy.handle(request, user);

    expect(decision).toEqual({ result: AuthorizeResult.ALLOW });
  });

  it('denies a non-viewer member for an arbitrary unrecognized non-catalog permission', async () => {
    const logger = fakeLogger();
    const policy = new TeamBasedPermissionPolicy(logger as any);

    const request: PolicyQuery = {
      permission: createPermission({ name: 'notifications.some.unknown.action', attributes: {} }),
    };
    const user = fakeUser(['group:default/acme']);

    const decision = await policy.handle(request, user);

    expect(decision).toEqual({ result: AuthorizeResult.DENY });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('notifications.some.unknown.action'),
    );
  });

  // The allowlist carries load-bearing reasoning (see the doc comment on
  // ALLOWED_NON_CATALOG_PERMISSIONS): each literal is there because a real,
  // in-use portal feature needs it. Assert every entry by name, so silently
  // dropping one — which would break that feature for every non-admin member
  // — fails here rather than in production. The deny cases pin the other
  // edge: names deliberately left out must stay out.
  describe('ALLOWED_NON_CATALOG_PERMISSIONS membership', () => {
    const ALLOWED = [
      'scaffolder.task.create',
      'scaffolder.task.read',
      'scaffolder.task.cancel',
      'scaffolder.template.parameter.read',
      'scaffolder.template.step.read',
      'kubernetes.resources.read',
      'kubernetes.clusters.read',
    ];

    // Deliberately absent: template.management is an admin operation,
    // kubernetes.proxy is held back until it shows up in the DENY warn logs,
    // and catalog.entity.create / catalog.location.read are basic (not
    // catalog-entity resource) permissions, so they land here and are denied.
    const DENIED = [
      'scaffolder.template.management',
      'kubernetes.proxy',
      'catalog.entity.create',
      'catalog.location.read',
    ];

    it.each(ALLOWED)('allows %s for a non-viewer member', async name => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const decision = await policy.handle(
        { permission: createPermission({ name, attributes: {} }) },
        fakeUser(['group:default/acme']),
      );
      expect(decision).toEqual({ result: AuthorizeResult.ALLOW });
    });

    it.each(DENIED)('denies %s for a non-viewer member', async name => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const decision = await policy.handle(
        { permission: createPermission({ name, attributes: {} }) },
        fakeUser(['group:default/acme']),
      );
      expect(decision).toEqual({ result: AuthorizeResult.DENY });
    });
  });

  it('denies a non-viewer member for catalog.location.create (a basic, not resource, permission)', async () => {
    const logger = fakeLogger();
    const policy = new TeamBasedPermissionPolicy(logger as any);

    const request: PolicyQuery = {
      permission: createPermission({ name: 'catalog.location.create', attributes: {} }),
    };
    const user = fakeUser(['group:default/acme']);

    const decision = await policy.handle(request, user);

    expect(decision).toEqual({ result: AuthorizeResult.DENY });
  });

  // Regression guard for issue-102: the global-admin-template arm previously
  // ignored the permission's action, letting any non-admin member delete or
  // refresh (update) shared platform templates via the API, and the viewer
  // gate only checked the scaffolder.* name prefix. See platform-gitops/
  // agents-state/mctl-portal/proposals/
  // issue-102-team-policy-any-member-can-delete-or-ref/.
  describe('issue-102: action-gated catalog-entity conditions', () => {
    const teamOwnershipArm = {
      allOf: [
        catalogConditions.isEntityKind({ kinds: ['Component', 'API', 'Resource'] }),
        catalogConditions.isEntityOwner({ claims: ['group:default/acme'] }),
      ],
    };

    it('T1: non-viewer non-admin + catalog.entity.delete does not include the global-admin-template arm', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.delete', 'delete'),
      };
      const user = fakeUser(['group:default/acme']);

      const decision: any = await policy.handle(request, user);

      expect(decision.result).toBe(AuthorizeResult.CONDITIONAL);
      expect(decision.conditions.anyOf).not.toContainEqual(adminTemplateArm);
    });

    it('T2: non-viewer non-admin + catalog.entity.refresh (action update) does not include the global-admin-template arm', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.refresh', 'update'),
      };
      const user = fakeUser(['group:default/acme']);

      const decision: any = await policy.handle(request, user);

      expect(decision.result).toBe(AuthorizeResult.CONDITIONAL);
      expect(decision.conditions.anyOf).not.toContainEqual(adminTemplateArm);
    });

    it('T3: non-viewer non-admin + catalog.entity.read still includes the global-admin-template arm', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.read', 'read'),
      };
      const user = fakeUser(['group:default/acme']);

      const decision: any = await policy.handle(request, user);

      expect(decision.result).toBe(AuthorizeResult.CONDITIONAL);
      expect(decision.conditions.anyOf).toContainEqual(adminTemplateArm);
    });

    it('T4: viewer + catalog.entity.delete is denied outright', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.delete', 'delete'),
      };
      const user = fakeUser(['group:default/viewer-acme', 'group:default/acme']);

      const decision = await policy.handle(request, user);

      expect(decision).toEqual({ result: AuthorizeResult.DENY });
    });

    it('T5: viewer + catalog.entity.refresh (action update) is denied outright', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.refresh', 'update'),
      };
      const user = fakeUser(['group:default/viewer-acme', 'group:default/acme']);

      const decision = await policy.handle(request, user);

      expect(decision).toEqual({ result: AuthorizeResult.DENY });
    });

    it('T6: viewer + catalog.entity.read remains conditional (unaffected)', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.read', 'read'),
      };
      const user = fakeUser(['group:default/viewer-acme', 'group:default/acme']);

      const decision = await policy.handle(request, user);

      expect(decision.result).toBe(AuthorizeResult.CONDITIONAL);
    });

    it('T7: non-viewer non-admin + catalog.entity.delete on entity owned by own team group is still permitted', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.delete', 'delete'),
      };
      const user = fakeUser(['group:default/acme']);

      const decision: any = await policy.handle(request, user);

      expect(decision.result).toBe(AuthorizeResult.CONDITIONAL);
      expect(decision.conditions.anyOf).toContainEqual(teamOwnershipArm);
    });

    it('T8: admin-owner + catalog.entity.delete on global admin template is allowed unconditionally', async () => {
      const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
      const request: PolicyQuery = {
        permission: catalogEntityPermission('catalog.entity.delete', 'delete'),
      };
      const user = fakeUser(['group:default/admins-owners']);

      const decision = await policy.handle(request, user);

      expect(decision).toEqual({ result: AuthorizeResult.ALLOW });
    });

    it('T9: catalog-entity permission with attributes.action absent entirely falls to the restrictive side', async () => {
      const logger = fakeLogger();
      const policy = new TeamBasedPermissionPolicy(logger as any);

      // Non-viewer, non-admin: admin-template arm must be absent.
      const nonViewerDecision: any = await policy.handle(
        { permission: catalogEntityPermission('catalog.entity.read') },
        fakeUser(['group:default/acme']),
      );
      expect(nonViewerDecision.result).toBe(AuthorizeResult.CONDITIONAL);
      expect(nonViewerDecision.conditions.anyOf).not.toContainEqual(adminTemplateArm);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('catalog.entity.read'),
      );

      // Viewer: denied outright, same as any other non-read action.
      const viewerDecision = await policy.handle(
        { permission: catalogEntityPermission('catalog.entity.read') },
        fakeUser(['group:default/viewer-acme', 'group:default/acme']),
      );
      expect(viewerDecision).toEqual({ result: AuthorizeResult.DENY });
    });
  });
});

// Exercise Backstage's real condition evaluator against provider-shaped
// entities; spec.owner on Group/User intentionally has no ownedBy relation.
describe('tenant identity catalog visibility', () => {
  const authorize = createConditionAuthorizer(Object.values(permissionRules));

  it.each(['Group', 'User'])('reads its own %s by declared owner, without exposing another tenant', async kind => {
    const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
    const decision = await policy.handle(
      { permission: catalogEntityPermission('catalog.entity.read', 'read') },
      fakeUser(['user:default/prn_test', 'group:default/acme']),
    );
    const entity = (owner?: string) => ({
      apiVersion: 'backstage.io/v1alpha1', kind,
      metadata: { name: kind === 'Group' ? 'acme' : 'prn_test', namespace: 'default' },
      spec: owner ? { owner } : {}, relations: [],
    });
    expect(authorize(decision, entity('group:default/acme'))).toBe(true);
    expect(authorize(decision, entity('group:default/other'))).toBe(false);
    expect(authorize(decision, entity())).toBe(false);
  });

  it.each(['update', 'delete'] as const)('does not broaden %s access using spec.owner', async action => {
    const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
    const decision = await policy.handle(
      { permission: catalogEntityPermission(`catalog.entity.${action}`, action) },
      fakeUser(['group:default/acme']),
    );
    expect(authorize(decision, {
      apiVersion: 'backstage.io/v1alpha1', kind: 'Group',
      metadata: { name: 'acme' }, spec: { owner: 'group:default/acme' }, relations: [],
    })).toBe(false);
  });
});

describe('viewer role detection and scaffolder denial', () => {
  const run = async (name: string, refs: string[]) =>
    new TeamBasedPermissionPolicy(fakeLogger() as any).handle(
      { permission: createPermission({ name, attributes: {} }) },
      fakeUser(refs),
    );
  const viewerRefs = ['group:default/viewer-acme', 'group:default/acme'];

  it.each([
    'scaffolder.task.create',
    'scaffolder.action.execute',
    'scaffolder.task.cancel',
  ])('denies %s for a pure viewer', async name => {
    expect(await run(name, viewerRefs)).toEqual({ result: AuthorizeResult.DENY });
  });

  it.each([
    'scaffolder.task.read',
    'scaffolder.template.parameter.read',
    'scaffolder.template.step.read',
  ])('keeps %s for a pure viewer', async name => {
    expect(await run(name, viewerRefs)).toEqual({ result: AuthorizeResult.ALLOW });
  });

  it('does not treat a viewer-in-one-tenant, developer-in-another user as a viewer', async () => {
    const mixed = [...viewerRefs, 'group:default/beta'];
    expect(await run('scaffolder.task.create', mixed)).toEqual({
      result: AuthorizeResult.ALLOW,
    });
    expect(await run('scaffolder.task.cancel', mixed)).toEqual({
      result: AuthorizeResult.ALLOW,
    });
  });

  it('treats a viewer in several tenants as a viewer', async () => {
    const refs = [...viewerRefs, 'group:default/viewer-beta', 'group:default/beta'];
    expect(await run('scaffolder.task.create', refs)).toEqual({
      result: AuthorizeResult.DENY,
    });
  });

  it('still denies catalog-entity delete for a pure viewer but not for a mixed user', async () => {
    const policy = new TeamBasedPermissionPolicy(fakeLogger() as any);
    const req = { permission: catalogEntityPermission('catalog.entity.delete', 'delete') };
    expect(await policy.handle(req, fakeUser(viewerRefs))).toEqual({
      result: AuthorizeResult.DENY,
    });
    const mixed: any = await policy.handle(
      req,
      fakeUser([...viewerRefs, 'group:default/beta']),
    );
    expect(mixed.result).toBe(AuthorizeResult.CONDITIONAL);
  });
});

describe('scaffolder action execution', () => {
  const run = (refs: string[]) =>
    new TeamBasedPermissionPolicy(fakeLogger() as any).handle(
      { permission: actionExecutePermission },
      fakeUser(refs),
    );
  const condition = (actionId: string) =>
    scaffolderActionConditions.hasActionId({ actionId });

  it('limits a member to the actions the platform templates use', async () => {
    expect(await run(['group:default/labs'])).toEqual({
      result: AuthorizeResult.CONDITIONAL,
      pluginId: 'scaffolder',
      resourceType: 'scaffolder-action',
      conditions: {
        anyOf: [
          condition('catalog:fetch'),
          condition('http:backstage:request'),
          condition('mctl:auth:requireTeamAccess'),
          condition('mctl:workflow:submit'),
        ],
      },
    });
  });

  it('denies a viewer outright', async () => {
    expect(
      await run(['group:default/labs', 'group:default/viewer-labs']),
    ).toEqual({ result: AuthorizeResult.DENY });
  });

  it('leaves an admin unrestricted', async () => {
    expect(await run(['group:default/admins-owners'])).toEqual({
      result: AuthorizeResult.ALLOW,
    });
  });

  it('denies the permission when it carries no resource type', async () => {
    const decision = await new TeamBasedPermissionPolicy(
      fakeLogger() as any,
    ).handle(
      {
        permission: createPermission({
          name: 'scaffolder.action.execute',
          attributes: {},
        }),
      },
      fakeUser(['group:default/labs']),
    );
    expect(decision).toEqual({ result: AuthorizeResult.DENY });
  });
});
