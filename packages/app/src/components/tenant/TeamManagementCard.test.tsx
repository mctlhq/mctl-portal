import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import {
  discoveryApiRef,
  fetchApiRef,
  identityApiRef,
} from '@backstage/core-plugin-api';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { TeamManagementCard } from './TeamManagementCard';

// Membership is decided in mctl-gitops; the portal mirrors it. The card must
// offer no way to add a member or change a role (mctl-portal#193), not even to
// the people the old card let do it: the tenant's owner and a platform admin.
// Only a platform admin gets a remove button, because the sync is add-only and
// a removal is the one change the backend still accepts, from admins.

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

// The tenant's owner, who is not a platform admin, and a platform admin.
const owner = {
  userEntityRef: 'user:default/alice',
  ownershipEntityRefs: ['user:default/alice', 'group:default/labs-owners'],
};
const admin = {
  userEntityRef: 'user:default/alice',
  ownershipEntityRefs: ['user:default/alice', 'group:default/admins-owners'],
};
// In the admins tenant, but not its owner: not a platform admin.
const adminsDeveloper = {
  userEntityRef: 'user:default/alice',
  ownershipEntityRefs: ['user:default/alice', 'group:default/admins'],
};

type Respond = (url: string, init?: RequestInit) => Promise<Response>;

async function renderCard(respond: Respond = membersOk, identity = owner) {
  const fetch = jest.fn((url: RequestInfo | URL, init?: RequestInit) =>
    respond(String(url), init),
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

async function renderLoadedCard(identity = owner, respond?: Respond) {
  const rendered = await renderCard(respond, identity);
  // Both rows are in, so the caller's own role has been worked out too.
  await screen.findByText('bob');
  await screen.findByText('you');
  return rendered;
}

function expectNoInviteOrRoleControl() {
  expect(screen.queryByText('Invite a new member')).toBeNull();
  expect(screen.queryByRole('button', { name: /invite/i })).toBeNull();
  expect(screen.queryByPlaceholderText('GitHub username')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  // The role is a plain chip, not a select the owner can change.
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('listbox')).toBeNull();
}

function expectNoMemberControls() {
  expectNoInviteOrRoleControl();
  expect(screen.queryByRole('button', { name: /remove/i })).toBeNull();
  expect(screen.queryByText('Actions')).toBeNull();
  // Refresh is the only button on the card.
  const buttons = screen
    .getAllByRole('button')
    .filter(b => b.closest('.MuiCard-root'));
  expect(buttons).toHaveLength(1);
  expect(buttons[0]).toHaveAttribute('title', 'Refresh');
}

function expectManagedNotes() {
  const note = screen.getByTestId('members-managed-in-gitops');
  expect(note).toHaveTextContent('cannot be added or changed here');
  expect(note).toHaveTextContent('mctl-gitops');
  expect(note).toHaveTextContent('platform-gitops/tenants/labs/values.yaml');
  expect(note).toHaveTextContent('tenant.members');
  // The sync is add-only: the card must not promise that a removal in the
  // file takes portal access away.
  expect(note).not.toHaveTextContent(/remove/i);
  const caveat = screen.getByTestId('members-removal-not-synced');
  expect(caveat).toHaveTextContent(
    'does not remove the member from the portal',
  );
  expect(caveat).toHaveTextContent('portal access stays');
  expect(caveat).toHaveTextContent('a platform admin also removes the member');
  expect(caveat).toHaveTextContent('the next sync adds the member back');
  expect(caveat).not.toHaveTextContent(/database/i);
}

describe('TeamManagementCard', () => {
  it('lists the members', async () => {
    await renderLoadedCard();
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.getByText('developer')).toBeInTheDocument();
  });

  it.each([
    ['the tenant owner', owner],
    ['a member of the admins tenant who is not its owner', adminsDeveloper],
  ])('renders no invite, remove or change-role control for %s', async (_, who) => {
    await renderLoadedCard(who);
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

  describe('for a platform admin', () => {
    let confirm: jest.SpyInstance;
    beforeEach(() => {
      confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    });
    afterEach(() => confirm.mockRestore());

    // The list as it is before the DELETE, and as `after` says once it is sent.
    const respondWith = (
      removal: () => Promise<Response>,
      after = members,
    ): Respond => {
      let deleted = false;
      return async (_url, init) => {
        if (init?.method === 'DELETE') {
          deleted = true;
          return removal();
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ members: deleted ? after : members }),
        } as Response;
      };
    };

    const removals = (fetch: jest.Mock) =>
      fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE');

    it('offers a remove button for the other members, and still no invite or role control', async () => {
      await renderLoadedCard(admin);
      expect(
        await screen.findByRole('button', { name: 'Remove bob' }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Remove alice' })).toBeNull();
      expectNoInviteOrRoleControl();
      expectManagedNotes();
    });

    it('sends one DELETE for that member and shows what the backend answered', async () => {
      const { fetch } = await renderLoadedCard(
        admin,
        respondWith(
          async () =>
            ({
              ok: true,
              status: 200,
              json: async () => ({
                removed: { tenantName: 'labs', userId: 'bob' },
                message: 'the next sync adds the row back',
              }),
            } as Response),
          [members[0]],
        ),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Remove bob' }));

      const notice = await screen.findByTestId('member-remove-notice');
      expect(notice).toHaveTextContent('bob: the next sync adds the row back');
      await waitFor(() =>
        expect(within(screen.getByRole('table')).queryByText('bob')).toBeNull(),
      );
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(removals(fetch)).toEqual([
        [`${MEMBERS_URL}/bob`, { method: 'DELETE' }],
      ]);
    });

    it('sends nothing when the confirmation is declined', async () => {
      confirm.mockReturnValue(false);
      const { fetch } = await renderLoadedCard(admin);
      fireEvent.click(await screen.findByRole('button', { name: 'Remove bob' }));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(removals(fetch)).toEqual([]);
    });

    // Neither a refusal nor a 200 that is not the backend's answer (a login
    // page, say) may read as a removal.
    it.each([
      [
        'the backend refuses',
        { ok: false, status: 405, json: async () => ({ error: 'refused' }) },
        'refused',
      ],
      [
        'the answer does not confirm it',
        {
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('not JSON');
          },
        },
        'not confirmed (HTTP 200)',
      ],
    ])('shows an error and keeps the member when %s', async (_, answer, text) => {
      await renderLoadedCard(
        admin,
        respondWith(async () => answer as unknown as Response),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Remove bob' }));
      expect(await screen.findByTestId('member-remove-error')).toHaveTextContent(
        text,
      );
      expect(screen.queryByTestId('member-remove-notice')).toBeNull();
      expect(screen.getByText('bob')).toBeInTheDocument();
    });
  });
});
