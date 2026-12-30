import { screen } from '@testing-library/react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { EntityResourceUsageCard } from './EntityResourceUsageCard';

const render = async (annotations: Record<string, string>) => {
  const fetch = jest.fn(async (url: string) => ({
    ok: true,
    json: async () =>
      url.includes('/pods')
        ? { pods: [] }
        : { namespace: 'labs', quota: {}, liveUsage: null },
  }));
  await renderInTestApp(
    <TestApiProvider
      apis={[
        [discoveryApiRef, { getBaseUrl: async () => 'http://usage' }],
        [fetchApiRef, { fetch: fetch as any }],
      ]}
    >
      <EntityProvider
        entity={{
          apiVersion: 'backstage.io/v1alpha1',
          kind: 'Component',
          metadata: { name: 'a', annotations },
        }}
      >
        <EntityResourceUsageCard />
      </EntityProvider>
    </TestApiProvider>,
  );
  return fetch;
};

const namespace = { 'backstage.io/kubernetes-namespace': 'labs' };

it('asks only for the pods of the service release', async () => {
  const fetch = await render({
    ...namespace,
    'backstage.io/kubernetes-label-selector':
      'app.kubernetes.io/instance=labs-a',
  });
  expect(await screen.findByText('Pods of this service')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith(
    'http://usage/namespaces/labs/pods?instance=labs-a',
  );
});

it('says the list is the whole namespace without a selector', async () => {
  const fetch = await render(namespace);
  expect(
    await screen.findByText('All pods in the namespace'),
  ).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('http://usage/namespaces/labs/pods');
});
