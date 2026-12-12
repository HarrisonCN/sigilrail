import { randomUUID } from 'node:crypto';
import { Router, json, type Request, type RequestHandler, type Response } from 'express';
import { normalizeApiKeys, type AuthedRequest } from '../auth/middleware.js';
import { setRateLimitHeaders, type RateLimitDecision } from '../auth/ratelimit.js';
import { isRestricted } from '../auth/scopes.js';
import { modelProviderIds, ModelHubSchema, ModelInferenceSchema, type ModelProviderId } from '../providers/model-hub-config.js';
import { textAdapters } from '../providers/registry.js';
import { EnvProvider, SECRET_REF } from '../secrets/index.js';
import { envAllowed } from '../transport/isolation.js';
import type { GatewayConfig, McpServerConfig } from '../utils/types.js';
import { emitOpsEvent } from './ops-events.js';

interface ModelHubContext {
  config(): GatewayConfig;
  active(): boolean;
  authenticate: RequestHandler;
  takeRateLimit(req: Request): RateLimitDecision | undefined | Promise<RateLimitDecision | undefined>;
  admit: RequestHandler;
}


/** Reject an explicitly configured exposure before MCP peers are started or changed. */
export function assertModelHubSecretIsolation(config: GatewayConfig, servers: readonly McpServerConfig[] = config.servers): void {
  for (const id of modelProviderIds) {
    const name = config.modelHub?.[id]?.apiKeyEnv;
    if (!name) continue;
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
function blocksModelHub(c: GatewayConfig): boolean {
  return c.host !== '127.0.0.1' || c.auth?.strategy !== 'api-key' ||
    !!c.security?.trustProxy || !!c.tenants?.length || !!c.tenancy ||
    !!(c.runtimeTrust || c.dlp || c.policy || c.policyEngine || c.approvalFlows ||
      c.compliance || c.quotas || c.costs || c.realtimeBudgets || c.billing || c.sanitize || c.privacy ||
      c.agentIdentity || c.controlPlane || c.plugins?.length || c.state?.store === 'redis');
}

export function createModelHubRouter(ctx: ModelHubContext): Router {
  const router = Router();
  const env = new EnvProvider('model-hub');
  let parserLimit = 16 * 1024;
  let parser = json({ limit: parserLimit, inflate: false });
  const credentials = new WeakMap<Response, { secret: string; reference: string; provider: ModelProviderId }>();
  // Shared for all authorized keys. At most six dispatch attempts in a rolling minute, two concurrent.
  const dispatchedAt: number[] = [];
  let active = 0;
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
  const resolveKey: RequestHandler = async (req, res, next) => {
    const config = settings();
    if (!config) return void res.status(404).json({ error: 'model-hub-unavailable', status: 'not-dispatched' });
    if (Object.keys(req.query).length) return void res.status(400).json({ error: 'inference-query-not-supported', status: 'not-dispatched' });
    const parsed = ModelInferenceSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'invalid-inference-body', status: 'not-dispatched' });
    const { provider, model } = parsed.data;
    const connection = config[provider];
    if (!connection || !canUse(req, connection.clientIds) || !connection.models.includes(model)) {
      return void res.status(403).json({ error: 'model-access-denied', status: 'not-dispatched' });
    }
    let secret: string;
    try {
      secret = await env.read(connection.apiKeyEnv);
      if (!/^[!-~]{16,512}$/.test(secret)) throw new Error('Invalid provider secret');
    } catch { return void res.status(503).json({ error: 'provider-credential-unavailable', status: 'not-dispatched' }); }
    credentials.set(res, { secret, reference: connection.apiKeyEnv, provider });
    next();
  };
  router.get('/models', enabled, ctx.authenticate, access, rate, (req, res) => {
    const current = settings();
    if (!current || !modelProviderIds.some(id => current[id] && canUse(req, current[id].clientIds))) return void res.status(403).json({ error: 'model-access-denied' });
    res.json({ models: modelProviderIds.flatMap(provider => {
      const connection = current[provider];
      return connection && canUse(req, connection.clientIds)
        ? connection.models.map(id => ({ provider, id, modalities: ['text'], verification: 'operator-configured' }))
        : [];
    }) });
  });

  router.post('/inference', enabled, ctx.authenticate, access, rate, readInput, ctx.admit, resolveKey, ctx.authenticate, access, async (req, res) => {
    const key = credentials.get(res);
    credentials.delete(res);
    if (res.destroyed) return;
    const parsed = ModelInferenceSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'invalid-inference-body', status: 'not-dispatched' });
    const { provider, model } = parsed.data;
    const current = settings()?.[provider];
    if (!current || !key || key.provider !== provider || key.reference !== current.apiKeyEnv) {
      return void res.status(503).json({ error: 'model-hub-unavailable', status: 'not-dispatched' });
    }
    if (!canUse(req, current.clientIds) || !current.models.includes(model)) {
      return void res.status(403).json({ error: 'model-access-denied', status: 'not-dispatched' });
    }

    const now = performance.now();
    while (dispatchedAt[0] !== undefined && dispatchedAt[0] <= now - 60_000) dispatchedAt.shift();
    if (active >= 2 || dispatchedAt.length >= 6) return void res.status(429).json({ error: 'model-hub-capacity', status: 'not-dispatched' });
    active++;
    dispatchedAt.push(now);
    const attemptId = randomUUID();
    const disconnect = new AbortController();
    const timeout = AbortSignal.timeout(current.timeoutMs ?? 30_000);
    const onClose = () => disconnect.abort();
    res.once('close', onClose);
    const outcome = await textAdapters[provider].run(parsed.data, key.secret, {
      maxOutputTokens: current.maxOutputTokens ?? 1024,
      signal: AbortSignal.any([disconnect.signal, timeout]),
    }).finally(() => {
      res.off('close', onClose);
      active--;
    });

    emitOpsEvent({ kind: 'audit', severity: outcome.status === 'completed' ? 'info' : 'warning',
      source: 'model-hub', subject: attemptId, detail: provider + ' text attempt: ' + outcome.status });
    if (res.destroyed) return;
    if (outcome.status === 'unknown') return void res.status(timeout.aborted ? 504 : 502)
      .json({ error: 'provider-outcome-unknown', provider, attemptId, status: 'unknown' });
    if (outcome.status === 'failed') return void res.status(502)
      .json({ error: outcome.reason, provider, attemptId, status: 'failed', usage: outcome.usage ?? null });
    res.json({ ...outcome, text: outcome.text.replaceAll(key.secret, '[REDACTED]'),
      actualModel: outcome.actualModel?.includes(key.secret) ? null : outcome.actualModel,
      provider, attemptId });
  });
  return router;
}
