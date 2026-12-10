import { configApiRef, githubAuthApiRef } from '@backstage/core-plugin-api';
import {
  MockConfigApi,
  renderInTestApp,
  TestApiProvider,
} from '@backstage/test-utils';
import { screen } from '@testing-library/react';
import { PortalSignInPage } from './PortalSignInPage';
import {
  zitadelAuthApiRef,
  zitadelCustomerAuthApiRef,
  zitadelCustomerGoogleAuthApiRef,
} from './signIn';

type ConfigData = ConstructorParameters<typeof MockConfigApi>[0];

// An auth API with no session: the sign-in page renders its provider
// cards instead of signing anyone in.
function signedOut() {
  return {
    getBackstageIdentity: jest.fn(async () => undefined),
    getProfile: jest.fn(async () => undefined),
    getAccessToken: jest.fn(async () => ''),
    getIdToken: jest.fn(async () => ''),
    signIn: jest.fn(async () => {}),
    signOut: jest.fn(async () => {}),
    sessionState$: jest.fn(),
  };
}

async function renderPage(
  signIn?: string,
  zitadelCustomers?: ConfigData,
) {
  const config = new MockConfigApi({
    app: { title: 'Test' },
    ...(signIn ? { auth: { signIn } } : {}),
    ...(zitadelCustomers ? { zitadelCustomers } : {}),
  });
  await renderInTestApp(
    <TestApiProvider
      apis={[
        [configApiRef, config],
        [githubAuthApiRef, signedOut()],
        [zitadelAuthApiRef, signedOut()],
        [zitadelCustomerAuthApiRef, signedOut()],
        [zitadelCustomerGoogleAuthApiRef, signedOut()],
      ]}
    >
      <PortalSignInPage onSignInSuccess={jest.fn()} />
    </TestApiProvider>,
  );
}

describe('PortalSignInPage', () => {
  it.each([
    [undefined, ['GitHub']],
    ['github', ['GitHub']],
    ['zitadel', ['MCTL account']],
    ['both', ['MCTL account', 'GitHub (legacy)']],
  ])('auth.signIn=%s offers %j', async (signIn, titles) => {
    await renderPage(signIn);
    for (const title of titles) {
      expect(await screen.findByText(title)).toBeInTheDocument();
    }
    const absent = ['GitHub', 'MCTL account', 'GitHub (legacy)'].filter(
      t => !titles.includes(t),
    );
    for (const title of absent) {
      expect(screen.queryByText(title)).not.toBeInTheDocument();
    }
  });

  const ORG = '395272528420931285';
  const IDP = '395272528420931999';
  const GOOGLE = '395272528420932777';
  const ALL = [
    'Sign in with GitHub',
    'Sign in with Google',
    'Sign in with MCTL account',
    'MCTL account',
    'GitHub',
    'GitHub (legacy)',
    'GitHub (legacy staff)',
  ];

  it.each([
    ['zitadel', { organizationId: ORG, githubIdpId: IDP }, ['Sign in with GitHub', 'Sign in with MCTL account']],
    ['both', { organizationId: ORG, githubIdpId: IDP }, ['Sign in with GitHub', 'Sign in with MCTL account', 'GitHub (legacy staff)']],
    ['zitadel', { organizationId: ORG }, ['MCTL account']],
    ['zitadel', { githubIdpId: IDP }, ['MCTL account']],
    ['zitadel', { organizationId: Number(ORG), githubIdpId: IDP }, ['MCTL account']],
    ['github', { organizationId: ORG, githubIdpId: IDP }, ['GitHub']],
    ['zitadel', { organizationId: ORG, githubIdpId: IDP, googleIdpId: GOOGLE }, ['Sign in with GitHub', 'Sign in with Google', 'Sign in with MCTL account']],
    ['zitadel', { organizationId: ORG, githubIdpId: IDP, googleIdpId: IDP }, ['Sign in with GitHub', 'Sign in with MCTL account']],
    ['zitadel', { organizationId: ORG, googleIdpId: GOOGLE }, ['MCTL account']],
    ['github', { organizationId: ORG, githubIdpId: IDP, googleIdpId: GOOGLE }, ['GitHub']],
  ])('auth.signIn=%s with zitadelCustomers %j offers %j', async (signIn, customers, titles) => {
    await renderPage(signIn, customers);
    for (const title of titles) {
      expect(await screen.findByText(title)).toBeInTheDocument();
    }
    if (titles.includes('Sign in with GitHub')) {
      /* eslint-disable jest/no-conditional-expect -- only the split page has these captions */
      expect(screen.getByText('Customers: sign in with your GitHub account')).toBeInTheDocument();
      expect(screen.getByText('MCTL staff and partner accounts')).toBeInTheDocument();
      /* eslint-enable jest/no-conditional-expect */
    }
    for (const title of ALL.filter(t => !titles.includes(t))) {
      expect(screen.queryByText(title)).not.toBeInTheDocument();
    }
  });
});
