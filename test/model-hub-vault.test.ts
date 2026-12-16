import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
