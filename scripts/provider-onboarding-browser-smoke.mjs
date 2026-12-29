/** Real Gateway, protected SQLite stores and browser; only a loopback provider protocol fixture is contacted. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Gateway } from '../dist/gateway/index.js';
import { QUOTED_OPENAI_TEXT_MODEL } from '../dist/costs/model-attempt-quote.js';
import { initializeModelHubLifetimeHold } from '../dist/costs/model-lifetime-hold.js';
import { openAiResponsesEndpoint } from '../dist/providers/openai-text.js';
import { anthropicMessagesEndpoint } from '../dist/providers/anthropic-text.js';
import { loadReviewedLocalModelRelay, reviewLocalModelRelayAuthorization } from '../dist/setup/local-model-authorization-review.js';
import { provisionLocalModelRelay } from '../dist/setup/local-model-relay.js';
import { EncryptedModelHubCredentials } from '../dist/secrets/model-hub-vault.js';
import { UniversalModelKeys } from '../dist/secrets/universal-model-keys.js';

const [entry, executablePath] = process.argv.slice(2);
const browserName = process.env.DASHBOARD_SMOKE_BROWSER || 'chromium';
const engine = (await import(pathToFileURL(resolve(entry))))[browserName];
const key = () => randomBytes(32).toString('base64url');
const manager = key(), issuer = key(), caller = key(), provider = key(), directoryKey=key(), secondDirectoryKey=key();
const calls = [], directoryCalls=[], secondDirectoryCalls=[], requestedGeminiLimits=[], handoffCalls=[];
const quoteProviderSecret = key(), quoteProviderEnv = 'SIGILRAIL_PROVIDER_QUOTE_BROWSER';
const budgetObserver = key();
const quoteBudgetEnv = 'SIGILRAIL_MODEL_BUDGET_QUOTE_BROWSER';
const quotedCalls = [], requestedQuotedLimits=[];
const fixture = createServer((req, res) => {
  if (req.url==='/quoted-response') {
    assert.equal(req.method,'POST');
    assert.equal(req.headers.authorization,'Bearer '+quoteProviderSecret);
    let body='';
    req.setEncoding('utf8');
    req.on('data',chunk=>{body+=chunk;});
    req.once('end',()=>{
      requestedQuotedLimits.push(JSON.parse(body).max_output_tokens);
      quotedCalls.push('dispatched');
      // Deliberately omit a completion. The Gateway cannot rule out upstream work
      // or charges and must keep the whole conservative hold.
      res.writeHead(200,{'content-type':'application/json'}).end('{"object":"response"}');
    });
    return;
  }
  if(req.url==='/handoff-message'){
    assert.equal(req.method,'POST');
    assert.equal(req.headers['x-api-key'],secondDirectoryKey);
    let body='';
    req.setEncoding('utf8');
    req.on('data',chunk=>{body+=chunk;});
    req.once('end',()=>{
      handoffCalls.push(JSON.parse(body).model);
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
        type:'message',role:'assistant',model:'review-anthropic',stop_reason:'end_turn',
        content:[{type:'text',text:'handoff fixture reply'}],usage:{input_tokens:2,output_tokens:1},
      }));
    });
    return;
  }
  if(req.url==='/second-directory'){
    const ok=req.method==='GET'&&req.headers['x-api-key']===secondDirectoryKey&&req.headers['anthropic-version']==='2023-06-01';
    secondDirectoryCalls.push(ok);
    if(!ok) return res.writeHead(400).end();
    return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      data:[{id:'review-anthropic',type:'model'}],has_more:false,last_id:'review-anthropic',
    }));
  }
  if(req.url==='/directory'){
    const ok=req.method==='GET'&&req.headers.authorization==='Bearer '+directoryKey;
    directoryCalls.push(ok);
    if(!ok) return res.writeHead(400).end();
    return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      object:'list',data:['requires-review','other-unapproved'].map(id=>({id,object:'model'})),
    }));
  }
  const operation = req.method === 'GET' && req.url === '/models?pageSize=100' ? 'list'
    : req.method === 'POST' && req.url === '/models/gemini-fixture:generateContent' ? 'infer' : null;
  if (!operation || req.headers['x-goog-api-key'] !== provider) return res.writeHead(400).end();
  calls.push(operation);
  if (operation === 'list') return res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(
    {models:['gemini-fixture','discovered-only',...Array.from({length:10},(_,i)=>'other-'+i),'extra-allowed'].map(id=>({name:'models/'+id}))}));
  let body='';
  req.setEncoding('utf8');
  req.on('data',chunk=>{body+=chunk;});
  req.once('end',()=>{
    requestedGeminiLimits.push(JSON.parse(body).generationConfig.maxOutputTokens);
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(
      {candidates:[{finishReason:'STOP',content:{parts:[{text:'fixture response'}]}}],
       usageMetadata:{promptTokenCount:2,candidatesTokenCount:4,totalTokenCount:6}}));
  });
});
const nativeFetch = fetch;
const dir = await mkdtemp(join(tmpdir(),'provider-onboarding-'));
const credentialManagement = {mode:'encrypted-local',managerClientIds:['key:manager'],
  file:join(dir,'vault.db'),storeId:randomUUID(),masterKeyEnv:'SIGILRAIL_MODEL_VAULT_ONBOARDING',keyId:'fixture',keyVersion:1};
const universalKeys = {file:join(dir,'keys.db'),storeId:randomUUID(),
  integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_ONBOARDING',issuerClientIds:['key:issuer']};
process.env[credentialManagement.masterKeyEnv] = key();
process.env[universalKeys.integrityKeyEnv] = key();
const modelHub = {credentialManagement,universalKeys,openaiCompatibleCatalog:true,openaiCompatibleInference:true,
  gemini:{credentialSource:'managed-encrypted',models:['gemini-fixture','extra-allowed'],clientIds:['key:issuer','key:caller'],
    maxOutputTokens:48},
  deepseek:{discoveryOnly:true,credentialSource:'managed-encrypted',models:[],clientIds:[]},
  anthropic:{discoveryOnly:true,credentialSource:'managed-encrypted',models:[],clientIds:[]}};
const config = {
  host:'127.0.0.1', port:0, servers:[], logLevel:'error', dashboard:{enabled:true},
  security:{dnsRebindingProtection:true,authLockout:{maxFailures:8,windowSeconds:30,lockoutSeconds:30}},
  auth:{strategy:'api-key',apiKeys:[{name:'manager',key:manager},{name:'issuer',key:issuer},{name:'caller',key:caller}]},
  modelHub,
};
async function acceptTerminalHandoff(command,expected) {
  // Executable evidence for the handoff, not permission for the browser to run
  // a string from the clipboard. Parse only the exact known fixture shape.
  const prefix='sigilrail review-model-relay-authorization --config "$HOME/.sigilrail-model-relay/gateway.json" --model ';
  assert.equal(command,prefix+expected.join(' ')+' --interactive');
  const args=command.slice(prefix.length).split(' ');
  const roots={vault:createSecretKey(randomBytes(32)),issuance:createSecretKey(randomBytes(32))};
  const handoffDir=join(dir,'terminal-handoff');
  const setup=await provisionLocalModelRelay(handoffDir,['gemini/keep-existing'],roots,['anthropic','deepseek']);
  const privateFiles=[setup.configPath,join(handoffDir,'provider-vault.sqlite'),join(handoffDir,'si-keys.sqlite')];
  const before=await Promise.all(privateFiles.map(file=>readFile(file)));
  const review=reviewLocalModelRelayAuthorization(setup.configPath,expected);
  assert(!existsSync(review.candidatePath));
  const shArg=value=>"'"+value.replaceAll("'","'\\''")+"'";
  const executable=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
  const cmd='exec '+[process.execPath,executable,'review-model-relay-authorization','--config',setup.configPath,'--model',...args].map(shArg).join(' ');
  const child=spawn('script',['-q','-e','-f','-E','never','-c',cmd,'/dev/null'],{
    env:{...process.env,SHELL:'/bin/sh',TERM:'dumb'},stdio:['pipe','pipe','pipe'],
  });
  const done=once(child,'close'); done.catch(()=>{});
  let transcript='', timeout, typed=false;
  const observe=data=>{
    transcript=(transcript+data.toString()).slice(-8192);
    if (!typed && transcript.includes('Type STAGE to write only the candidate shown above') &&
        transcript.includes(review.reviewDigest) && !existsSync(review.candidatePath)) {
      typed=true; child.stdin.write('STAGE\n');
    }
  };
  child.stdout.on('data',observe); child.stderr.on('data',observe);
  try {
    const [code]=await Promise.race([done,new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(new Error('Interactive handoff did not reach a successful terminal exit')),12_000);
    })]);
    assert.equal(code,0);
    assert(typed);
    assert(transcript.includes('"mode": "candidate-created"'));
    assert(transcript.includes('"authorizationApplied": false'));
    for (const [i,file] of privateFiles.entries()) assert((await readFile(file)).equals(before[i]));
  } finally {clearTimeout(timeout);child.stdin.destroy();child.kill();}

  // Only a separate verified startup applies the staged configuration.
  const reviewed=loadReviewedLocalModelRelay(setup.configPath,review.reviewDigest);
  const handedOff=new Gateway({...reviewed,port:0,logLevel:'error'},{pinConfigUntilRestart:true});
  await handedOff.start(roots);
  try {
    const base='http://127.0.0.1:'+handedOff.address().port;
    const request=(path,bearer,method='GET',body)=>nativeFetch(base+path,{
      method,headers:{authorization:'Bearer '+bearer,...(body===undefined?{}:{'content-type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    const slots=await (await request('/api/v1/ai/credentials',setup.managerKey)).json();
    const anthropic=slots.credentials.find(x=>x.provider==='anthropic');
    const save=await request('/api/v1/ai/credentials/anthropic',setup.managerKey,'PUT',{
      secret:secondDirectoryKey,expectedRevision:anthropic.revision,
    });
    assert.equal(save.status,200);
    const mint=await request('/api/v1/ai/keys',setup.issuerKey,'POST',{
      models:expected,ttlSeconds:60,rpm:1,concurrency:1,
    });
    assert.equal(mint.status,201);
    const {apiKey}=await mint.json();
    const listing=await request('/v1/models',apiKey);
    assert.deepEqual((await listing.json()).data.map(x=>x.id).sort(),[...expected].sort());
    assert.equal((await request('/v1/responses',apiKey,'POST',{model:'gemini/keep-existing',input:'fixture'})).status,404);
    assert.deepEqual(handoffCalls,[]);
    const reply=await request('/v1/responses',apiKey,'POST',{model:'anthropic/review-anthropic',input:'fixture'});
    assert.equal(reply.status,200);
    assert.equal((await reply.json()).output[0].content[0].text,'handoff fixture reply');
    assert.deepEqual(handoffCalls,['review-anthropic']);
  } finally {await handedOff.stop();}
  console.log('Terminal handoff: copied exact model set, explicit Linux PTY confirmation, separate verified startup, scoped SI Key and one controlled Anthropic response.');
}

let browser, gateway;
try {
  (await EncryptedModelHubCredentials.open(modelHub,true)).clear();
  UniversalModelKeys.open(universalKeys,true).clear();
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
  let outboundAttempts = 0;
  globalThis.fetch = (input, options) => {
    if (String(input)===openAiResponsesEndpoint)
      return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/quoted-response',options);
    if(String(input)===anthropicMessagesEndpoint)
      return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/handoff-message',options);
    if(String(input)==='https://api.deepseek.com/models'){
      return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/directory',options);
    }
    if(String(input)==='https://api.anthropic.com/v1/models?limit=100'){
      return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/second-directory',options);
    }
    outboundAttempts++;
    const url = new URL(String(input));
    assert.equal(url.origin,'https://generativelanguage.googleapis.com','unexpected network target');
    assert.match(url.pathname,/^\/v1beta\/models(?:\/gemini-fixture:generateContent)?$/);
    return nativeFetch('http://127.0.0.1:'+fixture.address().port+url.pathname.slice(7)+url.search,options);
  };
  gateway = new Gateway(config);
  await gateway.start();
  let origin = 'http://127.0.0.1:'+gateway.address().port;
  browser = await engine.launch({headless:true, ...(executablePath ? {executablePath} : {}),
    ...(browserName==='chromium' ? {args:['--no-sandbox']} : {})});
  const context = await browser.newContext({viewport:{width:393,height:873},locale:'en-US',reducedMotion:'reduce'});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>localStorage.setItem('mcp-gateway.onboarded.v2','1'));
  const signIn = async token => {
    await page.locator('#keyInput').fill(token);
    await Promise.all([page.waitForEvent('load'),page.locator('#keyInput').press('Enter')]);
  };
  await page.goto(origin+'/dashboard#models');
  await page.locator('#keyBtn').click();
  await signIn(manager);
  await page.locator('#mcSecret').waitFor();
  // The actual encrypted-vault discovery slot can give its operator an exact,
  // read-only CLI next step without silently enabling grants or inference.
  await page.locator('#mcProvider').selectOption('deepseek');
  const offline=page.locator('#mdOfflineReview'), commandField=page.locator('#mdOfflineCommand');
  const command='sigilrail review-model-relay-authorization --config "$HOME/.sigilrail-model-relay/gateway.json" --model deepseek/requires-review';
  assert(await offline.isHidden());
  await page.locator('#mcSecret').fill(directoryKey);
  // Pressing Enter keeps the original save-only behavior.
  await page.locator('#mcSecret').press('Enter');
  await page.getByText('Key saved. Provider metadata access has not been verified.',{exact:true}).waitFor();
  assert.deepEqual(directoryCalls,[]);
  await page.locator('#mdRefresh').click();
  const reviewExact=page.getByRole('button',{name:'Review authorization for deepseek/requires-review',exact:true});
  await reviewExact.waitFor();
  assert(await offline.isHidden());
  assert(await page.locator('#mdGrant').isDisabled());
  const paths=[];
  const used=req=>{
    const url=new URL(req.url());
    if(url.pathname.startsWith('/api/v1/ai/')) paths.push(req.method()+' '+url.pathname);
  };
  page.on('request',used);
  await reviewExact.press('Enter');
  await offline.waitFor();
  assert.equal(await commandField.inputValue(),command);
  assert(await commandField.getAttribute('readonly')!==null);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
  assert.deepEqual(paths,['POST /api/v1/ai/models/authorization-preview']);
  const clipboard=page.getByRole('button',{name:'Copy review command',exact:true});
  const terminalClipboard=page.getByRole('button',{name:'Copy interactive terminal command',exact:true});
  const initialInteractiveCommand=command+' --interactive';
  if(browserName==='chromium'){
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin});
    await clipboard.click();
    await page.getByText('Review command copied.',{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),command);
    await terminalClipboard.click();
    await page.getByText('Interactive terminal command copied. No access was granted.',{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),initialInteractiveCommand);
    await page.evaluate(()=>navigator.clipboard.writeText(''));
  }
  // Exercise an unavailable clipboard independently of platform permissions.
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw Error('fixture refusal');}}}));
  await clipboard.click();
  await page.getByText('Clipboard unavailable. The command is selected for manual copy.',{exact:true}).waitFor();
  assert(await commandField.evaluate(field=>field===document.activeElement&&field.selectionStart===0&&field.selectionEnd===field.value.length));
  await terminalClipboard.click();
  await page.getByText('Clipboard unavailable. The command is selected for manual copy.',{exact:true}).waitFor();
  assert.equal(await commandField.inputValue(),initialInteractiveCommand);
  assert(await commandField.evaluate(field=>field===document.activeElement&&field.selectionStart===0&&field.selectionEnd===field.value.length));
  await clipboard.click();
  await page.getByText('Clipboard unavailable. The command is selected for manual copy.',{exact:true}).waitFor();
  assert.equal(await commandField.inputValue(),command);
  assert.deepEqual(paths,['POST /api/v1/ai/models/authorization-preview']);
  assert.deepEqual(directoryCalls,[true]);
  // Roles and exact grants are still enforced by the real Gateway.
  assert.equal((await nativeFetch(origin+'/api/v1/ai/keys',{method:'POST',
    headers:{authorization:'Bearer '+issuer,'content-type':'application/json'},
    body:JSON.stringify({models:['deepseek/requires-review'],ttlSeconds:60,rpm:1,concurrency:1})})).status,403);
  await page.locator('#langBtn').click();
  await page.getByRole('button',{name:'复制审阅命令',exact:true}).waitFor();
  await page.getByRole('button',{name:'复制交互式终端命令',exact:true}).waitFor();
  assert.equal(await commandField.inputValue(),command);
  await page.locator('#langBtn').click();
  const kept=()=>page.locator('#mdOfflineBatchList code').allTextContents();
  const keep=page.getByRole('button',{name:'Keep model for joint review',exact:true});
  const joint=page.getByRole('button',{name:'Recheck all collected models',exact:true});
  await keep.click();
  assert(await keep.isDisabled());
  assert(await joint.isDisabled());
  assert.deepEqual(await kept(),['deepseek/requires-review']);
  await page.getByRole('button',{name:'Review authorization for deepseek/other-unapproved',exact:true}).click();
  await keep.click();
  // Save the second slot before preparing the final batch; changing credential
  // state must clear the old draft, including the first provider.
  await page.locator('#mcProvider').selectOption('anthropic');
  assert(await offline.isHidden());
  assert.equal(await commandField.inputValue(),'');
  assert.deepEqual(await kept(),['deepseek/requires-review','deepseek/other-unapproved']);
  await page.locator('#mcSecret').fill(secondDirectoryKey);
  assert.deepEqual(await kept(),[]);
  const saveAndVerify=page.getByRole('button',{name:'Save and verify connection',exact:true});
  // Let the real Gateway commit the first write, but lose the browser's
  // acknowledgement. The chained catalog request must never start.
  const secondCredential=origin+'/api/v1/ai/credentials/anthropic';
  let committed=false;
  await page.route(secondCredential,async route=>{
    const response=await route.fetch({maxRedirects:0});
    committed=response.ok();
    await route.abort('failed');
  },{times:1});
  await saveAndVerify.click();
  await page.locator('#mcState').filter({hasText:'Refresh before making another change.'}).waitFor();
  assert(committed);
  assert(await saveAndVerify.isDisabled());
  assert.deepEqual(secondDirectoryCalls,[]);
  assert.equal(await page.locator('#mcSecret').inputValue(),'');
  await page.locator('#mcRefresh').click();
  await page.locator('#mcState').filter({hasText:'Key saved.'}).waitFor();
  assert.deepEqual(secondDirectoryCalls,[]);
  await page.locator('#mcSecret').fill(secondDirectoryKey);
  let discoveryRevision;
  const secondPath='/api/v1/ai/models/discovery/anthropic';
  const observed=req=>{
    if (new URL(req.url()).pathname===secondPath && req.method()==='POST') {
      discoveryRevision=req.headers()['x-sigilrail-credential-revision'];
      assert.equal(req.postData(),null);
    }
  };
  page.on('request',observed);
  const [saved]=await Promise.all([page.waitForResponse(res=>res.url()===secondCredential && res.request().method()==='PUT'),
    saveAndVerify.click()]);
  assert(saved.ok());
  const reviewOther=page.getByRole('button',{name:'Review authorization for anthropic/review-anthropic',exact:true});
  await reviewOther.waitFor();
  page.off('request',observed);
  assert.equal(discoveryRevision,(await saved.json()).revision);
  assert.deepEqual(secondDirectoryCalls,[true]);
  assert.equal(await page.locator('#mcSecret').inputValue(),'');
  assert.match(await page.locator('#mdState').textContent(),/Inference has not been verified/);
  await reviewOther.click();
  await keep.click();
  await page.locator('#mcProvider').selectOption('deepseek');
  // Load the existing local snapshot without another vendor request.
  await page.locator('#mdSearchBtn').click();
  await reviewExact.click();
  await keep.click();
  await page.getByRole('button',{name:'Review authorization for deepseek/other-unapproved',exact:true}).click();
  await keep.click();
  const expected=['anthropic/review-anthropic','deepseek/requires-review','deepseek/other-unapproved'];
  assert.deepEqual(await kept(),expected);
  await page.locator('#mcProvider').selectOption('anthropic');
  assert(await offline.isHidden());
  assert.equal(await commandField.inputValue(),'');
  const previewPath=origin+'/api/v1/ai/models/authorization-preview';
  const jointRequest=page.waitForRequest(req=>req.method()==='POST'&&req.url()===previewPath);
  const jointResponse=page.waitForResponse(resp=>resp.url()===previewPath);
  await joint.click();
  const jointSelection=(await jointRequest).postDataJSON().selections;
  assert.deepEqual(jointSelection.map(({provider,models})=>({provider,models})),[
    {provider:'anthropic',models:['review-anthropic']},{provider:'deepseek',models:['requires-review','other-unapproved']},
  ]);
  assert(jointSelection.every(item=>/^[a-f0-9-]{36}$/.test(item.revision)&&/^[a-f0-9-]{36}$/.test(item.viewId)));
  assert.equal((await jointResponse).status(),200);
  await page.getByText('All collected models were rechecked. This is still a preview; no access was granted.',{exact:true}).waitFor();
  const batchCommand=command.slice(0,command.indexOf('--model ')+8)+expected.join(' ');
  assert.equal(await commandField.inputValue(),batchCommand);
  await clipboard.click();
  await page.getByText('Clipboard unavailable. The command is selected for manual copy.',{exact:true}).waitFor();
  assert(await commandField.evaluate(field=>field.selectionEnd===field.value.length));
  await terminalClipboard.click();
  await page.getByText('Clipboard unavailable. The command is selected for manual copy.',{exact:true}).waitFor();
  const handoffCommand=await commandField.inputValue();
  assert.equal(handoffCommand,batchCommand+' --interactive');
  assert(await commandField.evaluate(field=>field.selectionStart===0&&field.selectionEnd===field.value.length));
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
  assert.deepEqual(directoryCalls,[true]);
  assert.deepEqual(secondDirectoryCalls,[true]);
  assert.equal((await nativeFetch(origin+'/api/v1/ai/keys',{method:'POST',
    headers:{authorization:'Bearer '+issuer,'content-type':'application/json'},
    body:JSON.stringify({models:expected,ttlSeconds:60,rpm:1,concurrency:1})})).status,403);
  // Replace one slot from another client. The next joint review must discard
  // both providers, and must not try to repair them by contacting the vendor.
  const managerAuth={authorization:'Bearer '+manager};
  const {credentials}=await (await nativeFetch(origin+'/api/v1/ai/credentials',{headers:managerAuth})).json();
  const staleSlot=credentials.find(row=>row.provider==='deepseek');
  const replace=await nativeFetch(origin+'/api/v1/ai/credentials/deepseek',{method:'PUT',
    headers:{...managerAuth,'content-type':'application/json'},body:JSON.stringify({secret:key(),expectedRevision:staleSlot.revision})});
  assert.equal(replace.status,200);
  const staleResponse=page.waitForResponse(resp=>resp.url()===previewPath);
  await joint.click();
  assert.equal((await staleResponse).status(),409);
  await page.getByText('A catalog or credential changed or expired. All collected models were cleared; verify and collect them again.',{exact:true}).waitFor();
  assert.deepEqual(await kept(),[]);
  assert(await offline.isHidden());
  assert(await page.locator('#mdOfflineCopyTerminal').isDisabled());
  assert.equal(await commandField.inputValue(),'');
  await page.locator('#mcProvider').selectOption('gemini');
  assert(await offline.isHidden());
  assert.deepEqual(directoryCalls,[true]);
  assert.deepEqual(secondDirectoryCalls,[true]);
  page.off('request',used);
  console.log('Offline review handoff: exact preview and interactive templates, '+(browserName==='chromium'?'real clipboard, ':'')+
    'manual selection fallback, three exact models across two providers rechecked; rotated slot cleared the whole draft without authorization or inference.');
  await acceptTerminalHandoff(handoffCommand,expected);
  assert.match(await page.locator('#mdGrantHelp').textContent(),/key issuer checks your current permissions/);
  assert(await page.locator('#mdCallerSignIn').isHidden());
  await page.locator('#mcSecret').fill(provider);
  await page.locator('#mcSave').click();
  await page.getByText('Key saved. Provider metadata access has not been verified.',{exact:true}).waitFor();
  assert.equal(await page.locator('#mcSecret').inputValue(),'');
  assert.deepEqual(calls,[]);
  await page.locator('#mdRefresh').click();
  await page.getByText('Provider catalog access verified. Inference has not been verified.',{exact:true}).waitFor();
  assert.deepEqual(calls,['list']);
  await page.getByText('Gateway adapter: text only. Inference and price not verified.',{exact:true}).first().waitFor();
  assert.equal(await page.getByText('Capabilities and pricing are unknown.',{exact:true}).count(),11);
  assert.equal(await page.locator('#mdGeminiPricing a').getAttribute('href'),'https://ai.google.dev/gemini-api/docs/pricing');
  assert.equal(await page.locator('#mdRows li').filter({hasText:'discovered-only'}).locator('input').count(),0);
  assert.equal(await page.locator('#mdGrant').isDisabled(),true);
  await page.getByRole('checkbox',{name:'gemini-fixture',exact:true}).check();
  const review = page.locator('#mdReviewList code');
  const choices = () => review.allTextContents();
  assert.deepEqual(await choices(),['gemini/gemini-fixture']);
  await page.locator('#mdClear').press('Enter');
  assert.deepEqual(await choices(),[]);
  assert(await page.locator('#mdGrant').isDisabled());
  assert(await page.locator('#mdSearch').evaluate(e=>e===document.activeElement));
  await page.getByRole('checkbox',{name:'gemini-fixture',exact:true}).check();
  // An unsaved replacement must also invalidate the previous handoff selection.
  assert(await page.locator('#mdGrant').isEnabled());
  // Pause only delivery of a genuine local catalog read, then edit the credential draft.
  await page.evaluate(()=>{
    const read=Response.prototype.text;
    Response.prototype.text=async function(){
      const body=await read.call(this);
      if (this.url===location.origin+'/api/v1/ai/models/discovery/gemini?limit=1') {
        Response.prototype.text=read;
        await new Promise(resolve=>{window.resumeCatalogCheck=resolve;});
      }
      return body;
    };
  });
  await page.locator('#mdGrant').click();
  await page.waitForFunction(()=>typeof window.resumeCatalogCheck==='function');
  assert(await page.locator('#mdGrant').isDisabled());
  await page.locator('#mcSecret').fill('unsaved-local-fixture-credential');
  await page.evaluate(async()=>{
    window.resumeCatalogCheck();
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  });
  assert.equal(new URL(page.url()).hash,'#models');
  assert(await page.locator('#mdGrant').isDisabled());
  assert.equal(await page.locator('#mdRows li').count(),0);
  assert.deepEqual(await choices(),[]);
  await page.locator('#mcSecret').clear();
  await page.locator('#mdSearchBtn').click();
  const configured=page.getByRole('checkbox',{name:'gemini-fixture',exact:true});
  await configured.waitFor();
  assert.equal(await configured.isChecked(),false);
  await configured.check();
  assert.deepEqual(calls,['list']);
  // A new Gateway configuration epoch invalidates even an otherwise identical selection.
  await gateway.reload({...config,logLevel:'warn'});
  await page.locator('#mdGrant').click();
  await page.locator('#mdState').filter({hasText:'The catalog changed.'}).waitFor();
  assert.deepEqual(await choices(),[]);
  assert(await page.locator('#mdGrant').isDisabled());
  assert.equal(new URL(page.url()).hash,'#models');
  assert.deepEqual(calls,['list']);
  await page.locator('#mdSearchBtn').click();
  await configured.check();
  await page.locator('#mdGrant').click();
  await page.locator('#ukHandoffSignIn').waitFor();
  assert.equal(await page.locator('#ukCreate').isDisabled(),true);
  await page.locator('#ukHandoffSignIn').click();
  await signIn(caller);
  await page.getByText('Key management is not enabled for this caller.',{exact:true}).waitFor();
  assert.equal(await page.locator('#ukCreate').isDisabled(),true);
  assert.equal(await page.locator('#ukModels option').count(),0);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('mcp-gateway.si-key-handoff.v1')),null);
  await page.locator('#keyBtn').click();
  await signIn(manager);
  await page.locator('#ukBack').click();
  assert.deepEqual(await choices(),[]);
  await page.locator('#mcProvider').selectOption('gemini');
  await page.locator('#mdSearchBtn').click();
  await page.getByRole('checkbox',{name:'gemini-fixture',exact:true}).check();
  await page.locator('#mdNext').click();
  await page.getByRole('checkbox',{name:'extra-allowed',exact:true}).check();
  const picked=['gemini/gemini-fixture','gemini/extra-allowed'];
  assert.deepEqual(await choices(),picked);
  await page.locator('#mdSearch').fill('no-match');
  await page.locator('#mdSearch').press('Enter');
  await page.locator('#mdState').filter({hasText:'No matching models.'}).waitFor();
  assert.deepEqual(await choices(),picked);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
  const attempts = outboundAttempts;
  await page.getByRole('button',{name:'Remove gemini/extra-allowed from selection',exact:true}).press('Enter');
  assert.deepEqual(await choices(),[picked[0]]);
  assert(await page.locator('#mdReviewList button').evaluate(e=>e===document.activeElement));
  assert.deepEqual(calls,['list']);
  const rechecked=page.waitForResponse(r=>r.request().method()==='GET' &&
    r.url()===origin+'/api/v1/ai/models/discovery/gemini?limit=1');
  await page.locator('#mdGrant').click();
  const response=await rechecked;
  assert.equal(response.status(),200);
  assert.equal(response.headers()['cache-control'],'no-store');
  await page.locator('#ukHandoffSignIn').waitFor();
  assert.equal(outboundAttempts,attempts);
  await page.locator('#ukHandoffSignIn').click();
  await signIn(issuer);
  await page.locator('#ukModels option').last().waitFor({state:'attached'});
  assert.deepEqual(await page.locator('#ukModels').evaluate(e=>Array.from(e.selectedOptions,o=>o.value)),['gemini/gemini-fixture']);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('mcp-gateway.si-key-handoff.v1')),null);
  await page.locator('#ukUseLocalBase').click();
  assert.equal(await page.locator('#ukBase').inputValue(),origin+'/v1');
  await page.locator('#ukRpm').fill('3');
  await page.locator('#ukOutputTokens').fill('64');
  await page.locator('#ukCreate').click();
  await page.locator('#ukOnce').waitFor();
  await page.locator('#ukList').getByText(/Key output limit: 64 tokens/).waitFor();
  const beforeOutputPreview=outboundAttempts;
  await page.locator('#ukList').getByRole('button',{name:'Check current model scope',exact:true}).click();
  await page.locator('#ukList').getByText('gemini/gemini-fixture: sends up to 48 output tokens (deployment limit 48)',{exact:true}).waitFor();
  assert.equal(outboundAttempts,beforeOutputPreview);
  const token = await page.locator('#ukSecret').inputValue();
  assert.match(token,/^sk-si-[A-Za-z0-9_-]{43}$/);
  // Drafting the next key must not change the grant shown for this secret.
  const alias = 'gemini/gemini-fixture';
  await page.locator('#ukModels').selectOption('gemini/extra-allowed');
  await page.locator('#ukFormat').selectOption('JSON');
  const template = async () => JSON.parse(await page.locator('#ukExportData').inputValue());
  assert.deepEqual(await template(),{base_url:origin+'/v1',api_key:'<SIGILRAIL_API_KEY>',model:alias});
  assert.equal(await page.locator('#ukModelId option').count(),0);
  await page.locator('#ukFormat').selectOption('Python Responses');
  assert.match(await page.locator('#ukExportData').inputValue(),/<AUTHORIZED_MODEL_ALIAS>/);
  assert(await page.locator('#ukSdkExportHelp').isVisible());
  await page.locator('#ukFormat').selectOption('JSON');
  await page.locator('#ukTest').click();
  await page.waitForFunction(()=>document.querySelector('#ukStatus').textContent.includes('authenticated successfully'));
  const catalogIds = () => page.locator('#ukModelId option').evaluateAll(rows=>rows.map(row=>row.value));
  assert.deepEqual(await catalogIds(),[alias]);
  assert.equal((await template()).model,alias);
  await page.locator('#langBtn').click();
  assert.match(await page.locator('#ukExportScope').textContent(),/JSON 和 YAML 使用所选模型 ID/);
  assert.deepEqual(await catalogIds(),[alias]);
  await page.locator('#langBtn').click();
  const sdkTemplates=[];
  for(const format of ['Python Responses','Python Chat Completions','TypeScript Responses','TypeScript Chat Completions']){
    await page.locator('#ukFormat').selectOption(format);
    const sample=await page.locator('#ukExportData').inputValue();
    assert(sample.includes(JSON.stringify(origin+'/v1'))&&sample.includes(JSON.stringify(alias)));
    assert(sample.includes('SIGILRAIL_SI_KEY')&&!sample.includes(token)&&!sample.includes('gemini/extra-allowed'));
    assert(sample.includes(format.startsWith('Python')?'max_retries=0':'maxRetries: 0'));
    assert.match(sample,format.includes('Responses')?/max_output_tokens[:=]\s*16/:/max_tokens[:=]\s*16/);
    assert(await page.locator('#ukSdkExportHelp').isVisible());
    assert.match(await page.locator('#ukExportScope').textContent(),/last catalog test/);
    sdkTemplates.push(sample);
  }
  // Inspect the exact copied sample without accessing the system clipboard.
  await page.evaluate(({id,sample})=>void Object.defineProperty(navigator,'clipboard',{value:{
    writeText: async value=>{ if (value!==id&&value!==sample) throw Error('unexpected clipboard value'); }
  }}),{id:alias,sample:sdkTemplates.at(-1)});
  await page.locator('#ukCopyExport').click();
  await page.getByText('Copied to clipboard.',{exact:true}).waitFor();
  assert.deepEqual(calls,['list']);
  await page.locator('#ukFormat').selectOption('Model Catalog');
  assert.deepEqual(await template(),{selected_configured_aliases:[alias]});
  assert(await page.locator('#ukSdkExportHelp').isHidden());
  console.log('SI Key SDK exports: four checked-model Python/TypeScript templates, explicit 16-token example, environment-only key, local copy without provider calls.');
  await page.locator('#ukCopyModel').click();
  await page.getByText('Copied to clipboard.',{exact:true}).waitFor();
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
  assert(await page.evaluate(()=>{
    const bearer = document.querySelector('#ukSecret').value;
    return ![sessionStorage,localStorage].some(storage=>JSON.stringify({...storage}).includes(bearer));
  }));
  const sessionHeaders = {authorization:'Bearer '+token,'content-type':'application/json'};
  const models = async () => {
    const response = await nativeFetch(origin+'/v1/models',{headers:sessionHeaders});
    assert.equal(response.status,200);
    return (await response.json()).data.map(model=>model.id);
  };
  assert.deepEqual(await models(),['gemini/gemini-fixture']);
  assert.deepEqual(calls,['list']);
  const invoke = async model => nativeFetch(origin+'/v1/responses',{method:'POST',headers:sessionHeaders,body:JSON.stringify({model,input:'fixture request'})});
  assert.equal((await invoke('gemini/extra-allowed')).status,404);
  assert.deepEqual(calls,['list']);
  const testLimit=page.locator('#ukCallOutputTokens'),sendTest=page.locator('#ukCall');
  await testLimit.waitFor();
  assert.equal(await testLimit.getAttribute('max'),'64');
  assert.equal(await testLimit.inputValue(),'');
  for(const invalid of ['15','65','16.5']){
    await testLimit.fill(invalid);
    assert(await sendTest.isDisabled());
    assert.equal(await testLimit.getAttribute('aria-invalid'),'true');
    assert(await page.locator('#ukCallLimitError').isVisible());
  }
  await testLimit.fill('32');
  assert(await sendTest.isEnabled());
  assert(await page.locator('#ukCallLimitError').isHidden());
  assert.deepEqual(calls,['list']);
  assert.equal(await page.locator('#ukCallProtocol').inputValue(),'responses');
  const cancelMessage=page.waitForEvent('dialog');
  const cancelClick=sendTest.click();
  const cancelDialog=await cancelMessage;
  assert(cancelDialog.message().includes('32 tokens'));
  assert(cancelDialog.message().includes(alias));
  assert(cancelDialog.message().includes('/v1/responses'));
  await cancelDialog.dismiss();await cancelClick;
  assert(await sendTest.isEnabled());
  assert.deepEqual(calls,['list']);
  page.once('dialog',dialog=>dialog.accept());
  const [testAnswer]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/v1/responses'&&r.request().method()==='POST'),sendTest.click(),
  ]);
  assert.equal(testAnswer.status(),200);
  assert.deepEqual(testAnswer.request().postDataJSON(),{model:alias,input:'Reply with the word OK only.',store:false,stream:false,max_output_tokens:32});
  assert.equal((await testAnswer.json()).max_output_tokens,32);
  await page.locator('#ukCallText').filter({hasText:'fixture response'}).waitFor();
  assert.equal(await page.locator('#ukCallText').textContent(),'fixture response');
  assert(await sendTest.isDisabled());assert(await testLimit.isDisabled());
  assert.deepEqual(calls,['list','infer']);
  assert.deepEqual(requestedGeminiLimits,[32]);
  assert.equal(await page.locator('#ukOutputTokens').inputValue(),'64');
  assert.deepEqual(await template(),{selected_configured_aliases:[alias]});
  await page.locator('#ukRefresh').click();
  await page.waitForFunction(()=>document.querySelector('#ukList')?.textContent?.includes('Observed tokens: 6'));
  // This gateway has only process-local counters. Do not substitute them for history.
  await page.getByRole('button',{name:'Last 24h usage',exact:true}).click();
  await page.locator('#ukList').getByText('Token Intelligence is not available on this gateway.',{exact:true}).waitFor();
  assert.equal(await page.locator('#ukList .uk-usage dd').count(),0);
  await page.getByRole('button',{name:'Last 24h usage',exact:true}).click();
  assert.deepEqual(await catalogIds(),[]);
  assert.deepEqual(await template(),{selected_configured_aliases:[]});
  await page.locator('#ukFormat').selectOption('TypeScript Responses');
  assert.match(await page.locator('#ukExportData').inputValue(),/<AUTHORIZED_MODEL_ALIAS>/);
  assert(!(await page.locator('#ukExportData').inputValue()).includes(alias));
  await page.locator('#ukFormat').selectOption('Model Catalog');
  assert.equal(await testLimit.inputValue(),'');
  assert(await page.locator('#ukCallResult').isHidden());
  // Pause via another authorized client; the same one-time view must forget its last
  // result on a fresh failed check. Resume to exercise the existing restart assertion.
  const admin = {authorization:'Bearer '+issuer};
  const keyList = await nativeFetch(origin+'/api/v1/ai/keys',{headers:admin});
  assert.equal(keyList.status,200);
  const {keys} = await keyList.json();
  assert.equal(keys.length,1);
  const change = mode=>nativeFetch(origin+'/api/v1/ai/keys/'+keys[0].id+'/'+mode,{headers:admin,method:'POST'});
  await page.locator('#ukTest').click();
  await page.locator('#ukModelId').waitFor();
  // A tab-local login takes priority over remembered sign-in in a second tab.
  const peer = await context.newPage();
  const remember = async (tab,account)=>{
    await tab.locator('#keyBtn').click();
    await tab.locator('#keyInput').fill(account);
    await tab.locator('#keyRemember').check();
    await Promise.all([tab.waitForEvent('load'),tab.locator('#keyInput').press('Enter')]);
  };
  await peer.goto(origin+'/dashboard#universal-keys');
  await remember(peer,caller);
  assert.deepEqual(await catalogIds(),[alias]);
  assert.equal((await change('pause')).status,204);
  const [pausedCatalog]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/v1/models'),
    page.locator('#ukTest').click(),
  ]);
  assert.equal(pausedCatalog.status(),401);
  assert.deepEqual(await pausedCatalog.json(),{error:'invalid-model-api-key'});
  await page.locator('#ukCatalogHint').filter({hasText:'The Gateway refused this SI Key.'}).waitFor();
  assert.deepEqual(await catalogIds(),[]);
  assert.deepEqual(await template(),{selected_configured_aliases:[]});
  assert.equal((await change('resume')).status,204);
  await page.locator('#ukDone').click();
  assert.deepEqual(await template(),{selected_configured_aliases:['gemini/extra-allowed']});
  assert.equal(await page.locator('#ukSecret').inputValue(),'');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
  await remember(page,issuer);
  await page.locator('#ukUseLocalBase').click();
  await page.locator('#ukFormat').selectOption('Model Catalog');
  // Rotate a second key while its actual catalog response is waiting to render.
  // Delay only JSON delivery in our test document, not authentication or transport.
  await page.locator('#ukSelectAll').click();
  await page.locator('#ukName').fill('Rotation fixture');
  await page.locator('#ukCreate').click();
  await page.locator('#ukOnce').waitFor();
  await page.locator('#ukModels').selectOption(alias);
  await page.evaluate(()=>{
    const read = Response.prototype.json;
    Response.prototype.json = async function(){
      const body = await read.call(this);
      if (this.url===location.origin+'/v1/models') {
        Response.prototype.json = read;
        await new Promise(resolve=>{ window.resumeCatalog = resolve; });
      }
      return body;
    };
  });
  await page.locator('#ukTest').click();
  await page.waitForFunction(()=>typeof window.resumeCatalog==='function');
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('#ukList li').filter({hasText:'Rotation fixture'}).getByRole('button',{name:'Rotate'}).click();
  await page.locator('#ukOnce').waitFor();
  await page.locator('#ukTest:enabled').waitFor();
  await page.evaluate(()=>window.resumeCatalog());
  assert.deepEqual(await catalogIds(),[]);
  assert.deepEqual(await template(),{selected_configured_aliases:[alias,'gemini/extra-allowed']});
  await page.locator('#ukTest').click();
  await page.locator('#ukModelId').selectOption('gemini/extra-allowed');
  await page.locator('#ukFormat').selectOption('YAML');
  assert.match(await page.locator('#ukExportData').inputValue(),/model: "gemini\/extra-allowed"$/);
  await page.locator('#ukBase').fill(origin+'/invalid');
  assert.deepEqual(await catalogIds(),[]);
  assert.match(await page.locator('#ukExportData').inputValue(),/model: "<AUTHORIZED_MODEL_ALIAS>"$/);
  // Both tabs now use the remembered account. Only the current issuer sees keys.
  await page.locator('#ukUseLocalBase').click();
  await page.locator('#ukTest').click();
  await page.locator('#ukModelId').waitFor();
  // Omit authentication on two fixture reads to get real Gateway 401s.
  // Delay only the first body after HTTP completion, across the account switch.
  await page.route(url=>url.origin===origin && url.pathname==='/api/v1/token-usage/summary' &&
    url.searchParams.has('siKeyId'),route=>route.continue({headers:{accept:'application/json'}}),{times:2});
  const usageButton=page.locator('#ukList li').filter({hasText:'Rotation fixture'})
    .getByRole('button',{name:'Last 24h usage',exact:true});
  await page.evaluate(()=>{
    const read=Response.prototype.text;
    Response.prototype.text=async function(){
      const body=await read.call(this);
      if (this.status===401 && this.url.startsWith(location.origin+'/api/v1/token-usage/summary?siKeyId=')) {
        Response.prototype.text=read;
        await new Promise(resolve=>{ window.resumeDeniedUsage=resolve; });
      }
      return body;
    };
  });
  assert.notEqual(await page.locator('#liveText').textContent(),'Key needed');
  await usageButton.click();
  await page.waitForFunction(()=>typeof window.resumeDeniedUsage==='function');
  await remember(peer,caller);
  await page.getByText('Key management is not enabled for this caller.',{exact:true}).waitFor();
  assert(await page.locator('#ukOnce').isHidden());
  assert(await page.locator('#ukSecret').evaluate(input=>!input.value));
  assert.deepEqual(await catalogIds(),[]);
  assert.equal(await page.locator('#ukName').inputValue(),'');
  assert.equal(await page.locator('#ukBase').inputValue(),'');
  assert.equal(await page.locator('#ukList li').count(),0);
  await page.evaluate(()=>window.resumeDeniedUsage());
  assert.notEqual(await page.locator('#liveText').textContent(),'Key needed');
  await remember(peer,issuer);
  await page.locator('#ukList').getByText('Rotation fixture',{exact:true}).waitFor();
  assert(await page.locator('#ukOnce').isHidden());
  // An active, uncancelled 401 still requests sign-in.
  await usageButton.click();
  await page.waitForFunction(()=>document.querySelector('#liveText').textContent==='Key needed');
  await peer.locator('#keyBtn').click();
  await Promise.all([peer.waitForEvent('load'),peer.locator('#keyClear').click()]);
  await page.locator('#ukList li').first().waitFor({state:'detached'});
  assert(await page.locator('#ukCreate').isDisabled());
  assert.equal(await page.locator('#ukModels option').count(),0);
  await peer.close();
  assert.deepEqual(calls,['list','infer']);
  assert.deepEqual(errors,[]);
  await gateway.stop();
  // A second authorized provider deliberately shares the bare ID. No provider
  // request is needed to prepare, create or inspect a grant.
  const second = 'openai/gemini-fixture';
  const env = 'SIGILRAIL_PROVIDER_GRANT_BROWSER';
  process.env[env] = key();
  gateway = new Gateway({...config,modelHub:{...modelHub,
    openai:{apiKeyEnv:env,models:['gemini-fixture'],clientIds:['key:issuer','key:caller']}}});
  await gateway.start();
  origin = 'http://127.0.0.1:'+gateway.address().port;
  assert.deepEqual(await models(),['gemini/gemini-fixture']);
  assert.equal((await invoke('gemini/gemini-fixture')).status,200);
  assert.deepEqual(calls,['list','infer','infer']);
  assert.deepEqual(requestedGeminiLimits,[32,48]);
  const selection=page.locator('#mhModel'), prepare=page.locator('#mhPrepare');
  const grants=page.locator('#ukModels');
  const selected=()=>grants.evaluate(e=>Array.from(e.selectedOptions,o=>o.value));
  const writes=[];
  const priorAttempts = outboundAttempts;
  page.on('request',req=>{
    if (new URL(req.url()).pathname==='/api/v1/ai/keys' && req.method()==='POST') writes.push(req.postDataJSON().models);
  });
  await page.goto(origin+'/dashboard#models');
  await remember(page,caller);
  await selection.selectOption(second);
  assert(await prepare.isDisabled());
  assert.match(await page.locator('#mhPrepareHint').textContent(),/Requires an authorized issuer/);
  await page.locator('#ukOpen').click();
  await page.getByText('Key management is not enabled for this caller.',{exact:true}).waitFor();
  assert.deepEqual(await selected(),[]);
  assert(await page.locator('#ukCreate').isDisabled());
  await page.locator('#ukBack').click();
  await remember(page,issuer);

  const holdDraft = async model => {
    await selection.selectOption(model);
    await page.evaluate(()=>{
      delete window.resumeGrant;
      const read=Response.prototype.text;
      Response.prototype.text=async function(){
        const body=await read.call(this);
        if (this.url===location.origin+'/api/v1/ai/models') {
          Response.prototype.text=read;
          await new Promise(resolve=>{ window.resumeGrant=resolve; });
        }
        return body;
      };
    });
    await prepare.click();
    await page.waitForFunction(()=>typeof window.resumeGrant==='function');
    assert(await grants.isDisabled());
  };

  // A role change while the fresh catalog is decoding must discard the draft.
  await holdDraft(second);
  const account=await context.newPage();
  await account.goto(origin+'/dashboard#models');
  const denied=page.waitForResponse(r=>r.url()===origin+'/api/v1/ai/keys' && r.status()===403);
  await remember(account,caller);
  await denied;
  await page.evaluate(()=>window.resumeGrant());
  assert.deepEqual(await selected(),[]);
  assert(await page.locator('#ukCreate').isDisabled());
  await remember(account,issuer);
  await page.locator('#ukModels:enabled').waitFor();
  assert.deepEqual(await selected(),[]);
  await account.close();
  await page.locator('#ukBack').click();

  // Release this read only after leaving the form and issuing a different key.
  await holdDraft(alias);
  await page.locator('#ukBack').click();
  await selection.selectOption(second);
  await page.locator('#mhPrompt').fill('local draft, not a model request');
  await prepare.press('Enter');
  await page.locator('#ukModels:enabled').waitFor();
  assert.deepEqual(await selected(),[second]);
  assert(await page.locator('#ukHandoff').isHidden());
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('mcp-gateway.si-key-handoff.v1')),null);
  assert.deepEqual(writes,[]);
  await page.locator('#ukName').fill('Prepared key');
  await page.locator('#ukRpm').fill('3');
  await page.locator('#ukCreate').click();
  await page.locator('#ukOnce').waitFor();
  await page.locator('#ukModels:enabled').waitFor();
  assert.deepEqual(writes,[[second]]);
  await grants.selectOption('gemini/extra-allowed');
  await page.locator('#ukUseLocalBase').click();
  await page.locator('#ukTest').click();
  await page.locator('#ukModelId').waitFor();
  assert.deepEqual(await catalogIds(),[second]);
  await page.evaluate(()=>window.resumeGrant());
  assert.deepEqual(await selected(),['gemini/extra-allowed']);
  assert.deepEqual(await catalogIds(),[second]);
  assert(await page.locator('#ukOnce').isVisible());
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));

  // Return with the same selection, but restart without that provider. Never
  // preselect the identically named Gemini model or carry over stale limits.
  await page.locator('#ukBack').click();
  await selection.selectOption(second);
  await page.locator('#mhPrepare:enabled').waitFor();
  const port = gateway.address().port;
  await gateway.stop();
  gateway = new Gateway({...config,port});
  await gateway.start();
  await prepare.click();
  await page.locator('#ukStatus').filter({hasText:'Some selected models are unavailable'}).waitFor();
  assert.deepEqual(await selected(),[]);
  assert.equal(await grants.locator('option').count(),2);
  assert(await grants.evaluate(e=>e.validity.valueMissing));
  assert.equal(await page.locator('#ukName').inputValue(),'');
  assert.equal(await page.locator('#ukRpm').inputValue(),'2');
  assert(await page.locator('#ukOnce').isHidden());
  assert.deepEqual(await catalogIds(),[]);
  assert.deepEqual(writes,[[second]]);
  assert.deepEqual(calls,['list','infer','infer']);
  assert.deepEqual(errors,[]);
  assert.equal(outboundAttempts,priorAttempts);
  assert.deepEqual(await models(),[alias]);
  console.log('SI Key preparation: caller denied, deliberate exact-model issue, late read discarded, removed alias not replaced after restart; no extra inference.');

  // Continue using a single displayed secret as the real local deployment
  // narrows its model grants across restarts. A rejected output-cap test
  // neither calls the provider nor changes the issued key. Later reads are
  // catalog-only.
  const secondAlias='gemini/extra-allowed';
  const catalogBefore=outboundAttempts;
  await grants.selectOption([alias,secondAlias]);
  await page.locator('#ukName').fill('Catalog comparison fixture');
  await page.locator('#ukOutputTokens').fill('64');
  await page.locator('#ukUseLocalBase').click();
  await page.locator('#ukCreate').click();
  await page.locator('#ukOnce').waitFor();
  await page.locator('#ukModels:enabled').waitFor();
  const fullGrant=await page.locator('#ukSecret').inputValue();
  const coverage=page.locator('#ukCatalogCoverage');
  const absent=page.locator('#ukCatalogMissing');
  await page.locator('#ukTest').click();
  await coverage.filter({hasText:'All issued aliases are in this Gateway catalog snapshot. Provider access has not been verified.'}).waitFor();
  assert.deepEqual(await catalogIds(),[alias,secondAlias]);
  assert(await absent.isHidden());
  // This key's issued ceiling is 64 but the current deployment ceiling is 48.
  // Only the real local Gateway can refuse the smaller-but-still-over-policy request.
  await page.locator('#ukModelId').selectOption(alias);
  await testLimit.fill('49');
  assert(await sendTest.isEnabled());
  page.once('dialog',dialog=>dialog.accept());
  const [limitRefused]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/v1/responses'&&r.request().method()==='POST'),sendTest.click(),
  ]);
  assert.equal(limitRefused.status(),400);
  assert.equal(limitRefused.request().postDataJSON().max_output_tokens,49);
  assert.equal((await limitRefused.json()).error.code,'model_output_limit_exceeds_policy');
  await page.locator('#ukStatus').filter({hasText:'This test was not sent. Its requested output limit exceeds the current authorized maximum.'}).waitFor();
  assert(await sendTest.isDisabled());assert(await page.locator('#ukCallResult').isHidden());
  await page.locator('#langBtn').click();
  assert.match(await page.locator('#ukStatus').textContent(),/本次测试未提交。请求的输出 Token 超过当前已授权上限/);
  await page.locator('#langBtn').click();
  assert.equal(outboundAttempts,catalogBefore);
  console.log('SI Key test output limit: real 32-token constrained Gemini request, 49-token request refused by current deployment before provider dispatch, bilingual diagnosis and no retry.');

  const restartCatalog=async models=>{
    await gateway.stop();
    gateway=new Gateway({...config,port,modelHub:{...modelHub,gemini:{...modelHub.gemini,models}}});
    await gateway.start();
  };
  await restartCatalog(['gemini-fixture']);
  assert.equal(await page.locator('#ukSecret').inputValue(),fullGrant);
  const [narrowed]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/v1/models'),
    page.locator('#ukTest').click(),
  ]);
  assert.equal(narrowed.status(),200);
  assert.deepEqual((await narrowed.json()).data.map(row=>row.id),[alias]);
  await coverage.filter({hasText:'The following issued aliases are missing from the current Gateway catalog.'}).waitFor();
  assert.deepEqual(await absent.locator('li').allTextContents(),[secondAlias]);
  assert.deepEqual(await catalogIds(),[alias]);
  assert.equal(await testLimit.inputValue(),'');
  await page.locator('#ukFormat').selectOption('Model Catalog');
  assert.deepEqual(await template(),{selected_configured_aliases:[alias]});
  await page.locator('#langBtn').click();
  assert.match(await coverage.textContent(),/当前网关目录缺少以下已签发别名/);
  assert.deepEqual(await absent.locator('li').allTextContents(),[secondAlias]);
  await page.locator('#langBtn').click();

  await restartCatalog(['different-fixture-model']);
  const [refused]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/v1/models'),
    page.locator('#ukTest').click(),
  ]);
  assert.equal(refused.status(),403);
  assert.equal((await refused.json()).error.code,'model_access_denied');
  await page.locator('#ukCatalogHint').filter({hasText:'The Gateway refused model catalog access.'}).waitFor();
  await page.locator('#langBtn').click();
  assert.match(await page.locator('#ukCatalogHint').textContent(),/网关拒绝模型目录访问/);
  await page.locator('#langBtn').click();
  assert.equal(await coverage.textContent(),'');
  assert(await absent.isHidden());
  assert.equal(await absent.locator('li').count(),0);
  assert.deepEqual(await catalogIds(),[]);
  assert.deepEqual(await template(),{selected_configured_aliases:[]});
  assert(await page.locator('#ukCall').isDisabled());
  assert.equal(outboundAttempts,catalogBefore);
  assert.deepEqual(errors,[]);
  await page.locator('#ukDone').click();
  console.log('SI Key catalog comparison: same issued key, two real Gateway restarts, exact match then narrowed listing then refused catalog; browser comparison cleared, no provider call.');
  console.log('SI Key catalog refusal diagnostics: real pause 401 and no-model-scope 403 separated; bilingual status and cleared comparison, no provider call.');

  // The issuer can check the same saved secret after a reload without issuing
  // or rotating anything. This uses the new independent direct-loopback form.
  await restartCatalog(['gemini-fixture']);
  await page.reload();
  const savedInput=page.locator('#ukExistingKey');
  const savedStatus=page.locator('#ukExistingStatus');
  const savedModels=page.locator('#ukExistingModels');
  await page.locator('#ukExistingKey:enabled').waitFor();
  assert(await page.locator('#ukOnce').isHidden());
  assert.equal(await page.locator('#ukSecret').inputValue(),'');
  await page.locator('#ukFormat').selectOption('Model Catalog');
  const draftBefore=await template();
  await savedInput.fill(fullGrant);
  const [savedReply]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/v1/models'),
    page.locator('#ukExistingCheck').click(),
  ]);
  assert.equal(savedReply.status(),200);
  await savedStatus.filter({hasText:'Current aliases for the supplied key.'}).waitFor();
  assert.deepEqual(await savedModels.locator('li').allTextContents(),[alias]);
  assert.equal(await savedInput.inputValue(),'');
  assert.deepEqual(await template(),draftBefore);
  assert(await page.locator('#ukOnce').isHidden());
  assert(await page.evaluate(secret=>![sessionStorage,localStorage].some(storage=>JSON.stringify({...storage}).includes(secret)),fullGrant));
  const savedPanel=page.locator('#ukExistingSdkPanel'), savedExport=page.locator('#ukExistingExportData');
  await savedPanel.waitFor();
  assert.deepEqual(await page.locator('#ukExistingModelId option').allTextContents(),[alias]);
  for(const format of ['Python Responses','Python Chat Completions','TypeScript Responses','TypeScript Chat Completions']){
    await page.locator('#ukExistingFormat').selectOption(format);
    const code=await savedExport.inputValue();
    assert(code.includes(JSON.stringify(origin+'/v1'))&&code.includes(JSON.stringify(alias)));
    assert(code.includes('SIGILRAIL_SI_KEY')&&!code.includes(fullGrant)&&!code.includes(secondAlias));
    assert.match(code,format.includes('Responses')?/max_output_tokens[:=]\s*16/:/max_tokens[:=]\s*16/);
  }
  // Synthetic clipboard checks only; no system clipboard or provider call.
  await page.evaluate(sample=>void Object.defineProperty(navigator,'clipboard',{value:{
    writeText: async value=>{if(value!==sample)throw Error('unexpected saved-key export');}
  }}),await savedExport.inputValue());
  await page.locator('#ukExistingCopyExport').click();
  await page.locator('#ukExistingCopyStatus').filter({hasText:'Copied to clipboard.'}).waitFor();
  assert.deepEqual(await template(),draftBefore);
  assert.equal(await savedInput.inputValue(),'');
  assert.equal(outboundAttempts,catalogBefore);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.locator('#langBtn').click();
  assert.match(await savedStatus.textContent(),/以下是所提供密钥的当前模型别名/);
  assert.match(await page.locator('#ukExistingSdkTitle').textContent(),/在应用中使用已检查的模型/);
  await page.locator('#langBtn').click();
  await page.locator('#ukRefresh').click();
  await page.locator('#ukExistingKey:enabled').waitFor();
  assert(await savedPanel.isHidden());assert.equal(await savedExport.inputValue(),'');
  await restartCatalog(['different-fixture-model']);
  await savedInput.fill(fullGrant);
  assert(await savedPanel.isHidden());assert.equal(await savedExport.inputValue(),'');
  const [savedRefused]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/v1/models'),
    page.locator('#ukExistingCheck').click(),
  ]);
  assert.equal(savedRefused.status(),403);
  await savedStatus.filter({hasText:'The Gateway refused model catalog access.'}).waitFor();
  assert(await savedModels.isHidden());
  assert.equal(await savedModels.locator('li').count(),0);
  assert(await savedPanel.isHidden());assert.equal(await savedExport.inputValue(),'');
  assert.equal(await page.locator('#ukExistingModelId option').count(),0);
  assert(await page.locator('#ukExistingCopyExport').isDisabled());
  assert.equal(await savedInput.inputValue(),'');
  await savedInput.fill(fullGrant);
  await page.locator('#ukExistingClear').click();
  assert.equal(await savedInput.inputValue(),'');
  assert.equal(await savedStatus.textContent(),'');
  assert.equal(outboundAttempts,catalogBefore);
  assert.deepEqual(errors,[]);
  console.log('Saved SI Key catalog: real encrypted-store restart and browser reload, same key 200/narrowed then 403; input cleared, draft unaffected, no provider call.');
  console.log('Saved SI Key SDK examples: real restarted Gateway, four formats limited to the checked alias, copied locally without secret; narrowed/refused check clears examples, no provider call or draft change.');

  // The other mainstream SDK route is explicitly selected, not an automatic
  // fallback. Use a new synthetic key, then revoke only that test key.
  await restartCatalog(['gemini-fixture']);
  await page.reload();
  await page.locator('#ukModels:enabled').waitFor();
  await grants.selectOption(alias);
  const chatFixtureName='Chat protocol fixture';
  await page.locator('#ukName').fill(chatFixtureName);
  await page.locator('#ukOutputTokens').fill('64');
  await page.locator('#ukUseLocalBase').click();
  await page.locator('#ukCreate').click();
  await page.locator('#ukOnce').waitFor();
  await page.locator('#ukTest').click();
  const apiChoice=page.locator('#ukCallProtocol');
  await page.locator('#ukCallProtocol:enabled').waitFor();
  assert.equal(await apiChoice.inputValue(),'responses');
  await apiChoice.selectOption('chat/completions');
  await page.locator('#langBtn').click();
  assert.match(await page.locator('#ukCallProtocolHelp').textContent(),/Chat 响应不会回显输出上限/);
  assert.equal(await apiChoice.inputValue(),'chat/completions');
  await page.locator('#langBtn').click();
  await testLimit.fill('24');
  const beforeChat=outboundAttempts;
  const chatCalls=[];
  const observeSdk=req=>{if(req.method()==='POST' &&
    [origin+'/v1/chat/completions',origin+'/v1/responses'].includes(req.url()))chatCalls.push(req.url());};
  page.on('request',observeSdk);
  try{
    const pendingDialog=page.waitForEvent('dialog');
    const pendingClick=sendTest.click();
    const dialog=await pendingDialog;
    assert(dialog.message().includes('/v1/chat/completions'));
    assert(dialog.message().includes('24 tokens'));
    assert(dialog.message().includes(alias));
    await dialog.dismiss();await pendingClick;
    assert(await sendTest.isEnabled());assert.equal(outboundAttempts,beforeChat);
    assert.deepEqual(chatCalls,[]);
    page.once('dialog',dialog=>dialog.accept());
    const [chatReply]=await Promise.all([
      page.waitForResponse(r=>r.url()===origin+'/v1/chat/completions'&&r.request().method()==='POST'),sendTest.click(),
    ]);
    assert.equal(chatReply.status(),200);
    assert.deepEqual(chatReply.request().postDataJSON(),{model:alias,messages:[{role:'user',content:'Reply with the word OK only.'}],stream:false,max_tokens:24});
    const result=await chatReply.json();
    assert.equal(result.object,'chat.completion');assert.equal(result.model,alias);
    assert.equal(result.choices[0].message.content,'fixture response');
    await page.locator('#ukCallText').filter({hasText:'fixture response'}).waitFor();
    assert(await sendTest.isDisabled());assert(await apiChoice.isDisabled());
    assert.equal(requestedGeminiLimits.at(-1),24);
    assert.equal(outboundAttempts,beforeChat+1);
    assert.deepEqual(chatCalls,[origin+'/v1/chat/completions']);
    await page.locator('#ukTest').click();
    await page.locator('#ukCatalogCoverage').filter({hasText:'All issued aliases are in this Gateway catalog snapshot.'}).waitFor();
    assert.equal(await apiChoice.inputValue(),'responses');
    assert(await sendTest.isDisabled());
    assert(await page.locator('#ukCallResult').isHidden());
    assert.equal(outboundAttempts,beforeChat+1);assert.deepEqual(chatCalls,[origin+'/v1/chat/completions']);
  } finally {page.off('request',observeSdk);}
  const revokeNamed=async name=>{
    const listing=await nativeFetch(origin+'/api/v1/ai/keys',{headers:{authorization:'Bearer '+issuer}});
    assert.equal(listing.status,200);
    const matching=(await listing.json()).keys.filter(row=>row.name===name);
    assert.equal(matching.length,1);
    const removed=await nativeFetch(origin+'/api/v1/ai/keys/'+matching[0].id,{method:'DELETE',headers:{authorization:'Bearer '+issuer}});
    assert.equal(removed.status,204);
  };
  await page.locator('#ukDone').click();
  await revokeNamed(chatFixtureName);
  console.log('SI Key test API selection: real browser Chat Completions uses the 24-token native Gemini limit, declined confirmation sends nothing, no fallback or second attempt, refreshed catalog restores Responses.');

  // The same dashboard distinguishes an actual ambiguous dispatch from a
  // proven pre-dispatch limit, without ever contacting a live supplier.
  await gateway.stop();
  process.env[quoteProviderEnv] = quoteProviderSecret;
  process.env[quoteBudgetEnv] = key();
  const target = QUOTED_OPENAI_TEXT_MODEL, quote = '0.500160000';
  const lifetimeReservation = {file:join(dir,'quote.db'),storeId:randomUUID(),
    integrityKeyEnv:quoteBudgetEnv,maximumUsd:quote,maximumReservedTokens:400_032,
    maximumReservedTokensPerMinute:400_032,observerClientIds:['key:budget-observer']};
  initializeModelHubLifetimeHold(lifetimeReservation);
  const now = Date.now();
  const quoteConfig = {...config,auth:{...config.auth,
    apiKeys:[...config.auth.apiKeys,{name:'budget-observer',key:budgetObserver}]},modelHub:{
    universalKeys,openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    openai:{apiKeyEnv:quoteProviderEnv,models:[target],clientIds:['key:issuer'],maxOutputTokens:32},
    openaiTextAttemptQuote:{version:'fixture-v1',validFrom:now-30_000,expiresAt:now+300_000,maximumUsd:quote,
      ratesUsdPerMillion:{input:'1',cachedInput:'0.1',cacheWriteInput:'1.25',output:'4',reasoningOutput:'5'},
      lifetimeReservation},
  }};
  const prepareQuoted = async name => {
    gateway = new Gateway(quoteConfig);
    await gateway.start();
    origin = 'http://127.0.0.1:'+gateway.address().port;
    await page.goto(origin+'/dashboard#universal-keys');
    await remember(page,issuer);
    await grants.selectOption('openai/'+target);
    await page.locator('#ukUseLocalBase').click();
    await page.locator('#ukOutputTokens').fill('16');
    if(name)await page.locator('#ukName').fill(name);
    const before = quotedCalls.length;
    const [policy] = await Promise.all([
      page.waitForResponse(r=>r.url()===origin+'/api/v1/ai/keys/quote-policy'),
      page.locator('#ukQuoteCheck').click(),
    ]);
    assert.equal(policy.request().method(),'GET');
    assert.equal(policy.status(),200);
    assert.deepEqual(await policy.json(),{version:1,mode:'quoted-openai-responses',alias:'openai/'+target,
      attempt:'within-attempt-cap',requiredHolds:{amountUsd:true,lifetimeTokens:true,minuteTokens:true}});
    await page.locator('#ukQuoteStatus').getByText('The conservative quote currently fits the single-request amount cap.',{exact:true}).waitFor();
    await page.locator('#ukQuoteStatus').getByText('Deployment-wide USD reservation is required.',{exact:true}).waitFor();
    await page.locator('#ukQuoteStatus').getByText('Deployment-wide lifetime token reservation is required.',{exact:true}).waitFor();
    await page.locator('#ukQuoteStatus').getByText('Deployment-wide one-minute token reservation is required.',{exact:true}).waitFor();
    await page.locator('#ukQuoteStatus').getByText('No balance was checked or reserved. A later request rechecks eligibility. This is not a provider bill.',{exact:true}).waitFor();
    assert.equal(quotedCalls.length,before);
    await page.locator('#ukCreate').click();
    assert(await page.locator('#ukQuoteStatus').isHidden());
    await page.locator('#ukOnce').waitFor();
    await page.locator('#ukTest').click();
    await page.locator('#ukCall:enabled').waitFor();
  };
  const submitQuoted = async (expectedStatus,expectedCode,message) => {
    const sent=[];
    const watch=req=>{
      if(req.method()==='POST' && req.url()===origin+'/v1/responses') sent.push(req);
    };
    page.on('request',watch);
    try {
      page.once('dialog',dialog=>dialog.accept());
      const [reply] = await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST' && r.url()===origin+'/v1/responses'),
        page.locator('#ukCall').click(),
      ]);
      assert.equal(reply.status(),expectedStatus);
      assert.equal((await reply.json()).error.code,expectedCode);
      await page.locator('#ukStatus').filter({hasText:message}).waitFor();
      assert(await page.locator('#ukCall').isDisabled());
      assert(await page.locator('#ukCallResult').isHidden());
      assert.equal(sent.length,1);
    } finally { page.off('request',watch); }
  };
  const quotedChatName='Quoted Chat refusal fixture';
  await prepareQuoted(quotedChatName);
  await apiChoice.selectOption('chat/completions');
  await testLimit.fill('16');
  chatCalls.length=0;
  page.on('request',observeSdk);
  try {
    page.once('dialog',dialog=>dialog.accept());
    const [quoteChatRefused]=await Promise.all([
      page.waitForResponse(r=>r.url()===origin+'/v1/chat/completions'&&r.request().method()==='POST'),sendTest.click(),
    ]);
    assert.equal(quoteChatRefused.status(),403);
    assert.equal((await quoteChatRefused.json()).error.code,'model_attempt_quote_scope');
    await page.locator('#ukStatus').filter({hasText:'This test was not sent. The deployment’s quote policy does not cover this request.'}).waitFor();
    assert(await sendTest.isDisabled());assert(await page.locator('#ukCallResult').isHidden());
    assert.deepEqual(quotedCalls,[]);
    assert.deepEqual(chatCalls,[origin+'/v1/chat/completions']);
  } finally {page.off('request',observeSdk);}
  await page.locator('#ukDone').click();
  await revokeNamed(quotedChatName);
  await gateway.stop();
  console.log('SI Key Chat test: quoted Responses-only Gateway refused before provider dispatch; no fallback or reservation consumed.');

  await prepareQuoted();
  await submitQuoted(502,'provider_outcome_unknown','The outcome is unknown. The provider may still have processed or charged for this request.');
  assert.deepEqual(quotedCalls,['dispatched']);
  await page.locator('#ukDone').click();
  await gateway.stop();
  await prepareQuoted();
  await submitQuoted(402,'model_lifetime_hold_exhausted','This test was not sent. The Gateway’s lifetime amount allowance is exhausted. This limit is not a provider bill.');
  assert.deepEqual(quotedCalls,['dispatched']);
  assert.deepEqual(requestedQuotedLimits,[16]); // Both deployment reservations still include the configured 32.
  assert.deepEqual(errors,[]);
  console.log('SI Key test diagnostics: a dispatched unknown outcome is not called free; the persisted lifetime quote then rejects before provider dispatch after restart, with no retry.');

  // Budget UI is outside issuer management and uses the same server-enforced observer route.
  const budgetPath=origin+'/api/v1/ai/budget/lifetime';
  const readBudget=page.locator('#mbRead'), budgetAmounts=page.locator('#mbAmounts');
  const budgetStatus=page.locator('#mbStatus'), budgetTokens=page.locator('#mbTokens'), minuteTokens=page.locator('#mbMinute');
  const budgetReads=[];
  page.on('request',req=>{if(req.url()===budgetPath) budgetReads.push(req.method());});
  const readOnce=async status=>{
    const [reply]=await Promise.all([page.waitForResponse(r=>r.url()===budgetPath),readBudget.click()]);
    assert.equal(reply.status(),status);
    assert.equal(reply.request().method(),'GET');
    return reply;
  };
  assert.equal((await nativeFetch(origin+'/api/v1/ai/keys/quote-policy',{headers:{authorization:'Bearer '+budgetObserver}})).status,403);
  await page.locator('#ukBack').click();
  assert.deepEqual(budgetReads,[]);
  await readOnce(403);
  await budgetStatus.filter({hasText:'This Gateway credential cannot read the local budget.'}).waitFor();
  assert(await budgetAmounts.isHidden());
  assert.equal(await page.locator('#mbUsdReserved').textContent(),'');
  await remember(page,budgetObserver);
  assert.deepEqual(budgetReads,['GET']); // no page-load or identity-triggered reads
  await readOnce(200);
  await budgetAmounts.waitFor();
  assert.equal(await page.locator('#mbUsdMaximum').textContent(),quote);
  assert.equal(await page.locator('#mbUsdReserved').textContent(),quote);
  assert.equal(await page.locator('#mbUsdRemaining').textContent(),'0.000000000');
  assert.equal(await page.locator('#mbHoldCount').textContent(),'1');
  assert(await budgetTokens.isVisible());
  assert.equal(await page.locator('#mbTokensReserved').textContent(),'400,032');
  assert.equal(await page.locator('#mbTokensRemaining').textContent(),'0');
  assert(await minuteTokens.isVisible());
  assert.equal(await page.locator('#mbMinuteTokenMaximum').textContent(),'400,032');
  assert.equal(await page.locator('#mbMinuteTokenReserved').textContent(),'400,032');
  assert.equal(await page.locator('#mbMinuteTokenRemaining').textContent(),'0');
  await page.locator('#langBtn').click();
  assert.equal(await page.locator('#mbTitle').textContent(),'本地预算预留');
  assert.match(await page.locator('#mbPanel').textContent(),/不是供应商账单/);
  assert.match(await minuteTokens.textContent(),/不是供应商的 TPM/);
  assert.equal(await page.locator('#mbUsdReserved').textContent(),quote);
  await page.locator('#langBtn').click();
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));

  // Polling is intentionally absent. Space explicit reads over the backend's one-second window.
  await new Promise(resolve=>setTimeout(resolve,1100));
  assert.deepEqual(budgetReads,['GET','GET']);
  // With the rolling cap the original writer holds an exclusive lock.
  // Make only this test file temporarily unavailable instead of opening a competitor.
  const storedPath=join(dir,'quote-temporarily-unavailable.db');
  await rename(lifetimeReservation.file,storedPath);
  try {
    await readOnce(503);
    await budgetStatus.filter({hasText:'Local budget unavailable. No figures are shown.'}).waitFor();
    assert(await budgetAmounts.isHidden());
    assert(await budgetTokens.isHidden());
    assert(await minuteTokens.isHidden());
    assert.equal(await page.locator('#mbMinuteTokenReserved').textContent(),'');
    assert.equal(await page.locator('#mbUsdReserved').textContent(),'');
  } finally { await rename(storedPath,lifetimeReservation.file); }
  await new Promise(resolve=>setTimeout(resolve,1100));

  // Delay only delivery of a genuine successful Response to the old page, not its auth or body.
  const peerBudget=await context.newPage();
  await peerBudget.goto(origin+'/dashboard#models');
  try {
    await page.evaluate(()=>{
      const fetchOriginal=window.fetch;
      window.fetch=async (input, options)=>{
        const response=await fetchOriginal(input,options);
        if(input==='/api/v1/ai/budget/lifetime'){
          window.fetch=fetchOriginal;
          await new Promise(resolve=>{window.releaseBudgetView=resolve;});
        }
        return response;
      };
    });
    await readOnce(200);
    await page.waitForFunction(()=>typeof window.releaseBudgetView==='function');
    await remember(peerBudget,issuer);
    await budgetStatus.filter({hasText:'Reads only when you request it.'}).waitFor();
    await page.evaluate(async()=>{window.releaseBudgetView();await new Promise(r=>setTimeout(r,0));});
    assert(await budgetAmounts.isHidden());
    assert.equal(await page.locator('#mbUsdReserved').textContent(),'');
    await readOnce(403);
    await budgetStatus.filter({hasText:'This Gateway credential cannot read the local budget.'}).waitFor();
    assert(await budgetAmounts.isHidden());
  } finally { await peerBudget.close(); }
  assert.deepEqual(budgetReads,['GET','GET','GET','GET','GET']);
  assert.deepEqual(quotedCalls,['dispatched']);
  assert.deepEqual(errors,[]);
  console.log('Local budget observer: explicit reads, exact authenticated amount, lifetime and rolling token figures, EN/ZH, issuer refusal, unavailable store cleared, late observer reply discarded after account change, no additional dispatch.');

  console.log(`Provider onboarding: ${browserName} ${browser.version()}, mobile, encrypted save → catalog verification → explicit issuer sign-in → scoped SI Key → authorized Gemini fixture inference; scoped templates, denied unselected alias, isolated stale reads on rotation and recovered both stores on Gateway reopen.`);
} finally {
  delete process.env.SIGILRAIL_PROVIDER_GRANT_BROWSER;
  delete process.env[quoteProviderEnv];
  delete process.env[quoteBudgetEnv];
  globalThis.fetch = nativeFetch;
  await browser?.close();
  await gateway?.stop();
  if (fixture.listening) await new Promise(resolve=>{ fixture.closeAllConnections(); fixture.close(resolve); });
  await rm(dir,{recursive:true,force:true});
}
