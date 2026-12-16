/** Real Dashboard + Gateway; replace ONLY the outbound OpenAI hop with an isolated loopback fixture. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Gateway } from '../../dist/gateway/index.js';

const [entry, executablePath] = process.argv.slice(2);
const {chromium} = await import(pathToFileURL(resolve(entry)));
const nativeFetch = fetch;
const key = () => randomBytes(32).toString('base64url');
const caller = key(), denied = key(), secret = 'fixture-' + key();
const env = 'SIGILRAIL_PROVIDER_PLAYGROUND_FIXTURE';
const alias = 'openai/fixture';
const first = '<b>片段 🛰</b>';
const calls = [], errors = [], sent = [];
let unblock, attempts = 0;
const fixture = createServer(async (req,res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const {input} = JSON.parse(body);
  assert.equal(req.method,'POST');
  assert.equal(req.url,'/responses');
  assert.equal(req.headers.authorization === 'Bearer '+secret,true);
  assert.deepEqual(JSON.parse(body),{model:'fixture', input, stream:true, store:false, max_output_tokens:128});
  calls.push(input);
  res.writeHead(200,{'content-type':'text/event-stream'});
  const info = {id:'resp_internal',object:'response',model:'fixture',instructions:secret};
  const item = {id:'msg_internal',type:'message',role:'assistant'};
  const part = {type:'output_text',annotations:[],logprobs:[]};
  const at = {output_index:0,content_index:0,item_id:item.id};
  let index = 0;
  const write = (type,fields) => res.write('event: '+type+'\ndata: '+
    JSON.stringify({type,sequence_number:index++,...fields})+'\n\n');
  write('response.created',{response:{...info,status:'in_progress',output:[]}});
  write('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',content:[]}});
  write('response.content_part.added',{...at,part:{...part,text:''}});
  write('response.output_text.delta',{...at,delta:first,logprobs:[],obfuscation:secret});
  if (input === 'truncate') return res.end();
  // Only a test observing the actual first delta in the DOM may release the successful request.
  await new Promise(resolve => {
    res.once('close',resolve);
    if (input === 'finish') unblock = resolve;
  });
  if (res.destroyed || input !== 'finish') return;
  write('response.output_text.delta',{...at,delta:' end',logprobs:[]});
  const final = {...part,text:first+' end'};
  write('response.output_text.done',{...at,text:final.text,logprobs:[]});
  write('response.content_part.done',{...at,part:final});
  const done = {...item,status:'completed',content:[final]};
  write('response.output_item.done',{output_index:0,item:done});
  write('response.completed',{response:{...info,status:'completed',output:[done],
    usage:{input_tokens:4,output_tokens:2,total_tokens:6,
      input_tokens_details:{cached_tokens:1},output_tokens_details:{reasoning_tokens:1}}}});
  res.end();
});

let gw, browser;
try {
  process.env[env] = secret;
  await new Promise(resolve => fixture.listen(0,'127.0.0.1',resolve));
  globalThis.fetch = (url,options)=>{
    attempts++;
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(options.redirect,'manual');
    return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/responses',options);
  };
  gw = new Gateway({host:'127.0.0.1',port:0,servers:[],logLevel:'error',dashboard:{enabled:true},
    auth:{strategy:'api-key',apiKeys:[{name:'caller',key:caller},{name:'denied',key:denied}]},
    tokenIntelligence:{enabled:true},
    modelHub:{openaiCompatibleCatalog:true,openaiCompatibleInference:true,openaiResponsesStreaming:true,
      openai:{apiKeyEnv:env,clientIds:['key:caller'],models:['fixture'],maxOutputTokens:128,timeoutMs:4000}}});
  await gw.start();
  const origin = 'http://127.0.0.1:'+gw.address().port;
  browser = await chromium.launch({headless:true,...(executablePath ? {executablePath} : {})});
  const context = await browser.newContext({viewport:{width:393,height:873},locale:'en-US',reducedMotion:'reduce'});
  await context.route('**/*',route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',req=>{
    if (req.method() === 'POST') sent.push(new URL(req.url()).pathname);
  });
  await page.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
  await page.goto(origin+'/dashboard#models');
  const el = id => page.locator('#'+id);
  await el('keyBtn').click();
  await el('keyInput').fill(caller);
  await el('keyRemember').check();
  await Promise.all([page.waitForEvent('load'),el('keyInput').press('Enter')]);
  const stream = el('mhStream');
  await stream.waitFor();
  assert.equal(await stream.getAttribute('type'),'button');
  assert.equal(await el('mhModel').inputValue(),alias);
  assert.equal(await stream.isDisabled(),true);
  assert.equal(attempts,0);

  const run = async input => {
    await el('mhPrompt').fill(input);
    await stream.press('Enter');
    await page.waitForFunction(value=>document.getElementById('mhResponse').textContent===value,first);
    assert.equal(await el('mhResponse').locator('b').count(),0);
    assert.equal(await el('mhTotalTokens').textContent(),'Unknown');
    const id = await el('mhAttempt').textContent();
    assert.match(id,/^[a-f0-9-]{36}$/);
    return id;
  };
  const expected = new Map();
  expected.set(await run('finish'),'success');
  assert.equal(await el('mhResponse').getAttribute('aria-busy'),'true');
  assert.equal(await el('mhSubmit').isDisabled(),true);
  assert.equal(await el('mhStop').evaluate(b=>b===document.activeElement),true);
  assert.equal(typeof unblock,'function');
  unblock();
  await el('mhStop').waitFor({state:'hidden'});
  assert.equal(await el('mhResponse').textContent(),first+' end');
  assert.match(await el('mhState').textContent(),/^Stream complete/);
  assert.equal(await el('mhActual').textContent(),'Unknown');
  assert.equal(await el('mhTotalTokens').textContent(),'6');
  assert.equal(await stream.evaluate(b=>b===document.activeElement),true);
  assert.equal((await page.content()).includes(secret),false);

  for (const [mode, status, message] of [
    ['truncate','unknown',/^Partial text/], ['stop','cancelled',/^Stopped waiting/],
    ['deadline','timeout',/^Partial text/],
  ]) {
    expected.set(await run(mode),status);
    if (mode === 'stop') await el('mhStop').press('Enter');
    await el('mhStop').waitFor({state:'hidden'});
    assert.match(await el('mhState').textContent(),message);
    assert.equal(await el('mhTotalTokens').textContent(),'Unknown');
  }
  expected.set(await run('leave'),'cancelled');
  await page.locator('[data-view="overview"]:visible').first().click();
  await page.locator('[data-view="models"]:visible').first().click();
  await stream.waitFor();
  assert.equal(await el('mhPrompt').inputValue(),'');
  assert.equal(await el('mhResponse').textContent(),'The response will appear here.');
  expected.set(await run('change-owner'),'cancelled');
  const peer = await context.newPage();
  await peer.goto(origin+'/dashboard');
  await peer.evaluate(value=>localStorage.setItem('mcp-gateway.apiKey',value),denied);
  await page.waitForFunction(()=>document.getElementById('mhState').textContent.includes('not authorized'));
  assert(await stream.isHidden());
  assert.equal(await el('mhPrompt').inputValue(),'');
  assert.equal(await el('mhResponse').textContent(),'The response will appear here.');
  assert.equal(await el('mhAttempt').textContent(),'Unknown');

  let events = [];
  for (let i=0; i<10; i++) {
    const ledger = await nativeFetch(origin+'/api/v1/token-usage',{headers:{authorization:'Bearer '+caller}});
    assert.equal(ledger.status,200);
    events = (await ledger.json()).events;
    if (events.length >= 6) break;
    await sleep(100);
  }
  assert.equal(expected.size,6);
  assert.equal(events.length,6);
  for (const row of events) {
    assert.equal(row.status,expected.get(row.attemptId));
    assert.equal(row.totalTokens,row.status === 'success' ? 6 : null);
    assert.equal(row.cost,null);
    expected.delete(row.attemptId);
  }
  assert.equal(expected.size,0);
  assert.deepEqual(calls,['finish','truncate','stop','deadline','leave','change-owner']);
  assert.equal(attempts,6);
  assert.deepEqual(sent,Array(6).fill('/v1/responses'));
  assert.deepEqual(errors,[]);
  console.log('Text playground: Chromium '+browser.version()+'; DOM delta before release, completion, truncation, stop, timeout, navigation, shared login change; 6 loopback dispatches, 6 distinct observations (1 success, 1 unknown, 3 cancelled, 1 timeout), no retries.');
} finally {
  await browser?.close();
  fixture.closeAllConnections();
  await gw?.stop();
  fixture.close();
  globalThis.fetch = nativeFetch;
  delete process.env[env];
}
