import { ConfigReader } from '@backstage/config';
import {
  startTestBackend,
  mockServices,
  mockCredentials,
} from '@backstage/backend-test-utils';
import {
  readWorkItemsConfig,
  registerAuthPolicies,
  workItemsPlugin,
} from './plugin';

describe('work-items auth policies', () => {
  it('exposes only /health as unauthenticated', () => {
    const calls: Array<{ path: string; allow: string }> = [];
    registerAuthPolicies({ addAuthPolicy: p => calls.push(p) });
    expect(calls).toEqual([{ path: '/health', allow: 'unauthenticated' }]);
  });
});

describe('readWorkItemsConfig', () => {
  it('defaults to actions disabled, no token no mctl-api default', () => {
    expect(readWorkItemsConfig(new ConfigReader({}))).toEqual({
      api: { error: 'workItems.baseUrl is required and unset' },
      surfaceToken: undefined,
      actionsEnabled: false,
      executionCanvasUrlTemplate: undefined,
    });
  });

  it('never falls back to the admin API token', () => {
    const cfg = readWorkItemsConfig(
      new ConfigReader({
        customDomains: { token: 'admin-token' },
        mctlApi: { token: 'admin-token' },
      }),
    );
    expect(cfg.surfaceToken).toBeUndefined();
    expect(JSON.stringify(cfg)).not.toContain('admin-token');
  });

  it('reads the surface token and the flag only from workItems', () => {
    const cfg = readWorkItemsConfig(
      new ConfigReader({ workItems: { baseUrl: 'https://x', surfaceToken: 'sp', actionsEnabled: true } }),
    );
    expect(cfg).toMatchObject({ api: { baseUrl: 'https://x' }, surfaceToken: 'sp', actionsEnabled: true });
  });
});

// A bad token next to a missing URL must not abort init: that would stop the
// whole backend instead of disabling this plugin.
describe('work-items without workItems.baseUrl', () => {
  it('answers 503 even when another work-items key is invalid', async () => {
    const { server } = await startTestBackend({
      features: [
        workItemsPlugin,
        mockServices.rootConfig.factory({
          data: { workItems: { surfaceToken: '' } },
        }),
      ],
    });
    const response = await fetch(
      `http://localhost:${server.port()}/api/work-items/work-items/wi_1`,
      { headers: { authorization: mockCredentials.user.header() } },
    );
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe('work_items_unconfigured');
  });
});
