import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { createSecureContext, createServer as createTlsServer } from 'node:tls';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { inspectModelRelayLoopbackTls, inspectPlannedModelRelayHttps, parseModelRelayLoopbackPort, parsePlannedModelRelayBaseUrl } from '../src/setup/model-relay-https-preflight.js';

const leafPath=fileURLToPath(new URL('./fixtures/model-relay-preflight-leaf.pem',import.meta.url));
const goodUrl='https://relay.example.net/v1';
const publicLeaf=readFileSync(leafPath,'utf8');
const issued=new X509Certificate(publicLeaf);
const fingerprint=issued.fingerprint256.replaceAll(':','').toLowerCase();
const validTime=Date.parse(issued.validFrom)+1000;
const raw={
  version:13,host:'127.0.0.1',servers:[],
  auth:{strategy:'api-key',apiKeys:[{name:'relay-owner',key:'sha256:'+'1'.repeat(64)}]},
  modelHub:{
    openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_UNUSED_PREFLIGHT',models:['existing-model'],clientIds:['key:relay-owner']},
    universalKeys:{file:'/example-only/si-keys.sqlite',storeId:'d66f34a2-153b-4516-8a17-4ec63b18af49',
      integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_UNUSED_PREFLIGHT',issuerClientIds:['key:relay-owner']},
  },
};

describe('offline Model Hub HTTPS preflight',()=>{
  let dir:string;
  beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'relay-https-preflight-'));});
  afterEach(()=>{vi.restoreAllMocks();rmSync(dir,{recursive:true,force:true});});

  it.each([
    'http://relay.example.net/v1','https://relay.example.net/v1/','https://relay.example.net:443/v1',
    'https://relay.example.net:0/v1','https://relay.example.net/v1?query',
    'https://relay.example.net/a/../v1','https://relay.example.net/v1#part',
    'https://user@example.net/v1','https://localhost/v1','https://some.localhost/v1',
    'https://proxy.internal/v1','https://127.0.0.1/v1','https://[::1]/v1','https://docker/v1',
    'https://relay.example.net./v1','https://Relay.example.net/v1','https://relay.example.net\\v1',
  ])('refuses noncanonical or non-DNS address %s',url=>{
    expect(()=>parsePlannedModelRelayBaseUrl(url)).toThrow('canonical HTTPS DNS address');
  });

  it('checks one explicit address without changing configuration or calling the network',async()=>{
    const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('offline only'));
    const config=validateConfig(raw), original=JSON.stringify(config);
    const report=await inspectPlannedModelRelayHttps(config,goodUrl,leafPath,fingerprint,validTime);
    expect(report).toEqual({result:'offline-leaf-match',plannedBaseUrl:goodUrl,
      leafFingerprintSha256:fingerprint,leafNotAfter:new Date(Date.parse(issued.validTo)).toISOString(),fingerprintPinned:true,
      dns:'not-checked',certificateChain:'not-checked',liveTlsAndProxy:'not-checked',siKeyRemoteAccess:'disabled'});
    expect(parsePlannedModelRelayBaseUrl('https://relay.example.net:8443/v1').port).toBe('8443');
    expect(JSON.stringify(config)).toBe(original);
    expect(outbound).not.toHaveBeenCalled();
  });

  it('requires SANs, a valid window, and an exact optional fingerprint',async()=>{
    const c=validateConfig(raw);
    for(const host of ['cn-only.example.net','nested.name.edge.example.net','wrong.example.net']){
      await expect(inspectPlannedModelRelayHttps(c,'https://'+host+'/v1',leafPath,undefined,validTime)).rejects.toThrow('DNS SAN');
    }
    await expect(inspectPlannedModelRelayHttps(c,'https://one.edge.example.net/v1',leafPath,undefined,validTime))
      .resolves.toMatchObject({siKeyRemoteAccess:'disabled'});
    for(const time of [Date.parse(issued.validFrom)-1,Date.parse(issued.validTo),NaN]){
      await expect(inspectPlannedModelRelayHttps(c,goodUrl,leafPath,undefined,time)).rejects.toThrow('not currently valid');
    }
    await expect(inspectPlannedModelRelayHttps(c,goodUrl,leafPath,'0'.repeat(64),validTime)).rejects.toThrow('does not match');
    await expect(inspectPlannedModelRelayHttps(c,goodUrl,leafPath,'wrong',validTime)).rejects.toThrow('hexadecimal digits');
  });

  it('rejects private or bundled inputs and a non-loopback or proxy configuration',async()=>{
    const c=validateConfig(raw), file=join(dir,'input.pem');
    for(const content of [publicLeaf+publicLeaf,'-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----',
      'A'.repeat(16*1024+1)]){
      writeFileSync(file,content);
      await expect(inspectPlannedModelRelayHttps(c,goodUrl,file,undefined,validTime)).rejects.toThrow('one readable public PEM leaf');
    }
    for(const invalid of [{...c,host:'0.0.0.0'},{...c,security:{...c.security,trustProxy:true}}]){
      await expect(inspectPlannedModelRelayHttps(invalid,goodUrl,leafPath,undefined,validTime)).rejects.toThrow('direct-loopback');
    }
  });

  it('uses the real CLI and explicit input, with no store files or new configuration',()=>{
    const file=join(dir,'gateway.json'), saved=JSON.stringify(raw);
    writeFileSync(file,saved);
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('MCP_GATEWAY_')));
    function run(url:string){
      return spawnSync(process.execPath,['--import','tsx','src/cli.ts','check-model-relay-https',
        '--config',file,'--public-base-url',url,'--leaf-cert',leafPath,'--expected-fingerprint',fingerprint],
        {env,encoding:'utf8',timeout:15000});
    }
    const good=run(goodUrl);
    expect(good.status).toBe(0);
    expect(JSON.parse(good.stdout)).toMatchObject({plannedBaseUrl:goodUrl,fingerprintPinned:true,siKeyRemoteAccess:'disabled'});
    const bad=run('https://wrong.example.net/v1');
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toMatch(/DNS SAN/);
    expect(readFileSync(file,'utf8')).toBe(saved);
    expect(readdirSync(dir)).toEqual(['gateway.json']);
  },25000);
});

// Only this disposable TLS server uses its own throwaway fixture private key.
// The CLI under test only receives the fixture's public certificate paths.
describe.skipIf(process.platform==='win32')('controlled HTTPS preflight TLS listener',()=>{
  let dir:string;
  const name='relay.example.net';
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('MCP_GATEWAY_')));
  const cli=promisify(execFile);
  beforeAll(()=>{
    dir=mkdtempSync(join(tmpdir(),'relay-https-tls-fixture-'));
    const ssl=(...args:string[])=>execFileSync('openssl',args,{cwd:dir,stdio:'pipe',timeout:12000});
    const key=(id:string)=>ssl('genpkey','-algorithm','EC','-pkeyopt','ec_paramgen_curve:P-256','-out',id+'.key');
    for(const id of ['root','unrelated']){
      key(id);
      ssl('req','-x509','-new','-key',id+'.key','-subj','/CN=fixture-'+id,'-days','30','-out',id+'.pem',
        '-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign');
    }
    function sign(id:string,issuer:string,ext:string) {
      key(id);
      writeFileSync(join(dir,id+'.ext'),ext);
      ssl('req','-new','-key',id+'.key','-subj','/CN=fixture-'+id,'-out',id+'.csr');
      ssl('x509','-req','-in',id+'.csr','-CA',issuer+'.pem','-CAkey',issuer+'.key','-CAcreateserial',
        '-days','20','-extfile',id+'.ext','-out',id+'.pem');
    }
    sign('intermediate','root','basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
    for(const [id,san] of [['expected',name],['replacement',name],['wrong-name','wrong.example.net']]){
      sign(id!,'intermediate','basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:'+san+'\n');
    }
    writeFileSync(join(dir,'gateway.json'),JSON.stringify(raw));
  },25000);
  afterAll(()=>{if(dir)rmSync(dir,{recursive:true,force:true});});

  async function local<T>(id:string,chain:boolean,
    run:(port:number)=>Promise<T>, observe?:(name:string|false)=>void):Promise<T> {
    const sockets=new Set<Socket>();
    let bytes=0;
    const certificates=[readFileSync(join(dir,id+'.pem'))];
    if(chain)certificates.push(readFileSync(join(dir,'intermediate.pem')));
    const options={key:readFileSync(join(dir,id+'.key')),cert:Buffer.concat(certificates),minVersion:'TLSv1.3' as const};
    const context=createSecureContext(options);
    const server=createTlsServer({...options,SNICallback:(sni,ready)=>{observe?.(sni);ready(null,context);}},peer=>{
      peer.on('data',data=>{bytes+=data.length;});
    });
    server.on('connection',peer=>{sockets.add(peer);peer.once('close',()=>sockets.delete(peer));});
    await new Promise<void>((ready,fail)=>{
      server.once('error',fail);server.listen(0,'127.0.0.1',()=>ready());
    });
    try {
      const bound=server.address();
      if(!bound||typeof bound==='string')throw new Error('No TLS fixture address');
      return await run(bound.port);
    } finally {
      for(const peer of sockets)peer.destroy();
      await new Promise<void>(ready=>server.close(()=>ready()));
      expect(bytes).toBe(0);
    }
  }

  const planned=()=>inspectPlannedModelRelayHttps(validateConfig(raw),goodUrl,join(dir,'expected.pem'));
  const root=()=>join(dir,'root.pem');

  it('uses the real CLI against a CA-signed leaf and intermediate with no HTTP data', async()=>{
    const observations:Array<string|false>=[];
    await local('expected',true,async port=>{
      const args=['--import','tsx','src/cli.ts','check-model-relay-https','--config',join(dir,'gateway.json'),
        '--public-base-url',goodUrl,'--leaf-cert',join(dir,'expected.pem'),'--loopback-tls-port',String(port)];
      const {stdout}=await cli(process.execPath,[...args,'--ca-cert',root()],{env,timeout:14000});
      expect(JSON.parse(stdout)).toMatchObject({result:'loopback-tls-match',dns:'not-checked',
        certificateChain:'verified-on-loopback-with-supplied-ca',liveTlsAndProxy:'loopback-tls-only',siKeyRemoteAccess:'disabled',
        loopbackTls:{address:'127.0.0.1',port,protocol:'TLSv1.3',verifiedHostname:name}});
      await expect(cli(process.execPath,args,{env,timeout:14000})).rejects.toMatchObject({stderr:expect.stringContaining('Supply both')});
    },san=>observations.push(san));
    expect(observations).toEqual([name]);
  },25000);

  it('rejects the wrong CA, missing intermediate, and wrong hostname using normal TLS checks',async()=>{
    const report=await planned();
    await local('expected',true,port=>expect(inspectModelRelayLoopbackTls(report,port,join(dir,'unrelated.pem')))
      .rejects.toThrow('Loopback TLS verification failed'));
    await local('expected',false,port=>expect(inspectModelRelayLoopbackTls(report,port,root()))
      .rejects.toThrow('Loopback TLS verification failed'));
    await local('wrong-name',true,port=>expect(inspectModelRelayLoopbackTls(report,port,root()))
      .rejects.toThrow('Loopback TLS verification failed'));
  });

  it('refuses another valid leaf for the same host, a non-CA certificate and invalid port values',async()=>{
    const report=await planned();
    await local('replacement',true,port=>expect(inspectModelRelayLoopbackTls(report,port,root()))
      .rejects.toThrow('exact preflight leaf certificate'));
    await expect(inspectModelRelayLoopbackTls(report,443,join(dir,'expected.pem'))).rejects.toThrow('public PEM CA certificate');
    for(const invalid of ['0','65536','01','127.0.0.1:80','443.0'])
      expect(()=>parseModelRelayLoopbackPort(invalid)).toThrow('explicit integer');
  });

  it('bounds a single local TLS handshake when its listener does not respond',async()=>{
    const report=await planned();
    const sockets=new Set<Socket>();
    let attempts=0;
    const server=createTcpServer(peer=>{attempts++;sockets.add(peer);peer.once('close',()=>sockets.delete(peer));});
    await new Promise<void>((ready,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',()=>ready());});
    try {
      const bound=server.address();
      if(!bound||typeof bound==='string')throw new Error('No timeout fixture address');
      await expect(inspectModelRelayLoopbackTls(report,bound.port,root())).rejects.toThrow('timed out');
      expect(attempts).toBe(1);
    } finally {
      for(const peer of sockets)peer.destroy();
      await new Promise<void>(ready=>server.close(()=>ready()));
    }
  },8000);
});
