import { decryptState, deriveStateKey, encryptState } from './router';

describe('github-app-connect state tokens', () => {
  const key = deriveStateKey('test-private-key');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('round-trips state data with the same key', () => {
    const claims = { team: 'admins', repo: 'mctlhq/x', user: 'alice' };
    const token = encryptState(claims, key);

    expect(decryptState(token, key)).toMatchObject(claims);
    expect(encryptState(claims, key)).not.toBe(token);
  });

  it('rejects a token issued under a different key', () => {
    const token = encryptState({ repo: 'mctlhq/x' }, key);
    expect(decryptState(token, deriveStateKey('another-test-key'))).toBeNull();
  });

  it.each(['', 'not-a-valid-token', '0'.repeat(32) + ':' + '0'.repeat(32)])(
    'rejects malformed or legacy state %j',
    token => {
      expect(decryptState(token, key)).toBeNull();
    },
  );

  it.each([1, 2, 3])('rejects a modified token component at index %d', index => {
    const segments = encryptState({ a: 1 }, key).split('.');
    const segment = segments[index];
    segments[index] = (segment.startsWith('0') ? '1' : '0') + segment.slice(1);

    expect(decryptState(segments.join('.'), key)).toBeNull();
  });

  it('rejects a version mismatch, truncated tag and trailing input', () => {
    const token = encryptState({ a: 1 }, key);
    expect(decryptState(token.replace(/^v1\./, 'v2.'), key)).toBeNull();
    expect(decryptState(token.slice(0, -2), key)).toBeNull();
    expect(decryptState(token + '.extra', key)).toBeNull();
    expect(decryptState(token + '\n', key)).toBeNull();
  });

  it('accepts state until its ten-minute expiry', () => {
    const issuedAt = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(issuedAt);
    const token = encryptState({ repo: 'mctlhq/x' }, key);
    const expiresAt = issuedAt + 10 * 60 * 1000;

    now.mockReturnValue(expiresAt - 1);
    expect(decryptState(token, key)).toMatchObject({ exp: expiresAt });
    now.mockReturnValue(expiresAt);
    expect(decryptState(token, key)).toBeNull();
  });
});
