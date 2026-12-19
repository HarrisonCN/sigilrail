/** Run after npm run build. Requires official openai SDKs installed separately.
 * Pass the JS package's absolute entry file; use PYTHONPATH for the Python package.
 * The upstream is a real local HTTP fixture. Never call a vendor from this script.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Gateway } from '../../dist/gateway/index.js';

const sdkPath = process.argv[2];
if (!sdkPath) throw new Error('Provide the separately installed OpenAI JS SDK entry file');
const {default:OpenAI} = await import(pathToFileURL(sdkPath).href);
const mode=process.argv[3];
const parts=mode==='--text-parts', dialogue=parts||mode==='--dialogue';
if ((mode!==undefined&&!dialogue)||process.argv.length>4) throw new Error('Unexpected SDK smoke argument');
const nativeFetch = globalThis.fetch;
const requests = [];
const fixture = createServer(async (req,res) => {
  let chunks = '';
  for await (const chunk of req) chunks += chunk;
  requests.push({url:req.url,key:req.headers.authorization,payload:JSON.parse(chunks)});
  const body = requests.at(-1).payload;
  if (body.input === 'ambiguous' || body.instructions === 'ambiguous') return req.socket.destroy();
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify({object:'response', status:'completed',model:'fixture',
    output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'fixture answer'}]}],
    usage:{input_tokens:3,output_tokens:2,total_tokens:5,
      input_tokens_details:{cached_tokens:1},output_tokens_details:{reasoning_tokens:1}}}));
});
await new Promise(resolve => fixture.listen(0,'127.0.0.1',resolve));
globalThis.fetch = (url, opts) => {
  assert.equal(url,'https://api.openai.com/v1/responses','unexpected outgoing destination');
  return nativeFetch('http://127.0.0.1:'+fixture.address().port+'/responses',opts);
};
const envName = 'SIGILRAIL_PROVIDER_OMNIGATE_SMOKE';
process.env[envName] = 'local-fixture-credential-never-real';
const key = 'local-fixture-gateway-key';
const gateway = new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],
  auth:{strategy:'api-key',apiKeys:[{name:'sdk-test',key}]},
  modelHub:{openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    openai:{apiKeyEnv:envName,models:['fixture'],clientIds:['key:sdk-test']}}});
try {
  await gateway.start();
  const baseURL = 'http://127.0.0.1:'+gateway.address().port+'/v1';
  const client = new OpenAI({apiKey:key,baseURL,fetch:nativeFetch});
  const model = 'openai/fixture';
  assert.equal((await client.models.list()).data[0].id,model);
  const instructions = 'Use a short answer.';
  const turns = [{role:'user',content:'A'}, {role:'assistant',content:'B'}, {role:'user',content:'C'}];
  const messages = dialogue ? [{role:'system',content:instructions},...turns] : [{role:'user',content:'hi'}];
  const c = await client.chat.completions.create({model,messages});
  assert.equal(c.choices[0].message.content,'fixture answer');
  assert.equal(c.usage.total_tokens,5);
  const typed = [{role:'user',type:'message',content:[{type:'input_text',text:'A'},{type:'input_text',text:'中文'}]},
    turns[1],turns[2]];
  const response = dialogue ? {model,input:parts?typed:turns,instructions} : {model,input:'hi'};
  assert.equal((await client.responses.create(response)).output_text,'fixture answer');
  const ambiguous = dialogue ? {input:turns,instructions:'ambiguous'} : {input:'ambiguous'};
  await assert.rejects(client.responses.create({model,...ambiguous}), e => e.status===502 && e.code==='provider_outcome_unknown');
  assert.equal(requests.length,3,'JS SDK unexpectedly retried');
  const loopbackEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(http|https|all|no)_proxy$/i.test(name)));
  const py = spawn('python3',['-c',`
import os, openai
from openai import OpenAI
c = OpenAI(base_url=os.environ["SDK_BASE"], api_key=os.environ["SDK_KEY"])
m = "openai/fixture"
assert c.models.list().data[0].id == m
dialogue = os.environ["SDK_DIALOGUE"] == "1"
parts = os.environ["SDK_PARTS"] == "1"
instructions = "Use a short answer."
turns = [{"role":"user","content":"A"}, {"role":"assistant","content":"B"}, {"role":"user","content":"C"}]
messages = [{"role":"system","content":instructions}, *turns] if dialogue else [{"role":"user","content":"hi"}]
r = c.chat.completions.create(model=m, messages=messages)
assert r.choices[0].message.content == "fixture answer"
assert r.usage.total_tokens == 5
typed = [{"role":"user","type":"message","content":[{"type":"input_text","text":"A"},{"type":"input_text","text":"中文"}]},
         turns[1], turns[2]]
response = {"input":typed if parts else turns, "instructions":instructions} if dialogue else {"input":"hi"}
assert c.responses.create(model=m, **response).output_text == "fixture answer"
try:
    ambiguous = {"input":turns, "instructions":"ambiguous"} if dialogue else {"input":"ambiguous"}
    c.responses.create(model=m, **ambiguous)
except openai.APIStatusError as e:
    assert e.status_code == 502 and e.code == "provider_outcome_unknown"
else:
    raise AssertionError("ambiguous response unexpectedly succeeded")
print("OpenAI Python SDK", openai.__version__)
`],{env:{...loopbackEnv,SDK_BASE:baseURL,SDK_KEY:key,SDK_DIALOGUE:dialogue?"1":"0",SDK_PARTS:parts?"1":"0"},stdio:'inherit'});
  await new Promise((resolve,reject)=>{
    py.on('error',reject); py.on('exit',code=>code===0 ? resolve() : reject(new Error('Python SDK failed: '+code)));
  });
  assert.equal(requests.length,6,'Python SDK unexpectedly retried');
  assert(requests.every(r=>r.key==='Bearer '+process.env[envName] && r.payload.model==='fixture' && r.payload.store===false));
  const settings = {model:'fixture',max_output_tokens:1024,store:false};
  const expected = [
    {...settings,input:dialogue ? messages : 'hi'},
    {...settings,input:dialogue ? parts?typed:turns : 'hi',...(dialogue ? {instructions} : {})},
    {...settings,...ambiguous},
  ];
  assert.deepEqual(requests.map(r=>r.payload), [...expected,...expected]);
  console.log('Both SDKs ('+(parts?'OpenAI ordered text parts':dialogue?'OpenAI dialogue':'single turn')+'): list, Chat, Responses and ambiguous outcome; 6 actual fixture requests, no retry.');
} finally {
  globalThis.fetch = nativeFetch;
  await gateway.stop();
  await new Promise(resolve=>fixture.close(resolve));
}
