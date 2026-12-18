import { spawnSync } from 'node:child_process';
import { createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../src/auth/middleware.js';
import { Gateway } from '../src/gateway/index.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { EncryptedModelHubCredentials } from '../src/secrets/model-hub-vault.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';

const integrityKeyEnv = 'SIGILRAIL_UNIVERSAL_KEYS_POSIX';
const masterKeyEnv = 'SIGILRAIL_MODEL_VAULT_TEST';
const checkpointPinEnv = 'SIGILRAIL_VAULT_PIN_TEST';
const providerKey = 'synthetic-provider-only-key';
const managerKey = 'synthetic-manager-gateway-key';
const callerKey = 'synthetic-caller-gateway-key';
const local = globalThis.fetch;
const available = process.platform !== 'win32' && !!loadSqlite();

describe.skipIf(!available)('encrypted Model Hub credential store', () => {
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'sigilrail-vault-test-'));
    chmodSync(dir, 0o700);
    const file = join(dir, 'keys.db');
    const master = randomBytes(32).toString('base64url');
    vi.stubEnv(masterKeyEnv, master);
    const settings = {credentialSource:'managed-encrypted', models:['test-model'], clientIds:['key:caller']};
    const hub = ModelHubSchema.parse({openai:settings, anthropic:settings, credentialManagement:{
      mode:'encrypted-local', file, storeId:randomUUID(), masterKeyEnv,
      keyId:'fixture', keyVersion:1, managerClientIds:['key:manager'],
    }});
    return {hub, file, master, dir, cleanup: () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir,{recursive:true,force:true}); }};
  }

  function pairedFixture() {
    const {dir, master, hub, cleanup} = fixture();
    const integrity = randomBytes(32).toString('base64url');
    vi.stubEnv(integrityKeyEnv, integrity);
    const universalKeys = {file:join(dir,'grants.db'),storeId:randomUUID(),integrityKeyEnv,issuerClientIds:['key:caller']};
    const modelHub = ModelHubSchema.parse({...hub, universalKeys, openaiCompatibleCatalog:true, openaiCompatibleInference:true});
    return {dir, master, integrity, modelHub, universalKeys, cleanup};
  }

  it('rejects invalid and noncanonical roots before creating either database', async () => {
    const {dir, modelHub, universalKeys, cleanup} = pairedFixture();
    try {
      // B has nonzero unused bits; a permissive decoder returns the same
      // 32 bytes as for the all-A encoding, even though the spelling differs.
      const alias = 'A'.repeat(42)+'B';
      expect(Buffer.from(alias,'base64url').toString('base64url')).toBe('A'.repeat(43));
      for (const invalid of [undefined, '', alias, 'A'.repeat(43)+'=', 'A'.repeat(42)+'+']) {
        vi.stubEnv(masterKeyEnv, invalid);
        vi.stubEnv(integrityKeyEnv, invalid);
        await expect(EncryptedModelHubCredentials.open(modelHub, true)).rejects.toThrow(/^Model Hub encrypted credential store unavailable$/);
        expect(() => UniversalModelKeys.open(universalKeys, true)).toThrow(/^Universal model key store unavailable$/);
        expect(readdirSync(dir)).toEqual([]);
      }
    } finally { cleanup(); }
  });

  it('preserves both v1 vault key derivations and the unmodified SI integrity key on disk', async () => {
    const {master, integrity, modelHub, universalKeys, cleanup} = pairedFixture();
    const options = modelHub.credentialManagement!;
    if (options.mode !== 'encrypted-local') throw new Error('Expected persisted fixture');
    try {
      const vault = await EncryptedModelHubCredentials.open(modelHub, true);
      try { vault.replace('openai', vault.status('openai').revision, providerKey); }
      finally { vault.clear(); }
      const keys = UniversalModelKeys.open(universalKeys, true);
      try {
        keys.issue('key:caller', hashApiKey(callerKey), {models:['openai/test-model'],rpm:1,concurrency:1}, Date.now()+60_000);
      } finally { keys.clear(); }

      // Check the persisted records independently of the production readers.
      const derive = (purpose:string) => hkdfSync('sha256', Buffer.from(master,'base64url'),
        options.storeId, 'sigilrail:model-hub:vault:v1:'+purpose, 32);
      const db = new (loadSqlite()!.DatabaseSync)(options.file);
      try {
        const mac = createHmac('sha256', derive('integrity'));
        const rows = db.prepare('SELECT * FROM vault ORDER BY provider').all();
        expect(rows.map(row=>row.provider)).toEqual(['anthropic','openai']);
        for (const row of rows) {
          const aad = Buffer.from(JSON.stringify(['sigilrail:model-hub:vault',1,options.storeId,'fixture',1,
            ['openai','anthropic'],row.provider,row.provider+':default',row.rev,row.version]));
          const body = row.body as Uint8Array, nonce = row.nonce as Uint8Array, tag = row.tag as Uint8Array;
          const size = Buffer.alloc(2);
          size.writeUInt16BE(body.length);
          mac.update(aad).update(nonce).update(tag).update(size).update(body);
          const decipher = createDecipheriv('aes-256-gcm', derive('encryption'), nonce);
          decipher.setAAD(aad).setAuthTag(tag);
          expect(Buffer.concat([decipher.update(body),decipher.final()]).toString()).toBe(row.provider==='openai' ? providerKey : '');
        }
        expect(db.prepare('SELECT seal FROM vault_integrity').all()[0]!.seal).toEqual(new Uint8Array(mac.digest()));
      } finally { db.close(); }
      const grants = new (loadSqlite()!.DatabaseSync)(universalKeys.file);
      try {
        const {body,mac} = grants.prepare('SELECT * FROM model_keys').all()[0]!;
        const hmac = (fields:string[]) => createHmac('sha256', Buffer.from(integrity,'base64url')).update(JSON.stringify(fields)).digest();
        expect(mac).toEqual(new Uint8Array(hmac(['sigilrail:model-keys:v1',universalKeys.storeId,body as string])));
        expect(JSON.parse(body as string)[0].ownerBinding).toBe(
          hmac(['sigilrail:model-key-owner:v1',universalKeys.storeId,'key:caller',hashApiKey(callerKey)]).toString('hex'));
      } finally { grants.close(); }
    } finally { cleanup(); }
  });

  it('rejects a changed storage generation during root resolution before initializing a file', async () => {
    const {dir, modelHub, cleanup} = pairedFixture();
    try {
      const storage = modelHub.credentialManagement!;
      if (storage.mode !== 'encrypted-local') throw new Error('Expected persisted fixture');
      const opening = EncryptedModelHubCredentials.open(modelHub, true);
      storage.keyVersion++;
      await expect(opening).rejects.toThrow(/^Model Hub encrypted credential store unavailable$/);
      expect(readdirSync(dir)).toEqual([]);
    } finally { cleanup(); }
  });

  it('keeps only frozen storage identities, not policy snapshots, and refuses binding drift', async () => {
    const {modelHub, universalKeys, cleanup} = pairedFixture();
    let vault: EncryptedModelHubCredentials | undefined, keys: UniversalModelKeys | undefined;
    try {
      const storage = modelHub.credentialManagement!;
      if (storage.mode !== 'encrypted-local') throw new Error('Expected persisted fixture');
      vault = await EncryptedModelHubCredentials.open(modelHub, true);
      keys = UniversalModelKeys.open(universalKeys, true);
      const {file, storeId, keyId, keyVersion} = storage;
      expect(vault['options']).toEqual({file, storeId, keyId, keyVersion});
      expect(keys['options']).toEqual({file:universalKeys.file, storeId:universalKeys.storeId});
      expect(Object.isFrozen(vault['options'])).toBe(true);
      expect(Object.isFrozen(keys['options'])).toBe(true);
      const saved = vault.replace('openai', vault.status('openai').revision, providerKey)!;
      const owner = 'key:caller', verifier = hashApiKey(callerKey);
      const issued = keys.issue(owner, verifier, {models:['openai/test-model'],rpm:1,concurrency:1}, Date.now()+60_000)!;
      const live = keys.find(issued.secret)!;
      expect(keys.matchesIssuer(live, verifier)).toBe(true);
      const original = {...storage};
      for (const edit of [{file:file+'.new'}, {storeId:randomUUID()}, {keyId:'next'}, {keyVersion:2}, {masterKeyEnv:masterKeyEnv+'_NEXT'}]) {
        Object.assign(storage, edit);
        expect(() => vault!.status('openai')).toThrow(/^Model Hub encrypted credential store unavailable$/);
        Object.assign(storage, original);
      }
      const anthropic = modelHub.anthropic;
      delete modelHub.anthropic;
      expect(() => vault!.status('openai')).toThrow(/^Model Hub encrypted credential store unavailable$/);
      modelHub.anthropic = anthropic;
      const previous = {...universalKeys};
      for (const edit of [{file:previous.file+'.new'}, {storeId:randomUUID()}, {integrityKeyEnv:integrityKeyEnv+'_NEXT'}]) {
        Object.assign(universalKeys, edit);
        expect(() => keys!.list(owner)).toThrow(/^Universal model key store unavailable$/);
        expect(keys.matchesIssuer(live, verifier)).toBe(false);
        Object.assign(universalKeys, previous);
      }
      // A synchronous change during policy evaluation must not commit a rotation.
      expect(() => keys!.rotate(owner, verifier, live.id, () => {
        universalKeys.storeId = randomUUID();
        return true;
      })).toThrow(/^Universal model key store unavailable$/);
      Object.assign(universalKeys, previous);
      expect(keys.list(owner)).toEqual([issued.key]);
      vault.clear();
      keys.clear();
      vault = await EncryptedModelHubCredentials.open(modelHub);
      keys = UniversalModelKeys.open(universalKeys);
      expect(vault.status('openai')).toEqual(saved);
      expect(keys.matchesIssuer(keys.find(issued.secret)!, verifier)).toBe(true);
    } finally { vault?.clear(); keys?.clear(); cleanup(); }
  });

  it('retains the opened store identities across Gateway reload without pinning issuer or manager authority', async () => {
    const {modelHub, cleanup} = pairedFixture();
    let gateway: Gateway | undefined;
    try {
      (await EncryptedModelHubCredentials.open(modelHub, true)).clear();
      UniversalModelKeys.open(modelHub.universalKeys!, true).clear();
      const config = (manager: string, caller: string) => ({
        host:'127.0.0.1', port:0, logLevel:'error' as const, servers:[], modelHub:structuredClone(modelHub),
        auth:{strategy:'api-key' as const, apiKeys:[
          {name:'manager',key:hashApiKey(manager)}, {name:'caller',key:hashApiKey(caller)},
        ]},
      });
      gateway = new Gateway(config(managerKey, callerKey));
      await gateway.start();
      const base = 'http://127.0.0.1:'+gateway.address()!.port;
      const call = (path: string, token: string, body?: unknown) => local(base+path, {
        method:body ? 'POST' : 'GET', headers:{authorization:'Bearer '+token,'content-type':'application/json'},
        body:JSON.stringify(body),
      });
      const grant = {models:['openai/test-model'],ttlSeconds:3600,rpm:1,concurrency:1};
      const first = await call('/api/v1/ai/keys', callerKey, grant);
      expect(first.status).toBe(201);
      const {apiKey} = await first.json();
      expect((await call('/v1/models', apiKey)).status).toBe(200);
      const replacement = config(managerKey+'-next', callerKey+'-next');
      await gateway.reload(replacement);
      expect((await call('/v1/models', apiKey)).status).toBe(401);
      expect((await call('/api/v1/ai/credentials', managerKey)).status).toBe(401);
      expect((await call('/api/v1/ai/credentials', managerKey+'-next')).status).toBe(200);
      const second = await call('/api/v1/ai/keys', callerKey+'-next', grant);
      expect(second.status).toBe(201);
      const rotated = (await second.json()).apiKey;
      expect((await call('/v1/models', rotated)).status).toBe(200);
      const changed = structuredClone(replacement);
      changed.modelHub.universalKeys!.storeId = randomUUID();
      await expect(gateway.reload(changed)).rejects.toThrow('Model Hub settings require restart');
      expect((await call('/v1/models', rotated)).status).toBe(200);
    } finally { await gateway?.stop(); cleanup(); }
  });

  it('retains the distinct disk ceilings and checks both live file identities on every transaction', async () => {
    const {modelHub, universalKeys, cleanup} = pairedFixture();
    let vault: EncryptedModelHubCredentials | undefined, keys: UniversalModelKeys | undefined;
    try {
      vault = await EncryptedModelHubCredentials.open(modelHub, true);
      keys = UniversalModelKeys.open(universalKeys, true);
      for (const [store, limit] of [[vault, 128 * 1024], [keys, 192 * 1024]] as const) {
        const db = store['db'];
        const pragma = (name:string) => Object.values(db.prepare('PRAGMA '+name).all()[0]!)[0];
        expect(pragma('journal_mode')).toBe('delete');
        expect(pragma('synchronous')).toBe(3);
        expect(pragma('locking_mode')).toBe('exclusive');
        expect(pragma('trusted_schema')).toBe(0);
        expect(pragma('busy_timeout')).toBe(150);
        expect(Number(pragma('max_page_count')) * Number(pragma('page_size'))).toBe(limit);
        const file = store['options'].file;
        renameSync(file, file+'.old');
        writeFileSync(file, readFileSync(file+'.old'), {flag:'wx',mode:0o600});
      }
      expect(() => vault!.status('openai')).toThrow('store unavailable');
      expect(() => keys!.list('key:caller')).toThrow('store unavailable');
    } finally { vault?.clear(); keys?.clear(); cleanup(); }
  });

  it('bootstraps both stores with the CLI and preserves credentials, grants and revocation across Gateway restarts', async () => {
    const {dir, master, integrity, modelHub, cleanup} = pairedFixture();
    const auth = {strategy:'api-key' as const,apiKeys:[
      {name:'manager',key:hashApiKey(managerKey)}, {name:'caller',key:hashApiKey(callerKey)},
    ]};
    let gateway: Gateway | undefined;
    const start = async () => {
      gateway = new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],modelHub,auth});
      await gateway.start();
      return 'http://127.0.0.1:'+gateway.address()!.port;
    };
    const call = (url:string,key:string,method='GET',body?:unknown) => local(url,{method,headers:{
      Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
    try {
      const file = join(dir,'gateway.json');
      writeFileSync(file, JSON.stringify({version:13,host:'127.0.0.1',servers:[],auth,modelHub}), {flag:'wx',mode:0o600});
      const init = (command:string) => spawnSync(process.execPath,['--import','tsx','src/cli.ts',command,'-c',file],{
        env:{[masterKeyEnv]:master,[integrityKeyEnv]:integrity}, timeout:30_000, encoding:'utf8',
      });
      const commands = ['init-model-hub-vault','init-universal-model-keys'];
      for (const command of commands) expect(init(command).status).toBe(0);
      let base = await start();
      const slots = await (await call(base+'/api/v1/ai/credentials',managerKey)).json();
      const expectedRevision = slots.credentials.find((slot:{provider:string})=>slot.provider==='openai').revision;
      const write = await call(base+'/api/v1/ai/credentials/openai',managerKey,'PUT',{expectedRevision,secret:providerKey});
      expect(write.status).toBe(200);
      const saved = await write.json();
      const grant = {models:['openai/test-model'],ttlSeconds:3600,rpm:1,concurrency:1};
      const response = await call(base+'/api/v1/ai/keys',callerKey,'POST',grant);
      expect(response.status).toBe(201);
      const {key,apiKey} = await response.json();
      await gateway!.stop();
      for (const command of commands) {
        const repeated = init(command);
        expect(repeated.status).toBe(1);
        expect(repeated.stderr).toContain('Existing files are not overwritten');
      }
      base = await start();
      expect((await (await call(base+'/api/v1/ai/credentials',managerKey)).json()).credentials).toContainEqual(saved);
      const catalog = await (await call(base+'/v1/models',apiKey)).json();
      expect(catalog.data.map((model:{id:string})=>model.id)).toEqual(grant.models);
      expect((await call(base+'/api/v1/ai/keys/'+key.id,callerKey,'DELETE')).status).toBe(204);
      await gateway!.stop();
      base = await start();
      expect((await call(base+'/v1/models',apiKey)).status).toBe(401);
    } finally { await gateway?.stop(); cleanup(); }
  }, 90_000);

  it('requires an independently supplied exact checkpoint for Gateway admission and vault reads', async () => {
    const {hub, file, master, dir, cleanup} = fixture();
    const settings = {version:13,host:'127.0.0.1',port:0,logLevel:'error' as const,servers:[],modelHub:hub,
      auth:{strategy:'api-key' as const,apiKeys:[{name:'manager',key:managerKey},{name:'caller',key:callerKey}]}};
    const configPath = join(dir,'gateway.json');
    let gateway: Gateway | undefined;
    const address=()=>gateway?.address();
    let calls = 0;
    const provider = createServer((req,res)=>{
      calls++;
      expect(req.headers.authorization).toBe('Bearer '+providerKey);
      req.resume();
      req.once('end',()=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
        object:'response',status:'completed',output:[{type:'message',role:'assistant',
          content:[{type:'output_text',text:'checkpoint fixture response'}]}],
      })));
    });
    try {
      const first = await EncryptedModelHubCredentials.open(hub,true);
      try { first.replace('openai',first.status('openai').revision,'old-synthetic-credential'); }
      finally { first.clear(); }
      const older = readFileSync(file);
      const next = await EncryptedModelHubCredentials.open(hub);
      let revision: string;
      try { revision=next.replace('openai',next.status('openai').revision,providerKey)!.revision; }
      finally { next.clear(); }
      const current = readFileSync(file);
      writeFileSync(configPath,JSON.stringify({...settings,port:4000}),{mode:0o600,flag:'wx'});
      const inspect = spawnSync(process.execPath,['--import','tsx','src/cli.ts','inspect-model-hub-vault-pin','-c',configPath],{
        encoding:'utf8',env:{[masterKeyEnv]:master},timeout:30_000,
      });
      expect(inspect.status).toBe(0);
      expect(inspect.stdout).toMatch(/^[a-f0-9]{64}\n$/);
      expect(inspect.stdout).not.toContain(providerKey);
      expect(readFileSync(file).equals(current)).toBe(true);
      const pin=inspect.stdout.trim();
      const modelHub=ModelHubSchema.parse({...hub,credentialManagement:{...hub.credentialManagement,checkpointPinEnv}});
      const start = () => {
        gateway = new Gateway({...settings,modelHub});
        return gateway.start();
      };
      vi.stubEnv(checkpointPinEnv,undefined);
      await expect(start()).rejects.toThrow('encrypted credential store unavailable');
      expect(gateway?.address()).toBeFalsy();
      vi.stubEnv(checkpointPinEnv,'0'.repeat(64));
      await expect(start()).rejects.toThrow('encrypted credential store unavailable');
      expect(gateway?.address()).toBeFalsy();
      vi.stubEnv(checkpointPinEnv,pin);
      await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
      const upstream = 'http://127.0.0.1:' + (provider.address() as AddressInfo).port;
      vi.spyOn(globalThis,'fetch').mockImplementation((destination,options)=>{
        if (String(destination)!=='https://api.openai.com/v1/responses') throw Error('Unexpected provider destination');
        return local(upstream,options);
      });
      await start();
      const url='http://127.0.0.1:'+gateway!.address()!.port+'/api/v1/ai';
      const request=(path:string,key:string,method='GET',body?:unknown)=>local(url+path,{method,headers:{
        Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
      const inference = () => request('/inference',callerKey,'POST',{provider:'openai',model:'test-model',input:'fixture'});
      expect((await inference()).status).toBe(200);
      expect(calls).toBe(1);
      expect((await request('/credentials',callerKey)).status).toBe(403);
      const roster=await request('/credentials',managerKey);
      expect(await roster.json()).toMatchObject({credentials:expect.arrayContaining([{configured:true,provider:'openai',revision}])});
      for (const [method,body] of [['PUT',{expectedRevision:revision,secret:'ignored-replacement'}],['DELETE',{expectedRevision:revision}]] as const) {
        const refused=await request('/credentials/openai',managerKey,method,body);
        expect(refused.status).toBe(409);
        expect(await refused.json()).toEqual({error:'credential-checkpoint-read-only'});
      }
      vi.stubEnv(checkpointPinEnv,'0'.repeat(64));
      expect((await inference()).status).toBe(503);
      expect(calls).toBe(1);
      vi.stubEnv(checkpointPinEnv,pin);
      await gateway!.stop(); gateway=undefined;
      expect(readFileSync(file).equals(current)).toBe(true);

      // Restore an earlier fixture snapshot, retaining the independent pin.
      // Rejection occurs before the Gateway binds any socket or uses a secret.
      writeFileSync(file,older,{mode:0o600});
      await expect(start()).rejects.toThrow('encrypted credential store unavailable');
      expect(address()).toBeFalsy();
      expect(calls).toBe(1);
      writeFileSync(file,current,{mode:0o600});
      await start();
      expect(address()).toBeTruthy();
    } finally {
      if (address()) await gateway?.stop();
      if (provider.listening) {
        provider.closeAllConnections();
        await new Promise<void>(resolve=>provider.close(()=>resolve()));
      }
      cleanup();
    }
  },90_000);

  it('does not initialize a new vault when an external pin is already configured', async () => {
    const {hub,dir,cleanup}=fixture();
    try {
      const pinned=ModelHubSchema.parse({...hub,credentialManagement:{...hub.credentialManagement,checkpointPinEnv}});
      vi.stubEnv(checkpointPinEnv,'1'.repeat(64));
      await expect(EncryptedModelHubCredentials.open(pinned,true)).rejects.toThrow('encrypted credential store unavailable');
      expect(readdirSync(dir)).toEqual([]);
    } finally { cleanup(); }
  });

  it('initializes only explicitly and rejects missing, wrong or noncanonical keys and slot identities', async () => {
    const {hub, file, master, cleanup} = fixture();
    try {
      await expect(EncryptedModelHubCredentials.open(hub)).rejects.toThrow('store unavailable');
      const writer = await EncryptedModelHubCredentials.open(hub, true);
      try {
        expect(writer.read('openai')).toBeUndefined();
        await expect(EncryptedModelHubCredentials.open(hub)).rejects.toThrow('store unavailable');
        await expect(EncryptedModelHubCredentials.open(hub, true)).rejects.toThrow('store unavailable');
        expect(writer.read('openai')).toBeUndefined();
      } finally { writer.clear(); }
      expect(readFileSync(file).includes(master)).toBe(false);
      for (const invalid of ['', master + '=', randomBytes(32).toString('base64url')]) {
        vi.stubEnv(masterKeyEnv, invalid);
        await expect(EncryptedModelHubCredentials.open(hub)).rejects.toThrow('store unavailable');
      }
      vi.stubEnv(masterKeyEnv, master);
      for (const edit of [{storeId:randomUUID()}, {keyId:'different'}, {keyVersion:2}]) {
        const other = ModelHubSchema.parse({...hub,credentialManagement:{...hub.credentialManagement,...edit}});
        await expect(EncryptedModelHubCredentials.open(other)).rejects.toThrow('store unavailable');
      }
      const fewer = ModelHubSchema.parse({...hub,anthropic:undefined});
      await expect(EncryptedModelHubCredentials.open(fewer)).rejects.toThrow('store unavailable');
    } finally { cleanup(); }
  });

  it.each(['missing-record','corrupt-ciphertext','row-replay','wrong-provider'] as const)('fails closed on %s', async fault => {
    const {hub, file, cleanup} = fixture();
    try {
      const first = await EncryptedModelHubCredentials.open(hub, true);
      let old;
      try {
        first.replace('openai', first.status('openai').revision, providerKey);
      } finally { first.clear(); }
      const db = new (loadSqlite()!.DatabaseSync)(file);
      try { old = db.prepare("SELECT * FROM vault WHERE provider='openai'").all()[0]!; }
      finally { db.close(); }
      const second = await EncryptedModelHubCredentials.open(hub);
      try { second.replace('openai', second.status('openai').revision, 'another-synthetic-key'); }
      finally { second.clear(); }
      const maintenance = new (loadSqlite()!.DatabaseSync)(file);
      try {
        if (fault === 'missing-record') maintenance.exec("DELETE FROM vault WHERE provider='openai'");
        if (fault === 'corrupt-ciphertext') maintenance.exec("UPDATE vault SET tag=zeroblob(16) WHERE provider='openai'");
        if (fault === 'row-replay') maintenance.prepare("UPDATE vault SET rev=?, version=?, nonce=?, tag=?, body=? WHERE provider='openai'")
          .run(old.rev,old.version,old.nonce,old.tag,old.body);
        if (fault === 'wrong-provider') maintenance.prepare("UPDATE vault SET rev=?, version=?, nonce=?, tag=?, body=? WHERE provider='anthropic'")
          .run(old.rev,old.version,old.nonce,old.tag,old.body);
      } finally { maintenance.close(); }
      await expect(EncryptedModelHubCredentials.open(hub)).rejects.toThrow('store unavailable');
    } finally { cleanup(); }
  });

  it('keeps CAS revisions and removal across gateway restart, never sends secrets to management responses', async () => {
    const {hub, dir, file, cleanup} = fixture();
    let gateway: Gateway | undefined;
    const calls: string[] = [];
    vi.spyOn(globalThis,'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe('https://api.openai.com/v1/responses');
      calls.push(new Headers(init?.headers).get('authorization')!);
      return Response.json({object:'response', status:'completed',output:[
        {type:'message',role:'assistant',content:[{type:'output_text',text:'Visible fixture response'}]},
      ]});
    });
    try {
      const initial = await EncryptedModelHubCredentials.open(hub,true);
      initial.clear();
      async function start() {
        gateway = new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],modelHub:hub,
          auth:{strategy:'api-key',apiKeys:[{name:'manager',key:managerKey},{name:'caller',key:callerKey}]}});
        await gateway.start();
        return `http://127.0.0.1:${gateway.address()!.port}/api/v1/ai`;
      }
      const fetchApi = (url:string,key=managerKey,method='GET',body?:unknown) => local(url,{method,headers:{
        Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
      let url = await start();
      expect((await fetchApi(url+'/credentials',callerKey)).status).toBe(403);
      const old = await (await fetchApi(url+'/credentials')).json();
      expect(old.storage).toBe('encrypted-local');
      const revision = old.credentials.find((slot: {provider:string}) => slot.provider==='openai').revision;
      const write = await fetchApi(url+'/credentials/openai',managerKey,'PUT',{expectedRevision:revision,secret:providerKey});
      expect(write.status).toBe(200);
      const committed = await write.json();
      expect(committed).toEqual({configured:true,provider:'openai',revision:expect.any(String)});
      expect(committed.revision).not.toBe(revision);
      for (const item of readdirSync(dir)) expect(readFileSync(join(dir,item)).includes(providerKey)).toBe(false);
      await gateway!.stop();
      url = await start();
      const request = {provider:'openai',model:'test-model',input:'fixture'};
      expect((await fetchApi(url+'/inference',managerKey,'POST',request)).status).toBe(403);
      const result = await fetchApi(url+'/inference',callerKey,'POST',request);
      expect(result.status).toBe(200);
      expect((await result.json()).text).toBe('Visible fixture response');
      expect(calls).toEqual(['Bearer '+providerKey]);
      expect((await fetchApi(url+'/credentials/openai',managerKey,'DELETE',{expectedRevision:revision})).status).toBe(409);
      expect((await fetchApi(url+'/credentials/openai',managerKey,'DELETE',{expectedRevision:committed.revision})).status).toBe(200);
      await gateway!.stop();
      url = await start();
      expect((await fetchApi(url+'/inference',callerKey,'POST',request)).status).toBe(503);
      renameSync(file,file+'.old');
      expect((await fetchApi(url+'/credentials')).status).toBe(503);
      expect(calls).toHaveLength(1);
    } finally { await gateway?.stop(); cleanup(); }
  });
});
