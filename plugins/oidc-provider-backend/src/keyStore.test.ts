import * as jose from 'jose';
import knexLib, { Knex } from 'knex';
import { KeyStore, KeyStoreOptions } from './keyStore';

const logger = {
  info: () => {},
  debug: () => {},
  warn: () => {},
  error: () => {},
} as any;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

describe('KeyStore', () => {
  let knex: Knex;
  let clock: number;
  const stores: KeyStore[] = [];

  const make = async (opts: Partial<KeyStoreOptions> = {}) => {
    const ks = new KeyStore(logger, {
      db: knex,
      isPostgres: false,
      now: () => clock,
      ...opts,
    });
    await ks.init();
    stores.push(ks);
    return ks;
  };

  const verify = async (token: string, ks: KeyStore) =>
    jose.jwtVerify(token, jose.createLocalJWKSet(ks.getJWKS()));

  const kidOf = (token: string) => jose.decodeProtectedHeader(token).kid;

  beforeEach(() => {
    knex = knexLib({
      client: 'better-sqlite3',
      connection: ':memory:',
      useNullAsDefault: true,
    });
    clock = Date.UTC(2026, 0, 1);
  });

  afterEach(async () => {
    stores.splice(0).forEach(s => s.close());
    await knex.destroy();
  });

  it('keeps the signing key across a restart', async () => {
    const first = await make();
    const token = await first.sign({ sub: 'u' });
    first.close();

    const restarted = await make();
    await expect(verify(token, restarted)).resolves.toBeDefined();
    expect(kidOf(await restarted.sign({ sub: 'u' }))).toBe(kidOf(token));
  });

  it('serves the same JWKS and signing key on every replica', async () => {
    const a = await make();
    const b = await make();
    expect(b.getJWKS()).toEqual(a.getJWKS());
    expect(a.getJWKS().keys).toHaveLength(1);

    const fromA = await a.sign({ sub: 'u' });
    await expect(verify(fromA, b)).resolves.toBeDefined();
    expect(kidOf(await b.sign({ sub: 'u' }))).toBe(kidOf(fromA));
  });

  it('does not put private key material in the JWKS', async () => {
    const ks = await make();
    for (const jwk of ks.getJWKS().keys) {
      expect(jwk).not.toHaveProperty('d');
      expect(jwk).not.toHaveProperty('p');
      expect(jwk).not.toHaveProperty('q');
      expect(jwk).toMatchObject({ use: 'sig', alg: 'RS256' });
    }
  });

  it('rotates, publishes the new key before signing with it, and retires the old one', async () => {
    const ks = await make({
      rotationMs: 10 * DAY,
      retentionMs: 2 * DAY,
      publishDelayMs: 15 * MINUTE,
    });
    const oldToken = await ks.sign({ sub: 'u' });
    const oldKid = kidOf(oldToken);

    // Rotation due: a successor appears in the JWKS, but the old key still signs.
    clock += 10 * DAY;
    await ks.refresh();
    expect(ks.getJWKS().keys).toHaveLength(2);
    expect(kidOf(await ks.sign({ sub: 'u' }))).toBe(oldKid);

    // After the publish delay the successor signs; old tokens still verify.
    clock += 15 * MINUTE;
    await ks.refresh();
    const newToken = await ks.sign({ sub: 'u' });
    expect(kidOf(newToken)).not.toBe(oldKid);
    await expect(verify(oldToken, ks)).resolves.toBeDefined();

    // Past retention the old key leaves the JWKS and the database.
    clock += 2 * DAY;
    await ks.refresh();
    expect(ks.getJWKS().keys.map(k => k.kid)).toEqual([kidOf(newToken)]);
    await expect(verify(oldToken, ks)).rejects.toThrow();
    expect(await knex('oidc_signing_keys').count({ n: '*' })).toEqual([
      { n: 1 },
    ]);
  });

  it('converges when two replicas rotate at the same moment', async () => {
    const a = await make({ rotationMs: DAY, publishDelayMs: 15 * MINUTE });
    const b = await make({ rotationMs: DAY, publishDelayMs: 15 * MINUTE });
    clock += DAY;
    await Promise.all([a.refresh(), b.refresh()]);
    await a.refresh();
    await b.refresh();
    expect(a.getJWKS()).toEqual(b.getJWKS());

    clock += 15 * MINUTE;
    await a.refresh();
    await b.refresh();
    expect(kidOf(await a.sign({}))).toBe(kidOf(await b.sign({})));
  });

  it('creates a single key when replicas start on an empty database together', async () => {
    const [a, b] = await Promise.all([make(), make()]);
    await a.refresh();
    expect(a.getJWKS().keys).toHaveLength(1);
    expect(b.getJWKS()).toEqual(a.getJWKS());
    expect(kidOf(await a.sign({}))).toBe(kidOf(await b.sign({})));
  });

  it('encrypts private keys at rest when a secret is configured', async () => {
    const ks = await make({ encryptionSecret: 'test-secret' });
    const token = await ks.sign({ sub: 'u' });
    const row = await knex('oidc_signing_keys').first();
    expect(row.private_jwk.startsWith('{')).toBe(false);
    expect(row.private_jwk).not.toContain('"d"');

    const restarted = await make({ encryptionSecret: 'test-secret' });
    expect(kidOf(await restarted.sign({ sub: 'u' }))).toBe(kidOf(token));

    await expect(make()).rejects.toThrow(/encrypted/);
  });

  it('refuses to sign when the database has been unreachable too long', async () => {
    const ks = await make({ retentionMs: 2 * DAY });
    clock += DAY + 1;
    await expect(ks.sign({ sub: 'u' })).rejects.toThrow(/stale/);
    await ks.refresh();
    await expect(ks.sign({ sub: 'u' })).resolves.toBeDefined();
  });

  it('falls back to an in-memory key without a database', async () => {
    const ks = new KeyStore(logger);
    await ks.init();
    const token = await ks.sign({ sub: 'u' });
    await expect(verify(token, ks)).resolves.toBeDefined();
  });
});
