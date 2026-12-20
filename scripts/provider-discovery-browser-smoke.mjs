/** Real Gateway and browser with an isolated provider metadata HTTP fixture. Never calls a live vendor. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Gateway } from '../dist/gateway/index.js';

const [entry, executablePath] = process.argv.slice(2);
const browserName = process.env.DASHBOARD_SMOKE_BROWSER || 'chromium';
const engine = (await import(pathToFileURL(resolve(entry))))[browserName];
const key = () => randomBytes(32).toString('base64url');
const manager = key(), caller = key(), provider = key(), manual = key();
const env = 'SIGILRAIL_PROVIDER_GEMINI_BROWSER', gemini = key();
process.env[env] = gemini;
const calls = [], geminiReads = [];
let activeProvider = provider;
const fixture = createServer((req, res) => {
  if (req.url === '/gemini') {
    const ok = req.method==='GET' && req.headers['x-goog-api-key']===gemini;
    geminiReads.push(ok);
    if (!ok) return res.writeHead(400).end();
    // An unrepresentable ID makes this a partial listing, not proof of absence.
    return res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
      models:['registered-model','not-granted','unsupported:id'].map(id=>({name:'models/'+id})),
    }));
  }
  const match = req.method === 'GET' && req.url === '/models' && req.headers.authorization === 'Bearer '+activeProvider;
  calls.push(match);
  if (!match) return res.writeHead(400).end();
  res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
    object:'list',data:['registered-model','discovered-model',...Array.from({length:15},(_, i)=>'extra-model-'+i)]
      .map(id=>({id,object:'model'})),
  }));
});
const nativeFetch = fetch;
let browser, gateway;
try {
  await new Promise(resolve => fixture.listen(0,'127.0.0.1',resolve));
  globalThis.fetch = (input, options) => {
    if (String(input) === 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100') {
      return nativeFetch('http://127.0.0.1:' + fixture.address().port + '/gemini', options);
    }
    if (String(input) !== 'https://api.deepseek.com/models') throw Error('Unexpected request in isolated Gateway');
    return nativeFetch('http://127.0.0.1:' + fixture.address().port + '/models', options);
  };
  gateway = new Gateway({
    host:'127.0.0.1', port:0, servers:[], logLevel:'error',
    security:{dnsRebindingProtection:true,authLockout:{maxFailures:8,windowSeconds:30,lockoutSeconds:30}},
    auth:{strategy:'api-key',apiKeys:[{name:'manager',key:manager},{name:'caller',key:caller}]},
    modelHub:{credentialManagement:{mode:'memory',managerClientIds:['key:manager']},
      gemini:{apiKeyEnv:env,models:['registered-model','not-listed'],clientIds:['key:caller']},
      qwen:{credentialSource:'managed-memory',models:['manual-model'],clientIds:['key:caller']},
      deepseek:{credentialSource:'managed-memory',models:['registered-model'],clientIds:['key:caller']}},
  });
  await gateway.start();
  browser = await engine.launch({headless:true, ...(executablePath ? {executablePath} : {}),
    ...(browserName==='chromium' ? {args:['--no-sandbox']} : {})});
  const context = await browser.newContext({viewport:{width:393,height:873},locale:'en-US',reducedMotion:'reduce'});
  const page = await context.newPage();
  let inferenceRequests = 0;
  page.on('request',req=>{
    if (new URL(req.url()).pathname==='/api/v1/ai/inference') inferenceRequests++;
  });
  await page.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
  const base='http://127.0.0.1:'+gateway.address().port;
  await page.goto(base+'/dashboard#models');
  await page.locator('#keyBtn').click();
  await page.locator('#keyInput').fill(manager);
  await page.locator('#keyInput').press('Enter');
  await page.locator('#mcCard').waitFor();
  assert.match(await page.locator('#mdGrantHelp').textContent(),process.platform === 'win32' ?
    /native Windows.*temporary.*not supported/ : /SI Key issuance is not enabled/);
  assert(await page.locator('#mdCallerSignIn').isHidden());
  await page.locator('#mcSecret').fill(provider);
  await page.locator('#mcSave').click();
  await page.waitForFunction(()=>document.querySelector('#mdState')?.textContent?.includes('Key saved'));
  assert.equal(await page.locator('#mcSecret').inputValue(),'');
  assert.equal(calls.length,0);
  await page.locator('#mdRefresh').click();
  await page.waitForFunction(()=>document.querySelector('#mdState')?.textContent?.includes('Provider catalog access verified'));
  assert.match(await page.locator('#mdState').textContent(),/Inference has not been verified/);
  assert.match(await page.locator('#mdRows').textContent(),/registered-modelConfigured for the Gateway/);
  assert.match(await page.locator('#mdRows').textContent(),/discovered-modelDiscovered only, not authorized by the Gateway/);
  assert(await page.locator('#mdGrant').isDisabled());
  assert(await page.getByRole('checkbox',{name:'registered-model',exact:true}).isDisabled());
  assert(await page.locator('#mdCallerSignIn').isVisible());
  assert.deepEqual(calls,[true]);
  const review = page.getByRole('button',{name:'Review authorization for deepseek/discovered-model',exact:true});
  const [preview] = await Promise.all([page.waitForResponse(r=>r.url()===base+'/api/v1/ai/models/authorization-preview'),
    review.click()]);
  assert.equal(preview.status(),200);
  assert.deepEqual(await preview.json(),{mode:'preview-only',authorizationChanged:false,models:[
    {provider:'deepseek',id:'discovered-model',deploymentPolicy:'approval-required',providerEntitlement:'unknown'},
  ]});
  await page.locator('#mdAuthzState').filter({hasText:'Deployment approval is still required. No permission was granted'}).waitFor();
  assert(await page.locator('#mdOfflineReview').isHidden()); // A normal/memory slot has no discovery-only deployment template.
  assert.equal(await page.getByRole('checkbox',{name:'discovered-model',exact:true}).count(),0);
  assert.deepEqual(calls,[true]);
  await page.locator('#mdNext').click();
  await page.getByText('extra-model-14',{exact:true}).waitFor();
  assert(await page.locator('#mdAuthzState').isHidden());
  await page.locator('#mdSearch').fill('discovered');
  await page.locator('#mdSearch').press('Enter');
  await page.waitForFunction(()=>document.querySelectorAll('#mdRows li').length===1 && document.querySelector('#mdRows')?.textContent?.includes('discovered-model'));
  assert.deepEqual(calls,[true]);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
  assert.equal((await nativeFetch(base+'/api/v1/ai/models/discovery/deepseek?search=discovered',
    {headers:{authorization:'Bearer '+caller}})).status,400);
  const unauthorized = await nativeFetch(base+'/api/v1/ai/inference', {
    method:'POST',headers:{authorization:'Bearer '+caller,'content-type':'application/json'},
    body:JSON.stringify({provider:'deepseek',model:'discovered-model',input:'do not send'}),
  });
  assert.equal(unauthorized.status,403);
  assert.deepEqual(calls,[true]);
  await page.locator('#mcRemove').click();
  await page.waitForFunction(()=>document.querySelector('#mdState')?.textContent?.includes('Save a key'));
  assert.equal(await page.locator('#mdRows li').count(),0);
  assert(await page.locator('#mdRefresh').isDisabled());
  assert(await page.locator('#mdCallerSignIn').isHidden());

  // A manual slot is never described as verified. This is a local GET, not a provider probe.
  const reads=[];
  page.on('request',req=>{
    if (new URL(req.url()).pathname === '/api/v1/ai/models/discovery/qwen') reads.push(req.method());
  });
  await page.locator('#mcProvider').selectOption('qwen');
  assert.match(await page.locator('#mdState').textContent(),/cannot verify/);
  await page.locator('#mcSecret').fill(manual);
  assert(await page.locator('#mcSaveVerify').isHidden());
  await page.locator('#mcSave').click();
  await page.getByText(/Only a manual catalog is available/).waitFor();
  await page.getByRole('button',{name:'List configured models'}).click();
  await page.getByText('manual-model',{exact:true}).waitFor();
  assert.match(await page.locator('#mdState').textContent(),/provider was not contacted/);
  assert.deepEqual(reads,['GET']);
  assert.deepEqual(calls,[true]);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));

  // Switching roles carries neither secret nor SI grant and never dispatches inference.
  await page.locator('#mdCallerSignIn').click();
  await page.locator('#keyInput').fill(caller);
  await Promise.all([page.waitForEvent('load'),page.locator('#keyInput').press('Enter')]);
  await page.locator('#mcManagerSignIn').waitFor();
  await page.waitForFunction(()=>!document.querySelector('#mhModel').disabled);
  assert(await page.locator('#mcCard').isHidden());
  assert.equal(await page.locator('#mcSecret').inputValue(),'');
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('mcp-gateway.si-key-handoff.v1')),null);
  const selection=page.locator('#mhModel'), check=page.locator('#mhCheck'), state=page.locator('#mhCheckState');
  assert(await check.isDisabled());
  await page.locator('#mhPrompt').fill('keep this fixture prompt local');
  await selection.selectOption('qwen/manual-model');
  assert.equal(await check.textContent(),'Check local listing');
  await check.press('Enter');
  await state.filter({hasText:'provider was not contacted'}).waitFor();
  assert.deepEqual(reads,['GET','GET']);
  await selection.selectOption('deepseek/registered-model');
  await check.click();
  await state.filter({hasText:'Provider credential unavailable'}).waitFor();
  assert.deepEqual(geminiReads,[]);
  assert.deepEqual(calls,[true]);
  const geminiChecks=[];
  page.on('request',req=>{
    const url = new URL(req.url());
    if (url.pathname==='/api/v1/ai/models/discovery/gemini') geminiChecks.push([req.method(),url.search,(req.postData()??'')==='']);
  });
  await selection.selectOption('gemini/not-listed');
  await check.press('Space');
  await state.filter({hasText:'Availability is unknown'}).waitFor();
  await selection.selectOption('gemini/registered-model');
  await check.click();
  await state.filter({hasText:'Inference and price are not verified'}).waitFor();
  assert.deepEqual(geminiChecks,[['POST','',true],['POST','',true]]);
  assert.deepEqual(geminiReads,[true,true]);
  assert.equal(await page.locator('#mhPrompt').inputValue(),'keep this fixture prompt local');
  assert.equal(await selection.locator('option').count(),5);
  assert.doesNotMatch(await selection.textContent(),/not-granted|discovered-model/);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
  await page.locator('#mcManagerSignIn').click();
  await page.locator('#keyInput').waitFor();
  assert.deepEqual(calls,[true]);
  // Restore the managed slot, then return to the distinct caller identity.
  const login = async (tab,token)=>{
    await tab.locator('#keyInput').fill(token);
    await tab.locator('#keyRemember').check();
    await Promise.all([tab.waitForEvent('load'),tab.locator('#keyInput').press('Enter')]);
  };
  await login(page,manager);
  await page.locator('#mcSecret').fill(provider);
  await page.locator('#mcSave').click();
  await page.getByText('Key saved. Provider metadata access has not been verified.',{exact:true}).waitFor();
  assert(await check.isDisabled());
  await page.locator('#mdCallerSignIn').click();
  await login(page,caller);
  await selection.selectOption('deepseek/registered-model');
  await check.click();
  await state.filter({hasText:'The provider listed this exact ID'}).waitFor();
  assert.deepEqual(calls,[true,true]);
  await page.locator('#langBtn').click();
  await state.filter({hasText:'尚未验证推理权限和价格'}).waitFor();
  await page.locator('#langBtn').click();

  // Delay only decoding of an authorized observation; change account before it can render.
  const peer=await context.newPage();
  await peer.goto(base+'/dashboard#models');
  await peer.locator('#mcManagerSignIn').click();
  await page.evaluate(()=>{
    const read=Response.prototype.text;
    Response.prototype.text=async function(){
      const body=await read.call(this);
      if (this.url===location.origin+'/api/v1/ai/models/discovery/gemini') {
        Response.prototype.text=read;
        await new Promise(resolve=>{ window.resumeModelCheck=resolve; });
      }
      return body;
    };
  });
  await selection.selectOption('gemini/registered-model');
  await check.click();
  await page.waitForFunction(()=>typeof window.resumeModelCheck==='function');
  await login(peer,manager);
  await page.locator('#mcCard').waitFor();
  await page.evaluate(()=>window.resumeModelCheck());
  assert.equal(await state.textContent(),'');
  assert.equal(await selection.locator('option').count(),0);
  assert(await check.isDisabled());
  assert.deepEqual(calls,[true,true]);
  assert.deepEqual(geminiReads,[true,true,true]);
  assert.equal(inferenceRequests,0);
  // Two real manager tabs. A saved change elsewhere must not turn a check on
  // this tab into a request with the replacement credential.
  const slot = '#mcProvider';
  for (const tab of [page,peer]) {
    await tab.locator('#mcCard').waitFor();
    assert.equal(await tab.locator(slot).inputValue(),'deepseek');
  }
  const stale = async (control,method)=>{
    const [response] = await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/ai/models/discovery/deepseek' &&
        r.request().method()===method),
      page.locator(control).click(),
    ]);
    assert.equal(response.status(),409);
    await page.locator('#mcState').filter({hasText:'The saved key changed'}).waitFor();
    assert.equal(await page.locator('#mdRows li').count(),0);
    for (const id of ['#mdRefresh','#mcRemove','#mcSecret','#mdGrant']) assert(await page.locator(id).isDisabled());
    await page.locator('#mcRefresh').click();
    await page.waitForFunction(()=>!document.querySelector('#mcSecret').disabled);
    assert.equal(await page.locator(slot).inputValue(),'deepseek');
  };
  activeProvider=key();
  await peer.locator('#mcSecret').fill(activeProvider);
  await peer.locator('#mcSave').click();
  await peer.locator('#mcState').filter({hasText:'Key saved'}).waitFor();
  await stale('#mdRefresh','POST');
  assert.deepEqual(calls,[true,true]);
  await page.locator('#mdRefresh').press('Enter');
  await page.locator('#mdState').filter({hasText:'Provider catalog access verified'}).waitFor();
  assert.deepEqual(calls,[true,true,true]);
  await page.locator('#mcSecret').fill(key());
  assert.match(await page.locator('#mdState').textContent(),/not been saved or verified/);
  assert.equal(await page.locator('#mdRows li').count(),0);
  for (const id of ['#mdRefresh','#mdSearch','#mdGrant','#mdCallerSignIn']) assert(await page.locator(id).isDisabled());
  await page.locator('#mcSecret').clear();
  await page.locator('#mdSearchBtn').click();
  await page.getByText('registered-model',{exact:true}).waitFor();
  await peer.locator('#mcRemove').click();
  await peer.locator('#mdState').filter({hasText:'Save a key'}).waitFor();
  await stale('#mdNext','GET');
  assert(await page.locator('#mdRefresh').isDisabled());
  assert.match(await page.locator('#mdState').textContent(),/Save a key/);
  assert.deepEqual(calls,[true,true,true]);
  assert.equal(inferenceRequests,0);
  console.log('Manager recovery: two tabs, stale refresh and cached page blocked, deliberate reload and verification, unsaved draft cleared prior observation.');
  await peer.close();
  await context.close();
  await gateway.stop();
  gateway=undefined;
  await checkPagedInventory(6);
  await checkPagedInventory(7);
  await checkPagedInventory(6,'anthropic');
  console.log(`Provider metadata: real Gateway and ${browserName} ${browser.version()}, mobile, save → verify → search/page → remove; scoped managed, environment and manual caller checks, stale response discarded, no inference dispatched.`);
} finally {
  delete process.env[env];
  globalThis.fetch = nativeFetch;
  await browser?.close();
  await gateway?.stop();
  if (fixture.listening) await new Promise(resolve=>{ fixture.closeAllConnections(); fixture.close(resolve); });
}

// Isolate the rolling six-request budget. Only the Gateway sees the provider
// page token; the browser sends an opaque owner-bound continuation on POST.
async function checkPagedInventory(pages, provider='gemini') {
  const credential=key(), managerKey=key(), otherKey=key();
  const gemini=provider==='gemini', discoveryPath='/api/v1/ai/models/discovery/'+provider;
  const host=gemini?'https://generativelanguage.googleapis.com':'https://api.anthropic.com';
  const upstreamPath=gemini?'/v1beta/models':'/v1/models';
  const token=n=>'fixture-page/+?%='+n;
  let outbound=0, errors=0;
  const server=createServer((req,res)=>{
    const n=++outbound;
    const id='item-'+n;
    const search=gemini?'?pageSize=100'+(n===1?'':'&pageToken='+encodeURIComponent(token(n-1)))
      : '?limit=100'+(n===1?'':'&after_id=item-'+(n-1));
    if (req.url!==upstreamPath+search || req.method!=='GET' || req.headers[gemini?'x-goog-api-key':'x-api-key']!==credential ||
        (!gemini && req.headers['anthropic-version']!=='2023-06-01') ||
        req.headers['x-sigilrail-discovery-continuation']) return res.writeHead(400).end();
    const response=gemini ? {
      models:[{name:'models/'+id,...(n===1 ? {version:'2.0',supportedGenerationMethods:['generateContent']}
        : n===6 ? {supportedGenerationMethods:['embedContent']} : {})}],
      ...(n<pages ? {nextPageToken:token(n)} : {}),
    } : {data:[{type:'model',id,...(n===1?{lifecycle:'deprecated'}:{})}],last_id:id,has_more:n<pages};
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(response));
  });
  const g=new Gateway({
    host:'127.0.0.1', port:0, servers:[], logLevel:'error', dashboard:{enabled:true},
    auth:{strategy:'api-key',apiKeys:[{name:'manager',key:managerKey},{name:'other',key:otherKey},{name:'caller',key:caller}]},
    modelHub:{credentialManagement:{mode:'memory',managerClientIds:['key:manager','key:other']},
      [provider]:{credentialSource:'managed-memory',models:['item-1'],clientIds:['key:caller'],discoveryCacheSeconds:120},
      qwen:{credentialSource:'managed-memory',models:['manual-model'],clientIds:['key:caller']}},
  });
  let context;
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    globalThis.fetch=(input,options)=>{
      const url=new URL(String(input));
      assert.equal(url.origin+url.pathname,host+upstreamPath);
      return nativeFetch('http://127.0.0.1:'+server.address().port+url.pathname+url.search,options);
    };
    await g.start();
    const origin='http://127.0.0.1:'+g.address().port;
    context=await browser.newContext({viewport:{width:pages===6?393:1280,height:873},locale:'en-US',reducedMotion:'reduce'});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
    await context.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
    const open=async key=>{
      const tab=await context.newPage();
      tab.on('pageerror',()=>errors++);
      await tab.goto(origin+'/dashboard#models');
      await tab.locator('#keyBtn').click();
      await tab.locator('#keyInput').fill(key);
      await Promise.all([tab.waitForEvent('load'),tab.locator('#keyInput').press('Enter')]);
      await tab.locator('#mcProvider').selectOption(provider);
      return tab;
    };
    const tab=await open(managerKey), actions=[];
    tab.on('request',req=>{
      const url=new URL(req.url());
      if (url.pathname!==discoveryPath) return;
      actions.push([req.method(),!!req.headers()['x-sigilrail-discovery-continuation'],
        !!req.headers()['x-sigilrail-credential-revision'],!req.postData(),url.search]);
    });
    const resume=tab.getByRole('button',{name:'Continue sync',exact:true});
    await tab.locator('#mcSecret').fill(credential);
    await tab.locator('#mcSave').click();
    await tab.locator('#mdRefresh').click();
    await resume.waitFor();
    if (pages===6) assert(await resume.evaluate(button=>{
      const rect=button.getBoundingClientRect();
      return rect.width>=44 && rect.height>=44 && rect.left>=0 && rect.right<=innerWidth;
    }));
    assert.equal(outbound,4);
    await tab.locator('#langBtn').click();
    await tab.getByRole('button',{name:'继续同步'}).waitFor();
    assert.match(await tab.locator('#mdSummary').textContent(),/目前匹配 4/);
    if (gemini) {
      assert(await tab.getByText('Gemini 目录版本：2.0',{exact:true}).isVisible());
      assert(await tab.getByText('Gemini 目录 API 方法：generateContent',{exact:true}).isVisible());
    } else assert(await tab.getByText('Anthropic 目录生命周期：已弃用',{exact:true}).isVisible());
    await tab.locator('#langBtn').click();
    assert(await tab.getByText(gemini?'Gemini catalog version: 2.0':'Anthropic catalog lifecycle: Deprecated',
      {exact:true}).isVisible());
    await tab.locator('#mdSearch').fill('item-6');
    await tab.locator('#mdSearch').press('Enter');
    await tab.locator('#mdSummary').filter({hasText:'Matches so far: 0'}).waitFor();
    assert.doesNotMatch(await tab.locator('#mdState').textContent(),/No matching models/);
    assert(await tab.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
    const peer=await open(pages===6 ? managerKey : otherKey);
    await peer.locator('#mdSearchBtn').click();
    await peer.locator('#mdSummary').filter({hasText:'Matches so far: 4'}).waitFor();
    assert.equal(await peer.locator('#mdContinue').isVisible(),pages===6);
    assert.equal(outbound,4);
    await resume.press('Enter');
    await tab.getByText('item-6',{exact:true}).waitFor();
    assert.equal(await tab.locator('#mdSearch').inputValue(),'item-6');
    assert.equal(await tab.locator('#mdRows input').count(),0);
    if (gemini) {
      assert(await tab.getByText('Gemini catalog version: Unknown',{exact:true}).isVisible());
      assert(await tab.getByText('Gemini catalog API methods: embedContent',{exact:true}).isVisible());
    } else assert(await tab.getByText('Anthropic catalog lifecycle: Unknown',{exact:true}).isVisible());
    assert(await tab.locator('#mdGrant').isDisabled());
    assert.match(await tab.locator('#mdSummary').textContent(),pages===6 ? /Complete listing/ : /Partial listing/);
    assert.deepEqual(actions.filter(a=>a[0]==='POST'),[['POST',false,true,true,''],['POST',true,true,true,'']]);
    assert(actions.filter(a=>a[0]==='GET').every(a=>!a[1] && a[2] && a[3] && !a[4].includes('fixture-page')));
    if (pages===6) {
      assert(await tab.locator('#mdContinue').isHidden());
      await peer.locator('#mdContinue').click();
      await peer.locator('#mcState').filter({hasText:'The sync expired'}).waitFor();
      assert(await peer.locator('#mdGrant').isDisabled());
      assert.equal(await peer.locator('#mdRows li').count(),0);
    } else {
      await resume.press('Space');
      await tab.locator('#mdState').filter({hasText:'No automatic retries'}).waitFor();
      assert(await tab.locator('#mdContinue').isHidden());
      assert.equal(await tab.locator('#mdSearch').inputValue(),'item-6');
      await tab.locator('#mdSearchBtn').click();
      await resume.waitFor();
      assert.equal(actions.filter(a=>a[0]==='POST').length,3);
      // A late successful cache read must not revive the step after changing slots.
      await tab.evaluate(()=>{
        const read=Response.prototype.text;
        Response.prototype.text=async function(){
          const body=await read.call(this);
          if (this.url.startsWith(location.origin+'/api/v1/ai/models/discovery/gemini?')) {
            Response.prototype.text=read;
            await new Promise(resolve=>{window.releaseInventory=resolve;});
          }
          return body;
        };
      });
      await tab.locator('#mdSearchBtn').click();
      await tab.waitForFunction(()=>typeof window.releaseInventory==='function');
      await tab.locator('#mcProvider').selectOption('qwen');
      await tab.evaluate(async()=>{
        window.releaseInventory();
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      });
      assert(await tab.locator('#mdSync').isHidden());
      assert.equal(await tab.locator('#mdRows li').count(),0);
    }
    assert.equal(outbound,6);
    assert.equal(errors,0);
    console.log('Manager sync ('+provider+'): 4 → 6 pages, '+(pages===6?'complete; stale tab refused.':'partial; second manager read-only; capacity stop and explicit cache recheck.'));
  } finally {
    await context?.close();
    await g.stop();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve=>server.close(resolve));
  }
}
