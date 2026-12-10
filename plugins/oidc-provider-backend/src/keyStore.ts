import * as jose from 'jose';
import { Knex } from 'knex';
import { createHash } from 'crypto';
import { LoggerService } from '@backstage/backend-plugin-api';

const ALG = 'RS256';
const TABLE = 'oidc_signing_keys';
const SCHEMA = 'oidc-provider';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

export interface KeyStoreOptions {
  /**
   * Shared database. With it, every replica signs with the same persisted
   * key and publishes every key that may still verify a token. Without it
   * the key lives in memory only (tests, local runs).
   */
  db?: Knex;
  isPostgres?: boolean;
  /** Age after which a new signing key is generated. */
  rotationMs?: number;
  /**
   * How long a key stays in the JWKS after its successor appeared. Must be
   * longer than the lifetime of any token it signed (ID tokens: 8h).
   */
  retentionMs?: number;
  /**
   * How long a new key is published in the JWKS before it signs anything,
   * so every replica, and the relying parties' JWKS caches, already know it.
   * Should exceed refreshMs.
   */
  publishDelayMs?: number;
  /** How often each replica reloads the key set from the database. */
  refreshMs?: number;
  now?: () => number;
  /**
   * Secret that encrypts private keys at rest (AES-256-GCM, JWE "dir").
   * Without it they are stored as plain JWK; set it in production.
   */
  encryptionSecret?: string;
}

interface StoredKey {
  kid: string;
  createdAt: number;
  privateKey: jose.KeyLike;
  publicJwk: jose.JWK;
}

interface KeyRow {
  kid: string;
  private_jwk: string;
  public_jwk: string;
  created_at: number | string;
}

/**
 * RSA signing keys for the OIDC provider.
 *
 * Keys are persisted in the plugin database so that tokens survive a
 * restart and all replicas serve the same JWKS. A key signs for
 * `rotationMs`, then a successor takes over; the old key stays in the JWKS
 * for `retentionMs` so tokens it signed keep verifying.
 */
export class KeyStore {
  private readonly rotationMs: number;
  private readonly retentionMs: number;
  private readonly publishDelayMs: number;
  private readonly refreshMs: number;
  private readonly now: () => number;

  private current!: StoredKey;
  private jwks: jose.JSONWebKeySet = { keys: [] };
  private timer?: ReturnType<typeof setInterval>;
  private lastRefreshAt = 0;
  private readonly encryptionKey?: Uint8Array;

  constructor(
    private readonly logger: LoggerService,
    private readonly options: KeyStoreOptions = {},
  ) {
    this.rotationMs = options.rotationMs ?? 30 * DAY;
    this.retentionMs = options.retentionMs ?? 2 * DAY;
    this.publishDelayMs = options.publishDelayMs ?? 15 * MINUTE;
    this.refreshMs = options.refreshMs ?? 5 * MINUTE;
    this.now = options.now ?? Date.now;
    if (options.encryptionSecret) {
      this.encryptionKey = new Uint8Array(
        createHash('sha256').update(options.encryptionSecret).digest(),
      );
    }
  }

  async init(): Promise<void> {
    if (!this.options.db) {
      const key = await generateKey(this.now());
      this.setKeys([key]);
      this.logger.warn(
        `[OIDC] No database for signing keys: generated an in-memory key, kid=${key.kid}. ` +
          'Tokens will not survive a restart.',
      );
      return;
    }

    await this.ensureTable();
    await this.refresh();
    this.logger.info(
      `[OIDC] Signing with persisted key kid=${this.current.kid}`,
    );

    if (!this.encryptionKey) {
      this.logger.warn(
        '[OIDC] oidcProvider.signingKeys.encryptionSecret is not set: ' +
          'signing keys are stored unencrypted in the database.',
      );
    }

    this.timer = setInterval(() => {
      this.refresh().catch(err =>
        // Only the message: a database error can carry bound values.
        this.logger.error(
          `[OIDC] Signing key refresh failed: ${safeMessage(err)}`,
        ),
      );
    }, this.refreshMs);
    (this.timer as any)?.unref?.();
  }

  /** Stop the periodic refresh. */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Reload keys from the database, generate a successor when the newest key
   * is due for rotation, and drop keys whose retention has passed.
   */
  async refresh(): Promise<void> {
    const db = this.options.db!;
    const now = this.now();

    // Decide on and insert a new key under a lock, so replicas that start or
    // rotate at the same moment do not each add their own key.
    await db.transaction(async trx => {
      if (this.options.isPostgres) {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
          `${SCHEMA}.${TABLE}`,
        ]);
      }
      const newest = await this.table(trx)
        .select('created_at')
        .orderBy([
          { column: 'created_at', order: 'desc' },
          { column: 'kid', order: 'desc' },
        ])
        .first();
      if (newest && now - Number(newest.created_at) < this.rotationMs) return;

      const key = await generateKey(now);
      const privateJwk = JSON.stringify(await jose.exportJWK(key.privateKey));
      try {
        await this.table(trx).insert({
          kid: key.kid,
          private_jwk: await this.seal(privateJwk),
          public_jwk: JSON.stringify(key.publicJwk),
          created_at: key.createdAt,
        });
      } catch (err) {
        // Never rethrow the driver error: it may quote the private key.
        throw new Error(
          `could not store the new signing key (${errorCode(err)})`,
        );
      }
      this.logger.info(`[OIDC] Generated signing key kid=${key.kid}`);
    });

    let keys = await this.loadKeys();

    // keys is newest first. A key is retired once its successor exists;
    // drop it when that happened longer than retentionMs ago.
    const expired: string[] = [];
    for (let i = 1; i < keys.length; i++) {
      if (now - keys[i - 1].createdAt > this.retentionMs) {
        expired.push(...keys.slice(i).map(k => k.kid));
        keys = keys.slice(0, i);
        break;
      }
    }
    if (expired.length > 0) {
      await this.table().whereIn('kid', expired).delete();
      this.logger.info(
        `[OIDC] Removed retired signing keys: ${expired.join(', ')}`,
      );
    }

    this.setKeys(keys);
    this.lastRefreshAt = now;
  }

  /** Sign a JWT payload and return the compact token string */
  async sign(
    payload: jose.JWTPayload,
    expiresIn: string = '8h',
  ): Promise<string> {
    // A replica that has not reached the database for longer than half the
    // retention may hold a key the others already removed from the JWKS.
    if (
      this.options.db &&
      this.now() - this.lastRefreshAt > this.retentionMs / 2
    ) {
      throw new Error(
        '[OIDC] Signing keys are stale: database refresh failing',
      );
    }
    const key = this.current;
    return new jose.SignJWT(payload)
      .setProtectedHeader({ alg: ALG, kid: key.kid })
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(key.privateKey);
  }

  /** Return the JWKS for the /.well-known/jwks.json endpoint */
  getJWKS(): jose.JSONWebKeySet {
    return this.jwks;
  }

  // ── Internals ──────────────────────────────────────────────────────

  private setKeys(keys: StoredKey[]): void {
    if (keys.length === 0) throw new Error('[OIDC] No signing keys available');
    const now = this.now();
    // Sign with the newest key that has been published long enough for
    // every replica to serve it. On a fresh install no key is that old yet,
    // so fall back to the oldest one present (the first one generated).
    this.current =
      keys.find(k => now - k.createdAt >= this.publishDelayMs) ??
      keys[keys.length - 1];
    this.jwks = { keys: keys.map(k => k.publicJwk) };
  }

  private table(db: Knex = this.options.db!) {
    const t = db(TABLE);
    return this.options.isPostgres ? t.withSchema(SCHEMA) : t;
  }

  private schema() {
    const db = this.options.db!;
    return this.options.isPostgres ? db.schema.withSchema(SCHEMA) : db.schema;
  }

  private async ensureTable(): Promise<void> {
    if (await this.schema().hasTable(TABLE)) return;
    try {
      await this.schema().createTable(TABLE, t => {
        t.string('kid', 64).primary().notNullable();
        t.text('private_jwk').notNullable();
        t.text('public_jwk').notNullable();
        t.bigInteger('created_at').notNullable();
      });
    } catch (err) {
      // Another replica may have created it in the meantime.
      if (!(await this.schema().hasTable(TABLE))) throw err;
    }
  }

  private async loadKeys(): Promise<StoredKey[]> {
    const rows: KeyRow[] = await this.table()
      .select('kid', 'private_jwk', 'public_jwk', 'created_at')
      .orderBy([
        { column: 'created_at', order: 'desc' },
        { column: 'kid', order: 'desc' },
      ]);
    return Promise.all(
      rows.map(async row => ({
        kid: row.kid,
        createdAt: Number(row.created_at),
        privateKey: (await jose.importJWK(
          JSON.parse(await this.unseal(row.kid, row.private_jwk)),
          ALG,
        )) as jose.KeyLike,
        publicJwk: JSON.parse(row.public_jwk) as jose.JWK,
      })),
    );
  }

  private async seal(privateJwk: string): Promise<string> {
    if (!this.encryptionKey) return privateJwk;
    return new jose.CompactEncrypt(new TextEncoder().encode(privateJwk))
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .encrypt(this.encryptionKey);
  }

  /** Plain JWK rows start with '{'; anything else is a JWE. */
  private async unseal(kid: string, stored: string): Promise<string> {
    if (stored.startsWith('{')) return stored;
    if (!this.encryptionKey) {
      throw new Error(
        `[OIDC] Signing key ${kid} is encrypted and no encryptionSecret is configured`,
      );
    }
    const { plaintext } = await jose.compactDecrypt(stored, this.encryptionKey);
    return new TextDecoder().decode(plaintext);
  }
}

function safeMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // Our own errors are safe; driver errors are reduced to their code.
  return msg.startsWith('[OIDC]') || msg.startsWith('could not store')
    ? msg
    : `database error (${errorCode(err)})`;
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' ? code : 'unknown';
}

async function generateKey(createdAt: number): Promise<StoredKey> {
  const { publicKey, privateKey } = await jose.generateKeyPair(ALG, {
    extractable: true,
  });
  const kid = jose.base64url.encode(crypto.getRandomValues(new Uint8Array(16)));
  const publicJwk = await jose.exportJWK(publicKey);
  publicJwk.kid = kid;
  publicJwk.use = 'sig';
  publicJwk.alg = ALG;
  return { kid, createdAt, privateKey, publicJwk };
}
