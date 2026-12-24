import { screen } from '@testing-library/react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import {
  discoveryApiRef,
  fetchApiRef,
  identityApiRef,
} from '@backstage/core-plugin-api';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { TeamManagementCard } from './TeamManagementCard';

// Membership is decided in mctl-gitops; the portal mirrors it. The card must
// offer no way to change it (mctl-portal#193), not even to the people the old
// card let manage members: the tenant's owner and a platform admin.

const entity = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Resource',
  metadata: {
    name: 'labs',
    annotations: { 'mctl.me/tenant-name': 'labs' },
  },
};

const members = [
  {
    tenantName: 'labs',
    userId: 'alice',
    role: 'owner',
    invitedAt: '2026-10-01T00:00:00Z',
    invitedBy: 'system',
  },
  {
    tenantName: 'labs',
    userId: 'bob',
    role: 'developer',
    invitedAt: '2026-10-02T00:00:00Z',
    invitedBy: 'system',
  },
];

async function renderCard(identity: {
  userEntityRef: string;
  ownershipEntityRefs: string[];
}) {
  const fetch = jest.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ members }),
      } as Response),
  );
  await renderInTestApp(
    <TestApiProvider
      apis={[
        [
          discoveryApiRef,
          {
            getBaseUrl: async () =>
              'https://portal.example.test/api/tenant-management',
          },
        ],
        [fetchApiRef, { fetch }],
        [
          identityApiRef,
          { getBackstageIdentity: async () => ({ type: 'user' as const, ...identity }) },
        ],
      ]}
    >
      <EntityProvider entity={entity}>
        <TeamManagementCard />
      </EntityProvider>
    </TestApiProvider>,
  );
  // Both rows are in, so the caller's own role has been worked out too.
  await screen.findByText('bob');
  await screen.findByText('you');
  return { fetch };
}

describe.each([
  [
    'the tenant owner',
    {
      userEntityRef: 'user:default/alice',
      ownershipEntityRefs: ['user:default/alice'],
    },
  ],
  [
    'a platform admin who is also the owner',
    {
      userEntityRef: 'user:default/alice',
      ownershipEntityRefs: ['user:default/alice', 'group:default/admins-owners'],
    },
  ],
])('TeamManagementCard for %s', (_who, identity) => {
  it('lists the members', async () => {
    await renderCard(identity);
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.getByText('developer')).toBeInTheDocument();
  });

  it('renders no invite, remove or change-role control', async () => {
    await renderCard(identity);
    expect(screen.queryByText('Invite a new member')).toBeNull();
    expect(screen.queryByRole('button', { name: /invite/i })).toBeNull();
    expect(screen.queryByPlaceholderText('GitHub username')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTitle('Remove from team')).toBeNull();
    expect(screen.queryByText('Actions')).toBeNull();
    // The role is a plain chip, not a select the owner can change.
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('listbox')).toBeNull();
    // Refresh is the only button on the card.
    const buttons = screen
      .getAllByRole('button')
      .filter(b => b.closest('.MuiCard-root'));
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAttribute('title', 'Refresh');
  });

  it('says where membership is managed', async () => {
    await renderCard(identity);
    const note = screen.getByTestId('members-managed-in-gitops');
    expect(note).toHaveTextContent('read-only');
    expect(note).toHaveTextContent('mctl-gitops');
    expect(note).toHaveTextContent('platform-gitops/tenants/labs/values.yaml');
    expect(note).toHaveTextContent('tenant.members');
  });

  it('only reads: no request other than GET is sent', async () => {
    const { fetch } = await renderCard(identity);
    expect(fetch).toHaveBeenCalled();
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe(
        'https://portal.example.test/api/tenant-management/tenants/labs/members',
      );
      expect(init?.method ?? 'GET').toBe('GET');
    }
  });
});
