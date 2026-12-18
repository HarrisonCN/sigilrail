/**
 * Controlled Provider Keys acceptance. A fresh Node process must recover the vault,
 * SI grant state and issuer-scoped token history. Never use live credentials here.
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const secret = () => randomBytes(32).toString('base64url');
const model = 'gemini/gemini-fixture';
const secondModel = 'openai/text-fixture';
const relayModels = [secondModel,model];
const catalog = '/models?pageSize=100';
const generate = '/models/gemini-fixture:generateContent';
const responses = '/openai-fixture-responses';
const openaiCatalog = '/openai-fixture-models';
const prompt = 'controlled-acceptance-request';
const testPrompt = 'Reply with the word OK only.';
const reply = 'controlled-acceptance-response';
const secondReply = 'controlled-openai-response';
let stage = 'setup';

// The parent owns the provider fixture. The Gateway child has neither its expected
// credentials nor a pre-populated model response. Only the fixed fixture URLs are routed.
async function serve() {
  process.on('disconnect', () => process.exit(1));
  const [{config, fixturePort, expectedRefusal}] = await once(process, 'message');
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    const path = String(input)==='https://api.openai.com/v1/responses' ? responses :
      String(input)==='https://api.openai.com/v1/models' ? openaiCatalog :
      [catalog, generate].find(p => String(input) === 'https://generativelanguage.googleapis.com/v1beta' + p);
    assert(path, 'unexpected network destination');
    return nativeFetch('http://127.0.0.1:' + fixturePort + path, {...options, redirect:'error'});
  };
  const {Gateway} = await import('../../dist/gateway/index.js');
  const gateway = new Gateway(config);
  if (expectedRefusal) {
    await assert.rejects(() => gateway.start(), {message:expectedRefusal});
    assert(!gateway.address());
    process.exit(0);
  }
  await gateway.start();
  process.send({port:gateway.address().port});
  await once(process, 'message');
  await gateway.stop();
  process.exit(0);
}

async function run(entry, executablePath) {
  const name = process.env.DASHBOARD_SMOKE_BROWSER || 'chromium';
  assert(['chromium','firefox'].includes(name) && entry);
  const engine = (await import(pathToFileURL(resolve(entry))))[name];
  const upstream = secret(), secondUpstream = secret();
  const dir = await mkdtemp(join(tmpdir(), 'sigilrail-provider-check-'));
  const {provisionLocalModelRelay,relayRootNames} = await import('../../dist/setup/local-model-relay.js');
  const {loadConfig} = await import('../../dist/config/loader.js');
  const env = {[relayRootNames.vault]:secret(),[relayRootNames.issuance]:secret()};
  const previous = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  let setup, deployed;
  try {
    Object.assign(process.env,env);
    setup = await provisionLocalModelRelay(join(dir,'relay'),relayModels);
    deployed = await loadConfig(setup.configPath);
  } catch (error) {
    await rm(dir,{recursive:true,force:true});
    throw error;
  } finally {
    for (const [key,value] of Object.entries(previous)) {
      if (value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
  }
  const {managerKey:manager,issuerKey:issuer}=setup;
  const {credentialManagement:vault,universalKeys:grants,gemini}=deployed.modelHub;
  assert.deepEqual(gemini.models,[model.split('/')[1]]);
  assert.deepEqual(deployed.modelHub.openai.models,[secondModel.split('/')[1]]);
  const config = {
    ...deployed,port:0,logLevel:'error',
    security:{...deployed.security,authLockout:{maxFailures:8,windowSeconds:30,lockoutSeconds:30}},
    tokenIntelligence:{enabled:true,sqlitePath:join(dir,'usage.db')},
    // The test adds an operator-approved alias only to assert that a caller's
    // broader deployment permission does not automatically widen the SI Key.
    modelHub:{...deployed.modelHub,gemini:{...gemini,models:[...gemini.models,'extra-allowed']}},
  };
  const calls = [];
  const fixture = createServer(async (req, res) => {
    const op = req.method === 'GET' && req.url === catalog ? 'list'
      : req.method === 'POST' && req.url === generate ? 'gemini'
      : req.method === 'GET' && req.url === openaiCatalog ? 'openai-list'
      : req.method === 'POST' && req.url === responses ? 'openai' : null;
    calls.push(op);
    if (op==='openai-list') {
      req.resume();
      if (req.headers.authorization!=='Bearer '+secondUpstream || req.headers['x-goog-api-key']!==undefined)
        return res.writeHead(400).end();
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
        object:'list',data:[{object:'model',id:secondModel.split('/')[1]}],
      }));
    }
    if (op==='openai') {
      if (req.headers.authorization!=='Bearer '+secondUpstream || req.headers['x-goog-api-key']!==undefined)
        return res.writeHead(400).end();
      try {
        const parts = [];
        for await (const part of req) parts.push(part);
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (body.model!==secondModel.split('/')[1] || body.input!==prompt || body.store!==false)
          return res.writeHead(400).end();
      } catch { return res.writeHead(400).end(); }
      res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
        object:'response',status:'completed',output:[{type:'message',role:'assistant',
          content:[{type:'output_text',text:secondReply}]}],
        usage:{input_tokens:2,output_tokens:4,total_tokens:6},
      }));
      return;
    }
    req.resume();
    if (!op || req.headers['x-goog-api-key'] !== upstream || req.headers.authorization!==undefined)
      return res.writeHead(400).end();
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(op === 'list'
      ? {models:['gemini-fixture','extra-allowed'].map(id => ({name:'models/' + id}))}
      : {candidates:[{finishReason:'STOP',content:{parts:[{text:reply}]}}],
         usageMetadata:{promptTokenCount:2,candidatesTokenCount:4,totalTokenCount:6}}));
  });

  let browser, child, exited, origin, starts = 0, pageErrors = 0, cancelNextCall = false;
  function launch(environment, timeout) {
    return fork(new URL(import.meta.url), ['--gateway-fixture'], {
      env:environment, cwd:dir, timeout, execArgv:[], stdio:['ignore','ignore','ignore','ipc'],
    });
  }
  async function rejectWrongKey(variable, expectedRefusal) {
    const probe = launch({...env,[variable]:secret()}, 20_000);
    const done = once(probe, 'exit');
    probe.send({config,fixturePort:fixture.address().port,expectedRefusal});
    const [code] = await done;
    assert.equal(code, 0);
  }
  async function start() {
    stage = 'gateway-start-' + (++starts);
    child = launch(env);
    exited = once(child, 'exit');
    const ready = once(child, 'message', {signal:AbortSignal.timeout(20_000)});
    child.send({config,fixturePort:fixture.address().port});
    const [msg] = await Promise.race([ready, exited]);
    assert(Number.isInteger(msg?.port) && msg.port > 0);
    origin = 'http://127.0.0.1:' + msg.port;
  }
  async function stop() {
    if (child.connected) child.send('stop');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const [code] = await exited;
    clearTimeout(timer);
    child = undefined;
    assert.equal(code, 0);
  }
  async function login(page, bearer) {
    await page.locator('#keyInput').fill(bearer);
    await Promise.all([page.waitForEvent('load'), page.locator('#keyInput').press('Enter')]);
  }
  async function open(path, bearer) {
    const page = await browser.newPage({viewport:{width:393,height:873},locale:'en-US',reducedMotion:'reduce'});
    page.setDefaultTimeout(12_000);
    page.on('pageerror', () => pageErrors++);
    page.on('dialog', d => {
      if (cancelNextCall && d.message().startsWith('Send one real request to ')) {
        cancelNextCall = false;
        return d.dismiss();
      }
      return d.accept();
    });
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.addInitScript(() => localStorage.setItem('mcp-gateway.onboarded.v2','1'));
    await page.goto(origin + '/dashboard#' + path);
    await page.locator('#keyBtn').click();
    await login(page, bearer);
    return page;
  }
  async function issued(page, beforeClear) {
    await page.locator('#ukOnce').waitFor();
    const token = await page.locator('#ukSecret').inputValue();
    assert(/^sk-si-[A-Za-z0-9_-]{43}$/.test(token));
    await beforeClear?.(token);
    await page.locator('#ukDone').click();
    assert.equal(await page.locator('#ukSecret').inputValue(), '');
    return token;
  }
  async function request(token, path, status, body) {
    const response = await fetch(origin + path, {
      method:body ? 'POST' : 'GET',headers:{authorization:'Bearer ' + token,'content-type':'application/json'},
      body:body && JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, status);
    return response.json();
  }
  async function invoke(token, status, alias = model) {
    const before = calls.length;
    const data = await request(token, '/v1/responses', status, {model:alias,input:prompt});
    assert.equal(calls.length, before + (status === 200 ? 1 : 0));
    if (status === 200) assert.equal(data.output[0].content[0].text, alias===secondModel ? secondReply : reply);
  }
  async function callFromDashboard(page,token) {
    const call = page.locator('#ukCall');
    const before = calls.length, observed = [];
    const isCall = req=>req.url()===origin+'/v1/responses' && req.method()==='POST';
    const observe = req=>{ if (isCall(req)) observed.push(req); };
    page.on('request',observe);
    try {
      assert(await call.isDisabled());
      await page.getByRole('button',{name:'Test model catalog',exact:true}).click();
      await page.getByText('Key authenticated successfully. No provider request was made.',{exact:true}).waitFor();
      assert.equal(calls.length,before);
      await page.locator('#ukModelId').selectOption(model);
      cancelNextCall = true;
      await call.click();
      assert.equal(cancelNextCall,false);
      assert.equal(observed.length,0);
      assert.equal(calls.length,before);
      assert(await call.isEnabled());
      const [outbound] = await Promise.all([page.waitForRequest(isCall),call.click()]);
      assert.equal(await outbound.headerValue('authorization'),'Bearer '+token);
      assert.deepEqual(outbound.postDataJSON(),{model,input:testPrompt,store:false,stream:false});
      await page.getByText('This SI Key received a real model response.',{exact:true}).waitFor();
      assert.equal(await page.locator('#ukCallText').textContent(),reply);
      assert(await call.isDisabled());
      assert.equal(observed.length,1);
      assert.equal(calls.length,before+1);
    } finally { page.off('request',observe); }
  }
  async function history(ids) {
    const path = '/api/v1/token-usage';
    const {events} = await request(issuer, path, 200);
    assert.equal(events.length, ids.length);
    assert.equal(new Set(events.map(e => e.eventId)).size, ids.length);
    assert.deepEqual(events.map(e => e.siKeyId).sort(), [...ids].sort());
    for (const e of events) {
      assert.equal(e.source, 'model-hub');
      assert.equal(e.gatewayIdentity, 'key:model-issuer');
      assert.equal(e.invocationSurface, 'si-key');
      assert(['gemini','openai'].includes(e.provider));
      assert.equal(e.requestedModel,(e.provider==='openai'?secondModel:model).split('/')[1]);
      assert.equal(e.status, 'success');
      assert.deepEqual([e.inputTokens,e.outputTokens,e.totalTokens], [2,4,6]);
      assert.deepEqual([e.cost,e.currency], [null,null]);
    }
    assert.deepEqual((await request(manager, path, 200)).events, []);
    // This fixture reports token counts but no modelVersion. The SDK alias
    // must not stand in for the provider's actual model after a restart.
    const summary = await request(issuer, path + '/summary', 200);
    assert.equal(summary.modelHub.textUsageCoverage.modelUnconfirmed, ids.length);
    assert.equal(summary.estimatedCost, null);
    assert.equal((await request(manager, path + '/summary', 200)).modelHub, undefined);
    return events;
  }
  async function observedUsage(page) {
    await page.getByRole('button',{name:'Last 24h usage',exact:true}).click();
    const usage=page.locator('#ukList .uk-usage');
    await usage.getByText('Observed total',{exact:true}).waitFor();
    assert.deepEqual(await usage.locator('dd').allTextContents(),['6','2','4','Unknown','Unknown','Unknown']);
    assert((await usage.textContent()).includes('successful with unconfirmed model: 1'));
    assert(await usage.evaluate(node=>node.scrollWidth<=node.clientWidth));
  }
  const providerSetup = page => page.locator('#mcChecklist');
  const chooseSlot = (page, label) => providerSetup(page).getByRole('button',{name:label,exact:true});
  async function checkSlots(page, count) {
    await providerSetup(page).getByText(count + ' of 2 provider slots have a saved key.',{exact:true}).waitFor();
    assert(await providerSetup(page).evaluate(node=>node.scrollWidth<=node.clientWidth));
  }
  const scopeText = 'Check current model scope';
  const scopeButton = (page, label=scopeText) => page.getByRole('button',{name:label,exact:true});
  const scopePanel = page => page.locator('#ukList .uk-scope');
  async function readScope(page, state) {
    const before = calls.length;
    const panel = scopePanel(page);
    await scopeButton(page).click();
    await panel.getByText('Status: '+state+' · 2 issued · 0 outside current deployment scope',{exact:true}).waitFor();
    await panel.getByText(state==='Active' ? relayModels.join(', ') : 'No effective model aliases.',{exact:true}).waitFor();
    assert.equal(await scopeButton(page).getAttribute('aria-expanded'),'true');
    assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth));
    assert.equal(calls.length,before);
  }
  async function grantId() {
    const {keys} = await request(issuer, '/api/v1/ai/keys', 200);
    assert.equal(keys.length, 1);
    assert(keys[0].id);
    return keys[0].id;
  }
  try {
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    await start();
    stage = 'manager-save-and-discover';
    browser = await engine.launch({headless:true,executablePath});
    const page = await open('models', manager);
    await checkSlots(page, 0);
    await chooseSlot(page, 'OpenAI: no key saved').click();
    assert.equal(await page.locator('#mcProvider').inputValue(), 'openai');
    assert.equal(await chooseSlot(page, 'OpenAI: no key saved').getAttribute('aria-pressed'), 'true');
    assert(await page.locator('#mcSecret').evaluate(el=>el===document.activeElement));
    await page.locator('#mcSecret').fill(secondUpstream);
    await chooseSlot(page, 'Gemini: no key saved').click();
    assert.equal(await page.locator('#mcSecret').inputValue(), '');
    assert.equal(await page.locator('#mcProvider').inputValue(), 'gemini');
    await chooseSlot(page, 'OpenAI: no key saved').click();
    await page.locator('#mcSecret').fill(secondUpstream);
    await page.locator('#mcSave').click();
    await page.getByText('Key saved. Provider metadata access has not been verified.', {exact:true}).waitFor();
    await checkSlots(page, 1);
    await chooseSlot(page, 'OpenAI: key saved').waitFor();
    await chooseSlot(page, 'Gemini: no key saved').click();
    await page.locator('#mcSecret').fill(upstream);
    await page.locator('#mcSave').click();
    await page.getByText('Key saved. Provider metadata access has not been verified.', {exact:true}).waitFor();
    await checkSlots(page, 2);
    await page.locator('#langBtn').click();
    await providerSetup(page).getByText('已为 2 个供应商槽位中的 2 个保存密钥。',{exact:true}).waitFor();
    await page.locator('#langBtn').click();
    await checkSlots(page, 2);
    assert.deepEqual(calls, []);
    stage = 'stage-two-provider-views';
    const batch = page.locator('#mdBatch'), stageSelection = page.locator('#mdStage');
    const stageProvider = async (label, alias, discovery) => {
      await chooseSlot(page, label + ': key saved').click();
      await page.locator(discovery).click();
      await page.getByRole('checkbox', {name:alias,exact:true}).check();
      const before = calls.length;
      await stageSelection.click();
      assert.equal(calls.length,before);
    };
    await stageProvider('OpenAI','text-fixture','#mdRefresh');
    assert(await batch.isDisabled());
    await stageProvider('Gemini','gemini-fixture','#mdRefresh');
    assert.deepEqual(await page.locator('#mdBatchList code').allTextContents(),relayModels);
    assert(await page.locator('#mdBatchReview').evaluate(node=>node.scrollWidth<=node.clientWidth));

    // Another real manager refresh publishes an incompatible view, even with the same model list.
    const {credentials} = await request(manager,'/api/v1/ai/credentials',200);
    const revision = credentials.find(row=>row.provider==='openai').revision;
    const refreshed = await fetch(origin+'/api/v1/ai/models/discovery/openai',{method:'POST',
      headers:{authorization:'Bearer '+manager,'X-Sigilrail-Credential-Revision':revision},redirect:'error'});
    assert.equal(refreshed.status,200);
    await refreshed.json();
    const beforeBatch = calls.length;
    stage = 'reject-stale-two-provider-review';
    const isSelectionCheck = r=>r.url()===origin+'/api/v1/ai/models/selection-check';
    const [stale] = await Promise.all([page.waitForResponse(isSelectionCheck),batch.click()]);
    assert.equal(stale.status(),409);
    await page.getByText(/^The multi-provider selection could not be verified and was cleared/).waitFor();
    assert(await page.locator('#mdBatchReview').isHidden());
    assert.equal(new URL(page.url()).hash,'#models');
    assert.equal(calls.length,beforeBatch);

    await stageProvider('OpenAI','text-fixture','#mdSearchBtn');
    await stageProvider('Gemini','gemini-fixture','#mdSearchBtn');
    const [validated] = await Promise.all([page.waitForResponse(isSelectionCheck),batch.click()]);
    assert.equal(validated.status(),200);
    assert.deepEqual(validated.request().postDataJSON().selections.map(x=>[x.provider,x.models]),[
      ['openai',['text-fixture']],['gemini',['gemini-fixture']],
    ]);
    assert.equal(calls.length,beforeBatch);
    stage = 'issuer-handoff-and-create';
    await page.locator('#ukHandoffSignIn').click();
    await login(page, issuer);
    await page.locator('#ukModels option').last().waitFor({state:'attached'});
    await page.locator('#ukUseLocalBase').click();
    assert.equal(await page.locator('#ukBase').inputValue(), origin + '/v1');
    assert.deepEqual(await page.locator('#ukModels').evaluate(el=>Array.from(el.selectedOptions,o=>o.value)),relayModels);
    await page.locator('#ukRpm').fill('3');
    await page.locator('#ukCreate').click();
    const original = await issued(page, token=>callFromDashboard(page,token));
    assert(await page.locator('#ukCallResult').isHidden());
    assert.equal(await page.locator('#ukCallText').textContent(),'');
    const first = await grantId();
    stage = 'grant-scope-and-usage';
    assert.deepEqual((await request(original, '/v1/models', 200)).data.map(m => m.id), relayModels);
    await request(original, '/api/v1/token-usage', 401);
    await invoke(original, 404, 'gemini/extra-allowed');
    stage = 'issuer-scope-preview';
    await readScope(page,'Active');
    await scopeButton(page).click();
    assert(await scopePanel(page).isHidden());
    assert.equal(await scopePanel(page).textContent(),'');
    // Simulate older Gateways ignoring the opt-in header: the real legacy
    // metadata response must not be presented as an effective grant.
    await page.route(origin+'/api/v1/ai/keys',route=>{
      const headers = {...route.request().headers()};
      delete headers['x-sigilrail-scope-preview'];
      return route.continue({headers});
    },{times:1});
    await scopeButton(page).click();
    await scopePanel(page).getByText('Current scope is unavailable. Refresh the key list before checking again.',{exact:true}).waitFor();
    assert(!(await scopePanel(page).textContent()).includes(model));
    await scopeButton(page).click();
    stage = 'pause';
    await page.getByRole('button', {name:'Pause',exact:true}).click();
    await page.getByRole('button', {name:'Resume',exact:true}).waitFor();
    await invoke(original, 401);
    await page.close();
    await stop();

    stage = 'reject-wrong-master-and-integrity-keys';
    await rejectWrongKey(vault.masterKeyEnv, 'Model Hub encrypted credential store unavailable');
    await rejectWrongKey(grants.integrityKeyEnv, 'Universal model key store unavailable');

    await start();
    stage = 'recover-paused-grant-and-usage';
    await invoke(original, 401);
    await history([first]);
    const managerRestart = await open('models', manager);
    await checkSlots(managerRestart, 2);
    await chooseSlot(managerRestart, 'OpenAI: key saved').waitFor();
    await chooseSlot(managerRestart, 'Gemini: key saved').waitFor();
    await managerRestart.close();
    const issuerInspection = await open('models', issuer);
    await issuerInspection.locator('#mcAccess').getByText(/Use a provider manager Gateway key/).waitFor();
    assert(await providerSetup(issuerInspection).isHidden());
    assert.equal(await providerSetup(issuerInspection).locator('button').count(),0);
    await issuerInspection.close();
    const fresh = await open('universal-keys', issuer);
    await observedUsage(fresh);
    await readScope(fresh,'Paused');
    assert(await fresh.locator('#ukList .uk-usage').isHidden());
    await scopeButton(fresh).click();
    // Hold a real paused response while the key becomes active. It must not
    // override the refreshed row or a newer scope read.
    await fresh.evaluate(()=>{
      const read=Response.prototype.text;
      Response.prototype.text=async function(){
        const body=await read.call(this);
        if (this.url===location.origin+'/api/v1/ai/keys' && Array.isArray(JSON.parse(body).scopePreview)) {
          Response.prototype.text=read;
          await new Promise(resolve=>{ window.resumeScope=resolve; });
        }
        return body;
      };
    });
    await scopeButton(fresh).click();
    await fresh.waitForFunction(()=>typeof window.resumeScope==='function');
    stage = 'resume-and-rotate';
    await fresh.getByRole('button', {name:'Resume',exact:true}).click();
    await fresh.getByRole('button', {name:'Pause',exact:true}).waitFor();
    assert.equal(await fresh.locator('#ukList .uk-usage').textContent(),'');
    assert.equal(await scopePanel(fresh).textContent(),'');
    await readScope(fresh,'Active');
    await fresh.evaluate(()=>window.resumeScope());
    await fresh.locator('#langBtn').click();
    const chineseScope = scopeButton(fresh,'查看当前模型范围');
    await chineseScope.waitFor();
    assert(await scopePanel(fresh).isHidden());
    await chineseScope.click();
    await scopePanel(fresh).getByText('状态：有效 · 签发时 2 个 · 当前部署范围外 0 个',{exact:true}).waitFor();
    await fresh.locator('#langBtn').click();
    await scopeButton(fresh).waitFor();
    assert(await scopePanel(fresh).isHidden());
    await invoke(original, 200, secondModel);
    // Pause delivery after a real authenticated HTTP read. Rotating while it
    // waits must not show the old observations against the replacement.
    await fresh.evaluate(()=>{
      const read=Response.prototype.text;
      Response.prototype.text=async function(){
        const body=await read.call(this);
        if (this.url.startsWith(location.origin+'/api/v1/token-usage/summary?siKeyId=')) {
          Response.prototype.text=read;
          await new Promise(resolve=>{ window.resumeUsage=resolve; });
        }
        return body;
      };
    });
    await fresh.getByRole('button',{name:'Last 24h usage',exact:true}).click();
    await fresh.waitForFunction(()=>typeof window.resumeUsage==='function');
    await fresh.getByRole('button', {name:'Rotate',exact:true}).click();
    const replacement = await issued(fresh);
    const second = await grantId();
    assert(original !== replacement && first !== second);
    await invoke(original, 401);
    await fresh.getByRole('button',{name:'Last 24h usage',exact:true}).click();
    await fresh.getByText(/^No retained attempts for this issuance/).waitFor();
    await fresh.evaluate(()=>window.resumeUsage());
    assert.match(await fresh.locator('#ukList .uk-usage').textContent(),/^No retained attempts for this issuance/);
    await fresh.getByRole('button',{name:'Last 24h usage',exact:true}).click();
    await invoke(replacement, 200);
    await observedUsage(fresh);
    stage = 'revoke';
    await fresh.getByRole('button', {name:'Revoke',exact:true}).click();
    await fresh.waitForFunction(() => document.querySelector('#ukList').textContent.includes('No keys yet'));
    await invoke(replacement, 401);
    await fresh.close();
    await stop();

    await start();
    stage = 'recover-revocation-and-usage';
    await invoke(original, 401);
    await invoke(replacement, 401);
    const events = await history([first, first, second]);
    assert.deepEqual(events.filter(e=>e.siKeyId===first).map(e=>e.provider).sort(),['gemini','openai']);
    const scope='/api/v1/token-usage/summary?siKeyId=';
    assert.equal((await request(issuer,scope+first,200)).events,2);
    assert.equal((await request(issuer,scope+second,200)).events,1);
    assert.equal((await request(manager,scope+first,200)).events,0);
    await stop();
    stage = 'privacy-and-dispatch-counts';
    assert.equal(pageErrors, 0);
    assert.deepEqual(calls, ['openai-list','list','openai-list','gemini','openai','gemini']);
    for (const file of [vault.file, grants.file, config.tokenIntelligence.sqlitePath]) {
      const bytes = await readFile(file);
      for (const value of [upstream,secondUpstream,original,replacement,manager,issuer,...Object.values(env),prompt,testPrompt,reply,secondReply]) assert(!bytes.includes(value));
    }
    return {result:'controlled-pass',platform:process.platform,node:process.version,browser:name,version:browser.version(),
      gatewayStarts:starts,setup:'generated private config and both authenticated stores',providers:['loopback-gemini-fixture','loopback-openai-fixture'],mismatchedStoreKeys:'rejected',
      scopePreview:'active, paused, legacy fallback, stale response, both languages; no extra provider calls',
      dashboardTest:'one acknowledged live-style fixture inference with the issued SI Key; cancelled prompt sent zero requests',
      catalogRequests:calls.filter(op => op === 'list' || op === 'openai-list').length,inferenceRequests:calls.filter(op => op === 'gemini' || op === 'openai').length,
      sameSIKeyAcrossProviders:true,multiProviderHandoff:'stale cart cleared, verified cart prefills exact issuer scope, no upstream call from review',
      providerSetup:'0/2, 1/2, 2/2; roles, switching, localization and restart',
      durableEvents:events.length,fixtureTokens:events.reduce((sum,e) => sum + e.totalTokens, 0),cost:null,p0:'not-qualified'};
  } finally {
    if (child) { child.kill('SIGKILL'); await exited; }
    await browser?.close();
    if (fixture.listening) { fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve)); }
    await rm(dir, {recursive:true,force:true});
  }
}

if (process.argv[2] === '--gateway-fixture' && process.send) {
  await serve();
} else if (process.platform === 'win32') {
  console.error(JSON.stringify({result:'blocked',reason:'native durable storage not qualified',p0:'not-qualified'}));
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(await run(...process.argv.slice(2))));
  } catch (error) {
    // Playwright and assertion messages can contain submitted values. Never print them.
    const line = error.stack?.match(/provider-restart-acceptance\.mjs:(\d+)/)?.[1];
    console.error(JSON.stringify({result:'failed',stage,line,p0:'not-qualified'}));
    process.exitCode = 1;
  }
}
