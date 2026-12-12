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
const manager = key(), caller = key(), provider = key();
const calls = [];
const fixture = createServer((req, res) => {
  const match = req.method === 'GET' && req.url === '/models' && req.headers.authorization === 'Bearer '+provider;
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
    if (String(input) !== 'https://api.deepseek.com/models') throw Error('Unexpected request in isolated Gateway');
    return nativeFetch('http://127.0.0.1:' + fixture.address().port + '/models', options);
  };
  gateway = new Gateway({
    host:'127.0.0.1', port:0, servers:[], logLevel:'error',
    security:{dnsRebindingProtection:true,authLockout:{maxFailures:8,windowSeconds:30,lockoutSeconds:30}},
    auth:{strategy:'api-key',apiKeys:[{name:'manager',key:manager},{name:'caller',key:caller}]},
    modelHub:{credentialManagement:{mode:'memory',managerClientIds:['key:manager']},
      deepseek:{credentialSource:'managed-memory',models:['registered-model'],clientIds:['key:caller']}},
  });
  await gateway.start();
  browser = await engine.launch({headless:true, ...(executablePath ? {executablePath} : {}),
    ...(browserName==='chromium' ? {args:['--no-sandbox']} : {})});
  const page = await browser.newPage({viewport:{width:393,height:873},locale:'en-US',reducedMotion:'reduce'});
  await page.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
  const base='http://127.0.0.1:'+gateway.address().port;
  await page.goto(base+'/dashboard#models');
  await page.locator('#keyBtn').click();
  await page.locator('#keyInput').fill(manager);
  await page.locator('#keyInput').press('Enter');
  await page.locator('#mcCard').waitFor();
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
  assert.deepEqual(calls,[true]);
  await page.locator('#mdNext').click();
  await page.getByText('extra-model-14',{exact:true}).waitFor();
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
  console.log(`Provider metadata: real Gateway and ${browserName} ${browser.version()}, mobile, save → verify → search/page → remove; no inference dispatched.`);
} finally {
  globalThis.fetch = nativeFetch;
  await browser?.close();
  await gateway?.stop();
  if (fixture.listening) await new Promise(resolve=>{ fixture.closeAllConnections(); fixture.close(resolve); });
}
