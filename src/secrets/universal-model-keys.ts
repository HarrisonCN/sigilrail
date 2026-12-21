import { createHmac, randomBytes, randomUUID, timingSafeEqual, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { hashApiKey } from '../auth/middleware.js';
import type { SqliteDatabase } from '../monitor/audit.js';
import type { ModelHubConfig } from '../providers/model-hub-config.js';
import { openModelHubDatabase } from './model-hub-database.js';
import { assertNativeRoot, importUniversalIntegrityKey } from './model-hub-key-custody.js';
import { requireModelHubStoragePlatform } from './model-hub-storage-platform.js';

type Options = NonNullable<ModelHubConfig['universalKeys']>;
type StoreIdentity = Readonly<Pick<Options, 'file' | 'storeId'>>;
const snapshotBudget = 64 * 1024;
const maxKeys = 64;
const ddl = 'CREATE TABLE model_keys (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, mac BLOB NOT NULL CHECK(length(mac)=32)) STRICT';
export const opaqueKeyPattern = /^sk-si-[A-Za-z0-9_-]{43}$/;
const verifier = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const ownerBinding = z.string().regex(/^[a-f0-9]{64}$/);
const epochId = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
export const keyGrant = z.object({
  models: z.array(z.string().regex(/^[a-z]+\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)).min(1).max(16)
    .refine(items=>new Set(items).size===items.length),
  name: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional(),
  note: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional(),
  rpm: z.number().int().min(1).max(6),
  concurrency: z.number().int().min(1).max(2),
  maxOutputTokens: z.number().int().min(16).max(4096).optional(),
}).strict();
const rowSchema = keyGrant.extend({
  id: z.uuid(),
  paused: z.literal(true).optional(),
  owner: z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  ownerBinding,
  // Optional externally selected namespace. Old rows are never adopted into it.
  authorizationEpoch: epochId.optional(),
  verifier,
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
}).strict().refine(row=>row.expiresAt>row.issuedAt);
const snapshot = z.array(rowSchema).max(maxKeys).refine(rows=>
  new Set(rows.map(r=>r.id)).size===rows.length && new Set(rows.map(r=>r.verifier)).size===rows.length);
type Row = z.infer<typeof rowSchema>;
type Grant = z.infer<typeof keyGrant>;
export type AuthenticatedModelKey = Omit<Row,'verifier'>;
const publicRow = ({verifier:_digest, ownerBinding:_parent, authorizationEpoch:_epoch, ...meta}: Row) => meta;
const unavailable = () => new Error('Universal model key store unavailable');

export class UniversalModelKeys {
  #secret: KeyObject | undefined;
  private constructor(private readonly options: StoreIdentity, private readonly db: SqliteDatabase,
    key: KeyObject, private readonly check: () => void, private readonly bindingCurrent: () => boolean,
    private readonly authorizationEpoch: string | undefined) {
    this.#secret = key;
  }

  static open(input: Options, initialize = false, root?:KeyObject): UniversalModelKeys {
    requireModelHubStoragePlatform('Universal Model Key store');
    // Bind both MAC domains to one identity. Issuer eligibility still comes
    // from the current Gateway policy, never a copy of the original issuer list.
    const {file, storeId, integrityKeyEnv, authorizationEpochEnv} = input;
    const authorizationEpoch = authorizationEpochEnv === undefined ? undefined : process.env[authorizationEpochEnv];
    if (authorizationEpochEnv !== undefined && !epochId.safeParse(authorizationEpoch).success) throw unavailable();
    const options = Object.freeze({file, storeId});
    const bindingCurrent = () => input.file === file && input.storeId === storeId && input.integrityKeyEnv === integrityKeyEnv &&
      input.authorizationEpochEnv === authorizationEpochEnv &&
      (authorizationEpochEnv === undefined || process.env[authorizationEpochEnv] === authorizationEpoch);
    let key: KeyObject;
    try {
      if (root===undefined) key=importUniversalIntegrityKey(process.env[integrityKeyEnv]);
      else { assertNativeRoot(root); key=root; }
    } catch { throw unavailable(); }
    return openModelHubDatabase('universal-keys', file, initialize, unavailable, (db, check) => {
      const store = new UniversalModelKeys(options,db,key,check,bindingCurrent,authorizationEpoch);
      store.#transaction(() => {
        if (initialize) {
          db.exec(ddl);
          db.prepare('INSERT INTO model_keys VALUES(1,?,?)').run('[]',store.#mac('[]'));
        }
        store.#read();
      });
      return store;
    });
  }

  #mac(body: string) {
    return createHmac('sha256',this.#secret!).update(JSON.stringify(['sigilrail:model-keys:v1',this.options.storeId,body])).digest();
  }

  #owner(owner:string, verifier:string) {
    if (!this.#secret) throw unavailable();
    const fields = this.authorizationEpoch === undefined
      ? ['sigilrail:model-key-owner:v1',this.options.storeId,owner,verifier]
      : ['sigilrail:model-key-owner:epoch-v1',this.options.storeId,this.authorizationEpoch,owner,verifier];
    return createHmac('sha256',this.#secret).update(JSON.stringify(fields)).digest('hex');
  }

  #current(row: Pick<Row,'authorizationEpoch'>): boolean {
    return row.authorizationEpoch===this.authorizationEpoch;
  }

  matchesIssuer(key:AuthenticatedModelKey, verifier:string): boolean {
    return this.bindingCurrent() && this.#current(key) && timingSafeEqual(Buffer.from(key.ownerBinding,'ascii'),Buffer.from(this.#owner(key.owner,verifier),'ascii'));
  }

  #read(): Row[] {
    const schema = this.db.prepare('SELECT type, CASE WHEN length(sql)<=1024 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if (schema.length!==1 || schema[0]?.type!=='table' || schema[0].sql!==ddl) throw unavailable();
    const rows = this.db.prepare('SELECT id, CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END AS body, CASE WHEN length(mac)=32 THEN mac END AS mac FROM model_keys LIMIT 2').all(snapshotBudget);
    const row = rows[0];
    if (rows.length!==1 || row?.id!==1 || typeof row.body!=='string' || !(row.mac instanceof Uint8Array) ||
      !timingSafeEqual(row.mac,this.#mac(row.body))) throw unavailable();
    const parsed = snapshot.parse(JSON.parse(row.body));
    // Removing the environment reference does not silently downgrade an
    // observed epoch-bound ledger to legacy mode.
    if (this.authorizationEpoch===undefined && parsed.some(r=>r.authorizationEpoch!==undefined)) throw unavailable();
    return parsed;
  }

  #write(rows: Row[]) {
    const body = JSON.stringify(snapshot.parse(rows));
    if (Buffer.byteLength(body)>snapshotBudget) throw unavailable();
    if (this.db.prepare('UPDATE model_keys SET body=?, mac=? WHERE id=1').run(body,this.#mac(body)).changes!==1) throw unavailable();
  }

  #transaction<T>(action:()=>T): T {
    if (!this.#secret || !this.bindingCurrent()) throw unavailable();
    this.check();
    this.db.exec('BEGIN EXCLUSIVE');
    try {
      const result = action();
      // Rotation and resume can consult a synchronous caller policy.
      if (!this.bindingCurrent()) throw unavailable();
      this.db.exec('COMMIT');
      return result;
    } catch {
      try { this.db.exec('ROLLBACK'); } catch { /* never return unchecked data */ }
      throw unavailable();
    }
  }

  find(token:string,now=Date.now()): AuthenticatedModelKey | undefined {
    if (!opaqueKeyPattern.test(token)) return undefined;
    const candidate = Buffer.from(hashApiKey(token),'ascii');
    return this.#transaction(() => {
      let found: Row | undefined;
      for (const row of this.#read()) {
        if (timingSafeEqual(candidate,Buffer.from(row.verifier,'ascii')) && this.#current(row) && !row.paused &&
          row.issuedAt<=now && now<row.expiresAt) found=row;
      }
      if (!found) return undefined;
      const {verifier:_digest,...key} = found;
      return key;
    });
  }

  list(owner:string) {
    return this.#transaction(()=>this.#read().filter(row=>row.owner===owner && this.#current(row)).map(publicRow));
  }

  // The issuer's label alone is insufficient: its Gateway credential may
  // have been replaced. Keep unrelated rows and both verifiers inside the store.
  boundScopes(owner: string, ownerVerifier: string) {
    return this.#transaction(() => this.#read()
      .filter(row => row.owner === owner && this.matchesIssuer(row, ownerVerifier))
      .map(({id, models, issuedAt, expiresAt, paused, maxOutputTokens}) => ({id, models, issuedAt, expiresAt, paused, maxOutputTokens})));
  }

  #mint(rows:Row[],owner:string,binding:string,grant:Grant,expiresAt:number,now:number,paused?:true) {
    const secret = 'sk-si-'+randomBytes(32).toString('base64url');
    const row = {...grant,...(paused ? {paused} : {}),
      ...(this.authorizationEpoch===undefined ? {} : {authorizationEpoch:this.authorizationEpoch}),
      id:randomUUID(),owner,ownerBinding:binding,verifier:hashApiKey(secret),issuedAt:now,expiresAt};
    this.#write([...rows,row]);
    return {key:publicRow(row),secret};
  }

  issue(owner:string,ownerVerifier:string,grant:Grant,expiresAt:number,now=Date.now()) {
    return this.#transaction(()=>{
      const rows = this.#read().filter(row=>this.#current(row) && row.expiresAt>now);
      if (rows.length>=maxKeys || rows.filter(row=>row.owner===owner).length>=8) return undefined;
      return this.#mint(rows,owner,this.#owner(owner,ownerVerifier),grant,expiresAt,now);
    });
  }

  rotate(owner:string,ownerVerifier:string,id:string,stillAllowed:(models:readonly string[])=>boolean,now=Date.now()) {
    return this.#transaction(()=>{
      const rows = this.#read();
      const binding = this.#owner(owner,ownerVerifier);
      const old = rows.find(row=>row.owner===owner && row.id===id && row.ownerBinding===binding);
      if (!old || !this.#current(old) || old.issuedAt>now || old.expiresAt<=now || !stillAllowed(old.models)) return undefined;
      const {models,rpm,concurrency,name,note,paused,maxOutputTokens}=old;
      return this.#mint(rows.filter(row=>row.id!==id),owner,binding,{models,rpm,concurrency,name,note,maxOutputTokens},old.expiresAt,now,paused);
    });
  }

  setPaused(owner:string,ownerVerifier:string,id:string,paused:boolean,
    stillAllowed:(models:readonly string[])=>boolean,now=Date.now()): 'updated' | 'unchanged' | undefined {
    return this.#transaction(()=>{
      const rows = this.#read();
      const binding = this.#owner(owner,ownerVerifier);
      const old = rows.find(row=>row.owner===owner && row.id===id && row.ownerBinding===binding);
      if (!old || !this.#current(old) || old.issuedAt>now || old.expiresAt<=now || (!paused && !stillAllowed(old.models))) return undefined;
      if (!!old.paused===paused) return 'unchanged';
      const {paused:_prior,...active}=old;
      this.#write(rows.map(row=>row.id===id ? {...active,...(paused ? {paused:true as const} : {})} : row));
      return 'updated';
    });
  }

  revoke(owner:string,id:string): boolean {
    return this.#transaction(()=>{
      const rows = this.#read();
      const next = rows.filter(row=>row.owner!==owner || row.id!==id || !this.#current(row));
      if (next.length===rows.length) return false;
      this.#write(next);
      return true;
    });
  }

  clear() {
    if (!this.#secret) return;
    this.#secret = undefined;
    this.db.close();
  }
}
