import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { proposalsPlugin } from './plugin';

// A signed-in user must never get a bare 404 for the list: with no routes the
// page showed "HTTP 404" and nothing said why (mctl-portal#241).
describe('proposalsPlugin without mctl.proposals config', () => {
  it('answers the list route with the reason', async () => {
    const { server } = await startTestBackend({
      features: [proposalsPlugin, mockServices.rootConfig.factory({ data: {} })],
    });
    try {
      const res = await fetch(
        `http://localhost:${server.port()}/api/proposals/proposals`,
        { headers: { Authorization: mockCredentials.user.header() } },
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'Proposals are not configured on this portal',
        code: 'not_configured',
      });
    } finally {
      await server.stop();
    }
  });
});
