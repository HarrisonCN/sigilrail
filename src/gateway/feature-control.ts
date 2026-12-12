import { randomUUID } from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import type { AuthedRequest } from '../auth/middleware.js';
import { gitopsEnforced } from '../config/gitops.js';
import { roleOf } from './control-plane.js';
import { ModelHubSchema } from '../providers/model-hub-config.js';
import { blocksModelHub } from './model-hub.js';
import { emitOpsEvent } from './ops-events.js';
import type { GatewayConfig } from '../utils/types.js';

interface ControlDeps {
  config(): GatewayConfig;
  generation(): number;
  apply(next:GatewayConfig, expectedGeneration:number): Promise<void>;
  authenticate: RequestHandler;
  isOperator(req:Request): boolean;
}

export class StaleFeatureControl extends Error {}
type State = 'enabled' | 'disabled' | 'unconfigured' | 'dependency-required' | 'locked' | 'unavailable';
type Category = 'ai' | 'resources' | 'infrastructure' | 'security';
type Row = {
  id:string; category:Category; configRef?:string; state:State; desired:boolean|null; effective:boolean|null;
  defaultState:boolean|null; dependencies:readonly string[]; source:'deployment'|'running-config'|'unavailable';
  risk:'standard'|'security'; maturity:'supported'|'experimental'|'unavailable';
  action:'switch'|'deployment'|'none'; restartRequired:boolean; reason?:string;
};
const catalog = 'model-catalog';
const hub = 'model-hub';
const inference = 'sdk-inference';
const metrics = 'prometheus-export';
const input = z.object({feature:z.literal(metrics),enabled:z.boolean(),revision:z.string().regex(/^[a-f0-9-]{36}:\d{1,15}$/)}).strict();

function metricsBlock(config:GatewayConfig): string|undefined {
  if (gitopsEnforced(config)) return 'gitops-managed';
  if (roleOf(config)!=='all') return 'deployment-managed';
  if (config.controlPlane?.configApi!==true) return 'config-api-disabled';
  if (config.auth?.strategy!=='api-key' || config.auth.protect?.metrics!==true || config.tenants?.length || config.tenancy) {
    return 'protected-api-key-metrics-required';
  }
  return undefined;
}

function all(config:GatewayConfig): Row[] {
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
  const m = config.monitor?.prometheus===true, reason=metricsBlock(config);
  return [
    ai(hub,'modelHub',hasHub?true:null,[],block),
    ai(catalog,'modelHub.openaiCompatibleCatalog',hasHub?!!config.modelHub?.openaiCompatibleCatalog:null,[hub],block),
    ai(inference,'modelHub.openaiCompatibleInference',hasHub?!!config.modelHub?.openaiCompatibleInference:null,
      [catalog],block ?? (hasHub&&!config.modelHub?.openaiCompatibleCatalog?'model-catalog-required':undefined)),
    ai('universal-keys','modelHub.universalKeys',hasHub?!!config.modelHub?.universalKeys:null,
      [inference],block ?? (hasHub&&!config.modelHub?.openaiCompatibleInference?'sdk-inference-required':undefined)),
    unavailable('native-streaming',[inference]),
    {id:metrics,category:'infrastructure',configRef:'monitor.prometheus',state:m?'enabled':'disabled',
      desired:m,effective:m,defaultState:false,dependencies:['authentication'],source:'running-config',
      risk:'standard',maturity:'supported',action:reason?'none':'switch',restartRequired:false,...(reason?{reason}:{})},
    locked('authentication','auth.strategy','operator-deployment-only'),
    locked('authorization','auth.apiKeys','runtime-enforced'),
    locked('strict-admission','runtimeTrust','operator-deployment-only'),
    locked('audit-evidence','runtimeTrust','operator-deployment-only'),
  ];
}

function originGuard(req:Request): boolean {
  const port=req.socket.localPort, expected='127.0.0.1:'+port, host=req.get('Host');
  const origin=req.get('Origin'), site=req.get('Sec-Fetch-Site');
  return !!port && req.socket.remoteAddress==='127.0.0.1' &&
    (host===expected || (port===80 && host==='127.0.0.1')) &&
    (!origin || origin===new URL('http://'+expected).origin) && (!site || site==='same-origin' || site==='none');
}

export function createFeatureControl(deps:ControlDeps) {
  const router = Router();
  const bootId = randomUUID();
  const revision = ()=>bootId+':'+deps.generation();
  const snapshot = ()=>({revision:revision(),features:all(deps.config())});
  const operator:RequestHandler = (req,res,next)=>{
    res.set('Cache-Control','no-store');
    const config=deps.config();
    if (config.host!=='127.0.0.1' || config.security?.trustProxy || !originGuard(req)) {
      return void res.status(403).json({error:'local-control-required'});
    }
    if (!config.auth || config.auth.strategy==='none' || !(req as AuthedRequest).clientId || !deps.isOperator(req))
      return void res.status(403).json({error:'operator-required'});
    next();
  };
  const guard = [deps.authenticate,operator];
  router.get('/',...guard,(_req,res)=>{res.json(snapshot());});
  router.get('/feature/:id',...guard,(req,res)=>{
    const feature=all(deps.config()).find(feature=>feature.id===req.params.id);
    if (!feature) return void res.status(404).json({error:'feature-unknown'});
    res.json({revision:revision(),feature});
  });
  const mutate=(apply:boolean):RequestHandler=>async (req,res)=>{
    if (!req.is('application/json') || Object.keys(req.query).length) return void res.status(400).json({error:'invalid-feature-change'});
    const parsed=input.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({error:'invalid-feature-change'});
    const generation=deps.generation(), config=deps.config(), requested=parsed.data;
    if (requested.revision!==revision()) return void res.status(409).json({error:'stale-feature-revision'});
    const blocked=metricsBlock(config);
    if (blocked) return void res.status(409).json({error:blocked});
    const from = config.monitor?.prometheus===true;
    if (!apply) return void res.json({revision:revision(),feature:metrics,from,to:requested.enabled,
      scope:'this-process',persistent:false,restartRequired:false});
    if (res.destroyed) return;
    if (from===requested.enabled) return void res.json(snapshot());
    try {
      // Only a schema-valid boolean is constructed. No caller/write path for arbitrary fields.
      await deps.apply({...config,monitor:{...config.monitor,prometheus:requested.enabled}},generation);
      emitOpsEvent({kind:'config-apply',severity:'info',source:'feature-control',subject:(req as AuthedRequest).clientId,
        detail:'Protected Prometheus export '+(requested.enabled?'enabled':'disabled')+' by revision-checked runtime update'});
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
