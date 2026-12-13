import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { validateConfig } from '../config/loader.js';
import { ModelHubSchema, modelProviderIds, type ModelHubConfig } from '../providers/model-hub-config.js';
import { parseSignedJson } from '../transport/bounded-json.js';

const fileName = 'gateway.json';
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^sha256:[a-f0-9]{64}$/;
const digest = (value:string) => createHash('sha256').update(value).digest();
const seconds = 1000;
const maxBody = 256;

// The terminal fixes the entire grant before the listener starts. The browser
// can only accept or decline it; it never supplies a provider, model or secret.
function previewFor(alias:string) {
  const invalid = () => new Error('Expected one supported provider/exact-model-id for Model Hub preview. Do not enter credentials.');
  if (typeof alias!=='string' || alias.length>140) throw invalid();
  const [name,model,...rest]=alias.split('/');
  const provider=modelProviderIds.find(id=>id===name);
  if (!provider || !model || rest.length || /^(?:sk-|sr-local-|AIza|sha256:)/i.test(model)) throw invalid();
  const apiKeyEnv='SIGILRAIL_PROVIDER_'+provider.toUpperCase()+'_API_KEY';
  const hub=ModelHubSchema.safeParse({[provider]:{apiKeyEnv,models:[model],clientIds:['key:local-admin']}});
  if (!hub.success) throw invalid();
  return {apiKeyEnv,config:hub.data};
}

const script = `
const form=document.querySelector('form'), output=document.querySelector('#key'), reveal=document.querySelector('#reveal');
const status=document.querySelector('#status'), submit=form.querySelector('button');
const preview=document.querySelector('#modelHubPreview');
if (preview) window.addEventListener('pageshow',()=>{preview.checked=false;});
const bytes=crypto.getRandomValues(new Uint8Array(32));
const key='sr-local-'+btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
bytes.fill(0);
output.value=key;
reveal.addEventListener('click',()=>{
  const visible=output.type==='password'; output.type=visible?'text':'password';
  reveal.textContent=visible?'Hide / 隐藏':'Reveal / 显示';
  reveal.setAttribute('aria-pressed',String(visible));
});
form.addEventListener('submit',async e=>{
  e.preventDefault(); submit.disabled=true;
  const code=document.querySelector('#code'), text=code.value; code.value='';
  const choice=preview?.checked?'enable':'skip';
  if(preview) preview.disabled=true;
  status.textContent='Saving / 正在保存';
  try {
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
    const verifier='sha256:'+Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
    const body=preview ? {code:text,verifier,modelHubPreview:choice} : {code:text,verifier};
    const r=await fetch('/setup',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body),redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6000)});
    if (r.status===201) {
      status.textContent='Setup complete. Start the Gateway from your terminal and sign in with the saved key. / 设置完成，请从终端启动网关，并使用已保存的密钥登录。';
      if(body.modelHubPreview==='enable') {
        const slot=document.querySelector('#providerEnv').textContent;
        status.textContent+=' Provider environment variable: '+slot+'. Open Model Hub after sign-in. Provider access is not verified. / 供应商环境变量：'+slot+'。登录后打开模型中心。尚未验证供应商访问权限。';
      }
      form.remove(); output.value=''; document.querySelector('#keyArea').remove();
    } else if (r.status===403) {
      status.textContent='Incorrect code. Check the original terminal. / 代码错误，请核对启动终端。'; submit.disabled=false;
      if(preview) preview.disabled=false;
    } else status.textContent='Setup stopped. Check the terminal before trying again. / 设置已中止，请先检查终端。';
  } catch { status.textContent='The response is unknown. Keep the saved key and check the terminal. / 响应状态未知，请保留密钥并检查终端。'; }
});
`;
const page = (preview?:ReturnType<typeof previewFor>) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sigilrail local setup</title><main><h1>Sigilrail local setup / 本机初始化</h1>
<p>Keep the new key in a password manager before proceeding. The key is generated in this browser and cannot be recovered from the configuration. / 继续前请将新密钥保存在密码管理器中。配置文件无法找回原始密钥。</p>
<p id="keyArea"><label for="key">New Gateway key / 新网关密钥</label><br><input id="key" type="password" size="32" readonly autocomplete="off"> <button id="reveal" type="button" aria-pressed="false">Reveal / 显示</button></p>
<form autocomplete="off"><p><label for="code">One-time code from the terminal / 终端一次性代码</label><br>
<input type="password" id="code" maxlength="43" required autocomplete="off"></p>
${preview ? `<fieldset><legend>Model Hub preview / 模型中心预览</legend>
<label><input type="checkbox" id="modelHubPreview"> Enable the one model approved in this terminal for the local administrator / 为本机管理员启用终端指定的唯一模型</label>
<p>Supply <code id="providerEnv">${preview.apiKeyEnv}</code> separately when starting the Gateway. Do not paste the provider key here. Setup makes no provider call. Later requests may cost money; no spending cap. / 启动网关时另行提供此环境变量。请勿在此粘贴供应商密钥。初始化不发起外部调用，后续请求可能产生费用，未设置消费上限。</p></fieldset>` : ''}
<p><label><input type="checkbox" required> I saved my Gateway key / 我已保存网关密钥</label></p>
<button type="submit">Create local administrator / 创建本机管理员</button></form>
<p id="status" role="status" aria-live="polite"></p></main><script>${script}</script>`;
const policy = "default-src 'none'; script-src 'sha256-"+digest(script).toString('base64')+
  "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function reply(res:ServerResponse,status:number,body:string,type='text/plain; charset=utf-8') {
  res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Content-Security-Policy':policy,
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
    'Cross-Origin-Opener-Policy':'same-origin','Connection':'close'});
  res.end(body);
}

function privateDirectory(input:string) {
  if(process.platform==='win32'||typeof process.getuid!=='function')
    throw new Error('Local browser setup requires verified private POSIX storage; native Windows setup is not yet available.');
  const directory=resolve(input), parent=dirname(directory);
  if (realpathSync(parent)!==parent) throw new Error('Choose a canonical local parent directory.');
  const f=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
  if (!lstatSync(directory,{throwIfNoEntry:false})) {
    mkdirSync(directory,{mode:0o700});
    const fd=openSync(parent,f);
    try {fsyncSync(fd);} finally {closeSync(fd);}
  }
  const stat=lstatSync(directory);
  if (!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||realpathSync(directory)!==directory)
    throw new Error('Setup directory must be canonical, owned by this user, and private (0700).');
  if (readdirSync(directory).length!==0) throw new Error('Setup directory is not empty. Existing data was not replaced.');
  return {directory,stat,flags:f};
}

function publishConfig(target:ReturnType<typeof privateDirectory>,verifier:string,modelHub?:ModelHubConfig):string {
  const {directory,stat,flags}=target;
  const path=join(directory,fileName);
  const stage=join(directory,'.setup-'+randomBytes(16).toString('hex'));
  const config={version:13,host:'127.0.0.1',port:4000,servers:[],
    auth:{strategy:'api-key',apiKeys:[{name:'local-admin',key:verifier}]},
    security:{dnsRebindingProtection:true,authLockout:true},
    ...(modelHub?{modelHub}:{})};
  validateConfig(config);
  const dir=openSync(directory,flags);
  let staged=false;
  try {
    const now=fstatSync(dir);
    if(now.dev!==stat.dev||now.ino!==stat.ino||(now.mode&0o077)!==0||now.uid!==stat.uid||
      realpathSync(directory)!==directory||readdirSync(directory).length!==0) throw new Error('Setup directory changed.');
    const fd=openSync(stage,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    staged=true;
    try {writeFileSync(fd,JSON.stringify(config,null,2)+'\n');fsyncSync(fd);} finally {closeSync(fd);}
    // The target does not exist until the complete, synced file is installed. No overwrite.
    linkSync(stage,path);
    unlinkSync(stage);staged=false;
    fsyncSync(dir);
    return path;
  } finally {
    if(staged){try {unlinkSync(stage);} catch {/* a pending stage never authorizes overwrite */}}
    closeSync(dir);
  }
}

async function parseRequest(req:IncomingMessage,offered:boolean) {
  const parts:Buffer[]=[];
  let size=0;
  try {
    for await(const part of req) {
      size+=part.length;
      if(size>maxBody) return undefined;
      parts.push(part);
    }
    const raw=parseSignedJson(Buffer.concat(parts));
    const p=raw as Record<string,unknown>;
    if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).length!==(offered?3:2)||
      (offered && p.modelHubPreview!=='enable' && p.modelHubPreview!=='skip')||
      typeof p.code!=='string'||!codePattern.test(p.code)||typeof p.verifier!=='string'||!verifierPattern.test(p.verifier)) return undefined;
    return {code:p.code,verifier:p.verifier,enable:offered && p.modelHubPreview==='enable'};
  } catch {return undefined;}
}

export type LocalBootstrap = {url:string; code:string; result:Promise<string>; cancel():void};

/** Listener is separate from the Gateway. The terminal fixes the path, bind address and maximum grant. */
export async function beginLocalBootstrap(directory:string,modelHubPreview?:string):Promise<LocalBootstrap> {
  const preview=modelHubPreview===undefined ? undefined : previewFor(modelHubPreview);
  const target=privateDirectory(directory);
  const code=randomBytes(32).toString('base64url'), expected=digest(code);
  const deadline=performance.now()+5*60*seconds;
  let remaining=5, closed=false, host='';
  let finish!: (path:string)=>void, fail!: (error:Error)=>void;
  const result=new Promise<string>((resolve,reject)=>{finish=resolve;fail=reject;});
  let timer:NodeJS.Timeout;
  const halt=(error?:Error,path?:string)=>{
    if(closed)return;
    closed=true;expected.fill(0);clearTimeout(timer);
    server.close();
    if(error){server.closeAllConnections();fail(error);}
    else finish(path!);
  };
  const server=createServer({maxHeaderSize:4096,requestTimeout:5*seconds,headersTimeout:5*seconds},(req,res)=>{
    const one=(name:string)=>req.headersDistinct[name]?.length===1;
    const site=req.headers['sec-fetch-site'];
    if(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==host||!one('host')||
      Object.keys(req.headers).some(key=>key==='forwarded'||key.startsWith('x-forwarded-'))||
      (site!==undefined&&site!=='same-origin'&&site!=='none')) return reply(res,403,'Local setup only.');
    if(closed||remaining<=0||performance.now()>=deadline) return reply(res,410,'Setup expired.');
    if(req.method==='GET'&&req.url==='/') return reply(res,200,page(preview),'text/html; charset=utf-8');
    const length=req.headers['content-length'];
    if(req.method!=='POST'||req.url!=='/setup') return reply(res,404,'Not found.');
    if(!one('origin')||req.headers.origin!=='http://'+host||req.headers['content-type']!=='application/json'||
      req.headers['transfer-encoding']!==undefined||!one('content-length')||typeof length!=='string'||
      !/^\d{1,3}$/.test(length)||Number(length)<1||Number(length)>maxBody)
      return reply(res,403,'Local setup request rejected.');
    void parseRequest(req,!!preview).then(input=>{
      if(closed||remaining<=0||performance.now()>=deadline||res.destroyed) return reply(res,410,'Setup expired.');
      if(!input||!timingSafeEqual(digest(input.code),expected)){
        if(--remaining>0) return reply(res,403,'Incorrect code.');
        res.once('close',()=>halt(new Error('Setup code attempts exhausted. Restart setup from your local terminal.')));
        return reply(res,429,'Setup locked.');
      }
      // No await from currentness check through exclusive publication. A racing
      // request cannot cause duplicate provisioning or overwrite an administrator.
      let path:string;
      try {path=publishConfig(target,input.verifier,input.enable?preview?.config:undefined);}
      catch {
        remaining=0;
        res.once('close',()=>halt(new Error('Setup could not confirm installation. Inspect existing state; do not overwrite it.')));
        reply(res,409,'Setup stopped.');
        return;
      }
      // Commit precedes the response. Even if the client loses the response,
      // the original browser owner already has the matching Gateway key.
      reply(res,201,'Setup complete.');
      halt(undefined,path);
    });
  });
  server.maxConnections=16;
  server.maxRequestsPerSocket=1;
  server.setTimeout(5*seconds, socket=>socket.destroy());
  await new Promise<void>((ready,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{
      server.off('error',reject);
      const addr=server.address();
      if(!addr||typeof addr==='string'){server.close();reject(new Error('No local listener.'));return;}
      host='127.0.0.1:'+addr.port;ready();
    });
  });
  server.on('error',()=>halt(new Error('Local setup listener failed.')));
  timer=setTimeout(()=>halt(new Error('Local setup expired. Restart it from your local terminal.')),5*60*seconds);
  return {url:'http://'+host,code,result,cancel:()=>halt(new Error('Local setup cancelled.'))};
}
