import { hashApiKey, normalizeApiKeys } from '../auth/middleware.js';
import { modelProviderIds } from '../providers/model-hub-config.js';
import { SECRET_REF } from '../secrets/index.js';
import { requireModelHubStoragePlatform } from '../secrets/model-hub-storage-platform.js';
import { envAllowed } from '../transport/isolation.js';
import type { GatewayConfig, McpServerConfig } from '../utils/types.js';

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
