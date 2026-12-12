/** Run after npm run build on POSIX. Uses the real CLI and an isolated database. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir=mkdtempSync(join(tmpdir(),'managed-metrics-cli-'));
const file=join(dir,'control.sqlite'), config=join(dir,'gateway.yaml');
const secret=randomBytes(32).toString('base64url'), apiKey=randomBytes(32).toString('base64url');
const env={...process.env,SIGILRAIL_MANAGED_METRICS_KEY:secret};
const cli='dist/cli.js';
let child,exit;
writeFileSync(config,`version: 13
host: 127.0.0.1
servers: []
controlPlane:
  configApi: true
auth:
  strategy: api-key
  apiKeys:
    - name: smoke-operator
      key: ${apiKey}
  protect:
    metrics: true
`,{mode:0o600});

async function start() {
  child=spawn(process.execPath,[cli,'start','--config',config,'--port','0','--no-watch','--managed-metrics-store',file],{
    env,stdio:['ignore','pipe','pipe'],
  });
  const launched=child;
  exit=new Promise((resolve,reject)=>{
    launched.once('error',reject); launched.once('exit',(code,signal)=>resolve({code,signal}));
  });
  let lines='', errors='';
  launched.stderr.on('data',bytes=>{errors=(errors+bytes.toString()).slice(-2000);});
  let timer;
  try {
    return await Promise.race([
      new Promise(resolve=>launched.stdout.on('data',bytes=>{
        lines=(lines+bytes.toString()).slice(-8000);
        const port=/listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(lines)?.[1];
        if (port) resolve('http://127.0.0.1:'+port);
      })),
      exit.then(state=>{ throw Error('Gateway exited before listening: '+JSON.stringify(state)+' '+errors.replaceAll(apiKey,'[redacted]').replaceAll(secret,'[redacted]')); }),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Gateway did not start')),10000);}),
    ]);
  } finally {clearTimeout(timer);}
}
async function stop() {
  if (!child) return;
  child.kill('SIGKILL');
  assert.equal((await exit).signal,'SIGKILL');
  child=undefined;
}
const headers={Authorization:'Bearer '+apiKey};
const call=(base,path,init)=>fetch(base+'/api/v1/admin/feature-control'+path,init??{headers,signal:AbortSignal.timeout(3000)});
try {
  execFileSync(process.execPath,[cli,'init-managed-metrics','--store',file],{env,stdio:'pipe',timeout:10000});
  let base=await start();
  assert.equal((await fetch(base+'/metrics',{headers})).status,404);
  const old=await (await call(base,'')).json();
  const response=await call(base,'/apply',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({feature:'prometheus-export',enabled:true,revision:old.revision}),signal:AbortSignal.timeout(3000)});
  assert.equal(response.status,200);
  assert.equal((await response.json()).managed.revision,1);
  await stop();
  base=await start();
  const recovered=await (await call(base,'')).json();
  assert.equal(recovered.managed.revision,1);
  assert.notEqual(recovered.revision,old.revision);
  assert.equal((await fetch(base+'/metrics',{headers})).status,200);
  assert.equal((await fetch(base+'/metrics')).status,401);
  assert.deepEqual((await (await call(base,'/history')).json()).history.map(x=>x.enabled),[false,true]);
  await stop();
  console.log('Verified: real CLI init, durable apply, SIGKILL, new process, authenticated scrape and retained history.');
} finally {
  if (child) { child.kill('SIGKILL'); await exit.catch(()=>{}); }
  rmSync(dir,{recursive:true,force:true});
}
