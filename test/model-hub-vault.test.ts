import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { EncryptedModelHubCredentials } from '../src/secrets/model-hub-vault.js';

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
