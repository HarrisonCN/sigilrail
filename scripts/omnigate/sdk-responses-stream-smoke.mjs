/** No supplier traffic. Build first; pass the separately installed OpenAI JS entry point and put python3 on PATH. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Gateway } from '../../dist/gateway/index.js';
import { validateConfig } from '../../dist/config/loader.js';
import { provisionLocalModelRelay, relayRootNames } from '../../dist/setup/local-model-relay.js';
import { TokenUsageLedger } from '../../dist/observability/token-usage.js';

const [entry,...flags]=process.argv.slice(2);
assert(entry && flags.every(x=>x==='--si-key'||x==='--text-parts'||x==='--dialogue'||x==='--xai') &&
  flags.length===new Set(flags).size,
  'Usage: node scripts/omnigate/sdk-responses-stream-smoke.mjs /path/to/openai/index.mjs [--si-key] [--text-parts|--dialogue|--xai]');
const viaSI=flags.includes('--si-key'), viaParts=flags.includes('--text-parts'),
  viaDialogue=flags.includes('--dialogue'), xai=flags.includes('--xai');
assert(Number(viaParts)+Number(viaDialogue)+Number(xai)<=1,'Choose at most one stream dialect');
const provider=xai?'xai':'openai', optIn=xai?'xaiResponsesStreaming':'openaiResponsesStreaming';
const modes=['barrier','helper','truncated'];
const history=viaDialogue?[
  {role:'system',content:'Fixture system text.'},
  {role:'user',content:'Fixture prior question.'},
  {role:'assistant',content:'Fixture earlier answer.'},
]:[];
const prompt=mode=>viaParts||viaDialogue ? [...history,{role:'user',type:'message',content:[
  {type:'input_text',text:mode},{type:'input_text',text:' preserved 中文 '},
]}] : mode;
const {default:OpenAI}=await import(pathToFileURL(entry).href);
const nativeFetch=globalThis.fetch;
const fixtureSecret=()=>randomBytes(32).toString('base64url');
const secret=fixtureSecret(), token=fixtureSecret(), hidden='fixture private reasoning, never relay';
const requests=[];
let release;
const fixture=createServer(async(req,res)=>{
  let raw='';
  for await (const chunk of req) raw+=chunk;
  const body=JSON.parse(raw);
  assert(req.headers.authorization==='Bearer '+secret,'Controlled provider received the wrong credential');
  assert.equal(req.headers.accept,'text/event-stream');
  const mode=viaParts||viaDialogue ? body.input?.at(-1)?.content?.[0]?.text : body.input;
  assert(modes.includes(mode),'Unexpected upstream request');
  assert.deepEqual(body,{model:'fixture',input:prompt(mode),stream:true,store:false,max_output_tokens:128});
  requests.push(body.input);
  res.writeHead(200,{'content-type':'text/event-stream'});
  let n=0;
  const write=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:n++,...data})+'\n\n');
  const response={id:'resp_internal',object:'response',model:'fixture',instructions:secret,store:false};
  const reason={id:'rs_internal',type:'reasoning',summary:[{type:'summary_text',text:hidden}],encrypted_content:hidden};
  const offset=xai?1:0;
  const item={id:'msg_internal',type:'message',role:'assistant'};
  const part={type:'output_text',annotations:[],logprobs:[]};
  const at={output_index:offset,content_index:0,item_id:item.id};
  write('response.created',{response:{...response,status:'in_progress',output:[]}});
  if(xai){
    write('response.output_item.added',{output_index:0,item:{id:reason.id,type:'reasoning',summary:[]}});
    const summary={output_index:0,item_id:reason.id,summary_index:0};
    write('response.reasoning_summary_part.added',{...summary,part:{type:'summary_text',text:''}});
    write('response.reasoning_summary_text.delta',{...summary,delta:hidden});
    write('response.reasoning_summary_text.done',{...summary,text:hidden});
    write('response.reasoning_summary_part.done',{...summary,part:reason.summary[0]});
    write('response.output_item.done',{output_index:0,item:reason});
  }
  write('response.output_item.added',{output_index:offset,item:{...item,status:'in_progress',content:[]}});
  write('response.content_part.added',{...at,part:{...part,text:''}});
  write('response.output_text.delta',{...at,delta:'first ',logprobs:[],obfuscation:secret});
  if(mode==='truncated'){res.end();return;}
  if(mode==='barrier')await new Promise(resolve=>{release=resolve;res.once('close',resolve);});
  if(res.destroyed)return;
  write('response.output_text.delta',{...at,delta:'中文',logprobs:[]});
  const final={...part,text:'first 中文'};
  write('response.output_text.done',{...at,text:final.text,logprobs:[]});
  write('response.content_part.done',{...at,part:final});
  const done={...item,status:'completed',content:[final]};
  write('response.output_item.done',{output_index:offset,item:done});
  write('response.completed',{response:{...response,status:'completed',output:xai?[reason,done]:[done],
    usage:{input_tokens:4,output_tokens:2,total_tokens:6,input_tokens_details:{cached_tokens:1},output_tokens_details:{reasoning_tokens:1}}}});
  res.end();
});
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
globalThis.fetch=(url,options)=>{
  assert.equal(url,xai?'https://api.x.ai/v1/responses':'https://api.openai.com/v1/responses');
  assert.equal(options.redirect,'manual');
  return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/responses',options);
};
const env='SIGILRAIL_PROVIDER_RESPONSES_FIXTURE';
const model=provider+'/fixture', withheld=provider+'/not-granted';
const savedEnv=Object.fromEntries([env,...Object.values(relayRootNames)].map(key=>[key,process.env[key]]));
const proceed=()=>{assert.equal(typeof release,'function');release();release=undefined;};
const clients = [];
const ownerHeaders=key=>({authorization:'Bearer '+key});
let dir, config, manager, gw, admin=token;
const origin=()=>'http://127.0.0.1:'+gw.address().port;
const clientAt=(key)=>new OpenAI({apiKey:key,baseURL:origin()+'/v1',maxRetries:0,fetch:nativeFetch});
const request=(path,key=admin,init={})=>nativeFetch(origin()+path,{...init,headers:{...init.headers,...ownerHeaders(key)}});
const ownerWrite=(path,body,key=admin,method='POST')=>request(path,key,
  {method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const mint=async()=>{
  const r=await ownerWrite('/api/v1/ai/keys',{models:[model],rpm:3,concurrency:1,ttlSeconds:120});
  assert.equal(r.status,201);
  const grant=await r.json();
  assert(/^sk-si-[A-Za-z0-9_-]+$/.test(grant.apiKey));
  assert.deepEqual(grant.key.models,[model]);
  return grant;
};
const retrieveUsage=async()=>{
  const response=await request('/api/v1/token-usage');
  assert.equal(response.status,200);
  return (await response.json()).events;
};
try {
  if(viaSI){
    dir=await mkdtemp(join(tmpdir(),'sigilrail-si-sdk-stream-'));
    process.env[relayRootNames.vault]=fixtureSecret();
    process.env[relayRootNames.issuance]=fixtureSecret();
    const provisioned=await provisionLocalModelRelay(join(dir,'relay'),[model,withheld]);
    admin=provisioned.issuerKey;manager=provisioned.managerKey;
    // This runner must not inherit deployment bind, auth or state overrides.
    config=validateConfig(JSON.parse(await readFile(provisioned.configPath,'utf8')));
    const usageFile=join(dir,'usage.sqlite');
    new TokenUsageLedger({enabled:true},usageFile).close();
    config={...config,port:0,logLevel:'error',tokenIntelligence:{enabled:true,sqlitePath:usageFile},
      modelHub:{...config.modelHub,[optIn]:true,
        [provider]:{...config.modelHub[provider],maxOutputTokens:128,timeoutMs:10000}}};
  } else {
    process.env[env]=secret;
    config={host:'127.0.0.1',port:0,servers:[],logLevel:'error',
      auth:{strategy:'api-key',apiKeys:[{name:'sdk',key:token}]},tokenIntelligence:{enabled:true},
      modelHub:{openaiCompatibleCatalog:true,openaiCompatibleInference:true,[optIn]:true,
        [provider]:{apiKeyEnv:env,clientIds:['key:sdk'],models:['fixture'],maxOutputTokens:128,timeoutMs:10000}}};
  }
  gw=new Gateway(config);
  await gw.start();
  if(viaSI){
    const status=await request('/api/v1/ai/credentials',manager);
    assert.equal(status.status,200);
    const {credentials}=await status.json();
    const slot=credentials.find(x=>x.provider===provider);
    assert(slot?.revision,'The Gateway must report the current managed slot revision');
    const body={expectedRevision:slot.revision,secret};
    assert.equal((await ownerWrite('/api/v1/ai/credentials/'+provider,body,admin,'PUT')).status,403);
    assert.equal((await ownerWrite('/api/v1/ai/credentials/'+provider,body,manager,'PUT')).status,200);
    clients.push(await mint(),await mint());
    assert(clients[0].apiKey!==clients[1].apiKey&&clients[0].key.id!==clients[1].key.id);
    assert.equal((await request('/api/v1/token-usage',clients[0].apiKey)).status,401);
    assert.equal(requests.length,0);
  }
  const baseURL=origin()+'/v1';
  const client=clientAt(viaSI?clients[0].apiKey:token);
  const define=alias=>({model:alias,input:prompt('must-not-dispatch'),stream:true,store:false});
  if(viaSI) {
    assert.deepEqual((await client.models.list()).data.map(x=>x.id),[model]);
    await assert.rejects(()=>client.responses.create(define(withheld)),error=>error.status===404);
  }
  const events=[];
  for await (const event of await client.responses.create({model,input:prompt('barrier'),stream:true,store:false})){
    events.push(event);
    if(event.type==='response.output_text.delta'&&event.delta==='first '){
      assert(!events.some(x=>x.type==='response.completed'));
      if(viaSI)await assert.rejects(()=>client.responses.create(define(model)),error=>error.status===429);
      proceed();
    }
  }
  assert.equal(events.at(-1).type,'response.completed');
  assert.equal(events.at(-1).response.usage.total_tokens,6);
  assert.equal(events.filter(x=>x.type==='response.output_text.delta').map(x=>x.delta).join(''),'first 中文');
  assert(!JSON.stringify(events).includes(secret));
  assert(!JSON.stringify(events).includes(hidden));
  const result=await client.responses.stream({model,input:prompt('helper'),store:false}).finalResponse();
  assert.equal(result.output_text,'first 中文');
  let error;
  try {
    for await(const event of await client.responses.create({model,input:prompt('truncated'),stream:true})){
      if(event.type==='error')error=event;
      assert.notEqual(event.type,'response.completed');
    }
  } catch(e){error=e;}
  assert.equal(error?.code,'provider_outcome_unknown');
  if(viaSI)await assert.rejects(()=>client.responses.create(define(model)),error=>error.status===429);
  assert.equal(requests.length,3);
  const py=spawn('python3',['-c',`
import os, openai
from openai import OpenAI
c = OpenAI(api_key=os.environ["SDK_KEY"], base_url=os.environ["SDK_BASE"], max_retries=0)
m = os.environ["SDK_MODEL"]
delegated = os.environ.get("SDK_SI_MODE") == "1"
parts = os.environ.get("SDK_PARTS_MODE") == "1"
dialogue = os.environ.get("SDK_DIALOGUE_MODE") == "1"
history = [
    {"role": "system", "content": "Fixture system text."},
    {"role": "user", "content": "Fixture prior question."},
    {"role": "assistant", "content": "Fixture earlier answer."},
] if dialogue else []
def prompt(mode):
    if not parts and not dialogue:
        return mode
    return [*history, {"role": "user", "type": "message", "content": [
        {"type": "input_text", "text": mode},
        {"type": "input_text", "text": " preserved 中文 "},
    ]}]
def refuse(model, status):
    try:
        c.responses.create(model=model, input=prompt("must-not-dispatch"), stream=True, store=False)
    except openai.APIStatusError as failure:
        assert failure.status_code == status
    else:
        raise AssertionError("This request should not be dispatched")
if delegated:
    assert [row.id for row in c.models.list()] == [m]
    refuse(os.environ["SDK_WITHHELD"], 404)
events = []
for event in c.responses.create(model=m, input=prompt("barrier"), stream=True, store=False):
    events.append(event)
    if event.type == "response.output_text.delta" and event.delta == "first ":
        assert not any(e.type == "response.completed" for e in events)
        if delegated:
            refuse(m, 429)
        print("first-delta", flush=True)
assert events[-1].type == "response.completed" and events[-1].response.usage.total_tokens == 6
assert "".join(e.delta for e in events if e.type == "response.output_text.delta") == "first 中文"
with c.responses.stream(model=m, input=prompt("helper"), store=False) as stream:
    assert stream.get_final_response().output_text == "first 中文"
truncated = list(c.responses.create(model=m, input=prompt("truncated"), stream=True))
assert truncated[-1].type == "error" and truncated[-1].code == "provider_outcome_unknown"
assert not any(e.type == "response.completed" for e in truncated)
if delegated:
    refuse(m, 429)
print("OpenAI Python SDK", openai.__version__)
`],{env:{PATH:process.env.PATH,PYTHONPATH:process.env.PYTHONPATH,SDK_BASE:baseURL,SDK_MODEL:model,SDK_WITHHELD:withheld,SDK_KEY:viaSI?clients[1].apiKey:token,SDK_SI_MODE:viaSI?'1':'0',SDK_PARTS_MODE:viaParts?'1':'0',SDK_DIALOGUE_MODE:viaDialogue?'1':'0'},
    stdio:['ignore','pipe','inherit'],timeout:30000});
  createInterface({input:py.stdout}).on('line',line=>line==='first-delta'?proceed():console.log(line));
  await new Promise((resolve,reject)=>{
    py.on('error',reject);py.on('exit',code=>code===0?resolve():reject(new Error('Python SDK failed: '+code)));
  });
  const expected=modes.map(prompt);
  assert.deepEqual(requests,[...expected,...expected]);
  const observations=await retrieveUsage();
  function verifyUsage(rows) {
    assert.equal(rows.length,6);
    assert(rows.every(x=>x.provider===provider));
    for(const text of [hidden,...history.map(turn=>turn.content)])assert(!JSON.stringify(rows).includes(text));
    assert.equal(new Set(rows.map(x=>x.attemptId)).size,6);
    assert.equal(rows.filter(x=>x.status==='success'&&x.totalTokens===6&&x.cost===null).length,4);
    assert.equal(rows.filter(x=>x.status==='unknown'&&x.totalTokens===null&&x.cost===null).length,2);
    if(viaSI) {
      for(const grant of clients) {
        const owned=rows.filter(x=>x.invocationSurface==='si-key'&&x.siKeyId===grant.key.id);
        assert.equal(owned.length,3);
        assert.equal(owned.filter(x=>x.status==='success').length,2);
        assert.equal(owned.filter(x=>x.status==='unknown').length,1);
      }
    }
  }
  verifyUsage(observations);
  if(viaSI) {
    for(const grant of clients){
      const revoked=await request('/api/v1/ai/keys/'+grant.key.id,admin,{method:'DELETE'});
      assert.equal(revoked.status,204);
      await assert.rejects(()=>clientAt(grant.apiKey).responses.create(define(model)),error=>error.status===401);
      if(grant===clients[0])assert.deepEqual((await clientAt(clients[1].apiKey).models.list()).data.map(x=>x.id),[model]);
    }
    await gw.stop();
    gw=new Gateway(config);
    await gw.start();
    verifyUsage(await retrieveUsage());
    for(const grant of clients)
      await assert.rejects(()=>clientAt(grant.apiKey).responses.create(define(model)),error=>error.status===401);
    assert.deepEqual(requests,[...expected,...expected]);
    console.log('Delegated SDK lane: managed provider key, two real model-scoped SI Keys, hidden alias and capacity refusals, six durable attributed attempts, revocations survive restart.');
  }
  console.log('Both official SDKs: first delta before upstream resumed, final text via helper, explicit incomplete stream error. Six controlled requests, no retries; four observed successes (6 tokens each), two unknown outcomes (null counts).');
} finally {
  release?.();
  globalThis.fetch=nativeFetch;
  fixture.closeAllConnections();
  await gw?.stop();
  await new Promise(resolve=>fixture.close(resolve));
  if(dir)await rm(dir,{recursive:true,force:true});
  for(const [key,value] of Object.entries(savedEnv)){
    if(value===undefined)delete process.env[key];
    else process.env[key]=value;
  }
}
