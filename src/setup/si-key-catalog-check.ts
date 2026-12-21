/** A read-only catalog check for an already issued SI Key, never a provider request. */
import { Agent, request, type AgentOptions, type IncomingMessage } from 'node:http';
import { debuglog } from 'node:util';
import { ModelHubModelIdSchema, modelProviderIds } from '../providers/model-hub-config.js';

const maxModels=16; // same bound as the SI Key grant
const maxBody=16 * 1024;
const record=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const isAlias=(value:string)=>{
  const [provider,model,...extra]=value.split('/');
  return !extra.length && model!==undefined && model.trim()===model &&
    modelProviderIds.some(id=>id===provider) && ModelHubModelIdSchema.safeParse(model).success;
};
const looksLikeKey=(alias:string,key:string)=>alias.includes(key)||/\/sk-si-/i.test(alias);

type Reason='invalid-input'|'authentication-refused'|'rate-limited'|'unavailable'|'invalid-catalog'|'limit-exceeded'|'http-debug-enabled';
type Failure={status:'error';reason:Reason};
type Result=Failure|{status:'available'|'empty'|'match'|'mismatch';models:string[];missing:string[];unexpected:string[]};

const error=(reason:Reason):Failure=>({status:'error',reason});

async function readCatalog(res:IncomingMessage,key:string,expected:readonly string[]):Promise<Result> {
  const status=res.statusCode;
  const contentType=res.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if(status!==200 || contentType!=='application/json' ||
    (res.headers['content-encoding']!==undefined && res.headers['content-encoding']!=='identity')){
    res.destroy();
    return error(status===401||status===403?'authentication-refused':
      status===429?'rate-limited':status===200?'invalid-catalog':'unavailable');
  }

  let length=0;
  const parts:Buffer[]=[];
  for await (const part of res) {
    length+=part.length;
    if(length>maxBody) return error('limit-exceeded');
    parts.push(part);
  }
  if(!res.complete) return error('unavailable');
  let value:unknown;
  try {value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts,length)));}
  catch {return error('invalid-catalog');}
  if(!record(value)||value.object!=='list'||!Array.isArray(value.data))return error('invalid-catalog');
  if(value.data.length>maxModels)return error('limit-exceeded');
  const models=new Set<string>();
  for(const entry of value.data) {
    if(!record(entry)||entry.object!=='model'||typeof entry.id!=='string'||!isAlias(entry.id)||
        looksLikeKey(entry.id,key)||models.has(entry.id))return error('invalid-catalog');
    models.add(entry.id);
  }
  const ids=[...models].sort(),missing=expected.filter(x=>!models.has(x)).sort();
  const want=new Set(expected),unexpected=expected.length?ids.filter(x=>!want.has(x)):[];
  return {status:!ids.length?'empty':!expected.length?'available':missing.length||unexpected.length?'mismatch':'match',
    models:ids,missing,unexpected};
}

export async function checkSiKeyCatalog(baseUrl:string,key:string|undefined,expected:readonly string[]=[]):Promise<Result> {
  // Accept the literal string rather than URL normalization of alternate IPs,
  // user info, paths or query strings. The CLI never accepts a bearer argument.
  const address=/^http:\/\/127\.0\.0\.1(?::([1-9][0-9]{0,4}))?\/v1$/.exec(baseUrl);
  const port=Number(address?.[1]??80);
  if(!address||address[0]!==baseUrl||port>65535||key?.length!==49||!/^sk-si-[A-Za-z0-9_-]{43}$/.test(key)||
      expected.length>maxModels||new Set(expected).size!==expected.length||
      expected.some(alias=>!isAlias(alias)||looksLikeKey(alias,key))){
    return error('invalid-input');
  }

  // Node's HTTP debugging can log request headers. Do not send a bearer when enabled.
  if(debuglog('http').enabled)return error('http-debug-enabled');

  // A purpose-built direct HTTP agent does not inherit the global proxy.
  // Never follow redirects, forward a Dashboard identity, or run inference.
  // Node's proxyEnv option is newer than the repository's pinned HTTP types.
  const direct:AgentOptions & {proxyEnv:Record<string,never>}={keepAlive:false,proxyEnv:{}};
  const agent=new Agent(direct);
  try {
    return await new Promise<Result>(resolve=>{
      const req=request({
        hostname:'127.0.0.1',port,path:'/v1/models',method:'GET',agent,
        signal:AbortSignal.timeout(6000),maxHeaderSize:8192,
        headers:{authorization:'Bearer '+key,accept:'application/json','cache-control':'no-store'},
      },res=>{void readCatalog(res,key,expected).then(resolve,()=>resolve(error('unavailable')));});
      req.once('error',()=>resolve(error('unavailable')));
      req.end();
    });
  } catch {return error('unavailable');}
  finally {agent.destroy();}
}
