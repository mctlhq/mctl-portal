import { screen } from '@testing-library/react';
import { discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { ProposalsListPage } from './ProposalsListPage';

const render = async (status: number, body: unknown) => {
  const fetch = jest.fn(
    async (_url: string) =>
      ({
        ok: status < 400,
        status,
        statusText: '',
        headers: { get: () => 'application/json' },
        json: async () => body,
        clone() {
          return this;
        },
      }) as unknown as Response,
  );
  await renderInTestApp(
    <TestApiProvider
      apis={[
        [discoveryApiRef, { getBaseUrl: async () => 'http://portal/api/proposals' }],
        [fetchApiRef, { fetch: fetch as unknown as typeof globalThis.fetch }],
      ]}
    >
      <ProposalsListPage />
    </TestApiProvider>,
  );
  return fetch;
};

describe('ProposalsListPage', () => {
  it('lists what the list endpoint returns', async () => {
    const fetch = await render(200, {
      proposals: [{ service: 'mctl-api', slug: 'issue-1', status: 'proposed' }],
    });
    expect(await screen.findByText('issue-1')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith('http://portal/api/proposals/proposals');
  });

  it.each([
    ['a backend without the route', 404, {}],
    [
      'a backend without the config',
      503,
      { error: 'Proposals are not configured on this portal', code: 'not_configured' },
    ],
  ])('explains %s instead of an HTTP error', async (_name, status, body) => {
    await render(status, body);
    expect(await screen.findByText('Proposals are not available')).toBeInTheDocument();
    expect(screen.queryByText(`HTTP ${status}`)).not.toBeInTheDocument();
  });

  it('still reports any other failure as an error', async () => {
    await render(500, { error: 'GitHub API 502' });
    expect((await screen.findAllByText(/GitHub API 502/)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Proposals are not available')).not.toBeInTheDocument();
  });
});
