import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../dashboard/index.html',import.meta.url),'utf8');
const code = html.slice(html.indexOf('async function mhReadStream('),html.indexOf('async function mhStreamOwner('));
const ctx = createContext({TextDecoder,mhEncoder:new TextEncoder()});
new Script(code).runInContext(ctx);
const read = ctx.mhReadStream as (body:ReadableStream<Uint8Array>,signal:AbortSignal,id:string,alias:string,
  show:(value:string)=>void)=>Promise<unknown>;

const attempt = '12345678-9abc-4def-8123-456789abcdef';
const model = 'openai/fixture';
const first = ' 🛰️', text = first+' 你好';
const base = {id:'resp_'+attempt,object:'response',model,error:null,incomplete_details:null,store:false};
const item = {id:'msg_'+attempt,type:'message',role:'assistant'};
const at = {output_index:0,content_index:0,item_id:item.id};
const part = {type:'output_text',text};
const final = {...item,status:'completed',content:[part]};
const usage = {input_tokens:4,output_tokens:2,total_tokens:6,
  input_tokens_details:{cached_tokens:1},output_tokens_details:{reasoning_tokens:1}};
const frames = [
  {type:'response.created',response:{...base,status:'in_progress',output:[]}},
  {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
  {type:'response.content_part.added',...at,part:{...part,text:''}},
  {type:'response.output_text.delta',...at,delta:first},
  {type:'response.output_text.delta',...at,delta:' 你好'},
  {type:'response.output_text.done',...at,text},
  {type:'response.content_part.done',...at,part},
  {type:'response.output_item.done',output_index:0,item:final},
  {type:'response.completed',response:{...base,status:'completed',output:[final],usage}},
];
const frame = (type:string,event:object,i:number) => 'event: '+type+'\ndata: '+
  JSON.stringify({...event,type,sequence_number:i})+'\n\n';
const wire = frames.map((e,i)=>frame(e.type,e,i)).join('');
const bytes = (s:string)=>new TextEncoder().encode(s);

function parse(data:string|Uint8Array,show=vi.fn(),singleByte=false) {
  const b = typeof data==='string'?bytes(data):data;
  const body = new ReadableStream<Uint8Array>({start(c) {
    if (singleByte) for (const byte of b) c.enqueue(Uint8Array.of(byte));
    else c.enqueue(b);
    c.close();
  }});
  return read(body,new AbortController().signal,attempt,model,show);
}

it('decodes byte-split Unicode and accepts only exact complete usage, without adding subsets',async()=>{
  const show=vi.fn();
  expect(await parse(wire,show,true)).toEqual({text,usage:{inputTokens:4,outputTokens:2,totalTokens:6}});
  expect(show.mock.calls).toEqual([[first],[text]]);
  expect(await parse(wire.replace(JSON.stringify(usage),'null'))).toEqual({text,usage:null});
});

it('requires clean EOF as well as a matching completion, including cancellation after receipt',async()=>{
  let end!:()=>void;
  const controller = new AbortController();
  const stream = new ReadableStream<Uint8Array>({start(c){c.enqueue(bytes(wire));end=()=>c.close();}});
  const shown=vi.fn();
  const pending=read(stream,controller.signal,attempt,model,shown);
  await vi.waitFor(()=>expect(shown).toHaveBeenCalledTimes(2));
  controller.abort();
  end();
  await expect(pending).rejects.toThrow();
  expect(stream.locked).toBe(false);
});

it('rejects disordered, partial, unrelated, malformed or excessive Gateway records',async()=>{
  const badUtf8 = bytes(wire);
  badUtf8[badUtf8.findIndex(b=>b===0xf0)] = 255;
  const alias = (from:string,to:string)=>wire.replaceAll(from,to);
  for (const invalid of ['',wire.slice(0,-1),wire.slice(0,wire.indexOf('event: response.completed')),
    wire+'x',wire+wire,wire.replace('event: response.created','event: error'),badUtf8,
    alias(model,'openai/different'),alias('resp_'+attempt,'resp_other'),alias('msg_'+attempt,'msg_other'),
    alias('"role":"assistant"','"role":"user"'),alias('"output_index":0','"output_index":1'),
    wire.replace('"sequence_number":2','"sequence_number":1'),wire.replace('你好','different'),
    wire.replace('"total_tokens":6','"total_tokens":3'),wire.replace('"input_tokens":4','"input_tokens":-1'),
    wire.replace('"output_tokens":2','"output_tokens":1e300'),wire.replace(first,'界'.repeat(22000)),
    wire.replace(first,'界'.repeat(11000)),wire.replace(first,'\\ud83d'),wire.replace('data: {','data: bad')]) {
    await expect(parse(invalid)).rejects.toThrow();
  }
});

it('enforces total wire, event-count and escaped-text budgets independently before release',async()=>{
  const start = frames.slice(0,3).map((e,i)=>frame(e.type,e,i)).join('');
  const delta = (delta:string, index:number, padding='')=>frame('response.output_text.delta',{...at,delta,padding},index);
  for (const [body, delivered] of [
    [start+Array.from({length:14},(_,i)=>delta('a',i+3,' '.repeat(59000))).join(''),0],
    [start+Array.from({length:2055},(_,i)=>delta('a',i+3)).join(''),2053],
    [start+delta('\n'.repeat(16384),3)+delta('b',4),1],
    [start+delta('界'.repeat(22000),3),0],
  ] as const) {
    const show = vi.fn();
    await expect(parse(body,show)).rejects.toThrow();
    expect(show).toHaveBeenCalledTimes(delivered);
  }
});

it('single opt-in uses same-origin authenticated POST only, no fallback for rejection, invalid headers or unknown outcome', async()=>{
  const models=[{provider:'openai',id:'fixture',modalities:['text'],verification:'operator-configured',responsesStreaming:true}];
  const elements=new Map<string,any>();
  function el(id:string) {
    if (!elements.has(id)) elements.set(id,{
      value:'',options:[],dataset:{},focus:vi.fn(),addEventListener:vi.fn(),
      replaceChildren(...options:unknown[]){this.options=options;},
    });
    return elements.get(id);
  }
  let key='caller-a';
  const fetch=vi.fn(),api=vi.fn().mockResolvedValue({models});
  const ctx=createContext({
    $:el, window:{crypto:globalThis.crypto},state:{view:'models'},document:{},lang:'en',getKey:()=>key,
    headers:(h:object)=>({...h,Authorization:'Bearer '+key}),fetch,api,t:(s:string)=>s,
    AbortController, setTimeout, clearTimeout, TextEncoder, TextDecoder, Option:class {},
  });
  new Script(html.slice(html.indexOf('const modelHubProviderNames'),html.indexOf('// ─── Temporary provider credentials'))).runInContext(ctx);
  await ctx.mhLoad();
  expect(el('#mhStream').hidden).toBe(false);
  el('#mhPrompt').value='\n'.repeat(8190)+'a';
  await ctx.mhStream();
  expect(el('#mhState').textContent).toBe('mhStreamInvalid');
  expect(fetch).not.toHaveBeenCalled();
  el('#mhPrompt').value='fixture only';
  const cases=[
    [403,'','mhDenied'],[429,'','mhNotDispatched'],[502,attempt,'mhUnknownOutcome'],
    [200,'malformed','mhUnknownOutcome'],[200,attempt,'mhUnknownOutcome'],
  ] as const;
  for (const [status,id,expected] of cases) {
    fetch.mockResolvedValueOnce(new Response(wire,{status,headers:{
      'content-type':id===attempt?'text/plain':'text/event-stream; charset=utf-8','x-request-id':id,
    }}));
    await ctx.mhStream();
    expect(el('#mhState').textContent).toBe(expected);
    expect(el('#mhResponse').textContent).toBe('mhNoResult');
    expect(el('#mhTotalTokens').textContent).toBe('tiUnknown');
  }
  key='caller-b'; // Shared credential changed just before a storage event reaches this tab.
  await ctx.mhStream();
  expect(el('#mhPrompt').value).toBe('');
  expect(el('#mhStream').hidden).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(cases.length);
  expect(api).toHaveBeenCalledTimes(1);
  for (const [url,opts] of fetch.mock.calls) {
    expect(url).toBe('/v1/responses');
    expect(opts).toMatchObject({method:'POST',mode:'same-origin',credentials:'omit',cache:'no-store',redirect:'error',
      headers:{Authorization:'Bearer caller-a',Accept:'text/event-stream'}});
    expect(JSON.parse(opts.body)).toEqual({model,input:'fixture only',stream:true,store:false});
  }
});
