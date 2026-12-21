/** Real Linux PTY, setup CLI, Chromium/Firefox and a fresh Gateway; never print either test credential. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [entry, executablePath] = process.argv.slice(2);
const engine=(await import(pathToFileURL(resolve(entry))))[process.env.DASHBOARD_SMOKE_BROWSER || 'chromium'];
const dir=mkdtempSync(join(realpathSync(tmpdir()),'sigil-bootstrap-browser-'));
const cli=resolve(process.env.DASHBOARD_SMOKE_CLI || 'dist/cli.js');
const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('MCP_GATEWAY_')&&!k.startsWith('SIGILRAIL_PROVIDER_'))),HOME:dir};
const shellQuote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
const children=[];
let exposed=false;
const keyPattern=/sr-local-[A-Za-z0-9_-]{43}/;
function launch(exe,args,environment=env) {
  const child=spawn(exe,args,{cwd:dir,env:environment,stdio:['pipe','pipe','pipe']});
  children.push(child);
  for(const stream of [child.stdout,child.stderr]){
    let tail='';
    stream.on('data',part=>{
      const chunk=tail+part;
      if(keyPattern.test(chunk)) exposed=true;
      tail=chunk.slice(-52);
    });
  }
  return child;
}
function transcript(child,extract) {
  return new Promise((resolve,reject)=>{
    let bytes='';
    const kill=setTimeout(()=>reject(new Error('CLI did not report readiness')),15000);
    child.once('error',()=>{clearTimeout(kill);reject(new Error('Could not launch local CLI'));});
    child.once('exit',()=>{clearTimeout(kill);reject(new Error('Local CLI exited before readiness'));});
    child.stdout.on('data',part=>{
      bytes=(bytes+part).slice(-4096);
      const ready=extract(bytes);
      if(ready){clearTimeout(kill);resolve(ready);}
    });
  });
}
async function closeChild(proc) {
  if(proc.exitCode!==null||proc.signalCode!==null) return;
  const ended=new Promise(resolve=>proc.once('exit',resolve));
  proc.kill('SIGTERM');
  const timer=setTimeout(()=>proc.kill('SIGKILL'),3000).unref();
  await ended;clearTimeout(timer);
}
// Linux PTY fixture only. Inspect and read one bounded, private file handle.
function readInstalledConfig(path) {
  const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=constants;
  if(typeof process.getuid!=='function'||!O_NOFOLLOW||!O_NONBLOCK) throw Error('Private POSIX file inspection required');
  const fd=openSync(path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
  try {
    const checkedStat=()=>{
      const info=fstatSync(fd,{bigint:true});
      assert(info.isFile()&&info.uid===BigInt(process.getuid())&&info.nlink===1n);
      assert.equal(info.mode&0o7777n,0o600n);
      assert(info.size>0n&&info.size<=4096n);
      return info;
    };
    const before=checkedStat();
    const bytes=Buffer.alloc(Number(before.size)+1);
    let used=0;
    while(used<bytes.length) {
      const n=readSync(fd,bytes,used,bytes.length-used,null);
      if(!n) break;
      used+=n;
    }
    const after=checkedStat();
    assert(BigInt(used)===before.size&&after.size===before.size&&
      after.ctimeNs===before.ctimeNs&&after.mtimeNs===before.mtimeNs);
    return bytes.toString('utf8',0,used);
  } finally { closeSync(fd); }
}
let browser;
async function install(profile) {
  const offered=profile!=='basic', preview=profile==='enable';
  const data=join(dir,profile);
  const args=[process.execPath,cli,'setup-local','--directory',data];
  if(offered) args.push('--model-hub-preview','gemini/controlled-browser-model');
  const setup=launch('script',['-qefc',args.map(shellQuote).join(' '),'/dev/null']);
  const closed=new Promise(resolve=>setup.once('exit',resolve));
  const {url,code}=await transcript(setup,buffer=>{
    const url=/Open the local setup page: (http:\/\/127\.0\.0\.1:\d+)/.exec(buffer)?.[1];
    const code=/One-time terminal code: ([A-Za-z0-9_-]{43})/.exec(buffer)?.[1];
    return url&&code ? {url,code}:null;
  });
  const name=process.env.DASHBOARD_SMOKE_BROWSER||'chromium';
  browser=await engine.launch({headless:true,...(executablePath?{executablePath}:{}),
    ...(name==='chromium'?{args:['--no-sandbox','--disable-dev-shm-usage']}:{}),
  });
  const page=await browser.newPage({viewport:{width:393,height:873}});
  await page.goto(url);
  assert.equal(await page.locator('#key').getAttribute('type'),'password');
  await page.locator('#reveal').click();
  assert.equal(await page.locator('#key').getAttribute('type'),'text');
  const key=await page.locator('#key').inputValue();
  if(!/^sr-local-[A-Za-z0-9_-]{43}$/.test(key)) throw Error('Browser key generation failed');
  await page.locator('#reveal').click();
  await page.locator('#code').fill(code);
  const option=page.locator('#modelHubPreview');
  assert.equal(await option.count(),offered?1:0);
  if(offered){
    assert(!await option.isChecked());
    assert.equal(await page.locator('#providerEnv').textContent(),'SIGILRAIL_PROVIDER_GEMINI_API_KEY');
    if(preview) await option.check();
  }
  await page.locator('input[required][type=checkbox]').check();
  const request=page.waitForRequest(r=>r.method()==='POST'&&r.url()===url+'/setup');
  await page.getByRole('button',{name:/Create local administrator/}).click();
  const submitted=(await request).postDataJSON();
  assert.equal(Object.keys(submitted).length,offered?3:2);
  assert(submitted.code===code&&!JSON.stringify(submitted).includes(key));
  assert(submitted.modelHubPreview===(offered?profile:undefined));
  await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('Setup complete.'));
  assert.equal(await closed,0);
  assert.equal(await page.locator('#key').count(),0);
  const config=join(data,'gateway.json');
  const saved=readInstalledConfig(config);
  assert(!saved.includes(key)&&!saved.includes(code));
  let parsed;
  try { parsed=JSON.parse(saved); }
  catch { throw Error('Invalid local setup configuration'); }
  assert(parsed.auth.apiKeys[0].key.startsWith('sha256:'));
  assert(parsed.auth.apiKeys[0].key===submitted.verifier);
  assert.equal(parsed.auth.apiKeys.length,1);
  assert.equal(!!parsed.modelHub,preview);
  const gw=launch(process.execPath,[cli,'start','--config',config,'--port','0','--no-watch']);
  const base=await transcript(gw,s=>/listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(s)?.[1]);
  const outbound=[];
  page.on('request',req=>{
    if(req.method()==='POST'&&new URL(req.url()).pathname.startsWith('/api/v1/ai/')) outbound.push(new URL(req.url()).pathname);
  });
  await page.goto(base+'/dashboard'+(preview?'#models':''));
  await page.waitForFunction(()=>document.documentElement.dataset.sigAuth==='AUTH_REQUIRED');
  await page.locator('#keyBtn').click();
  await page.locator('#keyInput').fill(key);
  await Promise.all([page.waitForEvent('load'),page.locator('#keyInput').press('Enter')]);
  await page.waitForFunction(()=>document.documentElement.dataset.sigAuth==='AUTHENTICATED');
  if(preview){
    await page.waitForFunction(()=>document.documentElement.dataset.sigFeatures==='BOOTSTRAP_COMPLETED');
    if(await page.locator('#ob').isVisible()) await page.locator('#obSkip').click();
    await page.waitForFunction(()=>document.querySelector('#mhModel')?.value==='gemini/controlled-browser-model');
    assert(await page.locator('#mhPrepare').isDisabled());
    assert.deepEqual(outbound,[]);
    const check=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/v1/ai/models/discovery/gemini');
    await page.locator('#mhCheck').click();
    assert.equal((await check).status(),503);
    assert.deepEqual(outbound,['/api/v1/ai/models/discovery/gemini']);
    console.log('Optional profile: one operator, one configured model, no automatic dispatch, missing provider credential refused.');
  }
  assert(!children.some(child=>child.spawnargs.some(arg=>arg.includes(key)||arg.includes(code))));
  await browser.close();
  browser=undefined;
  await closeChild(gw);
  assert(!exposed);
  console.log('Fresh local installation: real CLI terminal proof, browser owner creation, verifier-only storage, Gateway start and Dashboard sign-in.');
}
async function installRelay() {
  const name=process.env.DASHBOARD_SMOKE_BROWSER||'chromium';
  const data=join(dir,'relay'), config=join(data,'gateway.json');
  const models=['gemini/gemini-fixture','openai/text-fixture'];
  const roots={
    SIGILRAIL_MODEL_VAULT_LOCAL_RELAY:randomBytes(32).toString('base64url'),
    SIGILRAIL_UNIVERSAL_KEYS_LOCAL_RELAY:randomBytes(32).toString('base64url'),
  };
  const relayEnv={...env};
  for(const name of Object.keys(roots))delete relayEnv[name];
  const rootValues=Object.values(roots);
  let rootExposed=false;
  function launchRelay(args,environment=relayEnv) {
    assert(!args.some(arg=>rootValues.some(root=>arg.includes(root))));
    const child=launch('script',['-qefc','exec '+[process.execPath,cli,...args].map(shellQuote).join(' '),'/dev/null'],environment);
    for(const stream of [child.stdout,child.stderr]){
      let tail='';
      stream.on('data',part=>{
        const text=tail+part;
        if(rootValues.some(root=>text.includes(root)))rootExposed=true;
        tail=text.slice(-100);
      });
    }
    return child;
  }
  async function enterRoots(child,issuedRoot=rootValues[1]){
    await transcript(child,s=>s.includes('Provider Vault storage root (hidden; Ctrl+C cancels): '));
    child.stdin.write(rootValues[0]+'\n');
    await transcript(child,s=>s.includes('SI Key store storage root (hidden; Ctrl+C cancels): '));
    child.stdin.write(issuedRoot+'\n');
  }

  async function stopRelay(child){
    const exit=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Local relay did not stop gracefully')),7000);
      child.once('exit',code=>{clearTimeout(timer);resolve(code);});
    });
    child.stdin.write('');
    assert.equal(await exit,0);
  }

  const port=14647;
  const setupArgs=['setup-model-relay','--prompt-roots','--browser','--directory',data,'--port',String(port),'--model',...models,'--discover-provider','anthropic'];
  const inherited=launchRelay(setupArgs,{...relayEnv,[Object.keys(roots)[0]]:rootValues[0]});
  assert.equal(await new Promise(resolve=>inherited.once('exit',resolve)),1);
  assert(!existsSync(data));
  const cancelled=launchRelay(setupArgs);
  const cancelExit=new Promise(resolve=>cancelled.once('exit',resolve));
  await transcript(cancelled,s=>s.includes('Provider Vault storage root (hidden; Ctrl+C cancels): '));
  cancelled.stdin.write('\u0003');
  assert.equal(await cancelExit,1);
  assert(!existsSync(data));
  const reused=launchRelay(setupArgs);
  const reusedExit=new Promise(resolve=>reused.once('exit',resolve));
  await enterRoots(reused,rootValues[0]);
  assert.equal(await reusedExit,1);
  assert(!existsSync(data));

  const setup=launchRelay(setupArgs);
  const closed=new Promise(resolve=>setup.once('exit',resolve));
  await enterRoots(setup);
  const {url,code}=await transcript(setup,buffer=>{
    const url=/Open the local setup page: (http:\/\/127\.0\.0\.1:\d+)/.exec(buffer)?.[1];
    const code=/One-time terminal code: ([A-Za-z0-9_-]{43})/.exec(buffer)?.[1];
    return url&&code ? {url,code}:null;
  });
  browser=await engine.launch({headless:true,...(executablePath?{executablePath}:{}),
    ...(name==='chromium'?{args:['--no-sandbox','--disable-dev-shm-usage']}:{}),
  });
  const page=await browser.newPage({viewport:{width:393,height:873}});
  let errors=0;
  page.on('pageerror',()=>errors++);
  const requests=[];
  page.on('request',req=>requests.push(req.url()));
  await page.goto(url);
  assert.equal(await page.locator('#modelCount').textContent(),String(models.length));
  assert.equal(await page.locator('#discoveryCount').textContent(),'1');
  assert.equal(await page.locator('#relayDashboard').textContent(),'http://127.0.0.1:'+port+'/dashboard');
  const beforeApproval=await page.content();
  assert(models.every(id=>!beforeApproval.includes(id)));
  const secrets=[];
  for(const role of ['manager','issuer']){
    const field=page.locator('#'+role+'Key');
    assert.equal(await field.getAttribute('type'),'password');
    await page.locator('#'+role+'Reveal').click();
    assert.equal(await field.getAttribute('type'),'text');
    secrets.push(await field.inputValue());
    await page.locator('#'+role+'Reveal').click();
  }
  assert(secrets.every(x=>keyPattern.test(x))&&secrets[0]!==secrets[1]);
  await page.locator('#code').fill(code);
  for(const check of ['#savedManager','#savedIssuer','#acceptedModels'])await page.locator(check).check();
  const request=page.waitForRequest(r=>r.method()==='POST'&&r.url()===url+'/setup');
  await page.locator('#commit').click();
  const body=(await request).postDataJSON();
  assert.deepEqual(Object.keys(body).sort(),['code','issuerVerifier','managerVerifier']);
  assert(body.code===code&&!secrets.some(raw=>JSON.stringify(body).includes(raw)));
  await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('Setup complete.'));
  assert.equal(await closed,0);
  assert.equal(await page.locator('#keyArea').count(),0);
  assert(requests.every(input=>new URL(input).origin===url));
  const saved=readInstalledConfig(config);
  for(const marker of [...secrets,...Object.values(roots),code])assert(!saved.includes(marker));
  assert.deepEqual(readdirSync(data).sort(),['gateway.json','provider-vault.sqlite','si-keys.sqlite']);
  assert.deepEqual(JSON.parse(saved).auth.apiKeys,[
    {name:'provider-manager',key:body.managerVerifier},{name:'model-issuer',key:body.issuerVerifier},
  ]);
  assert.deepEqual(JSON.parse(saved).modelHub.anthropic,
    {discoveryOnly:true,credentialSource:'managed-encrypted',clientIds:[],models:[]});
  assert.equal(JSON.parse(saved).port,port);
  const startArgs=['start','--prompt-roots','--config',config,'--no-watch'];
  const wrong=launchRelay(startArgs);
  const wrongExit=new Promise(resolve=>wrong.once('exit',resolve));
  let wrongOpened=false;
  wrong.stdout.on('data',part=>{if(part.toString().includes('listening on'))wrongOpened=true;});
  await enterRoots(wrong,randomBytes(32).toString('base64url'));
  assert.equal(await wrongExit,1);
  assert(!wrongOpened);
  const gw=launchRelay(startArgs);
  await enterRoots(gw);
  const base=await transcript(gw,s=>/listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(s)?.[1]);
  assert.equal(base,'http://127.0.0.1:'+port);
  await page.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
  await page.goto(base+'/dashboard#models');
  await page.waitForFunction(()=>document.documentElement.dataset.sigAuth==='AUTH_REQUIRED');
  await page.locator('#keyBtn').click();
  await page.locator('#keyInput').fill(secrets[0]);
  await Promise.all([page.waitForEvent('load'),page.locator('#keyInput').press('Enter')]);
  await page.waitForFunction(()=>document.documentElement.dataset.sigAuth==='AUTHENTICATED');
  const api=(path,index)=>fetch(base+path,{headers:{Authorization:'Bearer '+secrets[index]}});
  const slots=await fetch(base+'/api/v1/ai/credentials',{headers:{Authorization:'Bearer '+secrets[0],'X-Sigilrail-Onboarding':'1'}});
  assert.equal(slots.status,200);
  assert.equal((await slots.json()).credentials.find(row=>row.provider==='anthropic')?.onboarding.siKey,'deployment-approval-required');
  await page.locator('#mcCard').waitFor();
  await page.locator('#mcProvider').selectOption('anthropic');
  assert.match(await page.locator('#mdGrantHelp').textContent(),/deployment operator must explicitly authorize exact models and callers/);
  assert(await page.locator('#mdCallerSignIn').isHidden());
  assert.equal((await api('/api/v1/ai/credentials',1)).status,403);
  assert.equal((await api('/v1/models',0)).status,403);
  const allowed=await (await api('/v1/models',1)).json();
  assert.deepEqual(allowed.data.map(row=>row.id).sort(),[...models].sort());
  assert.equal(errors,0);
  await browser.close();browser=undefined;
  await stopRelay(gw);
  const restarted=launchRelay(startArgs);
  await enterRoots(restarted);
  const again=await transcript(restarted,s=>/listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(s)?.[1]);
  const reopened=await fetch(again+'/v1/models',{headers:{Authorization:'Bearer '+secrets[1]}});
  assert.equal(reopened.status,200);
  assert.deepEqual((await reopened.json()).data.map(row=>row.id).sort(),[...models].sort());
  await stopRelay(restarted);
  assert(!exposed&&!rootExposed);
  console.log('Private relay: real terminal and browser initialized two stores; no raw keys in POST, config or CLI; Gateway enforced manager/issuer role separation.');
  console.log('Hidden root handoff: refused existing environment, cancelled and duplicate roots; wrong root did not bind; both stores reopened on restart without environment root values.');

}

try {
  await install('basic');
  await install('skip');
  await install('enable');
  await installRelay();
} finally {
  await browser?.close();
  for(const proc of children) await closeChild(proc);
  rmSync(dir,{recursive:true,force:true});
}
