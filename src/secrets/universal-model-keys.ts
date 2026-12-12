import { createHmac, createSecretKey, randomBytes, randomUUID, timingSafeEqual, type KeyObject } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { hashApiKey } from '../auth/middleware.js';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import type { ModelHubConfig } from '../providers/model-hub-config.js';
import { databasePath, requireRollbackJournal } from '../security/durable-trust.js';
import { requireModelHubStoragePlatform } from './model-hub-storage-platform.js';

type Options = NonNullable<ModelHubConfig['universalKeys']>;
const diskBudget = 192 * 1024;
const snapshotBudget = 64 * 1024;
const maxKeys = 64;
const ddl = 'CREATE TABLE model_keys (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, mac BLOB NOT NULL CHECK(length(mac)=32)) STRICT';
export const opaqueKeyPattern = /^sk-si-[A-Za-z0-9_-]{43}$/;
const verifier = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const ownerBinding = z.string().regex(/^[a-f0-9]{64}$/);
export const keyGrant = z.object({
  models: z.array(z.string().regex(/^[a-z]+\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)).min(1).max(16)
    .refine(items=>new Set(items).size===items.length),
  name: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional(),
  note: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional(),
  rpm: z.number().int().min(1).max(6),
  concurrency: z.number().int().min(1).max(2),
}).strict();
const rowSchema = keyGrant.extend({
  id: z.uuid(),
  paused: z.literal(true).optional(),
  owner: z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  ownerBinding,
  verifier,
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
}).strict().refine(row=>row.expiresAt>row.issuedAt);
const snapshot = z.array(rowSchema).max(maxKeys).refine(rows=>
  new Set(rows.map(r=>r.id)).size===rows.length && new Set(rows.map(r=>r.verifier)).size===rows.length);
type Row = z.infer<typeof rowSchema>;
type Grant = z.infer<typeof keyGrant>;
export type AuthenticatedModelKey = Omit<Row,'verifier'>;
const publicRow = ({verifier:_digest, ownerBinding:_parent, ...meta}: Row) => meta;
const unavailable = () => new Error('Universal model key store unavailable');

export class UniversalModelKeys {
  #secret: KeyObject | undefined;
  private constructor(private readonly options: Options, private readonly db: SqliteDatabase,
    key: KeyObject, private readonly check: () => void) { this.#secret = key; }

  static open(options: Options, initialize = false): UniversalModelKeys {
    requireModelHubStoragePlatform('Universal Model Key store');
    const encoded = process.env[options.integrityKeyEnv];
    if (!encoded || !/^[A-Za-z0-9_-]{43}$/.test(encoded)) throw unavailable();
    const raw = Buffer.from(encoded,'base64url');
    if (raw.length !== 32 || raw.toString('base64url') !== encoded) { raw.fill(0); throw unavailable(); }
    const key = createSecretKey(raw);
    raw.fill(0);
    const sqlite = loadSqlite();
    if (!sqlite) throw unavailable();
    const file = databasePath(options.file,initialize), identity = lstatSync(file);
    const check = () => {
      const current = lstatSync(databasePath(file,false));
      if (current.dev!==identity.dev || current.ino!==identity.ino || current.size>diskBudget) throw unavailable();
    };
    check();
    const db = new sqlite.DatabaseSync(file);
    try {
      requireRollbackJournal(db);
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 150; PRAGMA locking_mode = EXCLUSIVE');
      const pageSize = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
      if (!Number.isSafeInteger(pageSize) || pageSize<512 || pageSize>65536) throw unavailable();
      db.exec('PRAGMA max_page_count = '+Math.floor(diskBudget/pageSize));
      const store = new UniversalModelKeys(options,db,key,check);
      store.#transaction(() => {
        if (initialize) {
          db.exec(ddl);
          db.prepare('INSERT INTO model_keys VALUES(1,?,?)').run('[]',store.#mac('[]'));
        }
        store.#read();
      });
      if (initialize) {
        const fd = openSync(dirname(file),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      return store;
    } catch { db.close(); throw unavailable(); }
  }

  #mac(body: string) {
    return createHmac('sha256',this.#secret!).update(JSON.stringify(['sigilrail:model-keys:v1',this.options.storeId,body])).digest();
  }

  #owner(owner:string, verifier:string) {
    if (!this.#secret) throw unavailable();
    return createHmac('sha256',this.#secret).update(JSON.stringify(['sigilrail:model-key-owner:v1',this.options.storeId,owner,verifier])).digest('hex');
  }

  matchesIssuer(key:AuthenticatedModelKey, verifier:string): boolean {
    return timingSafeEqual(Buffer.from(key.ownerBinding,'ascii'),Buffer.from(this.#owner(key.owner,verifier),'ascii'));
  }

  #read(): Row[] {
    const schema = this.db.prepare('SELECT type, CASE WHEN length(sql)<=1024 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if (schema.length!==1 || schema[0]?.type!=='table' || schema[0].sql!==ddl) throw unavailable();
    const rows = this.db.prepare('SELECT id, CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END AS body, CASE WHEN length(mac)=32 THEN mac END AS mac FROM model_keys LIMIT 2').all(snapshotBudget);
    const row = rows[0];
    if (rows.length!==1 || row?.id!==1 || typeof row.body!=='string' || !(row.mac instanceof Uint8Array) ||
      !timingSafeEqual(row.mac,this.#mac(row.body))) throw unavailable();
    return snapshot.parse(JSON.parse(row.body));
  }

  #write(rows: Row[]) {
    const body = JSON.stringify(snapshot.parse(rows));
    if (Buffer.byteLength(body)>snapshotBudget) throw unavailable();
    if (this.db.prepare('UPDATE model_keys SET body=?, mac=? WHERE id=1').run(body,this.#mac(body)).changes!==1) throw unavailable();
  }

  #transaction<T>(action:()=>T): T {
    if (!this.#secret) throw unavailable();
    this.check();
    this.db.exec('BEGIN EXCLUSIVE');
    try {
      const result = action();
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
        if (timingSafeEqual(candidate,Buffer.from(row.verifier,'ascii')) && !row.paused && row.issuedAt<=now && now<row.expiresAt) found=row;
      }
      if (!found) return undefined;
      const {verifier:_digest,...key} = found;
      return key;
    });
  }

  list(owner:string) {
    return this.#transaction(()=>this.#read().filter(row=>row.owner===owner).map(publicRow));
  }

  #mint(rows:Row[],owner:string,binding:string,grant:Grant,expiresAt:number,now:number,paused?:true) {
    const secret = 'sk-si-'+randomBytes(32).toString('base64url');
    const row = {...grant,...(paused ? {paused} : {}),id:randomUUID(),owner,ownerBinding:binding,verifier:hashApiKey(secret),issuedAt:now,expiresAt};
    this.#write([...rows,row]);
    return {key:publicRow(row),secret};
  }

  issue(owner:string,ownerVerifier:string,grant:Grant,expiresAt:number,now=Date.now()) {
    return this.#transaction(()=>{
      const rows = this.#read().filter(row=>row.expiresAt>now);
      if (rows.length>=maxKeys || rows.filter(row=>row.owner===owner).length>=8) return undefined;
      return this.#mint(rows,owner,this.#owner(owner,ownerVerifier),grant,expiresAt,now);
    });
  }

  rotate(owner:string,ownerVerifier:string,id:string,stillAllowed:(models:readonly string[])=>boolean,now=Date.now()) {
    return this.#transaction(()=>{
      const rows = this.#read();
      const binding = this.#owner(owner,ownerVerifier);
      const old = rows.find(row=>row.owner===owner && row.id===id && row.ownerBinding===binding);
      if (!old || old.issuedAt>now || old.expiresAt<=now || !stillAllowed(old.models)) return undefined;
      const {models,rpm,concurrency,name,note,paused}=old;
      return this.#mint(rows.filter(row=>row.id!==id),owner,binding,{models,rpm,concurrency,name,note},old.expiresAt,now,paused);
    });
  }

  setPaused(owner:string,ownerVerifier:string,id:string,paused:boolean,
    stillAllowed:(models:readonly string[])=>boolean,now=Date.now()): 'updated' | 'unchanged' | undefined {
    return this.#transaction(()=>{
      const rows = this.#read();
      const binding = this.#owner(owner,ownerVerifier);
      const old = rows.find(row=>row.owner===owner && row.id===id && row.ownerBinding===binding);
      if (!old || old.issuedAt>now || old.expiresAt<=now || (!paused && !stillAllowed(old.models))) return undefined;
      if (!!old.paused===paused) return 'unchanged';
      const {paused:_prior,...active}=old;
      this.#write(rows.map(row=>row.id===id ? {...active,...(paused ? {paused:true as const} : {})} : row));
      return 'updated';
    });
  }

  revoke(owner:string,id:string): boolean {
    return this.#transaction(()=>{
      const rows = this.#read();
      const next = rows.filter(row=>row.owner!==owner || row.id!==id);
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
