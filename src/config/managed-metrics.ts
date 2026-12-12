import { createHmac, createSecretKey, timingSafeEqual, type KeyObject } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from '../security/durable-trust.js';

const ddl = 'CREATE TABLE managed_metrics (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, mac BLOB NOT NULL CHECK(length(mac)=32)) STRICT';
const maxBytes = 192 * 1024;
const historySize = 64;
const bodyBytes = 16 * 1024;
const entry = z.object({
  revision:z.number().int().min(0).max(999_999_999_999_999),
  enabled:z.boolean(),
  modifiedAt:z.iso.datetime(),
  actor:z.string().regex(/^(bootstrap|[a-f0-9]{64})$/),
}).strict();
const format = z.object({version:z.literal(1),history:z.array(entry).min(1).max(historySize)}).strict()
  .refine(({history})=>history.every((row,i)=>i===0 ||
    (row.revision===history[i-1]!.revision+1 && row.enabled!==history[i-1]!.enabled)));
export type MetricsRevision = Readonly<z.infer<typeof entry>>;
const unavailable = () => new Error('Managed metrics store unavailable');

export class ManagedMetricsStore {
  #key: KeyObject | undefined;
  #history: readonly MetricsRevision[] | undefined;
  private constructor(private readonly file:string, private readonly db:SqliteDatabase, key:KeyObject,
    private readonly check:()=>void) { this.#key=key; }

  static open(path:string, initialize=false):ManagedMetricsStore {
    if (!isAbsolute(path)) throw unavailable();
    const encoded=process.env.SIGILRAIL_MANAGED_METRICS_KEY;
    if (!encoded || !/^[A-Za-z0-9_-]{43}$/.test(encoded)) throw unavailable();
    const raw=Buffer.from(encoded,'base64url');
    if (raw.length!==32 || raw.toString('base64url')!==encoded) { raw.fill(0); throw unavailable(); }
    const key=createSecretKey(raw); raw.fill(0);
    const sqlite=loadSqlite();
    if (!sqlite) throw unavailable();
    try {
      const file=databasePath(path,initialize), identity=lstatSync(file);
      const check=()=>{
        const st=lstatSync(databasePath(file,false));
        if (st.dev!==identity.dev || st.ino!==identity.ino || st.size>maxBytes) throw unavailable();
      };
      check();
      const db=new sqlite.DatabaseSync(file);
      try {
        requireRollbackJournal(db);
        // Retain the single private SQLite writer until close. Never wait in the HTTP path.
        db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE');
        const page=Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
        if (!Number.isSafeInteger(page) || page<512 || page>65536) throw unavailable();
        db.exec('PRAGMA max_page_count = '+Math.floor(maxBytes/page));
        const store=new ManagedMetricsStore(file,db,key,check);
        store.#history=store.#transaction(()=>{
          if (initialize) {
            db.exec(ddl);
            const body=JSON.stringify({version:1,history:[{revision:0,enabled:false,modifiedAt:new Date().toISOString(),actor:'bootstrap'}]});
            db.prepare('INSERT INTO managed_metrics VALUES(1,?,?)').run(body,store.#mac('snapshot',body));
          }
          return store.#read();
        });
        if (initialize) {
          const fd=openSync(dirname(file),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
          try { fsyncSync(fd); } finally { closeSync(fd); }
        }
        return store;
      } catch { db.close(); throw unavailable(); }
    } catch { throw unavailable(); }
  }

  get head() { return this.#history?.at(-1); }
  get history() { return this.#history; }
  #mac(domain:string, data:string) {
    return createHmac('sha256',this.#key!).update(JSON.stringify(['sigilrail:managed-metrics:v1',domain,this.file,data])).digest();
  }

  #read():readonly MetricsRevision[] {
    const schema=this.db.prepare('SELECT type, CASE WHEN length(sql)<=512 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if (schema.length!==1 || schema[0]?.type!=='table' || schema[0].sql!==ddl) throw unavailable();
    const rows=this.db.prepare('SELECT id, CASE WHEN length(CAST(body AS BLOB))<=? THEN body END AS body, CASE WHEN length(mac)=32 THEN mac END AS mac FROM managed_metrics LIMIT 2').all(bodyBytes);
    const row=rows[0];
    if (rows.length!==1 || row?.id!==1 || typeof row.body!=='string' || !(row.mac instanceof Uint8Array) ||
        !timingSafeEqual(row.mac,this.#mac('snapshot',row.body))) throw unavailable();
    return Object.freeze(format.parse(JSON.parse(row.body)).history.map(value=>Object.freeze(value)));
  }

  #transaction<T>(fn:()=>T):T {
    this.check();
    this.db.exec('BEGIN EXCLUSIVE');
    try {
      const result=fn();
      this.db.exec('COMMIT');
      return result;
    } catch {
      try { this.db.exec('ROLLBACK'); } catch { /* do not reuse after an ambiguous commit */ }
      throw unavailable();
    }
  }

  set(expected:number, enabled:boolean, actor:string):boolean {
    if (!this.#key || !this.head || this.head.revision!==expected) return false;
    try {
      const previous=this.#history!;
      this.#history=this.#transaction(()=>{
        const history=this.#read();
        if (JSON.stringify(history)!==JSON.stringify(previous)) throw unavailable();
        const head=history.at(-1)!;
        if (head.enabled===enabled) return history;
        const next=Object.freeze(entry.parse({
          revision:head.revision+1, enabled, modifiedAt:new Date().toISOString(),
          actor:this.#mac('operator',actor).toString('hex'),
        }));
        const updated=Object.freeze([...history.slice(-(historySize-1)),next]);
        const body=JSON.stringify({version:1,history:updated});
        if (Buffer.byteLength(body)>bodyBytes ||
          this.db.prepare('UPDATE managed_metrics SET body=?, mac=? WHERE id=1').run(body,this.#mac('snapshot',body)).changes!==1) throw unavailable();
        return updated;
      });
      return true;
    } catch {
      // If commit status is indeterminate, stop reading or writing through this handle.
      this.close();
      throw unavailable();
    }
  }

  close() {
    if (this.#key) { this.#key=undefined; this.#history=undefined; this.db.close(); }
  }
}
