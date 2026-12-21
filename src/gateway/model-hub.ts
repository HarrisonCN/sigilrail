import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Router, json, type Request, type RequestHandler, type Response } from 'express';
import { hashApiKey, isHashedKey, normalizeApiKeys, type AuthedRequest, type AuthMiddleware } from '../auth/middleware.js';
import { setRateLimitHeaders, type RateLimitDecision } from '../auth/ratelimit.js';
import { isRestricted } from '../auth/scopes.js';
import { modelProviderIds, ModelHubModelIdSchema, ModelHubSchema, ModelInferenceSchema, type ModelHubConfig, type ModelProviderId } from '../providers/model-hub-config.js';
import { providerSecretPattern, type ProviderCredentialStore } from '../providers/memory-credentials.js';
import { exportModelPolicyProposal, modelPolicyBaseDigest, type modelPolicyProposalGroup } from '../security/model-policy-proposal-format.js';
import { beginProviderDiscovery, type ProviderDiscoveryMetadata, discoverProviderModels, hasModelDiscovery, type DiscoveryFailure } from '../providers/provider-model-discovery.js';
import { textAdapters } from '../providers/registry.js';
import { EnvProvider, SECRET_REF } from '../secrets/index.js';
import { envAllowed } from '../transport/isolation.js';
import type { GatewayConfig, McpServerConfig } from '../utils/types.js';
import { emitOpsEvent } from './ops-events.js';
import { withLockout, type LockoutTracker } from '../security/lockout.js';
import type { AuthenticatedModelKey, UniversalModelKeys } from '../secrets/universal-model-keys.js';
import { blocksNativeWindowsStorage, requireModelHubStoragePlatform } from '../secrets/model-hub-storage-platform.js';
import type { TokenUsageLedger, TokenUsageEvent } from '../observability/token-usage.js';
import type { SdkInference, SdkInput, SdkStream } from './omnigate-inference.js';
import { admitOpenAiTextAttempt, MODEL_HUB_DEFAULT_OUTPUT_TOKENS, QUOTED_OPENAI_TEXT_MODEL } from '../costs/model-attempt-quote.js';
import type { ModelHubLifetimeHold } from '../costs/model-lifetime-hold.js';

const siKeyRpmWindowMs=60_000;

function effectiveTextOutputTokens(deploymentOutputTokens: number, keyMaxOutputTokens?: number): number {
  return Math.min(deploymentOutputTokens, keyMaxOutputTokens ?? deploymentOutputTokens);
}

function wantsStream(request:SdkInput):request is SdkStream {
  // Only request-bound, validated SDK projections can set this flag.
  return 'stream' in request && Object.hasOwn(request,'stream') && request.stream===true;
}

function sdkStreamingEnabled(config:ModelHubConfig|undefined,kind:SdkInference|undefined,provider:string|undefined):boolean {
  if(kind==='responses'&&provider==='openai')return config?.openaiResponsesStreaming===true;
  if(kind==='responses'&&provider==='xai')return config?.xaiResponsesStreaming===true;
  if(kind==='chat'&&provider==='anthropic')return config?.anthropicChatStreaming===true;
  if(kind==='chat'&&provider==='gemini')return config?.geminiChatStreaming===true;
  if(kind==='chat'&&provider==='deepseek')return config?.deepseekChatStreaming===true;
  if(kind==='chat'&&provider==='moonshot')return config?.moonshotChatStreaming===true;
  if(kind==='chat'&&provider==='qwen')return config?.qwenChatStreaming===true;
  if(kind==='chat'&&provider==='zai')return config?.zaiChatStreaming===true;
  return false;
}

interface ModelHubContext {
  config(): GatewayConfig;
  generation(): number;
  active(): boolean;
  managedCredentials?: ProviderCredentialStore;
  tokenUsage?: TokenUsageLedger;
  lifetimeBudget?: ModelHubLifetimeHold;
  keys?: {store:UniversalModelKeys; module:typeof import('../secrets/universal-model-keys.js');
    resolveClient(id: string): ReturnType<NonNullable<AuthMiddleware['resolveClient']>> | undefined;
    lockout(): LockoutTracker | undefined;
  };
  authenticate: RequestHandler;
  takeRateLimit(req: Request): RateLimitDecision | undefined | Promise<RateLimitDecision | undefined>;
  admit: RequestHandler;
}


/** Reject an explicitly configured exposure before MCP peers are started or changed. */
export function assertModelHubSecretIsolation(config: GatewayConfig, servers: readonly McpServerConfig[] = config.servers): void {
  // Express accepts route patterns as well as literal mount paths. Reserve the SDK namespace
  // without changing the existing bridge's behavior for any configuration not opting in.
  if (config.modelHub?.openaiCompatibleInference &&
    ((config.openai?.path ?? '/openai/v1') !== '/openai/v1' || (config.mcp?.path ?? '/mcp') !== '/mcp')) {
    throw new Error('SDK model inference requires the default OpenAI bridge and MCP mount paths');
  }
  const management = config.modelHub?.credentialManagement;
  const masterRef = management?.mode === 'encrypted-local' ? management.masterKeyEnv : undefined;
  const keyRef = config.modelHub?.universalKeys?.integrityKeyEnv;
  const budgetRef = config.modelHub?.openaiTextAttemptQuote?.lifetimeReservation?.integrityKeyEnv;
  if (budgetRef) {
    requireModelHubStoragePlatform('Model Hub lifetime budget store');
    const budget = process.env[budgetRef], upstreamRef = config.modelHub?.openai?.apiKeyEnv;
    if (!budget || !keyRef || !upstreamRef || budget === process.env[keyRef] || budget === process.env[upstreamRef] ||
        normalizeApiKeys(config.auth?.apiKeys).some(item=>item.key===budget || item.key.toLowerCase()===hashApiKey(budget))) {
      throw new Error('Model Hub lifetime budget requires a distinct private integrity key');
    }
  }
  if ((masterRef || keyRef || budgetRef) && (config.secrets || servers.some(server => server.enabled !== false && (server.transport ?? 'stdio') === 'stdio'))) {
    throw new Error(masterRef ? 'Model Hub encrypted credentials require a dedicated gateway without stdio or generic secret providers'
      : 'Universal model keys require a dedicated gateway without stdio or generic secret providers');
  }
  const names = modelProviderIds.flatMap(id => config.modelHub?.[id]?.apiKeyEnv ?? []);
  if (masterRef) names.push(masterRef);
  if (keyRef) names.push(keyRef);
  if (budgetRef) names.push(budgetRef);
  for (const name of names) {
    const match = (value: string) => envAllowed(value, [name]);
    const invokes = (value: string) =>
      [...value.matchAll(/\$\{([^}]+)\}/g)].some(r => match(r[1]!)) ||
      [...value.matchAll(new RegExp(SECRET_REF.source, 'g'))].some(r => match(r[2]!));
    if (envAllowed(name, config.security?.stdioEnvPassthrough ?? []) || servers.some(server => {
      if (server.enabled === false) return false;
      const values = [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {}),
        ...server.args ?? [], ...server.inject?.map(inject => inject.ref) ?? [], server.command ?? '', server.url ?? ''];
      return envAllowed(name, server.envPassthrough ?? []) || values.some(invokes);
    })) throw new Error('Model Hub provider credential must not be shared with MCP upstreams');
  }
}

/** Never offer a parallel execution path in deployments with unsupported controls. */
export function blocksModelHub(c: GatewayConfig): boolean {
  return c.host !== '127.0.0.1' || c.auth?.strategy !== 'api-key' ||
    !!c.security?.trustProxy || !!c.tenants?.length || !!c.tenancy ||
    !!(c.runtimeTrust || c.dlp || c.policy || c.policyEngine || c.approvalFlows ||
      c.compliance || c.quotas || c.costs || c.realtimeBudgets || c.billing || c.sanitize || c.privacy ||
      c.agentIdentity || c.controlPlane || c.plugins?.length || c.state?.store === 'redis');
}

export function createModelHubRouter(ctx: ModelHubContext, sdkCatalog?: Router,
  sdkHandlers?: typeof import('./omnigate-inference.js')): Router {
  const router = Router();
  const vaultWriteAttempts: number[] = [];
  let managementLimit = 4096;
  let managementJson = json({ limit: managementLimit, inflate: false });
  const expectedRevision = z.uuid();
  const managementWrite = z.object({ expectedRevision, secret: z.string().regex(providerSecretPattern) }).strict();
  const managementDelete = z.object({ expectedRevision }).strict();
  const parseProvider = z.enum(modelProviderIds);
  const env = new EnvProvider('model-hub');
  let parserLimit = 16 * 1024;
  let parser = json({ limit: parserLimit, inflate: false });
  const credentials = new WeakMap<Response, { secret: string; reference: string; provider: ModelProviderId }>();
  // Shared for all authorized keys. At most six dispatch attempts in a rolling minute, two concurrent.
  const dispatchedAt: number[] = [];
  let active = 0;
  const takeOutboundRequestToken = () => {
    const now = performance.now();
    while (dispatchedAt[0] !== undefined && dispatchedAt[0] <= now - 60_000) dispatchedAt.shift();
    if (dispatchedAt.length >= 6) return false;
    dispatchedAt.push(now);
    return true;
  };
  const acquireOutbound = () => {
    if (active >= 2 || !takeOutboundRequestToken()) return false;
    active++;
    return true;
  };
  const settings = () => {
    const current = ctx.config();
    if (!ctx.active() || blocksModelHub(current)) return undefined;
    const parsed = ModelHubSchema.safeParse(current.modelHub);
    return parsed.success ? parsed.data : undefined;
  };
  const enabled: RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!settings()) return void res.status(404).json({ error: 'model-hub-unavailable', status: 'not-dispatched' });
    // Model calls intentionally do not inherit permissive CORS origin lists or custom Host aliases.
    const host = req.get('Host');
    const port = req.socket.localPort;
    const origin = req.get('Origin');
    const site = req.get('Sec-Fetch-Site');
    if (req.socket.remoteAddress !== '127.0.0.1' || !port ||
      (host !== ('127.0.0.1:' + port) && !(port === 80 && host === '127.0.0.1')) ||
      (origin !== undefined && origin !== new URL('http://' + host).origin) ||
      (site !== undefined && site !== 'same-origin' && site !== 'none')) {
      return void res.status(403).json({ error: 'model-hub-origin-denied', status: 'not-dispatched' });
    }
    next();
  };
  const canUse = (req: Request, allowed: readonly string[]): boolean => {
    const { clientId, scope } = req as AuthedRequest;
    if (!clientId || !scope?.name || clientId !== 'key:' + scope.name || isRestricted(scope) || !allowed.includes(clientId)) return false;
    const entries = normalizeApiKeys(ctx.config().auth?.apiKeys).filter((entry) => entry.name === scope.name);
    // Duplicate labels make the credential identity ambiguous.
    return entries.length === 1;
  };
  const delegated = new WeakMap<Request, AuthenticatedModelKey>();
  const issuerVerifier = (owner: string) => {
    const entry = normalizeApiKeys(ctx.config().auth?.apiKeys).find(item=>typeof item.name==='string' && 'key:'+item.name===owner);
    return entry ? isHashedKey(entry.key) ? entry.key.toLowerCase() : hashApiKey(entry.key) : undefined;
  };
  const sdkAuth: RequestHandler = (req,res,next) => {
    const token = req.get('Authorization')?.match(/^Bearer[ ]+(sk-si-.*)$/i)?.[1];
    if (!token || !ctx.keys) return ctx.authenticate(req,res,next);
    return dynamicAuth(req,res,next);
  };
  const dynamicAuth = withLockout((req,res,next) => {
    delegated.delete(req);
    const authed = req as AuthedRequest;
    authed.clientId = undefined;
    authed.scope = undefined;
    const token = req.get('Authorization')?.match(/^Bearer[ ]+(sk-si-.*)$/i)?.[1];
    const cfg = settings()?.universalKeys;
    let key;
    try { key = cfg && token ? ctx.keys?.store.find(token) : undefined; }
    catch { return void res.status(503).json({error:'model-key-store-unavailable'}); }
    const original = key && ctx.keys?.resolveClient(key.owner);
    const binding = key && issuerVerifier(key.owner);
    if (!key || !original?.known || !original.scope?.name || isRestricted(original.scope) ||
      !cfg?.issuerClientIds.includes(key.owner) || !binding || !ctx.keys?.store.matchesIssuer(key,binding)) {
      return void res.status(401).json({error:'invalid-model-api-key'});
    }
    // Preserve the issuing principal's current Gateway identity and rate limit;
    // a request-local restriction can only narrow it on the four SDK routes.
    authed.clientId = key.owner;
    authed.scope = original.scope;
    delegated.set(req,key);
    next();
  },()=>ctx.keys?.lockout());
  // A projection of this synchronous authorization boundary only. Never retain
  // across awaits, or treat discovery (including a complete list) as a grant.
  const textAccess = (req: Request, config: ModelHubConfig | undefined, provider: ModelProviderId) => {
    const connection = config?.[provider];
    if (!connection || !canUse(req, connection.clientIds)) return undefined;
    const grant = delegated.get(req);
    const granted = (id: string) => !grant || grant.models.includes(provider + '/' + id);
    return {
      list: () => connection.models.filter(granted),
      resolve: (id: string) => connection.models.includes(id) && granted(id) ? connection : undefined,
    };
  };
  const access: RequestHandler = (req, res, next) => {
    const current = settings();
    if (!current) return void res.status(404).json({ error: 'model-hub-unavailable', status: 'not-dispatched' });
    if (!modelProviderIds.some(id => current[id] && canUse(req, current[id].clientIds))) return void res.status(403).json({ error: 'model-access-denied', status: 'not-dispatched' });
    next();
  };
  const rate: RequestHandler = async (req, res, next) => {
    try {
      const d = await ctx.takeRateLimit(req);
      if (d) {
        setRateLimitHeaders(res, d.limit, d.remaining, d.resetAt);
        if (!d.allowed) return void res.set('Retry-After', String(d.retryAfter ?? 1)).status(429)
          .json({ error: 'rate-limited', status: 'not-dispatched' });
      }
      next();
    } catch { res.status(503).json({ error: 'rate-limit-unavailable', status: 'not-dispatched' }); }
  };
  const budgetObserver: RequestHandler = (req,res,next) => {
    const observers=settings()?.openaiTextAttemptQuote?.lifetimeReservation?.observerClientIds;
    if(!observers || !ctx.lifetimeBudget) return void res.status(404).json({error:'model-budget-view-unavailable'});
    if(!canUse(req,observers)) return void res.status(403).json({error:'model-budget-view-denied'});
    next();
  };
  let nextBudgetRead=0;
  router.get('/budget/lifetime',enabled,ctx.authenticate,budgetObserver,rate,ctx.authenticate,budgetObserver,(req,res)=>{
    if (Object.keys(req.query).length || req.headers['transfer-encoding'] ||
        (req.headers['content-length'] && req.headers['content-length']!=='0')) {
      return void res.status(400).json({error:'invalid-model-budget-view-request'});
    }
    const now=performance.now();
    if(now<nextBudgetRead) return void res.set('Retry-After','1').status(429).json({error:'model-budget-view-rate'});
    nextBudgetRead=now+1000;
    try { res.json(ctx.lifetimeBudget!.summary()); }
    catch { res.status(503).json({error:'model-budget-view-unavailable'}); }
  });
  const readInput: RequestHandler = (req, res, next) => {
    if (!req.is('application/json')) return void res.status(415).json({ error: 'json-required', status: 'not-dispatched' });
    const limit = Math.min(16 * 1024, ctx.config().security?.maxBodyBytes ?? 16 * 1024);
    if (limit !== parserLimit) {
      parserLimit = limit;
      parser = json({ limit, inflate: false });
    }
    parser(req, res, (error?: { status?: number }) => {
      if (!error) return next();
      const status = error.status === 413 || error.status === 415 ? error.status : 400;
      res.status(status).json({ error: 'invalid-inference-body', status: 'not-dispatched' });
    });
  };
  const managerAccess: RequestHandler = (req, res, next) => {
    const management = settings()?.credentialManagement;
    if (!management || !ctx.managedCredentials) return void res.status(404).json({ error: 'credential-management-unavailable' });
    if (!canUse(req, management.managerClientIds)) return void res.status(403).json({ error: 'credential-management-denied' });
    next();
  };
  const readManagement: RequestHandler = (req, res, next) => {
    if (!req.is('application/json')) return void res.status(415).json({ error: 'json-required' });
    // Do not forward body-parser errors or permit compressed or multipart credentials.
    const limit = Math.min(4096, ctx.config().security?.maxBodyBytes ?? 4096);
    if (limit !== managementLimit) {
      managementLimit = limit;
      managementJson = json({ limit, inflate: false });
    }
    managementJson(req, res, (error?: { status?: number }) => {
      if (!error) return next();
      req.body = undefined;
      res.status(error.status === 413 || error.status === 415 ? error.status : 400).json({ error: 'invalid-credential-body' });
    });
  };
  router.get('/credentials', enabled, ctx.authenticate, managerAccess, rate, ctx.authenticate, managerAccess, (req, res) => {
    const config = settings();
    const store = ctx.managedCredentials;
    if (!store || !config) return void res.status(404).json({ error: 'credential-management-unavailable' });
    // Manager-only guidance, never an authorization decision. This adds no
    // outbound calls or secret reads and returns no issuer identities or grants.
    const handoff = (allowed: readonly string[]) => {
      if (blocksNativeWindowsStorage()) return 'windows-unsupported';
      if (!config.universalKeys || !ctx.keys) return 'not-enabled';
      const keys = ctx.keys;
      const matched = config.universalKeys.issuerClientIds.some(id => {
        if (!allowed.includes(id)) return false;
        const client = keys.resolveClient(id);
        return client?.known && client.scope?.name && id === 'key:' + client.scope.name && !isRestricted(client.scope);
      });
      return matched ? 'issuer-sign-in' : 'no-matching-issuer';
    };
    try {
      const onboarding = req.get('X-Sigilrail-Onboarding') === '1';
      const slots = modelProviderIds.flatMap(provider => {
        const slot = config[provider];
        if (!slot?.credentialSource) return [];
        const status = store.status(provider);
        return [onboarding ? { ...status, onboarding: {
          catalog: hasModelDiscovery(provider) ? 'provider' : 'manual',
          siKey: !slot.models.length ? 'deployment-approval-required' : handoff(slot.clientIds),
        } } : status];
      });
      res.json({ credentials: slots, ...(config.credentialManagement?.mode === 'encrypted-local' ? { storage: 'encrypted-local' } : {}) });
    } catch { res.status(503).json({ error: 'credential-store-unavailable' }); }
  });
  const updateCredential: RequestHandler = (req, res) => {
    const updating = req.method === 'PUT';
    const raw = req.body;
    req.body = undefined;
    if (res.destroyed) return;
    if (Object.keys(req.query).length) return void res.status(400).json({ error: 'invalid-credential-request' });
    const parsedProvider = parseProvider.safeParse(req.params.provider);
    const provider = parsedProvider.success ? parsedProvider.data : undefined;
    const config = settings();
    const store = ctx.managedCredentials;
    if (!store || !provider || !config?.[provider]?.credentialSource) {
      return void res.status(404).json({ error: 'credential-slot-unavailable' });
    }
    const change = updating ? managementWrite.safeParse(raw) : managementDelete.safeParse(raw);
    if (!change.success) return void res.status(400).json({ error: 'invalid-credential-body' });
    const secret = 'secret' in change.data ? change.data.secret : undefined;
    if (typeof secret === 'string') {
      const digest = hashApiKey(secret);
      if (normalizeApiKeys(ctx.config().auth?.apiKeys).some(entry => entry.key === secret || entry.key.toLowerCase() === digest)) {
        return void res.status(400).json({ error: 'gateway-key-is-not-provider-credential' });
      }
    }
    if (config.credentialManagement?.mode === 'encrypted-local') {
      if (config.credentialManagement.checkpointPinEnv !== undefined) {
        return void res.status(409).json({error:'credential-checkpoint-read-only'});
      }
      const now = performance.now();
      while (vaultWriteAttempts[0] !== undefined && vaultWriteAttempts[0] <= now - 60_000) vaultWriteAttempts.shift();
      if (vaultWriteAttempts.length >= 12) return void res.set('Retry-After', '60').status(429).json({error:'credential-write-capacity'});
      vaultWriteAttempts.push(now);
    }
    let status;
    try {
      status = store.replace(provider, change.data.expectedRevision, typeof secret === 'string' ? secret : undefined);
    } catch { return void res.status(503).json({ error: 'credential-store-unavailable' }); }
    if (!status) return void res.status(409).json({ error: 'credential-version-conflict' });
    emitOpsEvent({ kind: 'audit', severity: 'info', source: 'model-hub',
      subject: provider, detail: updating ? 'Provider credential replaced' : 'Provider credential removed' });
    res.json(status);
  };
  router.put('/credentials/:provider', enabled, ctx.authenticate, managerAccess, rate, ctx.admit, readManagement,
    ctx.authenticate, managerAccess, updateCredential);
  router.delete('/credentials/:provider', enabled, ctx.authenticate, managerAccess, rate, ctx.admit, readManagement,
    ctx.authenticate, managerAccess, updateCredential);
  // The SDK route binds its frozen, validated projection to this request only.
  // Never infer that privilege from a body supplied on the native preview route.
  const sdkRequests = new WeakMap<Request, SdkInput>();
  const inference = (req:Request) => {
    const bound = sdkRequests.get(req);
    if (bound) return req.body === bound ? bound : undefined;
    return ModelInferenceSchema.safeParse(req.body).data;
  };
  const resolveKey: RequestHandler = async (req, res, next) => {
    const config = settings();
    if (!config) return void res.status(404).json({ error: 'model-hub-unavailable', status: 'not-dispatched' });
    if (Object.keys(req.query).length) return void res.status(400).json({ error: 'inference-query-not-supported', status: 'not-dispatched' });
    const request = inference(req);
    if (!request) return void res.status(400).json({ error: 'invalid-inference-body', status: 'not-dispatched' });
    const { provider, model } = request;
    const connection = textAccess(req, config, provider)?.resolve(model);
    if (!connection) {
      return void res.status(403).json({ error: 'model-access-denied', status: 'not-dispatched' });
    }
    if (connection.credentialSource) return next();
    const reference = connection.apiKeyEnv;
    if (!reference) return void res.status(503).json({ error: 'provider-credential-unavailable', status: 'not-dispatched' });
    let secret: string;
    try {
      secret = await env.read(reference);
      if (!providerSecretPattern.test(secret)) throw new Error('Invalid provider secret');
    } catch { return void res.status(503).json({ error: 'provider-credential-unavailable', status: 'not-dispatched' }); }
    credentials.set(res, { secret, reference, provider });
    next();
  };
  const catalog = (req: Request, current = settings()) => {
    if (!current) return [];
    return modelProviderIds.flatMap(provider =>
      textAccess(req, current, provider)?.list().map(id => ({
        provider, id, modalities: ['text'], verification: 'operator-configured',
      })) ?? []);
  };
  const canManageKeys = (req:Request) => {
    const issuers = settings()?.universalKeys?.issuerClientIds;
    return !!ctx.keys && !!issuers && canUse(req,issuers) &&
      !req.get('Authorization')?.match(/^Bearer[ ]+sk-si-/i) && !req.get('x-api-key')?.startsWith('sk-si-');
  };
  // Read once against the caller's budget, then recheck current authority for
  // both projections. The optional header selects response fields only.
  router.get('/models', enabled, ctx.authenticate, access, rate, ctx.authenticate, access, (req, res) => {
    const models = catalog(req);
    if (!models.length) return void res.status(403).json({ error: 'model-access-denied' });
    res.vary('X-Sigilrail-Onboarding');
    // The issuer hint only describes this caller. The key routes independently
    // check current authority and exact aliases, including at the actual write.
    if (req.get('X-Sigilrail-Onboarding') === '1') {
      // Only a transport hint on the already-authorized caller projection.
      // Never suggest switching an ordinary caller to the SDK's delegated identity path.
      const stream = sdkCatalog && sdkHandlers && settings()?.openaiResponsesStreaming === true &&
        !req.get('x-api-key') && /^Bearer[ ]+(?!sk-si-)[^ ]/i.test(req.get('Authorization') ?? '');
      return void res.json({
        ...(canManageKeys(req) ? { canPrepareKey: true } : {}),
        models: models.map(row => ({
          ...row, catalog: hasModelDiscovery(row.provider) ? 'provider' : 'manual',
          ...(stream && row.provider === 'openai' ? { responsesStreaming: true } : {}),
        })),
      });
    }
    res.json({ models });
  });

  // One allowlist and one current auth decision for the existing UI and the SDK projection.
  // Mount the separate router only with the explicit opt-in; it never exposes management or discovery routes.
  if (sdkCatalog) {
    const created = Math.floor(Date.now() / 1000); // registration of this gateway's aliases, not provider model creation
    const modelBody = ({provider, id}: {provider: ModelProviderId; id: string}) => ({
      object: 'model', id: provider + '/' + id, created, owned_by: 'sigilrail',
    });
    const deny = (res: Response, status: number, code: string, message: string) =>
      res.status(status).json({ error: { message, type: 'invalid_request_error', code, param: null } });
    const checkCatalog: RequestHandler = (req, res, next) => {
      if (!settings()?.openaiCompatibleCatalog) return void deny(res.set('Cache-Control', 'no-store'),
        404, 'not_found', 'Model catalog is unavailable');
      if (Object.keys(req.query).length || req.headers['transfer-encoding'] ||
          (req.headers['content-length'] && req.headers['content-length'] !== '0')) {
        return void deny(res, 400, 'invalid_request', 'This endpoint does not accept a query or body');
      }
      next();
    };
    const catalogChain = [enabled, checkCatalog, sdkAuth, access, rate, sdkAuth, checkCatalog];
    sdkCatalog.get('/models', ...catalogChain, (req, res) => {
      const rows = catalog(req);
      if (!rows.length) return void deny(res, 403, 'model_access_denied', 'No model catalog access');
      res.json({ object: 'list', data: rows.map(modelBody) });
    });
    sdkCatalog.get('/models/:id', ...catalogChain, (req, res) => {
      const id = req.params.id;
      const row = typeof id === 'string' && id.length <= 138
        ? catalog(req).find(candidate => id === candidate.provider + '/' + candidate.id)
        : undefined;
      if (!row) return void deny(res, 404, 'model_not_found', 'Model alias not found');
      res.json(modelBody(row));
    });
  }

  // At most one process-local snapshot per compiled provider. The SDK and dispatch
  // projections below do not consult these observations for authorization.
  // Only pinned managers can own a continuation. A new random ID is published
  // on each successful partial step; the provider cursor never crosses this boundary.
  type Continuation = { id:string; owner:string; verifier:string; startedAt:number;
    state:ReturnType<typeof beginProviderDiscovery> };
  type DiscoverySnapshot = { binding: string; generation:number; expiresAt: number; checkedAt: string; models: string[]; complete: boolean;
    metadata?: ReadonlyMap<string, ProviderDiscoveryMetadata>;
    continuation?:Continuation };
  const discovery = new Map<ModelProviderId, DiscoverySnapshot>();
  let refreshing = false;
  type CatalogRejection = DiscoveryFailure | 'deadline-exceeded';
  const discoveryDrafts = new WeakMap<Response, DiscoverySnapshot | {binding:string; generation:number; rejection:CatalogRejection; partial:boolean}>();
  const revisionHeader = 'x-sigilrail-credential-revision';
  const continuationHeader = 'x-sigilrail-discovery-continuation';
  const discoveryPage = z.object({
    search: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
    offset: z.string().regex(/^(0|[1-9][0-9]{0,3})$/).optional().transform(value => value ? Number(value) : 0),
    limit: z.string().regex(/^([1-9]|[1-4][0-9]|50)$/).optional().transform(value => value ? Number(value) : 50),
  }).strict();
  const discoveryConnection = (req: Request) => {
    const provider = parseProvider.safeParse(req.params.provider);
    if (!provider.success) return undefined;
    const current = settings();
    const connection = current?.[provider.data];
    if (!connection) return undefined;
    const inventory = !!connection.credentialSource && !!ctx.managedCredentials &&
      canUse(req, current?.credentialManagement?.managerClientIds ?? []);
    if (!inventory && !canUse(req, connection.clientIds)) return undefined;
    const expected = req.get(revisionHeader);
    if (expected !== undefined && !inventory) return undefined;
    const resume = req.get(continuationHeader);
    if (resume !== undefined && (!inventory || !expected)) return undefined;
    return { provider: provider.data, connection, inventory, expected, resume };
  };
  const discoverAccess: RequestHandler = (req, res, next) => {
    const selected = discoveryConnection(req);
    if (!selected) return void res.status(403).json({ error: 'model-discovery-denied' });
    if ((selected.expected !== undefined && (req.headersDistinct[revisionHeader]?.length !== 1 ||
        selected.expected.length !== 36 || !expectedRevision.safeParse(selected.expected).success)) ||
      (selected.resume !== undefined && (req.method !== 'POST' ||
        (selected.provider !== 'gemini' && selected.provider !== 'anthropic') ||
        req.headersDistinct[continuationHeader]?.length !== 1 || !expectedRevision.safeParse(selected.resume).success)) ||
      (req.method === 'GET' && selected.inventory
      ? !discoveryPage.safeParse(req.query).success : Object.keys(req.query).length !== 0) ||
      req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) {
      return void res.status(400).json({ error: 'invalid-discovery-request' });
    }
    next();
  };
  type DiscoverySelection = NonNullable<ReturnType<typeof discoveryConnection>>;
  const discoveryContext = (selection: DiscoverySelection) => {
    const { provider, connection } = selection;
    const record = connection.credentialSource ? ctx.managedCredentials?.read(provider) : undefined;
    // Match the exact slot snapshot supplying the request, never a separate status read.
    if (selection.expected !== undefined && record?.revision !== selection.expected) return undefined;
    const secret = connection.credentialSource ? record?.secret
      : connection.apiKeyEnv ? process.env[connection.apiKeyEnv] : undefined;
    if (!secret || !providerSecretPattern.test(secret)) return undefined;
    const binding = hashApiKey(JSON.stringify([provider, connection.credentialSource, record?.revision,
      connection.apiKeyEnv, hashApiKey(secret), connection.models, connection.clientIds, connection.timeoutMs, connection.discoveryCacheSeconds]));
    return { binding, secret };
  };
  // Non-authorizing continuity hint for revision-pinned manager pages only.
  // settings() produces fresh parsed values, so key the weak cache by the
  // actual Gateway config and the retained snapshot (or raw manual slot).
  type InventoryView = { provider:ModelProviderId; revision:string; generation:number; verifier:string; id:string };
  const inventoryViews = new WeakMap<GatewayConfig,Map<string,WeakMap<object,InventoryView>>>();
  const inventoryViewId = (req:Request, selected:DiscoverySelection, snapshot?:DiscoverySnapshot, create = true) => {
    const {provider, inventory, expected} = selected;
    const manager = (req as AuthedRequest).clientId;
    const verifier = manager ? issuerVerifier(manager) : undefined;
    if (!inventory || !manager || !verifier || expected === undefined) return undefined;
    const config = ctx.config();
    const source = hasModelDiscovery(provider) ? snapshot : config.modelHub?.[provider];
    if (!source) return undefined;
    // At most eight authenticated manager identities per configuration.
    let managers = inventoryViews.get(config);
    if (!managers) {
      if (!create) return undefined;
      managers = new Map(); inventoryViews.set(config, managers);
    }
    let views = managers.get(manager);
    if (!views) {
      if (!create) return undefined;
      views = new WeakMap(); managers.set(manager, views);
    }
    // Catalog changes can publish a new generation without replacing the config object.
    const generation = ctx.generation();
    const current = views.get(source);
    if (current?.provider === provider && current.revision === expected && current.generation === generation &&
        current.verifier === verifier) return current.id;
    if (!create) return undefined;
    const id = randomUUID();
    views.set(source, {provider, revision:expected, generation, verifier, id});
    return id;
  };
  const renderDiscovery = (req: Request, res: Response, selected: DiscoverySelection, snapshot?: DiscoverySnapshot) => {
    const { provider, connection, inventory } = selected;
    const dynamic = hasModelDiscovery(provider);
    const status = !dynamic ? 'manual' : snapshot ? 'listed' : 'unchecked';
    const ids = !dynamic ? connection.models : !snapshot ? [] : inventory ? snapshot.models
      : connection.models.filter(id => snapshot.models.includes(id));
    const page = inventory ? discoveryPage.parse(req.query) : undefined;
    const matched = page?.search
      ? ids.filter(id => id.toLowerCase().includes(page.search!.toLowerCase())) : ids;
    const visible = page ? matched.slice(page.offset, page.offset + page.limit) : matched;
    if (selected.expected !== undefined) res.vary(revisionHeader);
    const viewId = selected.expected === undefined ? undefined : inventoryViewId(req, selected, snapshot);
    const step = snapshot?.continuation;
    const mayContinue = step && selected.expected !== undefined &&
      step.owner === (req as AuthedRequest).clientId && issuerVerifier(step.owner) === step.verifier;
    res.json({
      provider, status, checkedAt: snapshot?.checkedAt ?? null,
      ...(mayContinue ? {continuationId:step.id} : {}),
      ...(selected.expected !== undefined ? { slotRevisionMatched: true, catalogViewId:viewId } : {}),
      ...(viewId && snapshot?.complete ? { canPreviewAuthorization:true } : {}),
      // Preserve the original OpenAI caller contract.
      ...((provider !== 'openai' || inventory) ? { complete: snapshot?.complete ?? null } : {}),
      models: visible.map(id => ({
        id, verification: dynamic ? 'listed-by-provider' : 'operator-configured', entitlement: 'unknown',
        ...(inventory ? { configuredForGateway: connection.models.includes(id) } : {}),
        ...(selected.expected !== undefined && snapshot?.metadata ? { providerMetadata: snapshot.metadata.get(id) ?? null } : {}),
      })),
      ...(page ? { total: matched.length, expiresInMs: snapshot ? Math.max(1, Math.floor(snapshot.expiresAt - performance.now())) : null,
        nextOffset: page.offset + page.limit < matched.length ? page.offset + page.limit : null } : {}),
    });
  };
  const discoveryPath = '/models/discovery/:provider';
  const changedSlot = (res:Response) => { res.status(409).json({error:'discovery-context-changed'}); };
  const currentDiscovery = (provider:ModelProviderId, binding:string|undefined, now:number) => {
    const cached = discovery.get(provider);
    return cached && cached.binding === binding && cached.expiresAt > now &&
      (cached.complete || cached.generation === ctx.generation()) ? cached : undefined;
  };
  const selectionCheck = z.object({ selections:z.array(z.object({
    provider:z.enum(modelProviderIds), revision:expectedRevision, viewId:z.uuid(),
    models:z.array(ModelHubModelIdSchema).min(1).max(16),
  }).strict()).min(1).max(modelProviderIds.length) }).strict();
  const reviewSelection = (kind:'existing-draft'|'authorization-preview'|'authorization-proposal'):RequestHandler => (req,res) => {
      const result = selectionCheck.safeParse(req.body);
      if (Object.keys(req.query).length || !result.success) {
        return void res.status(400).json({error:'invalid-model-selection'});
      }
      const {selections} = result.data;
      if (new Set(selections.map(group=>group.provider)).size !== selections.length ||
          selections.reduce((sum,group)=>sum+group.models.length,0)>16 ||
          selections.some(group=>new Set(group.models).size!==group.models.length)) {
        return void res.status(400).json({error:'invalid-model-selection'});
      }
      const cfg = settings();
      if (!cfg) return void res.status(404).json({error:'model-hub-unavailable'});
      const deploymentId = cfg.authorizationProposalDeploymentId;
      if (kind==='authorization-proposal' && !deploymentId) return void res.status(404).json({error:'model-authorization-proposals-disabled'});
      const now = performance.now();
      let until = Infinity;
      const groups: z.infer<typeof modelPolicyProposalGroup>[] = [];
      const modelsToReview: Array<{provider:ModelProviderId; id:string; deploymentPolicy:'configured'|'approval-required';
        providerEntitlement:'unknown'}> = [];
      // One synchronous observation of all views; no awaited I/O, refresh,
      // permission write, or inference. The issuer later checks current scope.
      try {
        for (const {provider,revision,viewId,models} of selections) {
          const connection = cfg[provider];
          if (!connection?.credentialSource) return changedSlot(res);
          const selected = {provider,connection,inventory:true,expected:revision,resume:undefined};
          const current = discoveryContext(selected);
          if (!current) return changedSlot(res);
          const dynamic = hasModelDiscovery(provider);
          const snapshot = dynamic ? currentDiscovery(provider,current.binding,now) : undefined;
          if (snapshot) until = Math.min(until,snapshot.expiresAt);
          if ((dynamic && !snapshot) || inventoryViewId(req,selected,snapshot,false)!==viewId) return changedSlot(res);
          if (kind==='existing-draft') {
            if (models.some(id=>!connection.models.includes(id) || (snapshot && !snapshot.models.includes(id)))) {
              return changedSlot(res);
            }
          } else {
            // A complete, pinned provider view is evidence of listing only.
            // Never hand the caller a grant or reuse the pre-existing SI Key eligibility check.
            if (!snapshot?.complete || models.some(id=>!snapshot.models.includes(id))) return changedSlot(res);
            if (kind==='authorization-proposal') {
              if (models.some(id=>connection.models.includes(id))) {
                return void res.status(409).json({error:'model-authorization-proposal-not-an-addition'});
              }
              groups.push({provider,revision,viewId,observedAt:Date.parse(snapshot.checkedAt),
                policyDigest:modelPolicyBaseDigest(provider,connection),models});
            } else {
              for (const id of models) modelsToReview.push({provider,id,
                deploymentPolicy:connection.models.includes(id) ? 'configured' : 'approval-required',
                providerEntitlement:'unknown'});
            }
          }
        }
      } catch {
        return void res.status(503).json({error:'credential-store-unavailable'});
      }
      if (performance.now() >= until) return changedSlot(res);
      if (kind==='existing-draft') return void res.json({current:true});
      if (kind==='authorization-proposal') {
        const manager = (req as AuthedRequest).clientId;
        if (!deploymentId || !manager) return changedSlot(res);
        try {
          const output = exportModelPolicyProposal({deploymentId,manager,configurationGeneration:ctx.generation(),groups});
          if (performance.now()>=until) return changedSlot(res);
          return void res.set('Cache-Control','no-store').json({mode:'proposal-only',authorizationChanged:false,...output});
        } catch { return changedSlot(res); }
      }
      res.set('Cache-Control','no-store').json({mode:'preview-only',authorizationChanged:false,models:modelsToReview});
    };
  const selectionReview = [enabled, ctx.authenticate, managerAccess, rate, ctx.admit, readManagement,
    ctx.authenticate, managerAccess];
  router.post('/models/selection-check', ...selectionReview, reviewSelection('existing-draft'));
  router.post('/models/authorization-preview', ...selectionReview, reviewSelection('authorization-preview'));
  router.post('/models/authorization-proposal', ...selectionReview, reviewSelection('authorization-proposal'));
  const failedDiscovery = (res:Response, reason:CatalogRejection, legacy=false, partial=false) => {
    res.status(reason === 'deadline-exceeded' ? 504 : 502)
      .json({ error:'provider-discovery-unavailable', ...(!legacy ? {reason} : {}), ...(partial ? {complete:false} : {}) });
  };
  router.get(discoveryPath, enabled, ctx.authenticate, discoverAccess, rate, ctx.authenticate, discoverAccess,
    (req, res) => {
      const selected = discoveryConnection(req);
      if (!selected) return void res.status(403).json({ error: 'model-discovery-denied' });
      let current;
      try { current = discoveryContext(selected); }
      catch { return void res.status(503).json({ error: 'credential-store-unavailable' }); }
      if (selected.expected !== undefined && !current) return changedSlot(res);
      // A harmless reload can preserve a finished observation after current
      // access + slot verification, never an unfinished sync or old manager view ID.
      const snapshot = currentDiscovery(selected.provider,current?.binding,performance.now());
      if (!snapshot) discovery.delete(selected.provider);
      renderDiscovery(req, res, selected, snapshot);
    });
  router.post(discoveryPath, enabled, ctx.authenticate, discoverAccess, rate, ctx.admit,
    ctx.authenticate, discoverAccess, async (req, res, next) => {
      if (res.destroyed) return;
      const selected = discoveryConnection(req);
      if (!selected) return void res.status(403).json({ error: 'model-discovery-denied' });
      const {provider} = selected;
      const dynamic = hasModelDiscovery(provider);
      if (!dynamic && selected.expected === undefined) return renderDiscovery(req, res, selected);
      let current;
      try { current = discoveryContext(selected); }
      catch { return void res.status(503).json({ error: 'credential-store-unavailable' }); }
      if (selected.expected !== undefined && !current) return changedSlot(res);
      if (!dynamic) return renderDiscovery(req, res, selected);
      if (!current) return void res.status(503).json({ error: 'provider-credential-unavailable' });
      const binding = current.binding;
      const generation = ctx.generation();
      const owner = (req as AuthedRequest).clientId;
      const verifier = owner ? issuerVerifier(owner) : undefined;
      const now = performance.now();
      const prior = selected.resume === undefined ? undefined : discovery.get(provider);
      const step = prior?.continuation;
      if (selected.resume !== undefined && (!prior || !step || step.id !== selected.resume ||
          prior.binding !== binding || prior.generation !== generation || prior.expiresAt - now < 1 ||
          step.owner !== owner || step.verifier !== verifier)) {
        return changedSlot(res);
      }
      if (refreshing || !acquireOutbound()) return void res.status(429).json({ error: 'model-hub-capacity' });
      refreshing = true;
      const releaseRefresh = () => {
        refreshing = false;
        res.off('finish', releaseRefresh);
        res.off('close', releaseRefresh);
      };
      res.once('finish', releaseRefresh);
      res.once('close', releaseRefresh);
      // Consume before the first await. Replays, concurrent continuations and
      // interrupted reads cannot race to publish divergent snapshots.
      // Do not continue serving old observations if an explicit refresh fails.
      discovery.delete(selected.provider);
      const disconnect = new AbortController();
      const onClose = () => disconnect.abort();
      res.once('close', onClose);
      // Resuming can never renew freshness of pages read earlier.
      const startedAt = step?.startedAt ?? now;
      const expiresAt = startedAt + (selected.connection.discoveryCacheSeconds ?? 60) * 1000;
      const budgetMs = Math.min(selected.connection.timeoutMs ?? 5000, 5000, expiresAt - now);
      const timeout = AbortSignal.timeout(Math.floor(budgetMs));
      const signal = AbortSignal.any([disconnect.signal, timeout]);
      const overdue = () => timeout.aborted || performance.now() >= now + budgetMs;
      const state = step?.state ?? beginProviderDiscovery(provider, selected.expected !== undefined);
      const result = await discoverProviderModels(provider, current.secret, signal, () => {
        const updated = discoveryConnection(req);
        if (!updated || signal.aborted || overdue() || !owner || !verifier || issuerVerifier(owner) !== verifier ||
          ctx.generation() !== generation || discoveryContext(updated)?.binding !== binding) return false;
        // The parent operation holds one concurrency slot; each page consumes its own rolling request token.
        return takeOutboundRequestToken();
      }, state).finally(() => {
        active--;
        res.off('close', onClose);
      });
      if (res.destroyed) return;
      if (result.status !== 'listed' || overdue()) {
        const reason = overdue() ? 'deadline-exceeded' : result.status === 'unavailable' ? result.reason : 'provider-unavailable';
        // Even callers without a manager revision must pass the same final
        // access and slot checks. A rejection cannot diagnose a replacement.
        const partial = selected.expected !== undefined &&
          (provider === 'gemini' || provider === 'anthropic') &&
          (state.pages > 0 || reason === 'rate-limited' || reason === 'deadline-exceeded');
        discoveryDrafts.set(res,{binding,generation,rejection:reason,partial});
        return next();
      }
      discoveryDrafts.set(res, { metadata: result.metadata, models: selected.connection.credentialSource ? result.models
        : result.models.filter(id => selected.connection.models.includes(id)), complete: result.complete, binding, generation,
        expiresAt, checkedAt: new Date().toISOString(),
        ...(state.cursor && selected.expected && owner && verifier
          ? {continuation:{id:randomUUID(), owner, verifier, startedAt, state}} : {}) });
      next();
    }, ctx.authenticate, discoverAccess, (req, res) => {
      const snapshot = discoveryDrafts.get(res);
      discoveryDrafts.delete(res);
      if (res.destroyed) return;
      const selected = discoveryConnection(req);
      if (!selected) return void res.status(403).json({ error: 'model-discovery-denied' });
      try {
        if (!snapshot || snapshot.generation !== ctx.generation() || snapshot.binding !== discoveryContext(selected)?.binding) {
          return changedSlot(res);
        }
      } catch { return void res.status(503).json({ error: 'credential-store-unavailable' }); }
      if ('rejection' in snapshot) {
        return failedDiscovery(res,snapshot.rejection,selected.provider === 'openai' && !selected.connection.credentialSource, snapshot.partial);
      }
      if (snapshot.expiresAt <= performance.now()) return changedSlot(res);
      discovery.set(selected.provider, snapshot);
      emitOpsEvent({ kind: 'audit', severity: 'info', source: 'model-hub',
        subject: selected.provider, detail: 'Provider metadata catalog refreshed' });
      renderDiscovery(req, res, selected, snapshot);
    });

  type KeyUsage = {active:number;times:number[];expiresAt:number;attempts:number;lastUsedAt:number|null;
    observedTokens:number|null;reportedUsageAttempts:number;unknownUsageAttempts:number};
  const keyUsage = new Map<string,KeyUsage>();
  const quoteStartedAt = Date.now(), quoteStartedMono = performance.now();
  // Router construction follows exclusive ownership of the authenticated key store.
  // Never transfer a previous process's monotonic ticks or infer them from wall time.
  const rpmRecoveryUntil=quoteStartedMono+siKeyRpmWindowMs;
  const startupRpmHold=ctx.config().modelHub?.universalKeys?.restartRpmSafetyHold===true;
  let lastQuoteWall = quoteStartedAt;
  const currentAttemptQuote = (terms: NonNullable<ModelHubConfig['openaiTextAttemptQuote']>,
    deploymentOutputTokens: number, wall: number) => {
    const quoteNow = Math.max(wall,quoteStartedAt+Math.floor(performance.now()-quoteStartedMono));
    // Don't let an observed clock regression or stalled clock restore an
    // expired tariff in this running process. Restart assumes a trusted clock.
    return wall < lastQuoteWall || wall < terms.validFrom
      ? 'unavailable' : admitOpenAiTextAttempt(terms,deploymentOutputTokens,quoteNow);
  };
  const dispatch = (sdk?: SdkInference): RequestHandler => async (req, res) => {
    const key = credentials.get(res);
    credentials.delete(res);
    if (res.destroyed) return;
    const request = inference(req);
    if (!request || !!sdk !== sdkRequests.has(req)) {
      return void res.status(400).json({ error: 'invalid-inference-body', status: 'not-dispatched' });
    }
    const { provider, model } = request;
    const config = settings();
    if (sdk && !config?.openaiCompatibleInference) return sdkHandlers!.sdkError(res, 404, 'not_found', 'Model inference is unavailable');
    const streaming = wantsStream(request);
    if(streaming&&!sdkStreamingEnabled(config,sdk,request.provider)){
      return sdkHandlers!.sdkError(res, 400, 'unsupported_request', 'Text streaming unavailable');
    }
    const current = textAccess(req, config, provider)?.resolve(model);
    if (!current) {
      if (sdk) return sdkHandlers!.sdkError(res, 404, 'model_not_found', 'Model alias not found');
      return void res.status(403).json({ error: 'model-access-denied', status: 'not-dispatched' });
    }
    // Managed keys are resolved after final authentication, synchronously with dispatch.
    // Removal cannot cancel a request already submitted to the provider.
    let secret: string | undefined;
    try {
      secret = current.credentialSource
        ? ctx.managedCredentials?.read(provider)?.secret
        : key?.provider === provider && key.reference === current.apiKeyEnv ? key.secret : undefined;
    } catch { return void res.status(503).json({ error: 'provider-credential-unavailable', status: 'not-dispatched' }); }
    // A deployment may rotate or remove an environment credential between
    // resolution and final authentication. Neither surface may use that snapshot.
    if (!current.credentialSource && current.apiKeyEnv && secret !== process.env[current.apiKeyEnv]) secret = undefined;
    if (!secret) return void res.status(503).json({ error: 'provider-credential-unavailable', status: 'not-dispatched' });

    if (streaming && (provider+'/'+model).includes(secret)) {
      return sdkHandlers!.sdkError(res, 400, 'unsupported_request', 'Text streaming unavailable');
    }
    const grant = delegated.get(req);
    const deploymentOutputTokens = current.maxOutputTokens ?? MODEL_HUB_DEFAULT_OUTPUT_TOKENS;
    // A grant can reduce the requested output ceiling, never raise deployment policy.
    const maxOutputTokens = effectiveTextOutputTokens(deploymentOutputTokens, grant?.maxOutputTokens);
    const terms = config?.openaiTextAttemptQuote;
    if (terms) {
      // The opt-in covers this Hub, not just one route callers could bypass.
      // It cannot change which model/key was already authorized.
      if (sdk !== 'responses' || streaming || !grant || provider !== 'openai' ||
          model !== QUOTED_OPENAI_TEXT_MODEL || typeof request.input !== 'string' || 'instructions' in request) {
        if (sdk) return sdkHandlers!.sdkError(res,403,'model_attempt_quote_scope','This Gateway requires the quoted SI Key Responses path');
        return void res.status(403).json({error:'model-attempt-quote-scope',status:'not-dispatched'});
      }
      const wall = Date.now();
      const quote = currentAttemptQuote(terms,deploymentOutputTokens,wall);
      lastQuoteWall = Math.max(lastQuoteWall,wall);
      if (quote === 'over-limit') return sdkHandlers!.sdkError(res,402,'model_attempt_quote_over_limit','Local quote exceeds the single-attempt limit');
      if (quote !== 'approved') return sdkHandlers!.sdkError(res,503,'model_attempt_quote_unavailable','Current text quote is unavailable');
    }
    let usage: KeyUsage | undefined;
    if (grant) {
      const wall = Date.now(), mono = performance.now();
      if (wall>=grant.expiresAt || wall<grant.issuedAt) return void res.status(401).json({error:'invalid-model-api-key'});
      // A fresh issue or rotation cannot prove that the restarted writer has
      // inherited an empty window. Hold every SI Key, never the named caller.
      if ((startupRpmHold||config?.universalKeys?.restartRpmSafetyHold===true)&&mono<rpmRecoveryUntil) {
        res.set('Retry-After',String(Math.ceil((rpmRecoveryUntil-mono)/1000)));
        return sdkHandlers!.sdkError(res,429,'model_api_key_rpm_recovery','SI Key dispatch is waiting for the local restart window');
      }
      for (const [id,value] of keyUsage) if (value.expiresAt<=wall && value.active===0) keyUsage.delete(id);
      usage = keyUsage.get(grant.id) ?? {active:0,times:[],expiresAt:grant.expiresAt,attempts:0,lastUsedAt:null,observedTokens:null,reportedUsageAttempts:0,unknownUsageAttempts:0};
      while (usage.times[0] !== undefined && usage.times[0]<=mono-siKeyRpmWindowMs) usage.times.shift();
      if (usage.active>=grant.concurrency || usage.times.length>=grant.rpm) return void res.status(429).json({error:'model-api-key-capacity'});
      if (!keyUsage.has(grant.id) && keyUsage.size>=66) return void res.status(429).json({error:'model-api-key-capacity'});
    }
    if (!acquireOutbound()) return void res.status(429).json({ error: 'model-hub-capacity', status: 'not-dispatched' });
    const attemptId = randomUUID();
    if (terms?.lifetimeReservation) {
      const expected = ctx.config(), generation = ctx.generation();
      const decision = grant && current.apiKeyEnv && ctx.lifetimeBudget?.reserveDispatch({
        // Keep the existing conservative USD and token reservations independent of a key's output ceiling.
        id:attemptId,revision:'g'+generation+'.'+grant.id,terms,maxOutputTokens:deploymentOutputTokens,providerSecret:secret,
        grantExpiresAt:grant.expiresAt,
        authorized:()=>!res.destroyed && ctx.active() && ctx.config()===expected && ctx.generation()===generation &&
          delegated.get(req)===grant && canUse(req,current.clientIds) &&
          current.models.includes(model) && grant.models.includes(provider+'/'+model) &&
          !!current.apiKeyEnv && process.env[current.apiKeyEnv]===secret,
      });
      if (decision!=='admitted') {
        // No await or external dispatch since acquiring this process-local slot.
        active--; dispatchedAt.pop();
        if (res.destroyed) return;
        if (decision==='token-minute-limit') {
          return sdkHandlers!.sdkError(res,429,'model_token_minute_hold_exhausted','Local token reservation rate exhausted');
        }
        if (decision==='token-limit') {
          return sdkHandlers!.sdkError(res,402,'model_lifetime_token_hold_exhausted','Local lifetime token reservation allowance exhausted');
        }
        return decision==='limit'
          ? sdkHandlers!.sdkError(res,402,'model_lifetime_hold_exhausted','Local lifetime quote allowance exhausted')
          : sdkHandlers!.sdkError(res,503,'model_lifetime_hold_unavailable','Could not commit the local lifetime quote hold');
      }
    }
    if (grant && usage) {
      usage.active++;
      usage.times.push(performance.now());
      usage.attempts++;
      usage.lastUsedAt=Date.now();
      keyUsage.set(grant.id,usage);
    }
    const disconnect = new AbortController();
    const timeout = AbortSignal.timeout(current.timeoutMs ?? 30_000);
    // Node emits close on orderly finish too, including a delivered SSE error.
    // Only an unfinished response signals downstream cancellation.
    const onClose = () => { if (!res.writableFinished) disconnect.abort(); };
    res.once('close', onClose);
    const signal = AbortSignal.any([disconnect.signal, timeout]);
    const began = ctx.tokenUsage ? performance.now() : 0;
    const options = { maxOutputTokens, signal };
    const outcome = await (streaming
      ? request.provider==='openai' || request.provider==='xai'
        ? sdkHandlers!.streamResponsesText(res, request, secret, options, attemptId)
        : sdkHandlers!.streamTextChat(res, request, secret, options, attemptId)
      : request.provider === 'openai'
        ? textAdapters.openai.run(request, secret, terms ? {...options,quotedStandardText:true} : options)
        : request.provider === 'anthropic'
          ? textAdapters.anthropic.run(request, secret, options)
          : request.provider === 'gemini'
            ? textAdapters.gemini.run(request, secret, options)
            : textAdapters[provider].run(request, secret, options)).finally(() => {
      res.off('close', onClose);
      active--;
      if (usage) usage.active--;
    });

    if (usage) {
      const observed = outcome.status === 'unknown' ? null : outcome.usage?.totalTokens ?? null;
      if (observed === null) usage.unknownUsageAttempts++;
      else if (usage.reportedUsageAttempts++ === 0) usage.observedTokens=observed;
      else if (usage.observedTokens !== null) {
        const sum = usage.observedTokens+observed;
        usage.observedTokens = Number.isSafeInteger(sum) ? sum : null;
      }
    }
    if (ctx.tokenUsage) {
      const status: TokenUsageEvent['status'] = outcome.status === 'completed' ? 'success'
        : outcome.status === 'unknown' ? !signal.aborted ? 'unknown' : signal.reason === timeout.reason ? 'timeout' : 'cancelled'
        : outcome.status;
      // Neither provider response content nor inbound headers enter the ledger.
      // Provider model labels outside the operator-configured allowlist are unverified.
      const actual = 'actualModel' in outcome ? outcome.actualModel : null;
      const gatewayIdentity = (req as AuthedRequest).clientId!;
      try {
        ctx.tokenUsage.observeModelHub({
          attemptId,gatewayIdentity,siKeyId:grant?.id,provider,
          requestedModel:model.includes(secret)?null:model,
          actualModel:actual && current.models.includes(actual) && !actual.includes(secret) ? actual : null,
          invocationSurface:grant?'si-key':sdk?'sdk':'native',
          durationMs:performance.now()-began,status,counts:outcome.status==='unknown'?undefined:outcome.usage,
        });
      } catch { ctx.tokenUsage.noteDrop(); }
    }
    emitOpsEvent({ kind: 'audit', severity: outcome.status === 'completed' ? 'info' : 'warning',
      source: 'model-hub', subject: attemptId, detail: provider + ' text attempt: ' + outcome.status + (grant ? ' (key '+grant.id+')' : '') });
    if (res.destroyed || res.headersSent) return;
    if (sdk) return sdkHandlers!.sdkResult(sdk, res, request, outcome, secret, attemptId, timeout.aborted);
    if (outcome.status === 'unknown') return void res.status(timeout.aborted ? 504 : 502)
      .json({ error: 'provider-outcome-unknown', provider, attemptId, status: 'unknown' });
    if (outcome.status === 'failed') return void res.status(502)
      .json({ error: outcome.reason, provider, attemptId, status: 'failed', usage: outcome.usage ?? null });
    res.json({ ...outcome, text: outcome.text.replaceAll(secret, '[REDACTED]'),
      actualModel: outcome.actualModel?.includes(secret) ? null : outcome.actualModel,
      provider, attemptId });
  };
  router.post('/inference', enabled, ctx.authenticate, access, rate, readInput, ctx.admit, resolveKey,
    ctx.authenticate, access, dispatch());

  if (ctx.keys) {
    const {store,module} = ctx.keys;
    const grantSchema = module.keyGrant.extend({ttlSeconds:z.number().int().min(60).max(86_400)}).strict();
    const idSchema = z.uuid();
    const manage: RequestHandler = (req,res,next) => {
      if (!canManageKeys(req)) {
        return void res.status(403).json({error:'model-key-management-denied'});
      }
      if (Object.keys(req.query).length) return void res.status(400).json({error:'invalid-model-key-request'});
      next();
    };
    const audit = (id:string,event:string) => emitOpsEvent({kind:'audit',severity:'info',source:'model-hub',subject:id,detail:event});
    const writeTimes:number[] = [];
    const writeBudget: RequestHandler = (_req,res,next) => {
      const now = performance.now();
      while (writeTimes[0]!==undefined && writeTimes[0]<=now-60_000) writeTimes.shift();
      if (writeTimes.length>=12) return void res.set('Retry-After','60').status(429).json({error:'model-key-write-capacity'});
      writeTimes.push(now);
      next();
    };
    const hasBody = (req:Request) => !!req.headers['transfer-encoding'] ||
      (!!req.headers['content-length'] && req.headers['content-length']!=='0');
    const mint = (rotate:boolean):RequestHandler => (req,res) => {
      if (res.destroyed) return;
      const id = rotate ? idSchema.safeParse(req.params.id) : undefined;
      if (id && !id.success) return void res.status(404).json({error:'model-key-not-found'});
      if (rotate && hasBody(req)) return void res.status(400).json({error:'invalid-model-key-request'});
      const available = new Set(catalog(req).map(row=>row.provider+'/'+row.id));
      const allowed = (models:readonly string[])=>models.every(alias=>available.has(alias));
      const owner = (req as AuthedRequest).clientId!;
      const binding = issuerVerifier(owner);
      if (!binding) return void res.status(403).json({error:'model-key-management-denied'});
      const now = Date.now();
      try {
        let issued;
        if (id?.data) {
          issued = store.rotate(owner,binding,id.data,allowed,now);
          if (!issued) return void res.status(404).json({error:'model-key-not-found'});
          // Keep the remaining principal RPM window, active work and usage across rotation.
          const usage = keyUsage.get(id.data);
          if (usage) { keyUsage.delete(id.data); keyUsage.set(issued.key.id,usage); }
        } else {
          const parsed = grantSchema.safeParse(req.body);
          if (!parsed.success) return void res.status(400).json({error:'invalid-model-key-grant'});
          const {ttlSeconds,...grant} = parsed.data;
          if (!allowed(grant.models)) return void res.status(403).json({error:'model-key-grant-denied'});
          issued = store.issue(owner,binding,grant,now+ttlSeconds*1000,now);
          if (!issued) return void res.status(409).json({error:'model-key-capacity'});
        }
        audit(issued.key.id,rotate ? 'Model API key rotated' : 'Model API key created');
        res.status(201).json({key:issued.key,apiKey:issued.secret});
      } catch { res.status(503).json({error:'model-key-store-unavailable'}); }
    };
    router.get('/keys/quote-policy',enabled,ctx.authenticate,manage,rate,ctx.authenticate,manage,(req,res)=>{
      if (hasBody(req)) return void res.status(400).json({error:'invalid-model-key-request'});
      const current = settings();
      const terms = current?.openaiTextAttemptQuote;
      if (!terms) {
        if (!catalog(req,current).length) return void res.status(403).json({error:'model-key-quote-policy-denied'});
        return void res.json({version:1, mode:'off'});
      }
      const connection = textAccess(req,current,'openai')?.resolve(QUOTED_OPENAI_TEXT_MODEL);
      if (!connection) return void res.status(403).json({error:'model-key-quote-policy-denied'});
      // This reads the same clock/quote calculation as dispatch without advancing the
      // dispatch clock, reading a credential or opening/consulting the reservation ledger.
      const quote = currentAttemptQuote(terms,connection.maxOutputTokens ?? MODEL_HUB_DEFAULT_OUTPUT_TOKENS,Date.now());
      const reservation = terms.lifetimeReservation;
      res.json({
        version:1, mode:'quoted-openai-responses', alias:'openai/'+QUOTED_OPENAI_TEXT_MODEL,
        attempt:quote==='approved' ? 'within-attempt-cap' : quote,
        requiredHolds:{
          amountUsd:!!reservation,
          lifetimeTokens:reservation?.maximumReservedTokens!==undefined,
          minuteTokens:reservation?.maximumReservedTokensPerMinute!==undefined,
        },
      });
    });
    router.get('/keys',enabled,ctx.authenticate,manage,rate,ctx.authenticate,manage,(req,res)=>{
      try {
        const owner = (req as AuthedRequest).clientId!;
        const previewHeader = 'x-sigilrail-scope-preview';
        res.vary(previewHeader);
        const mode = req.get(previewHeader);
        if (mode !== undefined) {
          if (mode !== '1' || req.headersDistinct[previewHeader]?.length !== 1 || hasBody(req)) {
            return void res.status(400).json({error:'invalid-model-key-request'});
          }
          const binding = issuerVerifier(owner);
          if (!binding) return void res.status(403).json({error:'model-key-management-denied'});
          // Pure scope projection: never read a provider credential, refresh
          // metadata, or accept this snapshot as permission for a later request.
          const grants = store.boundScopes(owner, binding);
          const current = settings();
          const allowed = new Map(catalog(req, current).map(({provider,id}) => [
            provider + '/' + id, current?.[provider]?.maxOutputTokens ?? MODEL_HUB_DEFAULT_OUTPUT_TOKENS,
          ]));
          const now = Date.now();
          const scopePreview = grants.map(({id, models, issuedAt, expiresAt, paused, maxOutputTokens}) => {
            const keyState = now < issuedAt ? 'not-yet-valid' : now >= expiresAt ? 'expired'
              : paused ? 'paused' : 'active';
            const retained = models.filter(alias => allowed.has(alias));
            const effectiveAliases = keyState === 'active' ? retained : [];
            const outputTokenLimits = maxOutputTokens !== undefined && effectiveAliases.length
              ? effectiveAliases.map(alias => {
                const deploymentMaximum = allowed.get(alias)!;
                return {alias, deploymentMaximum, effectiveMaximum:effectiveTextOutputTokens(deploymentMaximum,maxOutputTokens)};
              }) : undefined;
            return {id, keyState, issuedCount:models.length, outsideScopeCount:models.length - retained.length,
              effectiveAliases, ...(outputTokenLimits ? {outputTokenLimits} : {})};
          });
          return void res.json({scopePreview});
        }
        const keys = store.list(owner).map(key=>{
          const usage = keyUsage.get(key.id);
          return {...key,localAttempts:usage?.attempts ?? 0,lastUsedAt:usage?.lastUsedAt ?? null,
            observedTokens:usage?.observedTokens ?? null, reportedUsageAttempts:usage?.reportedUsageAttempts ?? 0,
            unknownUsageAttempts:usage?.unknownUsageAttempts ?? 0};
        });
        res.json({keys});
      } catch { res.status(503).json({error:'model-key-store-unavailable'}); }
    });
    const mutation = [enabled,ctx.authenticate,manage,rate,ctx.admit];
    router.post('/keys',...mutation,readManagement,ctx.authenticate,manage,writeBudget,mint(false));
    router.post('/keys/:id/rotate',...mutation,ctx.authenticate,manage,writeBudget,mint(true));
    const setPaused = (paused:boolean):RequestHandler => (req,res)=>{
      if (res.destroyed) return;
      const id = idSchema.safeParse(req.params.id);
      if (!id.success) return void res.status(404).json({error:'model-key-not-found'});
      if (hasBody(req)) return void res.status(400).json({error:'invalid-model-key-request'});
      const owner = (req as AuthedRequest).clientId!;
      const binding = issuerVerifier(owner);
      if (!binding) return void res.status(403).json({error:'model-key-management-denied'});
      const available = new Set(catalog(req).map(row=>row.provider+'/'+row.id));
      try {
        const result = store.setPaused(owner,binding,id.data,paused,aliases=>aliases.every(alias=>available.has(alias)));
        if (!result) return void res.status(404).json({error:'model-key-not-found'});
        if (result==='updated') audit(id.data,paused ? 'Model API key paused' : 'Model API key resumed');
        res.sendStatus(204);
      } catch { res.status(503).json({error:'model-key-store-unavailable'}); }
    };
    router.post('/keys/:id/pause',...mutation,ctx.authenticate,manage,writeBudget,setPaused(true));
    router.post('/keys/:id/resume',...mutation,ctx.authenticate,manage,writeBudget,setPaused(false));
    router.delete('/keys/:id',...mutation,ctx.authenticate,manage,(req,res)=>{
      if (res.destroyed) return;
      const id = idSchema.safeParse(req.params.id);
      if (!id.success) return void res.status(404).json({error:'model-key-not-found'});
      if (hasBody(req)) {
        return void res.status(400).json({error:'invalid-model-key-request'});
      }
      try {
        if (!store.revoke((req as AuthedRequest).clientId!,id.data)) return void res.status(404).json({error:'model-key-not-found'});
        keyUsage.delete(id.data);
        audit(id.data,'Model API key revoked');
        res.sendStatus(204);
      } catch { res.status(503).json({error:'model-key-store-unavailable'}); }
    });
  }
  if (sdkCatalog && sdkHandlers) {
    const {sdkInput, sdkError} = sdkHandlers;
    const sdkEnabled: RequestHandler = (_req, res, next) => {
      res.set({'Cache-Control':'no-store', 'x-should-retry':'false'});
      if (!settings()?.openaiCompatibleInference) return sdkError(res, 404, 'not_found', 'Model inference is unavailable');
      next();
    };
    const decodeSdk = (kind: SdkInference): RequestHandler => (req, res, next) => {
      const provider=typeof req.body?.model==='string'?req.body.model.split('/',1)[0]:undefined;
      const stream=req.body?.stream===true&&req.get('Last-Event-ID')===undefined&&sdkStreamingEnabled(settings(),kind,provider);
      const input = sdkInput(kind, req.body, stream);
      // Every unsupported option is rejected before resolving credentials or submitting upstream.
      if (!input || Object.keys(req.query).length) return sdkError(res, 400, 'unsupported_request',
        'Expected a supported text request and an exact model alias');
      if (!textAccess(req, settings(), input.provider)?.resolve(input.model)) {
        return sdkError(res, 404, 'model_not_found', 'Model alias not found');
      }
      sdkRequests.set(req,input);
      req.body = input;
      next();
    };
    for (const [path, kind] of [['/chat/completions','chat'], ['/responses','responses']] as const) {
      sdkCatalog.post(path, sdkEnabled, enabled, sdkAuth, access, rate, readInput, decodeSdk(kind), ctx.admit,
        resolveKey, sdkAuth, access, dispatch(kind));
    }
  }
  return router;
}
