import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual, type KeyObject } from 'node:crypto';
import type { SqliteDatabase } from '../monitor/audit.js';
import { modelProviderIds, type ModelHubConfig, type ModelProviderId } from '../providers/model-hub-config.js';
import { providerSecretPattern, type ProviderCredentialStore } from '../providers/memory-credentials.js';
import { openModelHubDatabase } from './model-hub-database.js';
import { deriveNativeVaultKeys, importVaultKeys } from './model-hub-key-custody.js';
import { requireModelHubStoragePlatform } from './model-hub-storage-platform.js';
import { EnvProvider } from './index.js';

const ddl = 'CREATE TABLE vault (provider TEXT PRIMARY KEY, rev TEXT NOT NULL, version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 100000), nonce BLOB NOT NULL CHECK(length(nonce)=12), tag BLOB NOT NULL CHECK(length(tag)=16), body BLOB NOT NULL CHECK(length(body)<=512)) STRICT';
const integrityDdl = 'CREATE TABLE vault_integrity (id INTEGER PRIMARY KEY CHECK(id=1), seal BLOB NOT NULL CHECK(length(seal)=32)) STRICT';
const unavailable = () => new Error('Model Hub encrypted credential store unavailable');
const checkpointPattern = /^[0-9a-f]{64}$/;
function pinForSeal(seal: Uint8Array): string {
  return createHash('sha256').update('sigilrail:model-hub:vault-checkpoint:v1\0').update(seal).digest('hex');
}
const revisionPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type Row = { provider: ModelProviderId; rev: string; version: number; nonce: Uint8Array; tag: Uint8Array; body: Uint8Array };
type Slot = { secret?: string; revision: string; version: number };
type Options = Extract<NonNullable<ModelHubConfig['credentialManagement']>, {mode:'encrypted-local'}>;
type VaultIdentity = Readonly<Pick<Options, 'file' | 'storeId' | 'keyId' | 'keyVersion'>>;

/** Explicit, deployment-owned slots in one local POSIX store, not a tenant or arbitrary connection service. */
export class EncryptedModelHubCredentials implements ProviderCredentialStore {
  readonly #providers: readonly ModelProviderId[];
  #key: KeyObject | undefined;
  #integrityKey: KeyObject | undefined;
  #closed = false;
  private constructor(
    private readonly options: VaultIdentity,
    providers: readonly ModelProviderId[],
    private readonly db: SqliteDatabase,
    key: KeyObject,
    integrityKey: KeyObject,
    private readonly check: () => void,
    private readonly expectedPin: string | undefined,
  ) { this.#providers = providers; this.#key = key; this.#integrityKey = integrityKey; }

  static async open(hub: ModelHubConfig, initialize = false, root?:KeyObject): Promise<EncryptedModelHubCredentials> {
    requireModelHubStoragePlatform('Model Hub encrypted credential store');
    const input = hub.credentialManagement;
    // A private, newly allocated list of scalar IDs; never alias the caller's arrays.
    const providers = modelProviderIds.filter(id => hub[id]?.credentialSource === 'managed-encrypted');
    if (input?.mode !== 'encrypted-local' || !providers.length) throw unavailable();
    // Pin the file and authenticated identity before resolving the root. The
    // config is only a drift check, never the source of live AAD or authority.
    const {file, storeId, keyId, keyVersion, masterKeyEnv, checkpointPinEnv} = input;
    if (initialize && checkpointPinEnv !== undefined) throw unavailable();
    const expectedPin = checkpointPinEnv === undefined ? undefined : process.env[checkpointPinEnv];
    if (checkpointPinEnv !== undefined && (expectedPin === undefined || !checkpointPattern.test(expectedPin))) throw unavailable();
    const options = Object.freeze({file, storeId, keyId, keyVersion});
    const requireBinding = () => {
      const current = hub.credentialManagement;
      if (current?.mode !== 'encrypted-local' || current.file !== file || current.storeId !== storeId ||
          current.masterKeyEnv !== masterKeyEnv || current.keyId !== keyId || current.keyVersion !== keyVersion ||
          current.checkpointPinEnv !== checkpointPinEnv ||
          (checkpointPinEnv !== undefined && process.env[checkpointPinEnv] !== expectedPin)) {
        throw unavailable();
      }
      let next = 0;
      for (const id of modelProviderIds) {
        if (hub[id]?.credentialSource === 'managed-encrypted' && providers[next++] !== id) throw unavailable();
      }
      if (next !== providers.length) throw unavailable();
    };
    try {
      const encoded = root===undefined ? await new EnvProvider('model-hub-vault').read(masterKeyEnv) : undefined;
      requireBinding();
      const {key, integrityKey} = root===undefined ? importVaultKeys(encoded!,storeId) : deriveNativeVaultKeys(root,storeId);
      return openModelHubDatabase('provider-vault', file, initialize, unavailable, (db, check) => {
        const store = new EncryptedModelHubCredentials(options, providers, db, key, integrityKey, () => {
          requireBinding();
          check();
        }, expectedPin);
        store.#transaction(() => {
          if (initialize) {
            db.exec(ddl + '; ' + integrityDdl);
            const insert = db.prepare('INSERT INTO vault VALUES (?, ?, ?, ?, ?, ?)');
            for (const id of providers) {
              const row = store.#seal(id, 1, undefined);
              insert.run(row.provider, row.rev, row.version, row.nonce, row.tag, row.body);
            }
            db.prepare('INSERT INTO vault_integrity VALUES (1, ?)').run(store.#integrity(store.#rows()));
          }
          store.#readAll();
        });
        return store;
      });
    } catch {
      throw unavailable();
    }
  }

  #aad(provider: ModelProviderId, revision: string, version: number) {
    // Includes logical deployment owner/store identity, fixed provider/connection identity,
    // the complete configured slot set, and both key and credential version.
    const {storeId, keyId, keyVersion} = this.options;
    return Buffer.from(JSON.stringify(['sigilrail:model-hub:vault', 1, storeId, keyId, keyVersion,
      this.#providers, provider, provider + ':default', revision, version]), 'utf8');
  }

  #seal(provider: ModelProviderId, version: number, secret: string | undefined): Row {
    const rev = randomUUID(), nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key!, nonce);
    cipher.setAAD(this.#aad(provider, rev, version));
    const input = Buffer.from(secret ?? '', 'ascii');
    try {
      const body = Buffer.concat([cipher.update(input), cipher.final()]);
      return {provider, rev, version, nonce, tag: cipher.getAuthTag(), body};
    } finally { input.fill(0); }
  }

  #rows(): Row[] {
    const schema = this.db.prepare('SELECT type, CASE WHEN length(sql) <= 1024 THEN sql END AS sql FROM sqlite_schema LIMIT 4').all();
    // The PRIMARY KEY adds one implicit, internal index.
    if (schema.length !== 3 || !schema.some(e => e.type === 'table' && e.sql === ddl) ||
        !schema.some(e => e.type === 'table' && e.sql === integrityDdl) ||
        !schema.some(e => e.type === 'index' && e.sql === null)) throw unavailable();
    const rows = this.db.prepare(`SELECT CASE WHEN length(provider)<=16 THEN provider END AS provider,
      CASE WHEN length(rev)=36 THEN rev END AS rev, version,
      CASE WHEN length(nonce)=12 THEN nonce END AS nonce,
      CASE WHEN length(tag)=16 THEN tag END AS tag,
      CASE WHEN length(body)<=512 THEN body END AS body
      FROM vault ORDER BY provider LIMIT 9`).all() as unknown as Row[];
    if (rows.length !== this.#providers.length) throw unavailable();
    const seen = new Set<ModelProviderId>();
    for (const row of rows) {
      if (!this.#providers.includes(row.provider) || seen.has(row.provider) || !revisionPattern.test(row.rev) ||
          !Number.isSafeInteger(row.version) || row.version < 1 || row.version > 100000 ||
          !(row.nonce instanceof Uint8Array) || !(row.tag instanceof Uint8Array) || !(row.body instanceof Uint8Array)) throw unavailable();
      seen.add(row.provider);
    }
    return rows;
  }

  #integrity(rows: readonly Row[]): Buffer {
    const mac = createHmac('sha256', this.#integrityKey!);
    for (const row of rows) {
      mac.update(this.#aad(row.provider, row.rev, row.version));
      mac.update(row.nonce).update(row.tag);
      mac.update(Buffer.from([row.body.length >>> 8, row.body.length & 255])).update(row.body);
    }
    return mac.digest();
  }

  #readAll(): {slots: Map<ModelProviderId, Slot>; seal: Uint8Array} {
    const rows = this.#rows();
    const recorded = this.db.prepare('SELECT CASE WHEN length(seal)=32 THEN seal END AS seal FROM vault_integrity WHERE id=1').all()[0]?.seal;
    if (!(recorded instanceof Uint8Array) || !timingSafeEqual(recorded, this.#integrity(rows))) throw unavailable();
    // Commit to the authenticated logical state, not incidental SQLite pages.
    // The expected value must be provided outside the vault's rollback boundary.
    if (this.expectedPin !== undefined && pinForSeal(recorded) !== this.expectedPin) throw unavailable();
    const slots = new Map<ModelProviderId, Slot>();
    for (const row of rows) {
      const decipher = createDecipheriv('aes-256-gcm', this.#key!, row.nonce);
      decipher.setAAD(this.#aad(row.provider, row.rev, row.version));
      decipher.setAuthTag(row.tag);
      const value = decipher.update(row.body);
      try {
        decipher.final(); // Do not use any plaintext unless its authentication succeeds.
        const secret = value.length ? value.toString('latin1') : undefined;
        if (secret !== undefined && !providerSecretPattern.test(secret)) throw unavailable();
        slots.set(row.provider, {revision:row.rev, version:row.version, secret});
      } finally { value.fill(0); }
    }
    return {slots, seal:recorded};
  }

  /** For an offline operator inspection of a fully authenticated checkpoint. */
  checkpointPin(): string {
    return this.#transaction(() => pinForSeal(this.#readAll().seal));
  }

  #transaction<T>(run: () => T): T {
    if (this.#closed) throw unavailable();
    try {
      this.check();
      this.db.exec('BEGIN EXCLUSIVE');
      try {
        const result = run();
        this.db.exec('COMMIT');
        return result;
      } catch {
        try { this.db.exec('ROLLBACK'); } catch { /* fail closed */ }
        throw unavailable();
      }
    } catch { throw unavailable(); }
  }

  #slot(provider: ModelProviderId) {
    return this.#transaction(() => {
      const slot = this.#readAll().slots.get(provider);
      if (!slot) throw unavailable();
      return slot;
    });
  }

  read(provider: ModelProviderId) {
    const {secret, revision} = this.#slot(provider);
    return secret === undefined ? undefined : {secret, revision};
  }

  status(provider: ModelProviderId) {
    const {secret, revision} = this.#slot(provider);
    return {provider, revision, configured:secret !== undefined};
  }

  replace(provider: ModelProviderId, expected: string, secret?: string) {
    // The Gateway cannot publish a replacement into independent pin custody.
    if (this.expectedPin !== undefined || (secret !== undefined && !providerSecretPattern.test(secret))) throw unavailable();
    return this.#transaction(() => {
      const old = this.#readAll().slots.get(provider);
      if (!old || old.revision !== expected) return undefined;
      // Retain a new authenticated, empty row on removal; a missing row is not an empty slot.
      if (old.version >= 100000) throw unavailable();
      const row = this.#seal(provider, old.version + 1, secret);
      this.db.prepare('UPDATE vault SET rev=?, version=?, nonce=?, tag=?, body=? WHERE provider=?')
        .run(row.rev, row.version, row.nonce, row.tag, row.body, provider);
      this.db.prepare('UPDATE vault_integrity SET seal=? WHERE id=1').run(this.#integrity(this.#rows()));
      return {provider, revision:row.rev, configured:secret !== undefined};
    });
  }

  clear() {
    if (this.#closed) return;
    this.#closed = true;
    this.#key = undefined;
    this.#integrityKey = undefined;
    this.db.close();
  }
}
