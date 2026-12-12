/** Compare the existing native model catalog and the OMNIGATE SDK projection on the same Gateway.
 * Run npm run build, then node bench/omnigate-catalog.mjs.
 * No outbound provider, provider credential material, external demand or production throughput claim.
 */
import { randomUUID } from 'node:crypto';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Gateway } from '../dist/gateway/index.js';
import { modelProviderIds } from '../dist/providers/model-hub-config.js';

const key = randomUUID();
const modelHub = { openaiCompatibleCatalog: true };
for (const provider of modelProviderIds) modelHub[provider] = {
  apiKeyEnv: 'SIGILRAIL_PROVIDER_OMNIGATE_' + provider.toUpperCase(),
  models: Array.from({ length: 16 }, (_, index) => 'local-fixture-' + index),
  clientIds: ['key:omni-bench'],
};
const gateway = new Gateway({
  host:'127.0.0.1', port:0, logLevel:'error', servers:[], modelHub,
  auth:{strategy:'api-key', apiKeys:[{name:'omni-bench',key}]},
});
const routes = { native:'/api/v1/ai/models', sdk:'/v1/models' };
try {
  await gateway.start();
  const base = 'http://127.0.0.1:' + gateway.address().port;
  const sample = async (label, samples) => {
    const started = performance.now();
    const res = await fetch(base + routes[label], {
      headers:{authorization:'Bearer '+key}, signal:AbortSignal.timeout(3000),
    });
    if (res.status !== 200 || res.headers.get('cache-control') !== 'no-store') throw new Error('Invalid catalog response');
    const body = await res.json();
    if ((label === 'native' ? body.models : body.data).length !== 128) throw new Error('Unexpected alias count');
    samples?.push(Number((performance.now() - started).toFixed(4)));
  };
  const runs = [];
  for (let pair = 0; pair < 3; pair++) {
    for (const label of pair % 2 ? ['sdk','native'] : ['native','sdk']) {
      for (let i = 0; i < 50; i++) await sample(label);
      const values = [];
      const start = performance.now(), cpuStart = process.cpuUsage();
      for (let i = 0; i < 300; i++) await sample(label, values);
      const wallMs = performance.now() - start, cpu = process.cpuUsage(cpuStart);
      const sorted = values.slice().sort((a,b) => a-b);
      const quantile = p => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
      runs.push({pair,label,samples:values,p50Ms:quantile(.5),p95Ms:quantile(.95),p99Ms:quantile(.99),
        opsPerSecond:Number((300000/wallMs).toFixed(2)),combinedCpuMs:(cpu.user + cpu.system)/1000,
        processRssMb:Number((process.memoryUsage().rss / 1048576).toFixed(2))});
    }
  }
  console.log(JSON.stringify({runtime:process.version,platform:process.platform,cpu:cpus()[0]?.model,aliases:128,
    warmupPerRun:50,requestsPerRun:300,concurrency:1,runs},null,2));
} finally { await gateway.stop(); }
