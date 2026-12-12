// Fixed serial workload on a local Gateway + deterministic MCP subprocess. No paid provider calls.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cpus, platform, release, arch } from 'node:os';
import { Gateway } from '../dist/gateway/index.js';
const dir=mkdtempSync(join(tmpdir(),'sigilrail-token-bench-'));
const fixture=join(dir,'fixture.cjs');
writeFileSync(fixture,`
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',l=>{const r=JSON.parse(l);if(r.id===undefined)return;const result=r.method==='initialize'?{protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'usage-bench',version:'1'}}:r.method==='tools/list'?{tools:[{name:'meter',inputSchema:{type:'object'}}]}:{content:[],_meta:{usage:{model:'fixture',inputTokens:104,outputTokens:20}}};console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));});`);
const n=300, warm=60;
const labels=['off','memory','sqlite','sqlite','memory','off','off','memory','sqlite'];
const report=[];
try {
  for(const [index,mode] of labels.entries()){
    const gw=new Gateway({port:0,host:'127.0.0.1',logLevel:'error',monitor:{requestLog:false},
      auth:{strategy:'api-key',apiKeys:[{key:'test-bench-only',name:'bench'}]},
      servers:[{id:'one',name:'one',transport:'stdio',command:process.execPath,args:[fixture]}],
      tokenIntelligence:mode==='off'?undefined:{enabled:true,...(mode==='sqlite'?{sqlitePath:join(dir,index+'.db')}:{})}});
    await gw.start();
    try {
      const base='http://127.0.0.1:'+gw.address().port+'/api/v1';
      const headers={authorization:'Bearer test-bench-only','content-type':'application/json'};
      const call=async()=>{const r=await fetch(base+'/tools/call',{method:'POST',headers,body:'{"server":"one","tool":"meter","arguments":{}}'}); if(!r.ok)throw Error('HTTP '+r.status);await r.arrayBuffer();};
      for(let i=0;i<warm;i++)await call();
      const elapsed=[], start=performance.now(), cpu=process.cpuUsage();
      for(let i=0;i<n;i++){const t=performance.now();await call();elapsed.push(performance.now()-t);}
      const wall=performance.now()-start, cost=process.cpuUsage(cpu);
      await new Promise(resolve=>setImmediate(resolve));
      const available=await fetch(base+'/token-usage/summary',{headers});
      if(mode==='off' && available.status!==404)throw Error('Disabled endpoint not disabled');
      const observed=available.ok?(await available.json()).events:null;
      if(mode!=='off'&&observed!==n+warm)throw Error('Missing fixture observations: '+observed);
      const sorted=elapsed.slice().sort((a,b)=>a-b);
      report.push({mode,n,warm,observed,p95Ms:sorted[Math.ceil(n*.95)-1],opsPerSecond:n*1000/wall,cpuMs:(cost.user+cost.system)/1000,rss:process.memoryUsage().rss,elapsedMs:elapsed});
    } finally { await gw.stop(); }
  }
  console.log(JSON.stringify({node:process.version,platform:platform()+' '+release()+' '+arch(),cpu:cpus()[0]?.model,scope:'Gateway in-process with loopback HTTP and real stdio MCP fixture; serial; shared host; no strict Admission',report},null,2));
}finally{rmSync(dir,{recursive:true,force:true});}
