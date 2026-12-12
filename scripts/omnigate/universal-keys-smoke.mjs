/** Build first; accepts a separately installed playwright-core entry and Chromium executable.
 * Real Dashboard, Gateway, SQLite and two local provider HTTP fixtures. No vendor traffic.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Gateway } from '../../dist/gateway/index.js';
import { UniversalModelKeys } from '../../dist/secrets/universal-model-keys.js';

const [playwright, executablePath, jsSdk] = process.argv.slice(2);
if (!playwright || !executablePath || !jsSdk) throw Error('Pass playwright-core entry, Chromium executable and OpenAI JS SDK entry');
const { chromium } = await import(pathToFileURL(playwright).href);
const {default:OpenAI} = await import(pathToFileURL(jsSdk).href);
const native = globalThis.fetch;
const requests = [];
const aliasA = 'openai/fixture-a', aliasB = 'anthropic/fixture-b';
const issuer = 'dashboard-local-smoke-issuer';
const server = createServer(async (req,res) => {
  let payload = '';
  for await (const chunk of req) payload += chunk;
  requests.push({url:req.url, auth:req.headers.authorization ?? req.headers['x-api-key'],model:JSON.parse(payload).model});
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify(req.url==='/responses'
    ? {object:'response',status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Fixture A'}]}]}
    : {type:'message',role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'Fixture B'}]}));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const targets = { 'https://api.openai.com/v1/responses':'/responses','https://api.anthropic.com/v1/messages':'/messages' };
globalThis.fetch = (url,options) => {
  assert(Object.hasOwn(targets,url),'unexpected fetch target');
  return native('http://127.0.0.1:'+server.address().port+targets[url],options);
};
const dir = await mkdtemp(join(tmpdir(),'universal-keys-smoke-'));
const keys = {file:join(dir,'keys.sqlite'),storeId:'d66f34a2-153b-4516-8a17-4ec63b18af49',
  integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_SMOKE',issuerClientIds:['key:issuer']};
process.env[keys.integrityKeyEnv]=randomBytes(32).toString('base64url');
process.env.SIGILRAIL_PROVIDER_UK_SMOKE_A='fixture-a-upstream-secret';
process.env.SIGILRAIL_PROVIDER_UK_SMOKE_B='fixture-b-upstream-secret';
UniversalModelKeys.open(keys,true).clear();
const gateway = new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],dashboard:{enabled:true},
  auth:{strategy:'api-key',apiKeys:[{name:'issuer',key:issuer}]},
  modelHub:{openaiCompatibleCatalog:true,openaiCompatibleInference:true,universalKeys:keys,
    openai:{models:['fixture-a'],apiKeyEnv:'SIGILRAIL_PROVIDER_UK_SMOKE_A',clientIds:['key:issuer']},
    anthropic:{models:['fixture-b'],apiKeyEnv:'SIGILRAIL_PROVIDER_UK_SMOKE_B',clientIds:['key:issuer']}}});
let browser;
try {
  await gateway.start();
  const origin='http://127.0.0.1:'+gateway.address().port;
  browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage({viewport:{width:393,height:873}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>d.accept());
  await page.addInitScript(key=>{
    sessionStorage.setItem('mcp-gateway.apiKey',key);
    localStorage.setItem('mcp-gateway.onboarded.v2','1');
    localStorage.setItem('mcp-gateway.lang','en');
  },issuer);
  await page.goto(origin+'/dashboard#universal-keys');
  await page.locator('#ukModels option').last().waitFor({state:'attached'});
  await page.locator('#ukSelectAll').click();
  await page.locator('#ukBase').fill(origin+'/v1');
  await page.locator('#ukRpm').fill('3');
  await page.locator('#ukName').fill('Browser fixture');
  await page.locator('#ukNote').fill('<em>Literal note</em>');
  await page.locator('#ukCreate').click();
  await page.locator('#ukOnce').waitFor({state:'visible'});
  const token=await page.locator('#ukSecret').inputValue();
  assert.match(token,/^sk-si-/);
  await page.locator('#ukTest').click();
  await page.waitForFunction(()=>document.querySelector('#ukStatus').textContent.includes('authenticated successfully'));
  const invoke = async (token,alias) => native(origin+'/v1/responses',{method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({model:alias,input:'hi'})});
  const js = new OpenAI({apiKey:token,baseURL:origin+'/v1',fetch:native,maxRetries:0});
  assert.deepEqual((await js.models.list()).data.map(row=>row.id),[aliasA,aliasB]);
  assert.equal((await js.responses.create({model:aliasA,input:'hi'})).output_text,'Fixture A');
  const loopbackEnv = Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^(http|https|all|no)_proxy$/i.test(name)));
  const py = spawn('python3',['-c',`
import os, openai
c = openai.OpenAI(api_key=os.environ["SDK_KEY"], base_url=os.environ["SDK_URL"], max_retries=0)
assert [m.id for m in c.models.list().data] == ["openai/fixture-a", "anthropic/fixture-b"]
assert c.chat.completions.create(model="anthropic/fixture-b", messages=[{"role":"user","content":"hi"}]).choices[0].message.content == "Fixture B"
`],{env:{...loopbackEnv,SDK_KEY:token,SDK_URL:origin+'/v1'},stdio:'inherit'});
  await new Promise((resolve,reject)=>{
    py.on('error',reject); py.on('exit',code=>code===0 ? resolve() : reject(new Error('Python SDK failed: '+code)));
  });
  assert.equal(requests.length,2);
  assert.deepEqual(requests.map(r=>r.auth),['Bearer fixture-a-upstream-secret','fixture-b-upstream-secret']);
  await page.locator('#ukFormat').selectOption('TypeScript SDK');
  const template=await page.locator('#ukExportData').inputValue();
  assert(template.includes(origin+'/v1') && template.includes('<SIGILRAIL_API_KEY>') && !template.includes(token));
  assert(!(await page.evaluate(()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage}}))).includes(token));
  const size=await page.evaluate(()=>({document:document.documentElement.scrollWidth,viewport:innerWidth}));
  assert(size.document<=size.viewport+1,JSON.stringify(size));
  if (process.env.UK_SMOKE_SCREENSHOT) {
    await page.locator('#ukDone').click(); // Do not save an image containing the newly issued key.
    await page.evaluate(()=>window.scrollTo(0,0));
    await page.screenshot({path:process.env.UK_SMOKE_SCREENSHOT,fullPage:true});
  }
  await page.locator('#ukList').getByText('Browser fixture',{exact:true}).waitFor();
  assert((await page.locator('#ukList').textContent()).includes('<em>Literal note</em>'));
  assert.equal(await page.locator('#ukList em').count(),0);
  await page.getByRole('button',{name:'Pause',exact:true}).click();
  await page.getByRole('button',{name:'Resume',exact:true}).waitFor();
  assert.equal((await invoke(token,aliasA)).status,401);
  assert.equal(requests.length,2);
  await page.getByRole('button',{name:'Resume',exact:true}).click();
  await page.getByRole('button',{name:'Pause',exact:true}).waitFor();
  assert.equal((await native(origin+'/v1/models',{headers:{authorization:'Bearer '+token}})).status,200);
  await page.getByRole('button',{name:'Rotate',exact:true}).click();
  await page.locator('#ukOnce').waitFor({state:'visible'});
  const replacement=await page.locator('#ukSecret').inputValue();
  assert.notEqual(replacement,token);
  assert.equal((await invoke(token,aliasA)).status,401);
  assert.equal((await invoke(replacement,aliasA)).status,200);
  await page.getByRole('button',{name:'Revoke',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#ukList').textContent.includes('No keys yet'));
  assert.equal((await invoke(replacement,aliasA)).status,401);
  assert.equal(await page.locator('#ukSecret').inputValue(),'');
  assert.deepEqual(errors,[]);
  console.log('393px Dashboard + official Python and JavaScript SDKs + SQLite + 2 HTTP provider fixtures: issue/test/export/pause/resume/rotate/revoke; three upstream effects, no browser-secret storage.');
} finally {
  if (browser) await browser.close();
  globalThis.fetch=native;
  await gateway.stop();
  await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
