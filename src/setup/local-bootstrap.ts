import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { validateConfig } from '../config/loader.js';
import { ModelHubSchema, modelProviderIds, type ModelHubConfig } from '../providers/model-hub-config.js';
import type { LocalRelayRoots } from '../secrets/model-hub-key-custody.js';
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
const scriptPolicy = (source:string) => "default-src 'none'; script-src 'sha256-"+digest(source).toString('base64')+
  "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const noScript=scriptPolicy('');

function reply(res:ServerResponse,status:number,body:string,type='text/plain; charset=utf-8',policy=noScript) {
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

async function readRequest(req:IncomingMessage) {
  const parts:Buffer[]=[];
  let size=0;
  try {
    for await(const part of req) {
      size+=part.length;
      if(size>maxBody) return undefined;
      parts.push(part);
    }
    const p=parseSignedJson(Buffer.concat(parts)) as Record<string,unknown>;
    return p && typeof p==='object' && !Array.isArray(p) && typeof p.code==='string' && codePattern.test(p.code)
      ? p as Record<string,unknown>&{code:string} : undefined;
  } catch {return undefined;}
}

export type LocalBootstrap = {url:string; code:string; result:Promise<string>; cancel():void};

/** Listener is separate from the Gateway. The terminal fixes the path, bind address and maximum grant. */
export async function beginLocalBootstrap(directory:string,modelHubPreview?:string):Promise<LocalBootstrap> {
  const preview=modelHubPreview===undefined ? undefined : previewFor(modelHubPreview);
  const target=privateDirectory(directory);
  return startSetupSession(page(preview),script,p=>{
    const {verifier,modelHubPreview}=p;
    if(Object.keys(p).length!==(preview?3:2) ||
       (preview && modelHubPreview!=='enable' && modelHubPreview!=='skip') ||
       typeof verifier!=='string' || !verifierPattern.test(verifier)) return undefined;
    return ()=>publishConfig(target,verifier,modelHubPreview==='enable'?preview?.config:undefined);
  });
}

const relayScript = `
const form=document.querySelector('form'),submit=document.querySelector('#commit');
const code=document.querySelector('#code'),status=document.querySelector('#status'),area=document.querySelector('#keyArea');
const issued=new Map();
try {
  for(const name of ['manager','issuer']){
    const bytes=crypto.getRandomValues(new Uint8Array(32));
    const key='sr-local-'+btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
    bytes.fill(0);issued.set(name,key);
    const input=document.querySelector('#'+name+'Key'),reveal=document.querySelector('#'+name+'Reveal');
    input.value=key;
    reveal.addEventListener('click',()=>{
      const visible=input.type==='password';input.type=visible?'text':'password';
      reveal.textContent=visible?'Hide / 隐藏':'Reveal / 显示';
      reveal.setAttribute('aria-pressed',String(visible));
    });
  }
  submit.disabled=false;
} catch {
  status.textContent='Secure key generation unavailable. Use a current browser on the literal loopback URL. / 无法安全生成密钥，请用新版浏览器打开原始回环地址。';
}
const verifier=async key=>'sha256:'+Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key))),x=>x.toString(16).padStart(2,'0')).join('');
form.addEventListener('submit',async e=>{
  e.preventDefault();if(submit.disabled)return;
  submit.disabled=true;
  const text=code.value;code.value='';
  status.textContent='Initializing private stores / 正在初始化私有存储';
  try {
    const [managerVerifier,issuerVerifier]=await Promise.all([...issued.values()].map(verifier));
    const r=await fetch('/setup',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({code:text,managerVerifier,issuerVerifier}),redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6000)});
    if(r.status===201){
      status.textContent='Setup complete. Start the Gateway with the same two storage roots. Sign in as manager to save your vendor key. An issuer can create SI Keys only for explicitly authorized models. / 初始化完成。请用相同的两个存储根启动网关。以管理者身份保存供应商密钥。签发者只能为明确授权的模型创建 SI Key。';
      for(const field of area.querySelectorAll('input'))field.value='';
      issued.clear();area.remove();form.remove();
    } else if(r.status===403) {
      status.textContent='Setup rejected. Check your one-time code and use the original local page. / 初始化被拒绝，请在原始页面核对一次性代码。';
      submit.disabled=false;
    } else status.textContent='Setup stopped. Keep both keys and inspect the original terminal before retrying. / 初始化已停止，请保留两把密钥并检查原终端，不要直接重试。';
  } catch {
    status.textContent='The response is unknown. Keep both keys and inspect the original terminal. / 结果未知，请保留两把密钥并检查原终端。';
  }
});
`;
function relayPage(modelCount:number,discoveryCount:number,port:number) {
  // Before the terminal code is verified, do not disclose the selected model IDs.
  const roles=[['manager','Provider manager / 供应商凭据管理者'],['issuer','SI Key issuer / SI Key 签发者']];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sigilrail local text relay setup</title><main><h1>Local text relay / 本机模型转发</h1>
<p>Gateway after startup / 网关启动后地址：<code id="relayDashboard">http://127.0.0.1:${port}/dashboard</code></p>
<p>Save both Gateway keys separately. They do not appear in the terminal or configuration and cannot be recovered. / 请分开保存两把网关密钥。终端和配置均不显示原文，遗失后无法找回。</p>
<div id="keyArea">${roles.map(([id,label])=>`<p><label for="${id}Key">${label}</label><br><input id="${id}Key" type="password" size="19" readonly autocomplete="off">
<button id="${id}Reveal" type="button" aria-pressed="false">Reveal / 显示</button></p>`).join('')}</div>
<p><strong id="modelCount">${modelCount}</strong> exact text models were selected in the terminal. Check the original list there. / 请在原终端核对已预选的精确文本模型。</p>
${discoveryCount ? `<p><strong id="discoveryCount">${discoveryCount}</strong> discovery-only provider slots can list models but cannot issue keys or run inference. / 仅发现的供应商槽可列出模型，但不能签发密钥或执行推理。</p>` : ''}
<p>Setup only creates the local stores. No provider is called and there is no spending cap. Never paste storage roots or provider keys here. / 初始化只建立本机存储，不调用供应商，不设置消费上限。不要在此粘贴存储根或供应商密钥。</p>
<form autocomplete="off"><p><label for="code">One-time code from the terminal / 终端一次性代码</label><br><input type="password" id="code" maxlength="43" required autocomplete="off"></p>
<p><label><input id="savedManager" type="checkbox" required> I saved my manager key / 我已保存管理者密钥</label></p>
<p><label><input id="savedIssuer" type="checkbox" required> I saved my issuer key / 我已保存签发者密钥</label></p>
<p><label><input id="acceptedModels" type="checkbox" required> Confirm the exact model and discovery settings selected in the terminal / 确认在终端选定的模型和发现设置</label></p>
<button type="submit" id="commit" disabled>Initialize private relay / 初始化私有转发</button></form>
<p id="status" role="status" aria-live="polite"></p></main><script>${relayScript}</script>`;
}

export async function beginLocalRelayBootstrap(directory:string,exactAliases:readonly string[],roots?:LocalRelayRoots,
  discoveryProviders:readonly string[] = [], port?:number):Promise<LocalBootstrap> {
  const {defaultLocalRelayPort,prepareLocalModelRelay}=await import('./local-model-relay.js');
  port ??= defaultLocalRelayPort;
  const aliases=[...exactAliases];
  const discovery=[...discoveryProviders];
  const install=prepareLocalModelRelay(directory,aliases,roots,discovery,port);
  return startSetupSession(relayPage(aliases.length,discovery.length,port),relayScript,p=>{
    const {managerVerifier,issuerVerifier}=p;
    if(Object.keys(p).length!==3 || typeof managerVerifier!=='string' || typeof issuerVerifier!=='string' ||
       !verifierPattern.test(managerVerifier) || !verifierPattern.test(issuerVerifier) ||
       managerVerifier===issuerVerifier) return undefined;
    return ()=>install(managerVerifier,issuerVerifier);
  });
}

function setupFailure(res:ServerResponse,error:Error,halt:(error:Error)=>void,status:number,body:string) {
  if(res.destroyed) { halt(error); return; }
  res.once('close',()=>halt(error));
  reply(res,status,body);
}

async function startSetupSession(html:string,source:string,
  publication:(input:Record<string,unknown>&{code:string})=>(()=>string|Promise<string>)|undefined):Promise<LocalBootstrap> {
  const policy=scriptPolicy(source);
  const code=randomBytes(32).toString('base64url'), expected=digest(code);
  const deadline=performance.now()+5*60*seconds;
  let remaining=5, closed=false, committing=false, host='';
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
    if(closed||committing||remaining<=0||performance.now()>=deadline) return reply(res,410,'Setup expired.');
    if(req.method==='GET'&&req.url==='/') return reply(res,200,html,'text/html; charset=utf-8',policy);
    const length=req.headers['content-length'];
    if(req.method!=='POST'||req.url!=='/setup') return reply(res,404,'Not found.');
    if(!one('origin')||req.headers.origin!=='http://'+host||req.headers['content-type']!=='application/json'||
      req.headers['transfer-encoding']!==undefined||!one('content-length')||typeof length!=='string'||
      !/^\d{1,3}$/.test(length)||Number(length)<1||Number(length)>maxBody)
      return reply(res,403,'Local setup request rejected.');
    void readRequest(req).then(async input=>{
      if(res.destroyed)return;
      if(closed||committing||remaining<=0||performance.now()>=deadline) return reply(res,410,'Setup expired.');
      const publish=input && timingSafeEqual(digest(input.code),expected) ? publication(input) : undefined;
      if(!publish){
        if(--remaining>0) return reply(res,403,'Incorrect code or invalid setup request.');
        return setupFailure(res,new Error('Setup code attempts exhausted. Restart setup from your local terminal.'),halt,429,'Setup locked.');
      }
      // Consume the one-time authorization before any asynchronous installation.
      // No new request or timer can restart provisioning once publication begins.
      committing=true;expected.fill(0);clearTimeout(timer);
      let path:string;
      try {path=await publish();}
      catch {
        setupFailure(res,new Error('Setup could not confirm installation. Inspect existing state; do not overwrite it.'),halt,409,'Setup stopped.');
        return;
      }
      // Disk commit precedes the response. The original owner already has the
      // raw credentials if the browser disconnects during publication.
      if(!res.destroyed)reply(res,201,'Setup complete.');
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
  return {url:'http://'+host,code,result,cancel:()=>{if(!committing)halt(new Error('Local setup cancelled.'));}};
}
