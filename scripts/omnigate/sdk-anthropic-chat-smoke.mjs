/** Build first, then pass the official OpenAI JS entry file and put the official Python SDK on PYTHONPATH. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { Gateway } from '../../dist/gateway/index.js';
import { validateConfig } from '../../dist/config/loader.js';
import { TokenUsageLedger } from '../../dist/observability/token-usage.js';
import { provisionLocalModelRelay, relayRootNames } from '../../dist/setup/local-model-relay.js';

const [entry,mode,...extra]=process.argv.slice(2);
assert(entry&&!extra.length&&(mode===undefined||mode==='--gemini-dashboard-templates'||mode==='--anthropic-chat-parts'||mode==='--gemini-chat-parts'||mode==='--anthropic-chat-limit'||mode==='--gemini-chat-limit'||mode==='--stream'||mode==='--anthropic-dialogue-stream'||mode==='--anthropic-responses-dialogue'||mode==='--anthropic-responses-parts'||mode==='--anthropic-responses-limit'||mode==='--gemini-stream'||mode==='--gemini-dialogue'||mode==='--gemini-responses-dialogue'||mode==='--gemini-responses-parts'||mode==='--gemini-responses-limit'||mode==='--gemini-dialogue-stream'||mode==='--deepseek-stream'||mode==='--deepseek-dialogue-stream'||mode==='--moonshot-stream'||mode==='--qwen-stream'||mode==='--qwen-dialogue-stream'||mode==='--zai-stream'),
  'Pass the official OpenAI JavaScript SDK entry file [--gemini-dashboard-templates|--anthropic-chat-parts|--gemini-chat-parts|--anthropic-chat-limit|--gemini-chat-limit|--stream|--anthropic-dialogue-stream|--anthropic-responses-dialogue|--anthropic-responses-parts|--anthropic-responses-limit|--gemini-stream|--gemini-dialogue|--gemini-responses-dialogue|--gemini-responses-parts|--gemini-responses-limit|--gemini-dialogue-stream|--deepseek-stream|--deepseek-dialogue-stream|--moonshot-stream|--qwen-stream|--qwen-dialogue-stream|--zai-stream]');
const sdkTemplates=mode==='--gemini-dashboard-templates';
const deepseekDialogueStream=mode==='--deepseek-dialogue-stream';
const qwenDialogueStream=mode==='--qwen-dialogue-stream';
const nonThinkingDialogue=deepseekDialogueStream||qwenDialogueStream;
const dialogueStream=mode==='--gemini-dialogue-stream'||mode==='--anthropic-dialogue-stream'||nonThinkingDialogue;
const responsesParts=mode==='--gemini-responses-parts'||mode==='--anthropic-responses-parts';
const responsesLimit=mode==='--gemini-responses-limit'||mode==='--anthropic-responses-limit';
const chatParts=mode==='--anthropic-chat-parts'||mode==='--gemini-chat-parts';
const chatLimit=chatParts||mode==='--anthropic-chat-limit'||mode==='--gemini-chat-limit';
const explicitLimit=responsesLimit||chatLimit;
const responsesDialogue=responsesParts||responsesLimit||mode==='--gemini-responses-dialogue'||mode==='--anthropic-responses-dialogue';
const streaming=mode!==undefined&&!sdkTemplates&&mode!=='--gemini-dialogue'&&!responsesDialogue&&!chatLimit, gemini=sdkTemplates||mode==='--gemini-chat-parts'||mode==='--gemini-chat-limit'||mode==='--gemini-stream'||mode==='--gemini-dialogue'||mode==='--gemini-responses-dialogue'||mode==='--gemini-responses-parts'||mode==='--gemini-responses-limit'||mode==='--gemini-dialogue-stream', deepseek=mode==='--deepseek-stream'||deepseekDialogueStream, moonshot=mode==='--moonshot-stream', qwen=mode==='--qwen-stream'||qwenDialogueStream, zai=mode==='--zai-stream';
const provider=zai?'zai':qwen?'qwen':moonshot?'moonshot':deepseek?'deepseek':gemini?'gemini':'anthropic';
const providerModel=zai?'fixture-glm':qwen?(qwenDialogueStream?'qwen-plus':'fixture-qwen'):moonshot?'fixture-kimi':deepseek?(deepseekDialogueStream?'deepseek-flash':'fixture-deepseek'):gemini?'fixture-gemini':'fixture-claude';
const generatedText=zai?'GLM fixture':qwen?'Qwen fixture':moonshot?'Kimi fixture':deepseek?'DeepSeek fixture':gemini?'Gemini fixture':'Anthropic fixture';
const privateReasoning='fixture-reasoning-not-for-clients';
const {default:OpenAI}=await import(pathToFileURL(entry).href);
const nativeFetch=globalThis.fetch;
const secret=()=>randomBytes(32).toString('base64url');
const keys={[provider]:secret(),openai:secret()};
const allowed=[provider+'/'+providerModel,'openai/fixture-gpt'], withheld=provider+'/'+(deepseekDialogueStream?'deepseek-v4-pro':qwenDialogueStream?'qwen-plus-2025-12-01':'not-granted');
const fixed=zai?'https://api.z.ai/api/paas/v4/chat/completions'
  :qwen?'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
  :moonshot?'https://api.moonshot.ai/v1/chat/completions':deepseek?'https://api.deepseek.com/chat/completions'
  :gemini?'https://generativelanguage.googleapis.com/v1beta/models/fixture-gemini:'+(streaming?'streamGenerateContent?alt=sse':'generateContent')
    :'https://api.anthropic.com/v1/messages';
const upstream=new Map([[fixed,'/'+provider],['https://api.openai.com/v1/responses','/openai']]);
const turns=[{role:'user',content:' One colour. '},{role:'assistant',content:'Teal.'},{role:'user',content:'它的色值？'}];
const extraPart=' 保留文本边界。';
const chunks=turn=>(responsesParts||chatParts)&&turn.role==='user'?[turn.content,extraPart]:[turn.content];
const responsesInput=history=>responsesParts?history.map(turn=>turn.role==='user'?
  {role:'user',type:'message',content:chunks(turn).map(text=>({type:'input_text',text}))}:turn):history;
const chatInput=history=>chatParts?history.map(turn=>turn.role==='user'?
  {role:'user',content:chunks(turn).map(text=>({type:'text',text}))}:turn):history;
const qwenHistory=qwenDialogueStream?Array.from({length:7},(_,i)=>[
  {role:'user',content:i===0?'界'.repeat(2800):'Earlier user '+i},
  {role:'assistant',content:'Earlier assistant '+i},
]).flat():[];
const messages=system=>streaming&&!dialogueStream?[{role:'user',content:system}]
  :[{role:'system',content:system},...qwenHistory,...turns];
const requests=[];
const server=createServer(async(req,res)=>{
  let raw='';
  for await (const chunk of req) raw+=chunk;
  const body=JSON.parse(raw);
  requests.push({path:req.url,auth:req.headers.authorization,credential:req.headers['x-api-key'],
    googleCredential:req.headers['x-goog-api-key'],version:req.headers['anthropic-version'],body});
  if(req.url==='/deepseek'||req.url==='/moonshot'||req.url==='/qwen'||req.url==='/zai'){
    const base={model:providerModel,id:'local_'+provider+'_fixture',
      ...(zai?{}:{object:'chat.completion.chunk'})};
    const event=event=>'data: '+JSON.stringify({...base,...event})+'\n\n';
    const frame=(delta,finish_reason=null,usage)=>event({choices:[{index:0,finish_reason,
      delta:qwen?{function_call:null,tool_calls:null,refusal:null,...delta}:delta}],usage});
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(frame({role:'assistant'}));
    if(!nonThinkingDialogue)res.write(frame({reasoning_content:privateReasoning}));
    res.write(frame({content:generatedText}));
    const usage={prompt_tokens:7,completion_tokens:3,total_tokens:10,...(!nonThinkingDialogue?{completion_tokens_details:{reasoning_tokens:1}}:{}),
      ...(moonshot?{cached_tokens:2,prompt_tokens_details:{cached_tokens:2,cache_write_tokens:1}}:qwen||zai?{prompt_tokens_details:{cached_tokens:2}}:{prompt_cache_hit_tokens:2})};
    const ending=moonshot||qwen?frame({},'stop')+event({choices:[],usage}):frame(zai?{role:'assistant',content:''}:{},'stop',usage);
    if(body.messages?.[0]?.content==='unknown fixture')return res.end(ending);
    return res.end(ending+'data: [DONE]\n\n');
  }
  if(req.url==='/gemini'){
    if(!streaming){
      if(body.systemInstruction?.parts?.[0]?.text==='unknown fixture')return req.socket.destroy();
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
        modelVersion:providerModel,candidates:[{finishReason:'STOP',content:{role:'model',parts:[
          {text:privateReasoning,thought:true},{text:generatedText},
        ]}}],usageMetadata:{promptTokenCount:7,candidatesTokenCount:2,thoughtsTokenCount:1,cachedContentTokenCount:2,totalTokenCount:10},
      }));
    }
    const common={responseId:'fixture-response',modelVersion:providerModel};
    const frame=(candidate,usageMetadata)=>'data: '+JSON.stringify({...common,candidates:[candidate],usageMetadata})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(frame({content:{role:'model',parts:[{text:generatedText}]}},{totalTokenCount:30}));
    if((body.systemInstruction?.parts?.[0]?.text ?? body.contents?.[0]?.parts?.[0]?.text)==='unknown fixture')return res.end();
    return res.end(frame({index:0,finishReason:'STOP'},{promptTokenCount:7,candidatesTokenCount:2,
      thoughtsTokenCount:1,cachedContentTokenCount:2,totalTokenCount:10}));
  }
  if(req.url==='/anthropic'&&body.stream===true){
    const frame=(type,fields={})=>'event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(frame('message_start',{message:{id:'msg_fixture',type:'message',role:'assistant',content:[],
      model:body.model,stop_reason:null,usage:{input_tokens:4,cache_read_input_tokens:2,cache_creation_input_tokens:3,output_tokens:1}}}));
    res.write(frame('content_block_start',{index:0,content_block:{type:'text',text:''}}));
    res.write(frame('content_block_delta',{index:0,delta:{type:'text_delta',text:'Anthropic fixture'}}));
    if((body.system??body.messages[0].content)==='unknown fixture')return res.end();
    return res.end(frame('content_block_stop',{index:0})+
      frame('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}})+frame('message_stop'));
  }
  if(body.system==='unknown fixture') return req.socket.destroy();
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify(req.url==='/anthropic'
    ? {type:'message',role:'assistant',model:'fixture-claude',stop_reason:'end_turn',content:[{type:'text',text:'Anthropic fixture'}],
      usage:{input_tokens:4,cache_read_input_tokens:2,cache_creation_input_tokens:3,output_tokens:1}}
    : {object:'response',model:'fixture-gpt',status:'completed',output:[{type:'message',role:'assistant',
      content:[{type:'output_text',text:'OpenAI fixture'}]}],usage:{input_tokens:4,output_tokens:2,total_tokens:6}}));
});
const saved=Object.fromEntries(Object.values(relayRootNames).map(k=>[k,process.env[k]]));
let dir, gateway;
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  globalThis.fetch=(endpoint,init)=>{
    assert(upstream.has(endpoint),'Provider destination must be one of the two fixed endpoints');
    assert.equal(init.redirect,'manual');
    return nativeFetch('http://127.0.0.1:'+server.address().port+upstream.get(endpoint),init);
  };
  dir=await mkdtemp(join(await realpath(tmpdir()),'sigilrail-anthropic-chat-sdk-'));
  for(const name of Object.values(relayRootNames)) process.env[name]=secret();
  const provision=await provisionLocalModelRelay(join(dir,'relay'),[...allowed,withheld]);
  const {issuerKey,managerKey}=provision;
  const config=validateConfig(JSON.parse(await readFile(provision.configPath,'utf8')));
  const usageFile=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},usageFile).close();
  const fixtureConfig={...config,port:0,logLevel:'error',tokenIntelligence:{enabled:true,sqlitePath:usageFile},
    modelHub:{...config.modelHub,...(streaming?{[provider+'ChatStreaming']:true}:{})}};
  gateway=new Gateway(fixtureConfig);
  await gateway.start();
  const origin=()=>'http://127.0.0.1:'+gateway.address().port;
  const send=(path,key,init={})=>nativeFetch(origin()+path,{...init,headers:{authorization:'Bearer '+key,...init.headers}});
  const write=(path,key,method,body)=>send(path,key,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const slots=await send('/api/v1/ai/credentials',managerKey);
  assert.equal(slots.status,200);
  const creds=(await slots.json()).credentials;
  assert.deepEqual(creds.map(row=>row.provider).sort(),Object.keys(keys).sort());
  for(const row of creds){
    const set=await write('/api/v1/ai/credentials/'+row.provider,managerKey,'PUT',{secret:keys[row.provider],expectedRevision:row.revision});
    assert.equal(set.status,200);
  }
  const issued=await write('/api/v1/ai/keys',issuerKey,'POST',{models:allowed,rpm:6,concurrency:1,ttlSeconds:240,...(explicitLimit||sdkTemplates?{maxOutputTokens:64}:{})});
  assert.equal(issued.status,201);
  const grant=await issued.json();
  assert.match(grant.apiKey,/^sk-si-[A-Za-z0-9_-]+$/);
  const client=new OpenAI({apiKey:grant.apiKey,baseURL:origin()+'/v1',fetch:nativeFetch});
  if(sdkTemplates){
    // Exercise the exact sample generator from the checked-in Dashboard, using
    // real SDK processes and the already scoped local Gateway, never a cloud SDK key.
    assert.deepEqual((await client.models.list()).data.map(row=>row.id).sort(),[...allowed].sort());
    // Recover the same persisted key and its scope, rather than issuing another.
    await gateway.stop();gateway=new Gateway(fixtureConfig);await gateway.start();
    const recovered=new OpenAI({apiKey:grant.apiKey,baseURL:origin()+'/v1',fetch:nativeFetch,maxRetries:0});
    assert.deepEqual((await recovered.models.list()).data.map(row=>row.id).sort(),[...allowed].sort());
    const html=await readFile(new URL('../../dashboard/index.html',import.meta.url),'utf8');
    const template=runInNewContext(html.slice(html.indexOf('function ukSdkInferenceTemplate('),html.indexOf('function ukExport()'))+';ukSdkInferenceTemplate');
    const run=async(format,alias)=>{
      const sample=template(format,origin()+'/v1',alias);
      assert(!sample.includes(grant.apiKey));
      const python=format.startsWith('Python');
      return new Promise((ok,fail)=>{
        const child=spawn(python?'python3':'node',python?['-']:['--input-type=module','-'],{
          cwd:dirname(resolve(entry)),env:{PATH:process.env.PATH,PYTHONPATH:process.env.PYTHONPATH,SIGILRAIL_SI_KEY:grant.apiKey},
          stdio:['pipe','pipe','pipe'],timeout:40000});
        let stdout='',stderr='';
        child.stdout.setEncoding('utf8').on('data',data=>stdout+=data);
        child.stderr.setEncoding('utf8').on('data',data=>stderr+=data);
        child.on('error',fail);child.stdin.on('error',fail);
        child.on('close',code=>ok({code,stdout,stderr}));
        child.stdin.end(sample);
      });
    };
    const plan=[['Python Responses',allowed[0]],['Python Chat Completions',allowed[1]],
      ['TypeScript Responses',allowed[1]],['TypeScript Chat Completions',allowed[0]]];
    for(const [format,alias] of plan){
      const result=await run(format,alias);
      assert.equal(result.code,0,'Generated SDK example failed: '+format+' '+result.stderr);
      assert.equal(result.stdout.trim(),alias===allowed[0]?generatedText:'OpenAI fixture');
    }
    const prompt='Reply with the word OK only.';
    const g={path:'/gemini',auth:undefined,credential:undefined,googleCredential:keys.gemini,version:undefined,
      body:{contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{maxOutputTokens:16,candidateCount:1}}};
    const o={path:'/openai',auth:'Bearer '+keys.openai,credential:undefined,googleCredential:undefined,version:undefined,
      body:{model:'fixture-gpt',max_output_tokens:16,input:prompt,store:false}};
    assert.deepEqual(requests,[g,o,o,g]);
    assert.equal((await send('/api/v1/ai/keys/'+grant.key.id,issuerKey,{method:'DELETE'})).status,204);
    await gateway.stop();gateway=new Gateway(fixtureConfig);await gateway.start();
    const revoked=await run('Python Responses',allowed[0]);
    assert.notEqual(revoked.code,0);assert.match(revoked.stderr,/401|invalid-model-api-key/);
    assert.deepEqual(requests,[g,o,o,g]);
    const read=await send('/api/v1/token-usage',issuerKey);assert.equal(read.status,200);
    const {events}=await read.json();
    assert.equal(events.length,4);assert.equal(new Set(events.map(row=>row.attemptId)).size,4);
    assert(events.every(row=>row.siKeyId===grant.key.id&&row.invocationSurface==='si-key'&&row.status==='success'&&row.cost===null));
    assert.equal(events.filter(row=>row.provider==='gemini'&&row.totalTokens===10).length,2);
    assert.equal(events.filter(row=>row.provider==='openai'&&row.totalTokens===6).length,2);
    console.log('Four generated Dashboard SDK examples: exact Python and JS requests through the same persisted SI Key after restart to two controlled providers, four durable observations, 16-token native limit, revoked key refused after restart.');
  } else {
  const create=async(model,content,limit=explicitLimit?32:undefined)=>{
    if(responsesDialogue){
      const target=model.startsWith(provider+'/');
      const result=await client.responses.create({model,store:false,...(limit===undefined?{}:{max_output_tokens:limit}),...(target?
        {input:responsesInput(content.slice(1)),instructions:content[0].content}:{input:content[0].content})});
      assert.equal(result.object,'response');assert.equal(result.status,'completed');
      if(limit!==undefined)assert.equal(result.max_output_tokens,limit);
      assert(!JSON.stringify(result).includes(privateReasoning));
      return {model:result.model,choices:[{message:{content:result.output_text}}],usage:{total_tokens:result.usage.total_tokens,
        prompt_tokens_details:result.usage.input_tokens_details}};
    }
    if(!streaming||!model.startsWith(provider+'/'))return client.chat.completions.create({model,messages:chatInput(content),
      ...(chatLimit&&limit!==undefined?{[model.startsWith('openai/')?'max_completion_tokens':'max_tokens']:limit}:{})});
    const events=[];
    for await(const chunk of await client.chat.completions.create({model,messages:content,
      stream:true,stream_options:{include_usage:true}}))events.push(chunk);
    assert(events.some(e=>e.choices[0]?.finish_reason==='stop'));
    assert(!JSON.stringify(events).includes(privateReasoning));
    return {model:events[0].model,choices:[{message:{content:events.map(e=>e.choices[0]?.delta.content??'').join('')}}],
      usage:events.at(-1).usage};
  };
  assert.deepEqual((await client.models.list()).data.map(row=>row.id).sort(),[...allowed].sort());
  await assert.rejects(create(withheld,messages('not authorized')),e=>e.status===404);
  if(explicitLimit)await assert.rejects(create(allowed[0],messages('outside output limit'),65),
    e=>e.status===400&&e.code==='model_output_limit_exceeds_policy');
  assert.equal(requests.length,0);
  const anthropic=await create(allowed[0],messages('Reply briefly.'));
  assert.equal(anthropic.model,allowed[0]);
  assert.equal(anthropic.choices[0].message.content,generatedText);
  assert.equal(anthropic.usage.total_tokens,10);
  assert.equal(anthropic.usage.prompt_tokens_details.cached_tokens,2);
  assert.equal((await create(allowed[1],[turns[0]])).choices[0].message.content,'OpenAI fixture');
  await assert.rejects(create(allowed[0],messages('unknown fixture')),e=>
    e.code==='provider_outcome_unknown'&&(streaming ? e.status===undefined : e.status===502));
  assert.equal(requests.length,3,'Unexpected upstream retry by JS SDK');

  const py=spawn('python3',['-c',[
    'import os, openai\nfrom openai import OpenAI',
    'c=OpenAI(base_url=os.environ["SDK_BASE"],api_key=os.environ["SDK_KEY"])',
    'a,o=os.environ["SDK_MODEL"],"openai/fixture-gpt"',
    'provider,expected=os.environ["SDK_PROVIDER"],os.environ["SDK_OUTPUT"]',
    'turns=[{"role":"user","content":" One colour. "},{"role":"assistant","content":"Teal."},{"role":"user","content":"它的色值？"}]',
    'stream=os.environ["SDK_STREAM"]=="1"',
    'responses_mode=os.environ["SDK_RESPONSES"]=="1"',
    'parts_mode=os.environ["SDK_RESPONSES_PARTS"]=="1"',
    'chat_parts_mode=os.environ["SDK_CHAT_PARTS"]=="1"',
    'limit_mode=os.environ["SDK_EXPLICIT_LIMIT"]=="1"',
    'def response_input(history):\n return [({"role":"user","type":"message","content":[{"type":"input_text","text":t} for t in (turn["content"]," 保留文本边界。")]} if turn["role"]=="user" else turn) for turn in history] if parts_mode else history',
    'def chat_input(history):\n return [({"role":"user","content":[{"type":"text","text":t} for t in (turn["content"]," 保留文本边界。")]} if turn["role"]=="user" else turn) for turn in history] if chat_parts_mode else history',
    'def chat(model,messages,limit=32 if limit_mode else None):\n if responses_mode:\n  from types import SimpleNamespace as N\n  r=c.responses.create(model=model,store=False,**({"max_output_tokens":limit} if limit is not None else {}),**({"input":response_input(messages[1:]),"instructions":messages[0]["content"]} if model.startswith(provider+"/") else {"input":messages[0]["content"]}))\n  assert r.object=="response" and r.status=="completed"\n  if limit is not None: assert r.max_output_tokens==limit\n  return N(model=r.model,choices=[N(message=N(content=r.output_text))],usage=r.usage)\n if not stream or not model.startswith(provider+"/"): return c.chat.completions.create(model=model,messages=chat_input(messages),**({("max_completion_tokens" if model.startswith("openai/") else "max_tokens"):limit} if limit is not None else {}))\n events=list(c.chat.completions.create(model=model,messages=messages,stream=True,stream_options={"include_usage":True}))\n assert any(e.choices and e.choices[0].finish_reason=="stop" for e in events)\n from types import SimpleNamespace as N\n text="".join(e.choices[0].delta.content or "" for e in events if e.choices)\n return N(model=events[0].model,choices=[N(message=N(content=text))],usage=events[-1].usage)',
    'use_history=os.environ["SDK_HISTORY"]=="1"',
    'prefix=[row for i in range(7) for row in ({"role":"user","content":"界"*2800 if i==0 else f"Earlier user {i}"},{"role":"assistant","content":f"Earlier assistant {i}"})] if provider=="qwen" and use_history else []',
    'def history(system): return [{"role":"user","content":system}] if stream and not use_history else [{"role":"system","content":system},*prefix,*turns]',
    'def refusal(model, messages, status, code):\n try: chat(model,messages)\n except openai.APIError as failure:\n  assert failure.code==code\n  assert getattr(failure,"status_code",None)==(None if stream and status==502 else status)\n else: raise AssertionError("Expected refusal")',
    'assert sorted(row.id for row in c.models.list().data)==sorted([a,o])',
    'refusal(os.environ["SDK_WITHHELD"],history("not authorized"),404,"model_not_found")',
    'if limit_mode:\n try: chat(a,history("outside output limit"),65)\n except openai.APIError as failure:\n  assert failure.status_code==400 and failure.code=="model_output_limit_exceeds_policy"\n else: raise AssertionError("Expected output limit refusal")',
    'r=chat(a,history("Reply briefly."))',
    'assert r.model==a and r.choices[0].message.content==expected and r.usage.total_tokens==10',
    'assert chat(o,[turns[0]]).choices[0].message.content=="OpenAI fixture"',
    'refusal(a,history("unknown fixture"),502,"provider_outcome_unknown")',
    'print("OpenAI Python SDK",openai.__version__)',
  ].join('\n')],{env:{PATH:process.env.PATH,PYTHONPATH:process.env.PYTHONPATH,SDK_BASE:origin()+'/v1',SDK_KEY:grant.apiKey,SDK_STREAM:streaming?'1':'0',SDK_RESPONSES:responsesDialogue?'1':'0',SDK_RESPONSES_PARTS:responsesParts?'1':'0',SDK_CHAT_PARTS:chatParts?'1':'0',SDK_EXPLICIT_LIMIT:explicitLimit?'1':'0',SDK_HISTORY:dialogueStream?'1':'0',
    SDK_MODEL:allowed[0],SDK_WITHHELD:withheld,SDK_PROVIDER:provider,SDK_OUTPUT:generatedText},
    stdio:'inherit',timeout:30000});
  await new Promise((ok,fail)=>{py.on('error',fail);py.on('exit',code=>code===0?ok():fail(Error('Python SDK failed: '+code)));});
  await assert.rejects(create(allowed[0],messages('outside RPM')),e=>e.status===429);
  const aa=system=>deepseek||moonshot||qwen||zai?{path:'/'+provider,auth:'Bearer '+keys[provider],credential:undefined,googleCredential:undefined,
    version:undefined,body:{model:providerModel,messages:messages(system),
      [moonshot?'max_completion_tokens':'max_tokens']:1024,stream:true,
      ...(deepseekDialogueStream?{thinking:{type:'disabled'}}:{}),...(qwenDialogueStream?{enable_thinking:false}:{}),
      ...(zai?{}:{stream_options:{include_usage:true}})}}
    :gemini?{path:'/gemini',auth:undefined,credential:undefined,googleCredential:keys.gemini,
    version:undefined,body:{...(streaming&&!dialogueStream?{contents:[{role:'user',parts:[{text:system}]}]}:{
      contents:turns.map(turn=>({role:turn.role==='assistant'?'model':'user',parts:chunks(turn).map(text=>({text}))})),
      systemInstruction:{parts:[{text:system}]},
    }),generationConfig:{maxOutputTokens:explicitLimit?32:1024,candidateCount:1}}}
    :{path:'/anthropic',auth:undefined,credential:keys.anthropic,googleCredential:undefined,version:'2023-06-01',body:{
      model:'fixture-claude',max_tokens:explicitLimit?32:1024,
      ...(streaming&&!dialogueStream?{messages:messages(system)}:{messages:(responsesParts||chatParts)?turns.map(turn=>turn.role==='user'?{role:'user',content:chunks(turn).map(text=>({type:'text',text}))}:turn):turns,system}),...(streaming?{stream:true}:{})}};
  const oo={path:'/openai',auth:'Bearer '+keys.openai,credential:undefined,googleCredential:undefined,version:undefined,body:{
    model:'fixture-gpt',max_output_tokens:explicitLimit?32:1024,input:chatParts?[{role:'user',content:chunks(turns[0]).map(text=>({type:'input_text',text}))}]:turns[0].content,store:false}};
  const expected=[aa('Reply briefly.'),oo,aa('unknown fixture')];
  assert.deepEqual(requests,[...expected,...expected]);

  assert.equal((await send('/api/v1/ai/keys/'+grant.key.id,issuerKey,{method:'DELETE'})).status,204);
  await gateway.stop();
  gateway=new Gateway(fixtureConfig);
  await gateway.start();
  const refused=await write(responsesDialogue?'/v1/responses':'/v1/chat/completions',grant.apiKey,'POST',responsesDialogue?
    {model:allowed[0],input:responsesInput(turns),instructions:'revoked',...(responsesLimit?{max_output_tokens:32}:{})}:{model:allowed[0],messages:chatInput(messages('revoked')),...(chatLimit?{max_tokens:32}:{})});
  assert.equal(refused.status,401);
  assert.deepEqual(requests,[...expected,...expected]);
  const read=await send('/api/v1/token-usage',issuerKey);
  assert.equal(read.status,200);
  const {events}=await read.json();
  assert.equal(events.length,6);
  assert.equal(new Set(events.map(row=>row.attemptId)).size,6);
  assert(events.every(row=>row.siKeyId===grant.key.id&&row.invocationSurface==='si-key'&&row.cost===null));
  assert.equal(events.filter(row=>row.provider===provider&&row.status==='success'&&row.totalTokens===10).length,2);
  if(moonshot)assert(events.filter(row=>row.provider===provider&&row.status==='success').every(row=>
    row.cachedInputTokens===2&&row.cacheWriteTokens===1&&row.reasoningTokens===1));
  assert.equal(events.filter(row=>row.provider==='openai'&&row.status==='success'&&row.totalTokens===6).length,2);
  assert.equal(events.filter(row=>row.provider===provider&&row.status==='unknown'&&row.totalTokens===null).length,2);
  for(const hidden of [...Object.values(keys),grant.apiKey,...[...qwenHistory,...turns].map(t=>t.content),generatedText,privateReasoning,extraPart,'Reply briefly.']){
    assert(!JSON.stringify(events).includes(hidden));
  }
  console.log('Both SDKs and one SI Key: six exact local requests ('+provider+' '+(chatParts?'Chat typed dialogue and output limit':chatLimit?'Chat request output limit':responsesLimit?'Responses request output limit':responsesParts?'Responses typed dialogue':responsesDialogue?'Responses dialogue':dialogueStream?'dialogue stream':streaming?'stream':'dialogue')+
    '/OpenAI text), six durable observations, two null-use unknowns, no retry; scope, RPM and post-restart revocation refused.');
  }
} finally {
  globalThis.fetch=nativeFetch;
  server.closeAllConnections();
  await gateway?.stop();
  if(server.listening) await new Promise(resolve=>server.close(resolve));
  if(dir) await rm(dir,{recursive:true,force:true});
  for(const [name,value] of Object.entries(saved)){
    if(value===undefined)delete process.env[name];else process.env[name]=value;
  }
}
