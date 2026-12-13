/** Real Gateway CLI, HTTP and browser. Usage: node scripts/dashboard-runtime-smoke.mjs <playwright entry> [chromium executable] */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [entry, executablePath] = process.argv.slice(2);
const browserName = process.env.DASHBOARD_SMOKE_BROWSER || 'chromium';
const engine = (await import(pathToFileURL(resolve(entry))))[browserName];
if (!engine) throw new Error('Unsupported browser engine');
const fixture = mkdtempSync(join(tmpdir(), 'sigilrail-dashboard-'));
const cli = resolve(process.env.DASHBOARD_SMOKE_CLI || 'dist/cli.js');
const assets = resolve(process.env.DASHBOARD_SMOKE_ASSETS || 'dashboard');
const files = Object.fromEntries(['index.html', 'portal.html'].map(name => [name, readFileSync(join(assets, name))]));
const op = randomBytes(32).toString('base64url'), manager = randomBytes(32).toString('base64url');
const wrong = randomBytes(32).toString('base64url');
const emailSafe = new RegExp([op, manager, wrong].join('|'), 'g');
const redact = value => String(value).replace(emailSafe, '[redacted]');
const configPath = join(fixture, 'gateway.json');
const common = {
  version: 13, host: '127.0.0.1', servers: [],
  security: { dnsRebindingProtection: true, authLockout: { maxFailures: 8, windowSeconds: 30, lockoutSeconds: 30 } },
  auth: { strategy: 'api-key', apiKeys: [{name:'test-operator',key:op},{name:'test-manager',key:manager}], protect:{metrics:true} },
};
const checked = { ...common, controlPlane:{configApi:true}, portal:{enabled:true} };
const model = { ...common,
  modelHub:{credentialManagement:{mode:'memory',managerClientIds:['key:test-manager']},
    openai:{credentialSource:'managed-memory',clientIds:['key:test-operator'],models:['gpt-4.1-mini']}},
};
let child, childExit, browser;
async function stop() {
  if (!child) return;
  child.kill('SIGTERM');
  await childExit; child = undefined;
}
async function start(cfg, managedArgs = [], env = process.env) {
  await stop();
  writeFileSync(configPath, JSON.stringify(cfg), {mode:0o600});
  try { execFileSync(process.execPath,[cli,'validate','-c',configPath],{timeout:12_000,stdio:'pipe'}); }
  catch { throw Error('CLI rejected isolated fixture configuration'); }
  child=spawn(process.execPath,[cli,'start','-c',configPath,'--port','0','--no-watch',...managedArgs],{env,stdio:['ignore','pipe','pipe']});
  childExit=new Promise((res,rej)=>{child.once('error',rej);child.once('exit',res);});
  let timer, out='', err='';
  child.stderr.on('data', x=>{err=(err+x).slice(-2000);});
  try {
    return await Promise.race([
      new Promise(res=>child.stdout.on('data', x=>{
        out=(out+x).slice(-2000);
        const port=/listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1];
        if (port) res('http://127.0.0.1:'+port);
      })),
      childExit.then(()=>{throw Error('Gateway did not start: '+redact(err));}),
      new Promise((_,rej)=>{timer=setTimeout(()=>rej(Error('Gateway start deadline')),15000);}),
    ]);
  } finally {clearTimeout(timer);}
}
function variant(mode) {
  for (const [file, bytes] of Object.entries(files)) {
    const lf=bytes.toString('utf8').replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
    const page=mode==='broken-feature'&&file==='index.html'
      ? lf.replace(/<script>\s*\(\(\) => \{/, match=>match+"\nthrow Error('intentional feature fixture failure');")
      : mode==='lf'?lf:lf.replace(/\n/g,'\r\n');
    writeFileSync(join(assets,file),(mode==='bom'?'\uFEFF':'')+page);
  }
}
async function newPage() {
  const page=await browser.newPage({viewport:{width:393,height:873},reducedMotion:'reduce',locale:'en-US'});
  await page.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
  return page;
}
const status=(page,code)=>page.waitForFunction(c=>document.documentElement.dataset.sigAuth===c,code);
const open=async page=>{
  await page.locator('#keyBtn').click();
  await page.locator('#keyInput').waitFor();
};
const enter=async (page,key)=>{
  await page.locator('#keyInput').fill(key);
  await page.locator('#keyInput').press('Enter');
};
async function capture(page,name) {
  if (!process.env.DASHBOARD_SCREENSHOTS) return;
  mkdirSync(process.env.DASHBOARD_SCREENSHOTS,{recursive:true});
  await page.screenshot({path:join(process.env.DASHBOARD_SCREENSHOTS,name+'.png')});
}
try {
  browser=await engine.launch({executablePath,headless:true,args:browserName==='chromium'&&process.platform==='linux'?['--no-sandbox']:[]});
  console.log(JSON.stringify({os:process.platform,node:process.version,browser:browserName,browserVersion:browser.version()}));
  const base=await start(checked);
  for (const mode of ['lf','crlf','bom']) {
    variant(mode);
    const page=await newPage(), errors=[];
    page.on('pageerror',()=>errors.push('PAGE_ERROR'));
    page.on('console',m=>{if(/Content Security Policy/i.test(m.text()) && /script/i.test(m.text())) errors.push('CSP_SCRIPT_REJECTED');});
    const response=await page.goto(base+'/dashboard#feature-control');
    const policy=response.headers()['content-security-policy'].match(/script-src [^;]+/)?.[0];
    assert.match(policy,/^script-src 'sha256-[^']+' 'sha256-[^']+'$/);
    await status(page,'AUTH_REQUIRED');
    assert.equal(await page.locator('#dashboardRecovery').isVisible(),false);
    await open(page);
    await page.locator('#keyReveal').click();
    assert.equal(await page.locator('#keyInput').getAttribute('type'),'text');
    await page.keyboard.press('Escape');
    await page.locator('#keyInput').waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'keyBtn');
    await open(page);
    await page.locator('#keyClose').focus();
    await page.keyboard.press('Shift+Tab');
    assert(await page.evaluate(()=>document.querySelector('#keyPop').contains(document.activeElement)));
    await capture(page,'signin-'+mode);
    await enter(page,wrong);
    await page.locator('#keyStatus[data-status="AUTH_REJECTED"]').waitFor();
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('mcp-gateway.apiKey')),null);
    await enter(page,op);
    await status(page,'AUTHENTICATED');
    const toggle=page.locator('[data-feature="prometheus-export"]');
    await toggle.waitFor();
    assert.match(await page.locator('#fcScope').textContent(),/this process only/);
    assert(await page.locator('#fcHistory').isHidden());
    assert.equal(await toggle.getAttribute('aria-checked'),'false');
    await toggle.click();
    await page.locator('#fcConfirm').click();
    await page.waitForFunction(()=>document.querySelector('[data-feature="prometheus-export"]')?.getAttribute('aria-checked')==='true');
    assert.equal((await fetch(base+'/metrics',{headers:{authorization:'Bearer '+op}})).status,200);
    assert.equal((await fetch(base+'/metrics')).status,401);
    await toggle.click();
    await page.locator('#fcConfirm').click();
    await page.waitForFunction(()=>document.querySelector('[data-feature="prometheus-export"]')?.getAttribute('aria-checked')==='false');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
    await page.locator('#langBtn').click();
    await page.waitForFunction(()=>document.documentElement.lang==='zh-CN');
    await page.locator('#themeBtn').click();
    await page.waitForFunction(()=>['light','dark'].includes(document.documentElement.dataset.theme));
    await page.reload();
    await status(page,'AUTHENTICATED');
    await open(page);
    await page.locator('#keyClear').click();
    await status(page,'AUTH_REQUIRED');
    assert.deepEqual(errors,[]);
    if (mode==='bom') {
      // Benign inline marker must be rejected by the unchanged hash-only script policy.
      const violation=await page.evaluate(()=>new Promise(resolve=>{
        const finish=value=>{
          clearTimeout(timeout);
          document.removeEventListener('securitypolicyviolation',onViolation);
          resolve(value);
        };
        const onViolation=event=>{
          if(event.disposition==='enforce' && event.blockedURI==='inline'
              && ['script-src','script-src-elem'].includes(event.effectiveDirective)) finish(true);
        };
        const timeout=setTimeout(()=>finish(false),3000);
        document.addEventListener('securitypolicyviolation',onViolation);
        const script=document.createElement('script');
        script.textContent='window.__unauthorizedDashboardFixture = true';
        document.head.append(script);
      }));
      assert.equal(await page.evaluate(()=>window.__unauthorizedDashboardFixture),undefined);
      assert.equal(violation,true,'Expected an enforced inline script CSP violation');
      const portal=await page.goto(base+'/portal');
      assert.equal(portal.status(),200);
      assert.match(portal.headers()['content-security-policy'],/script-src 'sha256-/);
    }
    await page.close();
    console.log(mode+': CSP, invalid key, real sign in, protected switch, reload, sign out, mobile');
  }
  {
    const page=await newPage(), requests={authorization:'Bearer '+op,'content-type':'application/json'};
    await page.goto(base+'/dashboard#config');
    await open(page);
    await enter(page,op);
    await status(page,'AUTHENTICATED');
    await page.waitForFunction(()=>!document.querySelector('#cfApply').disabled && Boolean(document.querySelector('#cf-log')));
    await page.locator('#cf-log').selectOption('debug');
    const configUrl=base+'/api/v1/admin/config';
    const current=await fetch(configUrl,{headers:requests});
    const {config:settings}=await current.json();
    const pendingDialog=page.waitForEvent('dialog');
    const click=page.locator('#cfApply').click();
    const dialog=await pendingDialog;
    try {
      const newer=await fetch(configUrl,{method:'PUT',headers:{...requests,'If-Match':current.headers.get('etag')},
        body:JSON.stringify({...settings,logLevel:'warn'})});
      assert.equal(newer.status,200);
    } finally { await dialog.accept(); }
    await click;
    await page.locator('#cfResult').getByText(/Your draft was not saved/).waitFor();
    assert.equal(await page.locator('#cf-log').inputValue(),'debug');
    assert(await page.locator('#cfApply').isDisabled());
    await page.locator('#cfReadLatest').click();
    await page.waitForFunction(()=>document.querySelector('#cf-log')?.value==='warn' && !document.querySelector('#cfApply').disabled);
    console.log('Configuration revision: real browser prevented an intervening live change from being overwritten.');
    const before=await fetch(configUrl,{headers:requests});
    assert.equal(before.status,200);
    assert.ok(before.headers.get('etag'));
    const raw=page.locator('#cfJson');
    const draft={...JSON.parse(await raw.inputValue()),health:{intervalMs:60000},logLevel:'error'};
    await raw.fill(JSON.stringify(draft));
    await page.locator('#cfUseJson').click();
    await page.locator('#cfDiff').click();
    await page.locator('#cfResult li').filter({hasText:'health'}).getByText('Restart required',{exact:true}).waitFor();
    assert.equal(await page.locator('#cfResult .badge.warn').count(),1);
    const warning=page.waitForEvent('dialog');
    const submit=page.locator('#cfApply').click();
    const confirmation=await warning;
    try { assert.match(confirmation.message(),/require a restart/); } finally { await confirmation.dismiss(); }
    await submit;
    assert.deepEqual(JSON.parse(await raw.inputValue()),draft);
    const after=await fetch(configUrl,{headers:requests});
    assert.equal(after.status,200);
    assert.equal(after.headers.get('etag'),before.headers.get('etag'));
    await page.close();
    console.log('Configuration restart: marked only the restart field; declining the warning kept the draft and revision.');
  }
  variant('broken-feature');
  const fail=await newPage();
  await fail.goto(base+'/dashboard');
  await fail.waitForFunction(()=>document.documentElement.dataset.sigFeatures==='SCRIPT_INITIALIZATION_FAILED');
  await open(fail);
  await enter(fail,op);
  await status(fail,'AUTHENTICATED');
  await fail.close();
  variant('lf');
  const unavailable=await newPage();
  await unavailable.route('**/api/v1/requests?limit=1',route=>route.fulfill({status:503,body:'test outage'}));
  await unavailable.goto(base+'/dashboard');
  await status(unavailable,'GATEWAY_UNREACHABLE');
  await open(unavailable);
  await unavailable.unrouteAll();
  await enter(unavailable,op);
  await status(unavailable,'AUTHENTICATED');
  await unavailable.close();
  const locked=await newPage();
  const lockBase=await start({...checked,security:{...common.security,authLockout:{maxFailures:4,windowSeconds:30,lockoutSeconds:30}}});
  await locked.goto(lockBase+'/dashboard');
  await status(locked,'AUTH_REQUIRED');
  await open(locked);
  for (let i=0;i<4;i++) {
    await enter(locked,wrong);
    await locked.waitForFunction(()=>['AUTH_REJECTED','AUTH_LOCKED'].includes(document.querySelector('#keyStatus')?.dataset.status));
    if (await locked.locator('#keyStatus').getAttribute('data-status')==='AUTH_LOCKED') break;
  }
  await enter(locked,op);
  await locked.locator('#keyStatus[data-status="AUTH_LOCKED"]').waitFor();
  await locked.close();
  const mb=await start(model);
  const page=await newPage();
  await page.goto(mb+'/dashboard#models');
  await status(page,'AUTH_REQUIRED');
  await open(page); await enter(page,manager);
  await status(page,'AUTHENTICATED');
  await page.locator('#mcCard').waitFor();
  assert.equal((await fetch(mb+'/api/v1/ai/credentials',{headers:{authorization:'Bearer '+manager}})).status,200);
  await open(page); await enter(page,op);
  await status(page,'AUTHENTICATED');
  assert.equal((await fetch(mb+'/api/v1/ai/credentials',{headers:{authorization:'Bearer '+op}})).status,403);
  const catalog=await fetch(mb+'/api/v1/ai/models',{headers:{authorization:'Bearer '+op}});
  assert.equal(catalog.status,200);
  await page.waitForFunction(()=>document.querySelector('#view-models')?.classList.contains('active'));
  await page.locator('#ukOpen').click();
  await page.waitForFunction(()=>document.querySelector('#view-universal-keys')?.classList.contains('active'));
  await page.close();
  console.log('Feature bootstrap failure and API outage preserve sign-in; real Model Hub manager and caller boundaries hold.');
  if (process.platform !== 'win32') {
    variant('lf');
    const file=join(fixture,'managed-rollback.sqlite');
    const env={...process.env,SIGILRAIL_MANAGED_METRICS_KEY:randomBytes(32).toString('base64url')};
    execFileSync(process.execPath,[cli,'init-managed-metrics','--store',file],{env,stdio:'pipe',timeout:12_000});
    const args=['--managed-metrics-store',file];
    const local=await start(checked,args,env);
    const page=await newPage();
    await page.goto(local+'/dashboard#feature-control');
    await open(page);
    await enter(page,op);
    await status(page,'AUTHENTICATED');
    const activate=page.locator('[data-feature="prometheus-export"]');
    await activate.waitFor();
    assert.match(await page.locator('#fcScope').textContent(),/Active: Off\. Saved: Off \(revision 0 .* UTC/);
    assert.doesNotMatch(await page.locator('#fcStatus').textContent(),/this process only/);
    assert(await page.locator('#fcHistory').isHidden());
    await activate.click();
    await page.locator('#fcConfirm').click();
    await page.waitForFunction(()=>document.querySelector('[data-feature="prometheus-export"]')?.getAttribute('aria-checked')==='true');
    await page.locator('#fcRestore').click();
    await page.waitForFunction(()=>!document.querySelector('#fcPreview').hidden &&
      /revision 0|修订 0/.test(document.querySelector('#fcChange').textContent));
    const headers={authorization:'Bearer '+op};
    assert.equal((await fetch(local+'/metrics',{headers})).status,200);
    await page.locator('#fcConfirm').click();
    await page.waitForFunction(()=>document.querySelector('[data-feature="prometheus-export"]')?.getAttribute('aria-checked')==='false');
    assert.equal((await fetch(local+'/metrics',{headers})).status,404);
    const restarted=await start(checked,args,env);
    assert.equal((await fetch(restarted+'/metrics',{headers})).status,404);
    assert.equal((await (await fetch(restarted+'/api/v1/admin/feature-control',{headers})).json()).managed.revision,2);
    await page.close();
    console.log('Protected metrics: browser preview + retained-revision restore + CLI restart');

    const scoped={...checked,auth:{...checked.auth,apiKeys:[checked.auth.apiKeys[0],{...checked.auth.apiKeys[1],scope:{tools:['demo']}}]}};
    const resumed=await start(scoped,args,env);
    const context=await browser.newContext({viewport:{width:393,height:873},locale:'en-US',reducedMotion:'reduce'});
    await context.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
    const control=await context.newPage();
    let historyReads=0;
    context.on('request',req=>{ if(new URL(req.url()).pathname==='/api/v1/admin/feature-control/history') historyReads++; });
    await control.goto(resumed+'/dashboard#feature-control');
    await open(control); await control.locator('#keyRemember').check(); await enter(control,op);
    const scope=control.locator('#fcScope'), previous=control.locator('#fcPrevious');
    const url=resumed+'/api/v1/admin/feature-control';
    const current=async()=> (await fetch(url,{headers})).json();
    await scope.filter({hasText:'revision 2'}).waitFor();
    await control.locator('[data-feature="prometheus-export"]').click();
    await control.locator('#fcConfirm').click();
    await previous.waitFor();
    assert.deepEqual(await control.locator('#fcRevision option').evaluateAll(rows=>rows.map(r=>r.value)),['0','2']);
    await control.locator('#fcRevision').selectOption('0');
    await previous.press('Enter');
    const change=control.locator('#fcChange');
    await change.filter({hasText:'Restore revision 2: On → Off'}).waitFor();
    assert.equal(await control.locator('#fcRevision').inputValue(),'2');
    assert(await control.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
    await control.locator('#fcCancel').click();
    const held=await current();
    assert.equal(held.managed.revision,3);
    assert.equal((await fetch(resumed+'/metrics',{headers})).status,200);

    // Another valid operator change invalidates this exact preview. No automatic retry.
    await previous.click();
    await change.filter({hasText:'Restore revision 2'}).waitFor();
    const intervening=await fetch(url+'/apply',{method:'POST',headers:{...headers,'content-type':'application/json'},
      body:JSON.stringify({feature:'prometheus-export',revision:held.revision,enabled:false})});
    assert.equal(intervening.status,200);
    await control.locator('#fcConfirm').click();
    await control.locator('#fcStatus').filter({hasText:'Refresh and review'}).waitFor();
    assert.equal((await current()).managed.revision,4);
    assert.equal(await control.locator('#fcRevision option').count(),0);
    await control.locator('#fcRefresh').click();
    await previous.click();
    await change.filter({hasText:'Restore revision 3: Off → On'}).waitFor();
    await control.locator('#fcConfirm').click();
    await scope.filter({hasText:'Active: On. Saved: On (revision 5'}).waitFor();
    assert.equal((await current()).managed.revision,5);

    // Deliver a genuine preview late, after a remembered account change.
    const peer=await context.newPage();
    await peer.goto(resumed+'/dashboard#feature-control');
    await peer.locator('#fcPrevious').waitFor();
    await control.evaluate(()=>{
      const read=Response.prototype.text;
      Response.prototype.text=async function(){
        const body=await read.call(this);
        if(this.url===location.origin+'/api/v1/admin/feature-control/preview') {
          Response.prototype.text=read;
          await new Promise(resolve=>{window.resumePreview=resolve;});
        }
        return body;
      };
    });
    await previous.click();
    await control.waitForFunction(()=>typeof window.resumePreview==='function');
    await open(peer); await peer.locator('#keyRemember').check(); await enter(peer,manager);
    await control.locator('#fcStatus').filter({hasText:'not available'}).waitFor();
    await control.evaluate(async()=>{window.resumePreview();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});
    assert.equal(await change.textContent(),'');
    assert.equal(await scope.textContent(),'');
    assert.equal(await control.locator('#fcRevision option').count(),0);
    assert(await control.locator('#fcConfirm').isDisabled());
    assert.equal((await current()).managed.revision,5);
    await peer.close();

    const governed=await start({...checked,monitor:{prometheus:false}},args,env);
    await control.goto(governed+'/dashboard#feature-control');
    await open(control); await enter(control,op);
    await scope.filter({hasText:'Deployment controls the active value: Off. Saved but not in control: On (revision 5'}).waitFor();
    assert.equal(await control.locator('[data-feature="prometheus-export"]').count(),0);
    assert(await control.locator('#fcHistory').isHidden());
    assert.equal((await fetch(governed+'/metrics',{headers})).status,404);
    assert.equal(historyReads,0);
    await context.close();
    console.log('Managed metrics: exact previous preview, cancel, intervening update, account switch and deployment override passed.');
  }
} finally {
  for (const [file, bytes] of Object.entries(files)) writeFileSync(join(assets,file),bytes);
  await browser?.close();
  await stop();
  rmSync(fixture,{recursive:true,force:true});
}
