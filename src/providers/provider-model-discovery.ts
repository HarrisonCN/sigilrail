import { geminiModelId, type ModelProviderId } from './model-hub-config.js';
import { actualTextModel, bodySchema, readBoundedProviderJson } from './text-transport.js';

const endpoints = {
  openai: 'https://api.openai.com/v1/models',
  anthropic: 'https://api.anthropic.com/v1/models',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/models',
  xai: 'https://api.x.ai/v1/models',
  deepseek: 'https://api.deepseek.com/models',
  moonshot: 'https://api.moonshot.ai/v1/models',
} as const;
type DynamicProvider = keyof typeof endpoints;

export function hasModelDiscovery(provider: ModelProviderId): provider is DynamicProvider {
  return Object.hasOwn(endpoints, provider);
}

const maxPages = 3;
const maxEntries = 2048;

export type DiscoveryFailure = 'authentication-rejected' | 'permission-rejected' | 'payment-required' |
  'rate-limited' | 'transport-unavailable' | 'invalid-response' | 'provider-unavailable';
export type ProviderDiscoveryResult =
  | { status: 'listed'; models: string[]; complete: boolean }
  | { status: 'unavailable'; reason: DiscoveryFailure };

function rejection(status: number): DiscoveryFailure {
  if (status === 401) return 'authentication-rejected';
  if (status === 403) return 'permission-rejected';
  if (status === 402) return 'payment-required';
  if (status === 429) return 'rate-limited';
  return 'provider-unavailable';
}

// A Gemini 400 can also be a malformed request. Only the matching Google
// ErrorInfo identifies a rejected key; never interpret or return its free text.
async function geminiBadRequest(response: Response): Promise<DiscoveryFailure> {
  const unknown = 'provider-unavailable';
  try {
    const body = await readBoundedProviderJson(response);
    if (!bodySchema(body) || !bodySchema(body.error)) return unknown;
    const { code, status, details } = body.error;
    if (code !== 400 || status !== 'INVALID_ARGUMENT' || !Array.isArray(details) || details.length > 16) return unknown;
    const reasons = details.filter(detail => bodySchema(detail) && detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo');
    if (reasons.length !== 1) return unknown;
    const info = reasons[0];
    if (info.domain !== 'googleapis.com' || info.reason !== 'API_KEY_INVALID' ||
        !bodySchema(info.metadata) || info.metadata.service !== 'generativelanguage.googleapis.com') return unknown;
    return 'authentication-rejected';
  } catch { return unknown; }
}

/** Fixed, read-only provider metadata routes. No capabilities, pricing or inference access are inferred. */
export async function discoverProviderModels(provider: DynamicProvider, secret: string, signal: AbortSignal,
  acquireNextPage: () => boolean): Promise<ProviderDiscoveryResult> {
  const models = new Set<string>();
  const cursors = new Set<string>();
  let cursor = '';
  let entries = 0;
  let complete = true;

  for (let page = 0; page < maxPages; page++) {
    // All follow-up requests use the same compiled URL; a provider cursor is a bounded query value.
    const endpoint = new URL(endpoints[provider]);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (provider === 'anthropic') {
      headers['x-api-key'] = secret;
      headers['anthropic-version'] = '2023-06-01';
      endpoint.searchParams.set('limit', '100');
      if (cursor) endpoint.searchParams.set('after_id', cursor);
    } else if (provider === 'gemini') {
      headers['x-goog-api-key'] = secret;
      endpoint.searchParams.set('pageSize', '100');
      if (cursor) endpoint.searchParams.set('pageToken', cursor);
    } else {
      headers.authorization = 'Bearer ' + secret;
    }
    let response: Response;
    try {
      response = await fetch(endpoint.href, { method: 'GET', redirect: 'manual', signal, headers });
    } catch { return {status: 'unavailable', reason: 'transport-unavailable'}; }
    if (provider === 'gemini' && response.status === 400) {
      return { status: 'unavailable', reason: await geminiBadRequest(response) };
    }
    // For these fixed GET endpoints, accepted or partial HTTP responses do not establish a catalog.
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'unavailable', reason: response.ok ? 'invalid-response' : rejection(response.status) };
    }
    try {
      const body = await readBoundedProviderJson(response);
      if (!bodySchema(body) || body.error != null) throw Error();
      // An explicit empty catalog is evidence; a missing or null list is not.
      const rows = provider === 'gemini' ? body.models : body.data;
      if (!Array.isArray(rows) || entries + rows.length > maxEntries) throw Error();
      if (provider !== 'anthropic' && provider !== 'gemini' && body.object !== 'list') throw Error();
      entries += rows.length;
      for (const row of rows) {
        if (!bodySchema(row)) throw Error();
        let id: string | null;
        if (provider === 'gemini') {
          if (typeof row.name !== 'string' || !row.name.startsWith('models/')) throw Error();
          const name = row.name.slice(7);
          if (!name.trim()) throw Error();
          id = geminiModelId.test(name) ? name : null;
        } else {
          if (provider === 'anthropic' ? row.type !== 'model' : row.object !== 'model') throw Error();
          if (typeof row.id !== 'string' || !row.id.trim()) throw Error();
          id = actualTextModel(row.id);
        }
        // Do not echo provider response fields or any ID containing this slot's credential.
        // A nonempty ID outside the preview grammar is not evidence that the catalog was empty.
        // Propagate the gap across later pages, without publishing the unsupported ID.
        if (!id) complete = false;
        else if (!id.includes(secret)) models.add(id);
      }

      if (provider === 'anthropic') {
        if (typeof body.has_more !== 'boolean') throw Error();
        if (!body.has_more) return { status: 'listed', models: [...models], complete };
        cursor = actualTextModel(body.last_id) ?? '';
        if (!cursor || !rows.length || !bodySchema(rows.at(-1)) || rows.at(-1)?.id !== cursor) throw Error();
      } else if (provider === 'gemini') {
        if (body.nextPageToken === undefined || body.nextPageToken === '') {
          return { status: 'listed', models: [...models], complete };
        }
        if (typeof body.nextPageToken !== 'string' || !/^[!-~]{1,512}$/.test(body.nextPageToken) || !rows.length) throw Error();
        cursor = body.nextPageToken;
      } else {
        return { status: 'listed', models: [...models], complete };
      }
      if (cursor.includes(secret) || cursors.has(cursor)) throw Error();
      cursors.add(cursor);
      if (page + 1 >= maxPages || !acquireNextPage()) {
        return { status: 'listed', models: [...models], complete: false };
      }
    } catch { return { status: 'unavailable', reason: 'invalid-response' }; }
  }
  return { status: 'listed', models: [...models], complete: false };
}
