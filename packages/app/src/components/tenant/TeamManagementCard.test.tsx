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

const MEMBERS_URL =
  'https://portal.example.test/api/tenant-management/tenants/labs/members';

const membersOk = async () =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ members }),
  } as Response);

const membersFail = async () =>
  ({
    ok: false,
    status: 503,
    json: async () => ({ error: 'unavailable' }),
  } as Response);

// The card no longer looks at who is asking (no admin or ownership check), so
// one identity is enough. It is the tenant's owner who is also a platform
// admin: the person the old card gave every control to.
const identity = {
  userEntityRef: 'user:default/alice',
  ownershipEntityRefs: ['user:default/alice', 'group:default/admins-owners'],
};

async function renderCard(respond: () => Promise<Response> = membersOk) {
  const fetch = jest.fn((_url: RequestInfo | URL, _init?: RequestInit) =>
    respond(),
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
  return { fetch };
}

async function renderLoadedCard() {
  const rendered = await renderCard();
  // Both rows are in, so the caller's own role has been worked out too.
  await screen.findByText('bob');
  await screen.findByText('you');
  return rendered;
}

function expectNoMemberControls() {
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
}

function expectManagedNotes() {
  const note = screen.getByTestId('members-managed-in-gitops');
  expect(note).toHaveTextContent('read-only');
  expect(note).toHaveTextContent('mctl-gitops');
  expect(note).toHaveTextContent('platform-gitops/tenants/labs/values.yaml');
  expect(note).toHaveTextContent('tenant.members');
  // The sync is add-only: the card must not promise that a removal in the
  // file takes portal access away.
  expect(note).not.toHaveTextContent(/remove/i);
  const caveat = screen.getByTestId('members-removal-not-synced');
  expect(caveat).toHaveTextContent(
    'does not remove the member from the portal yet',
  );
  expect(caveat).toHaveTextContent('portal access stays');
  expect(caveat).toHaveTextContent('platform admin');
}

describe('TeamManagementCard', () => {
  it('lists the members', async () => {
    await renderLoadedCard();
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.getByText('developer')).toBeInTheDocument();
  });

  it('renders no invite, remove or change-role control', async () => {
    await renderLoadedCard();
    expectNoMemberControls();
  });

  it('says where membership is managed and that a removal is not synced', async () => {
    await renderLoadedCard();
    expectManagedNotes();
  });

  it('only reads: no request other than GET is sent', async () => {
    const { fetch } = await renderLoadedCard();
    expect(fetch).toHaveBeenCalled();
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe(MEMBERS_URL);
      expect(init?.method ?? 'GET').toBe('GET');
    }
  });

  // A failed read is not an empty team: the card shows the error, not "No
  // team members yet", and still explains where membership is managed.
  it('shows the error, the notes and no control when the member read fails', async () => {
    const { fetch } = await renderCard(membersFail);
    expect(await screen.findByText('HTTP 503')).toBeInTheDocument();
    expect(screen.queryByText('No team members yet.')).toBeNull();
    expect(screen.queryByText('bob')).toBeNull();
    expectManagedNotes();
    expectNoMemberControls();
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe(MEMBERS_URL);
      expect(init?.method ?? 'GET').toBe('GET');
    }
  });
});
