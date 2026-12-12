/** Real Linux PTY, setup CLI, Chromium/Firefox and a fresh Gateway; never print either test credential. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [entry, executablePath] = process.argv.slice(2);
const engine=(await import(pathToFileURL(resolve(entry))))[process.env.DASHBOARD_SMOKE_BROWSER || 'chromium'];
const dir=mkdtempSync(join(realpathSync(tmpdir()),'sigil-bootstrap-browser-'));
const data=join(dir,'new');
const cli=resolve(process.env.DASHBOARD_SMOKE_CLI || 'dist/cli.js');
const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('MCP_GATEWAY_'))),HOME:dir};
const shellQuote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
const children=[];
function launch(exe,args) {
  const child=spawn(exe,args,{cwd:dir,env,stdio:['pipe','pipe','pipe']});
  children.push(child);
  return child;
}
function transcript(child,extract) {
  return new Promise((resolve,reject)=>{
    let bytes='';
    const kill=setTimeout(()=>reject(new Error('CLI did not report readiness')),15000);
    child.once('error',()=>{clearTimeout(kill);reject(new Error('Could not launch local CLI'));});
    child.once('exit',()=>{clearTimeout(kill);reject(new Error('Local CLI exited before readiness'));});
    child.stdout.on('data',part=>{
      bytes=(bytes+part).slice(-4096);
      const ready=extract(bytes);
      if(ready){clearTimeout(kill);resolve(ready);}
    });
  });
}
let browser;
try {
  const setup=launch('script',['-qefc',[process.execPath,cli,'setup-local','--directory',data].map(shellQuote).join(' '),'/dev/null']);
  const closed=new Promise(resolve=>setup.once('exit',resolve));
  const {url,code}=await transcript(setup,buffer=>{
    const url=/Open the local setup page: (http:\/\/127\.0\.0\.1:\d+)/.exec(buffer)?.[1];
    const code=/One-time terminal code: ([A-Za-z0-9_-]{43})/.exec(buffer)?.[1];
    return url&&code ? {url,code}:null;
  });
  const name=process.env.DASHBOARD_SMOKE_BROWSER||'chromium';
  browser=await engine.launch({headless:true,...(executablePath?{executablePath}:{}),
    ...(name==='chromium'?{args:['--no-sandbox','--disable-dev-shm-usage']}:{}),
  });
  const page=await browser.newPage({viewport:{width:393,height:873}});
  await page.goto(url);
  assert.equal(await page.locator('#key').getAttribute('type'),'password');
  await page.locator('#reveal').click();
  assert.equal(await page.locator('#key').getAttribute('type'),'text');
  const key=await page.locator('#key').inputValue();
  if(!/^sr-local-[A-Za-z0-9_-]{43}$/.test(key)) throw Error('Browser key generation failed');
  await page.locator('#reveal').click();
  await page.locator('#code').fill(code);
  await page.getByRole('checkbox').check();
  await page.getByRole('button',{name:/Create local administrator/}).click();
  await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('Setup complete.'));
  assert.equal(await closed,0);
  assert.equal(await page.locator('#key').count(),0);
  const config=join(data,'gateway.json');
  assert.equal(lstatSync(config).mode&0o777,0o600);
  const saved=readFileSync(config,'utf8');
  assert(JSON.parse(saved).auth.apiKeys[0].key.startsWith('sha256:'));
  assert(!saved.includes(key)&&!saved.includes(code));
  const gw=launch(process.execPath,[cli,'start','--config',config,'--port','0','--no-watch']);
  const base=await transcript(gw,s=>/listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(s)?.[1]);
  await page.goto(base+'/dashboard');
  await page.waitForFunction(()=>document.documentElement.dataset.sigAuth==='AUTH_REQUIRED');
  await page.locator('#keyBtn').click();
  await page.locator('#keyInput').fill(key);
  await page.locator('#keyInput').press('Enter');
  await page.waitForFunction(()=>document.documentElement.dataset.sigAuth==='AUTHENTICATED');
  console.log('Fresh local installation: real CLI terminal proof, browser owner creation, verifier-only storage, Gateway start and Dashboard sign-in.');
} finally {
  await browser?.close();
  for(const proc of children)if(proc.exitCode===null&&proc.signalCode===null){
    const ended=new Promise(resolve=>proc.once('exit',resolve));
    proc.kill('SIGTERM');
    const timer=setTimeout(()=>proc.kill('SIGKILL'),3000).unref();
    await ended;clearTimeout(timer);
  }
  rmSync(dir,{recursive:true,force:true});
}
