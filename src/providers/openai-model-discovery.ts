import { actualTextModel, bodySchema, readBoundedProviderJson } from './text-transport.js';

const endpoint = 'https://api.openai.com/v1/models';
const maxEntries = 2048;

export type OpenAIModelDiscoveryResult =
  | { status: 'listed'; models: string[] }
  | { status: 'unavailable' };

/** Lists only the intersection of the configured IDs and the provider response. No entitlement is inferred. */
export async function discoverOpenAIModels(secret: string, allowed: readonly string[], signal: AbortSignal):
Promise<OpenAIModelDiscoveryResult> {
  try {
    const response = await fetch(endpoint, { method: 'GET', redirect: 'manual', signal,
      headers: { authorization: 'Bearer ' + secret, accept: 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'unavailable' };
    }
    const body = await readBoundedProviderJson(response);
    if (!bodySchema(body) || body.object !== 'list' || !Array.isArray(body.data) || body.data.length > maxEntries) {
      return { status: 'unavailable' };
    }
    const configured = new Set(allowed);
    const results = new Set<string>();
    for (const entry of body.data) {
      if (!bodySchema(entry) || entry.object !== 'model') return { status: 'unavailable' };
      const id = actualTextModel(entry.id);
      if (id && !id.includes(secret) && configured.has(id)) results.add(id);
    }
    return { status: 'listed', models: allowed.filter(id => results.has(id)) };
  } catch {
    return { status: 'unavailable' };
  }
}
