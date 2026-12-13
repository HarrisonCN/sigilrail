/** No supplier traffic. Build first; pass the separately installed OpenAI JS entry point and put python3 on PATH. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Gateway } from '../../dist/gateway/index.js';

const {default:OpenAI}=await import(pathToFileURL(process.argv[2]).href);
const nativeFetch=globalThis.fetch;
const secret='local-stream-credential-never-real';
const token='local-stream-gateway-bearer';
const requests=[];
let release;
const fixture=createServer(async(req,res)=>{
  let raw='';
  for await (const chunk of req) raw+=chunk;
  const body=JSON.parse(raw);
  assert.equal(req.headers.authorization,'Bearer '+secret);
  assert.equal(req.headers.accept,'text/event-stream');
  assert.deepEqual(body,{model:'fixture',input:body.input,stream:true,store:false,max_output_tokens:128});
  requests.push(body.input);
  res.writeHead(200,{'content-type':'text/event-stream'});
  let n=0;
  const write=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:n++,...data})+'\n\n');
  const response={id:'resp_internal',object:'response',model:'fixture',instructions:secret};
  const item={id:'msg_internal',type:'message',role:'assistant'};
  const part={type:'output_text',annotations:[],logprobs:[]};
  const at={output_index:0,content_index:0,item_id:item.id};
  write('response.created',{response:{...response,status:'in_progress',output:[]}});
  write('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',content:[]}});
  write('response.content_part.added',{...at,part:{...part,text:''}});
  write('response.output_text.delta',{...at,delta:'first ',logprobs:[],obfuscation:secret});
  if(body.input==='truncated'){res.end();return;}
  if(body.input==='barrier')await new Promise(resolve=>{release=resolve;res.once('close',resolve);});
  if(res.destroyed)return;
  write('response.output_text.delta',{...at,delta:'中文',logprobs:[]});
  const final={...part,text:'first 中文'};
  write('response.output_text.done',{...at,text:final.text,logprobs:[]});
  write('response.content_part.done',{...at,part:final});
  const done={...item,status:'completed',content:[final]};
  write('response.output_item.done',{output_index:0,item:done});
  write('response.completed',{response:{...response,status:'completed',output:[done],
    usage:{input_tokens:4,output_tokens:2,total_tokens:6,input_tokens_details:{cached_tokens:1},output_tokens_details:{reasoning_tokens:1}}}});
  res.end();
});
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
globalThis.fetch=(url,options)=>{
  assert.equal(url,'https://api.openai.com/v1/responses');
  assert.equal(options.redirect,'manual');
  return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/responses',options);
};
const env='SIGILRAIL_PROVIDER_RESPONSES_FIXTURE';
process.env[env]=secret;
const model='openai/fixture';
const gw=new Gateway({host:'127.0.0.1',port:0,servers:[],logLevel:'error',
  auth:{strategy:'api-key',apiKeys:[{name:'sdk',key:token}]},tokenIntelligence:{enabled:true},
  modelHub:{openaiCompatibleCatalog:true,openaiCompatibleInference:true,openaiResponsesStreaming:true,
    openai:{apiKeyEnv:env,clientIds:['key:sdk'],models:['fixture'],maxOutputTokens:128,timeoutMs:5000}}});
const proceed=()=>{assert.equal(typeof release,'function');release();release=undefined;};
try {
  await gw.start();
  const baseURL='http://127.0.0.1:'+gw.address().port+'/v1';
  const client=new OpenAI({apiKey:token,baseURL,maxRetries:0,fetch:nativeFetch});
  const events=[];
  for await (const event of await client.responses.create({model,input:'barrier',stream:true,store:false})){
    events.push(event);
    if(event.type==='response.output_text.delta'&&event.delta==='first ')proceed();
  }
  assert.equal(events.at(-1).type,'response.completed');
  assert.equal(events.at(-1).response.usage.total_tokens,6);
  assert.equal(events.filter(x=>x.type==='response.output_text.delta').map(x=>x.delta).join(''),'first 中文');
  assert(!JSON.stringify(events).includes(secret));
  const result=await client.responses.stream({model,input:'helper',store:false}).finalResponse();
  assert.equal(result.output_text,'first 中文');
  let error;
  try {
    for await(const event of await client.responses.create({model,input:'truncated',stream:true})){
      if(event.type==='error')error=event;
      assert.notEqual(event.type,'response.completed');
    }
  } catch(e){error=e;}
  assert.equal(error?.code,'provider_outcome_unknown');
  assert.equal(requests.length,3);
  const py=spawn('python3',['-c',`
import os, openai
from openai import OpenAI
c = OpenAI(api_key=os.environ["SDK_KEY"], base_url=os.environ["SDK_BASE"], max_retries=0)
m = "openai/fixture"
events = []
for event in c.responses.create(model=m, input="barrier", stream=True, store=False):
    events.append(event)
    if event.type == "response.output_text.delta" and event.delta == "first ":
        print("first-delta", flush=True)
assert events[-1].type == "response.completed" and events[-1].response.usage.total_tokens == 6
assert "".join(e.delta for e in events if e.type == "response.output_text.delta") == "first 中文"
with c.responses.stream(model=m, input="helper", store=False) as stream:
    assert stream.get_final_response().output_text == "first 中文"
truncated = list(c.responses.create(model=m, input="truncated", stream=True))
assert truncated[-1].type == "error" and truncated[-1].code == "provider_outcome_unknown"
assert not any(e.type == "response.completed" for e in truncated)
print("OpenAI Python SDK", openai.__version__)
`],{env:{PATH:process.env.PATH,PYTHONPATH:process.env.PYTHONPATH,SDK_BASE:baseURL,SDK_KEY:token},
    stdio:['ignore','pipe','inherit'],timeout:30000});
  createInterface({input:py.stdout}).on('line',line=>line==='first-delta'?proceed():console.log(line));
  await new Promise((resolve,reject)=>{
    py.on('error',reject);py.on('exit',code=>code===0?resolve():reject(new Error('Python SDK failed: '+code)));
  });
  const expected=['barrier','helper','truncated'];
  assert.deepEqual(requests,[...expected,...expected]);
  const ledger=await nativeFetch(baseURL.replace('/v1','/api/v1/token-usage'),{headers:{authorization:'Bearer '+token}});
  assert.equal(ledger.status,200);
  const {events:observations}=await ledger.json();
  assert.equal(observations.length,6);
  assert.equal(new Set(observations.map(x=>x.attemptId)).size,6);
  assert.equal(observations.filter(x=>x.status==='success'&&x.totalTokens===6&&x.cost===null).length,4);
  assert.equal(observations.filter(x=>x.status==='unknown'&&x.totalTokens===null&&x.cost===null).length,2);
  console.log('Both official SDKs: first delta before upstream resumed, final text via helper, explicit incomplete stream error. Six controlled requests, no retries; four observed successes (6 tokens each), two unknown outcomes (null counts).');
} finally {
  release?.();
  globalThis.fetch=nativeFetch;
  fixture.closeAllConnections();
  await gw.stop();
  await new Promise(resolve=>fixture.close(resolve));
}
