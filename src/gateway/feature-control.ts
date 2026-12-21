import { randomUUID } from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import type { AuthedRequest } from '../auth/middleware.js';
import { gitopsEnforced } from '../config/gitops.js';
import { roleOf } from './control-plane.js';
import { ModelHubSchema } from '../providers/model-hub-config.js';
import { blocksModelHub } from './model-hub-boundary.js';
import { emitOpsEvent } from './ops-events.js';
import type { ManagedMetricsStore } from '../config/managed-metrics.js';
import type { GatewayConfig } from '../utils/types.js';

interface ControlDeps {
  config(): GatewayConfig;
  generation(): number;
  apply(next:GatewayConfig, expectedGeneration:number): Promise<void>;
  managed?: ManagedMetricsStore;
  commitManaged?(write:()=>void): Promise<void>;
  busy?(): boolean;
  authenticate: RequestHandler;
  isOperator(req:Request): boolean;
}

export class StaleFeatureControl extends Error {}
type State = 'enabled' | 'disabled' | 'unconfigured' | 'dependency-required' | 'locked' | 'unavailable';
type Category = 'ai' | 'resources' | 'infrastructure' | 'security';
type Row = {
  id:string; category:Category; configRef?:string; state:State; desired:boolean|null; effective:boolean|null;
  defaultState:boolean|null; dependencies:readonly string[]; source:'deployment'|'running-config'|'managed-store'|'unavailable';
  persisted?: boolean|null;
  risk:'standard'|'security'; maturity:'supported'|'experimental'|'unavailable';
  action:'switch'|'deployment'|'none'; restartRequired:boolean; reason?:string;
};
const catalog = 'model-catalog';
const hub = 'model-hub';
const inference = 'sdk-inference';
const metrics = 'prometheus-export';
const revisionToken = z.string().regex(/^[a-f0-9-]{36}:\d{1,15}(?::(?:\d{1,15}|x))?$/);
const change = z.object({feature:z.literal(metrics),enabled:z.boolean(),revision:revisionToken}).strict();
const restore = z.object({feature:z.literal(metrics),restoreRevision:z.number().int().nonnegative(),revision:revisionToken}).strict();
const input = z.union([change,restore]);

function metricsBlock(config:GatewayConfig): string|undefined {
  if (gitopsEnforced(config)) return 'gitops-managed';
  if (roleOf(config)!=='all') return 'deployment-managed';
  if (config.controlPlane?.configApi!==true) return 'config-api-disabled';
  if (config.auth?.strategy!=='api-key' || config.auth.protect?.metrics!==true || config.tenants?.length || config.tenancy) {
    return 'protected-api-key-metrics-required';
  }
  return undefined;
}

// Explicit local CLI delegation is subordinate to all deployment configuration.
export function managedMetricsEligible(config:GatewayConfig): boolean {
  return config.monitor===undefined && config.host==='127.0.0.1' && !config.security?.trustProxy &&
    !config.federation && (!config.state?.store || config.state.store==='memory') && !metricsBlock(config);
}

function managedBlock(config:GatewayConfig, store:ManagedMetricsStore):string|undefined {
  if (config.monitor!==undefined) return 'metrics-deployment-owned';
  if (!managedMetricsEligible(config)) return metricsBlock(config) ?? 'deployment-managed';
  if (!store.head) return 'managed-store-unavailable';
  return undefined;
}

function all(config:GatewayConfig, store?:ManagedMetricsStore): Row[] {
  const hasHub = !!config.modelHub;
  const block = hasHub && (blocksModelHub(config) || !ModelHubSchema.safeParse(config.modelHub).success) ? 'model-hub-boundary' : undefined;
  const ai = (id:string,ref:string,configured:boolean|null,parents:readonly string[],reason?:string):Row=>({
    id,category:'ai',configRef:ref,desired:configured,effective:configured===true && !reason,
    state:configured===null?'unconfigured':reason?'dependency-required':configured?'enabled':'disabled',
    defaultState:false,dependencies:parents,source:'deployment',risk:'standard',maturity:'experimental',
    action:'deployment',restartRequired:true,...(reason ? {reason} : {}),
  });
  const locked = (id:string,ref:string,reason:string):Row=>({
    id,category:'security',configRef:ref,desired:null,effective:null,state:'locked',defaultState:null,
    dependencies:[],source:'deployment',risk:'security',maturity:'supported',action:'none',restartRequired:false,reason,
  });
  const unavailable = (id:string, deps:readonly string[]):Row=>({
    id,category:'ai',state:'unavailable',desired:null,effective:false,defaultState:null,dependencies:deps,
    source:'unavailable',risk:'standard',maturity:'unavailable',action:'none',restartRequired:false,
  });
  const managed = store && managedMetricsEligible(config);
  const m = managed ? store.head?.enabled===true : config.monitor?.prometheus===true;
  const reason=store ? managedBlock(config,store) : metricsBlock(config);
  const metricsState=managed && !store.head ? 'unavailable' : m ? 'enabled' : 'disabled';
  return [
    ai(hub,'modelHub',hasHub?true:null,[],block),
    ai(catalog,'modelHub.openaiCompatibleCatalog',hasHub?!!config.modelHub?.openaiCompatibleCatalog:null,[hub],block),
    ai(inference,'modelHub.openaiCompatibleInference',hasHub?!!config.modelHub?.openaiCompatibleInference:null,
      [catalog],block ?? (hasHub&&!config.modelHub?.openaiCompatibleCatalog?'model-catalog-required':undefined)),
    ai('universal-keys','modelHub.universalKeys',hasHub?!!config.modelHub?.universalKeys:null,
      [inference],block ?? (hasHub&&!config.modelHub?.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ...(config.modelHub?.universalKeys ? [
      ai('si-key-rpm-restart-hold','modelHub.universalKeys.restartRpmSafetyHold',
        !!config.modelHub.universalKeys.restartRpmSafetyHold,['universal-keys'],block),
    ] : []),
    unavailable('native-streaming',[inference]),
    ...(config.modelHub?.openai ? [
      ai('openai-responses-sse','modelHub.openaiResponsesStreaming',!!config.modelHub.openaiResponsesStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    ...(config.modelHub?.xai ? [
      ai('xai-responses-sse','modelHub.xaiResponsesStreaming',!!config.modelHub.xaiResponsesStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    ...(config.modelHub?.anthropic ? [
      ai('anthropic-chat-sse','modelHub.anthropicChatStreaming',!!config.modelHub.anthropicChatStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    ...(config.modelHub?.gemini ? [
      ai('gemini-chat-sse','modelHub.geminiChatStreaming',!!config.modelHub.geminiChatStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    ...(config.modelHub?.deepseek ? [
      ai('deepseek-chat-sse','modelHub.deepseekChatStreaming',!!config.modelHub.deepseekChatStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    ...(config.modelHub?.moonshot ? [
      ai('moonshot-chat-sse','modelHub.moonshotChatStreaming',!!config.modelHub.moonshotChatStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    ...(config.modelHub?.qwen ? [
      ai('qwen-chat-sse','modelHub.qwenChatStreaming',!!config.modelHub.qwenChatStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    ...(config.modelHub?.zai ? [
      ai('zai-chat-sse','modelHub.zaiChatStreaming',!!config.modelHub.zaiChatStreaming,
        [inference],block ?? (!config.modelHub.openaiCompatibleInference?'sdk-inference-required':undefined)),
    ] : []),
    {id:metrics,category:'infrastructure',configRef:'monitor.prometheus',state:metricsState,
      desired:metricsState==='unavailable'?null:m,effective:m,defaultState:false,dependencies:['authentication'],
      source:managed?'managed-store':store?'deployment':'running-config',
      ...(store?{persisted:store.head?.enabled??null}:{}),
      risk:'standard',maturity:'supported',action:reason?'none':'switch',restartRequired:false,...(reason?{reason}:{})},
    locked('authentication','auth.strategy','operator-deployment-only'),
    locked('authorization','auth.apiKeys','runtime-enforced'),
    locked('strict-admission','runtimeTrust','operator-deployment-only'),
    locked('audit-evidence','runtimeTrust','operator-deployment-only'),
  ];
}

export function originGuard(req:Request): boolean {
  const port=req.socket.localPort, expected='127.0.0.1:'+port, host=req.get('Host');
  const origin=req.get('Origin'), site=req.get('Sec-Fetch-Site');
  return !!port && req.socket.remoteAddress==='127.0.0.1' &&
    (host===expected || (port===80 && host==='127.0.0.1')) &&
    (!origin || origin===new URL('http://'+expected).origin) && (!site || site==='same-origin' || site==='none');
}

export function createFeatureControl(deps:ControlDeps) {
  const router = Router();
  const bootId = randomUUID();
  const revision = ()=>bootId+':'+deps.generation()+(deps.managed?':'+(deps.managed.head?.revision??'x'):'');
  const snapshot = ()=>({revision:revision(),runtimeGeneration:deps.generation(),features:all(deps.config(),deps.managed),
    ...(deps.managed?{managed:{health:!deps.managed.head?'unavailable':managedBlock(deps.config(),deps.managed)?'deployment-owned':'ready',
      revision:deps.managed.head?.revision??null,modifiedAt:deps.managed.head?.modifiedAt??null,
      ...(managedBlock(deps.config(),deps.managed)?{}:{restorable:deps.managed.history?.slice(0,-1)
        .filter(row=>row.enabled!==deps.managed!.head?.enabled).map(({revision,enabled,modifiedAt})=>({revision,enabled,modifiedAt}))??[]})}}:{})});
  const operator:RequestHandler = (req,res,next)=>{
    res.set('Cache-Control','no-store');
    const config=deps.config();
    if (config.host!=='127.0.0.1' || config.security?.trustProxy || !originGuard(req)) {
      return void res.status(403).json({error:'local-control-required'});
    }
    if (!config.auth || config.auth.strategy==='none' || !(req as AuthedRequest).clientId || !deps.isOperator(req))
      return void res.status(403).json({error:'operator-required'});
    if (deps.managed && deps.busy?.()) return void res.status(409).json({error:'feature-control-busy'});
    next();
  };
  const guard = [deps.authenticate,operator];
  router.get('/',...guard,(_req,res)=>{res.json(snapshot());});
  router.get('/feature/:id',...guard,(req,res)=>{
    const feature=all(deps.config(),deps.managed).find(feature=>feature.id===req.params.id);
    if (!feature) return void res.status(404).json({error:'feature-unknown'});
    res.json({revision:revision(),feature});
  });
  router.get('/history',...guard,(_req,res)=>{
    if (!deps.managed?.history) return void res.status(404).json({error:'managed-history-unavailable'});
    res.json({history:deps.managed.history});
  });
  const mutate=(apply:boolean):RequestHandler=>async (req,res)=>{
    if (!req.is('application/json') || Object.keys(req.query).length) return void res.status(400).json({error:'invalid-feature-change'});
    const parsed=input.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({error:'invalid-feature-change'});
    const generation=deps.generation(), config=deps.config(), requested=parsed.data;
    if (requested.revision!==revision()) return void res.status(409).json({error:'stale-feature-revision'});
    const store=deps.managed;
    const blocked=store?managedBlock(config,store):metricsBlock(config);
    if (blocked) return void res.status(409).json({error:blocked});
    const head=store?.head;
    const from = head?.enabled ?? config.monitor?.prometheus===true;
    const restoreRevision='restoreRevision' in requested ? requested.restoreRevision : undefined;
    const retained=restoreRevision===undefined ? undefined : store?.history?.find(row=>row.revision===restoreRevision);
    if (restoreRevision!==undefined && (!head || !retained || retained.revision>=head.revision || retained.enabled===from))
      return void res.status(409).json({error:'feature-restore-unavailable'});
    const enabled='enabled' in requested ? requested.enabled : retained!.enabled;
    if (!apply) return void res.json({revision:revision(),feature:metrics,from,to:enabled,...(restoreRevision===undefined?{}:{restoreRevision}),
      scope:store?'managed-store':'this-process',persistent:!!store,restartRequired:false});
    if (res.destroyed) return;
    try {
      // Only a schema-valid boolean is constructed. No caller/write path for arbitrary fields.
      const actor=(req as AuthedRequest).clientId!;
      if (store && head && deps.commitManaged) {
        await deps.commitManaged(()=>{
          if (res.destroyed || requested.revision!==revision() || !managedMetricsEligible(deps.config()) || !deps.isOperator(req))
            throw new StaleFeatureControl();
          if (!store.set(head.revision,enabled,actor)) throw new StaleFeatureControl();
        });
      } else {
        if (store) throw new Error('Managed feature control unavailable');
        if (from===enabled) return void res.json(snapshot());
        await deps.apply({...config,monitor:{...config.monitor,prometheus:enabled}},generation);
      }
      emitOpsEvent({kind:'config-apply',severity:'info',source:'feature-control',subject:actor,
        detail:'Protected Prometheus export '+(enabled?'enabled':'disabled')+
          (restoreRevision!==undefined ? ' by restoring retained revision '+restoreRevision :
            store?' by durable managed update':' by revision-checked runtime update')});
      res.json(snapshot());
    } catch (error) {
      res.status(error instanceof StaleFeatureControl ? 409 : 503)
        .json({error:error instanceof StaleFeatureControl?'stale-feature-revision':'feature-apply-failed'});
    }
  };
  router.post('/preview',...guard,mutate(false));
  router.post('/apply',...guard,mutate(true));
  return router;
}
