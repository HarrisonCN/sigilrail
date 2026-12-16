import { geminiModelId, type ModelProviderId } from './model-hub-config.js';
import { actualTextModel, bodySchema, maxResponseBytes, readBoundedProviderJson } from './text-transport.js';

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

// Preserve the previous three-response envelope per refresh, even with small pages.
// Reserve a whole response before dispatch; never rely on Content-Length for accounting.
const batchBytes = 3 * maxResponseBytes;
const batchPages = 4;
const maxBytes = 4 * batchBytes;
const maxPages = 24;
const maxEntries = 2048;
const pageSize = 100;

export type ProviderDiscoveryMetadata =
  | { source: 'gemini-model-list'; version: string | null; methods: readonly string[] | null }
  | { source: 'anthropic-model-list'; lifecycle: 'active' | 'deprecated' | 'retired' | null };

/** Private to one refresh. No provider secret, URL from the wire or caller-supplied state. */
export function beginProviderDiscovery(provider: DynamicProvider, includeMetadata = false) {
  return {
    provider, models: new Set<string>(), cursors: new Set<string>(), cursor: '',
    pages: 0, entries: 0, bytes: 0, omitted: false,
    metadata: includeMetadata && (provider === 'gemini' || provider === 'anthropic')
      ? new Map<string, ProviderDiscoveryMetadata>() : undefined,
  };
}

// A malformed, missing or conflicting optional field is unknown, not a reason
// to drop a valid model ID. Never copy free text, unknown objects or a credential.
function rememberMetadata(map: Map<string, ProviderDiscoveryMetadata>, provider: DynamicProvider,
  id: string, row: Record<string, unknown>, secret: string): void {
  const prior = map.get(id);
  if (provider === 'gemini') {
    const version = typeof row.version === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(row.version) &&
      !row.version.includes(secret) ? row.version : null;
    const methods = Array.isArray(row.supportedGenerationMethods) && row.supportedGenerationMethods.length <= 12 &&
      row.supportedGenerationMethods.every((method: unknown) => typeof method === 'string' &&
        /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(method) && !method.includes(secret))
      ? [...new Set<string>(row.supportedGenerationMethods)].sort() : null;
    map.set(id, { source: 'gemini-model-list',
      version: prior && (prior.source !== 'gemini-model-list' || prior.version !== version) ? null : version,
      methods: prior && (prior.source !== 'gemini-model-list' || !prior.methods || !methods ||
        prior.methods.length !== methods.length || !methods.every((method, index) => method === prior.methods?.[index]))
        ? null : methods });
  } else if (provider === 'anthropic') {
    const value = row.lifecycle;
    const lifecycle = value === 'active' || value === 'deprecated' || value === 'retired' ? value : null;
    map.set(id, { source: 'anthropic-model-list',
      lifecycle: prior && (prior.source !== 'anthropic-model-list' || prior.lifecycle !== lifecycle) ? null : lifecycle });
  }
}

export type DiscoveryFailure = 'authentication-rejected' | 'permission-rejected' | 'payment-required' |
  'rate-limited' | 'transport-unavailable' | 'invalid-response' | 'provider-unavailable';
export type ProviderDiscoveryResult =
  | { status: 'listed'; models: string[]; complete: boolean; metadata?: ReadonlyMap<string, ProviderDiscoveryMetadata> }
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
  acquireNextPage: () => boolean, state = beginProviderDiscovery(provider)): Promise<ProviderDiscoveryResult> {
  if (state.provider !== provider || (state.pages && !state.cursor)) return {status:'unavailable', reason:'invalid-response'};
  const { models, cursors } = state;
  const listed = (complete: boolean): ProviderDiscoveryResult =>
    ({status:'listed', models:[...models], complete:complete && !state.omitted,
      // Do not share the continuation's mutable state with a published view.
      ...(state.metadata ? {metadata:new Map(state.metadata)} : {})});
  const startedAtBytes = state.bytes;
  for (let page = 0; page < batchPages; page++) {
    if (signal.aborted) return {status:'unavailable', reason:'transport-unavailable'};
    let cursor = state.cursor;
    state.cursor = '';
    // All follow-up requests use the same compiled URL; a provider cursor is a bounded query value.
    const endpoint = new URL(endpoints[provider]);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (provider === 'anthropic') {
      headers['x-api-key'] = secret;
      headers['anthropic-version'] = '2023-06-01';
      endpoint.searchParams.set('limit', String(pageSize));
      if (cursor) endpoint.searchParams.set('after_id', cursor);
    } else if (provider === 'gemini') {
      headers['x-goog-api-key'] = secret;
      endpoint.searchParams.set('pageSize', String(pageSize));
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
      const body = await readBoundedProviderJson(response, bytes => { state.bytes += bytes; });
      if (signal.aborted) return {status:'unavailable', reason:'transport-unavailable'};
      if (!bodySchema(body) || body.error != null) throw Error();
      // An explicit empty catalog is evidence; a missing or null list is not.
      const rows = provider === 'gemini' ? body.models : body.data;
      if (!Array.isArray(rows) || rows.length > maxEntries ||
          ((provider === 'gemini' || provider === 'anthropic') && rows.length > pageSize)) throw Error();
      // A complete page would exceed the sync capacity. Do not mix in a prefix of that page.
      if (state.entries + rows.length > maxEntries) return listed(false);
      if (provider !== 'anthropic' && provider !== 'gemini' && body.object !== 'list') throw Error();
      state.entries += rows.length;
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
        // Omitted IDs always make the inventory partial, even across pages.
        // Never echo a credential or distinguish redaction from an unsupported ID.
        if (!id || id.includes(secret)) state.omitted = true;
        else {
          models.add(id);
          if (state.metadata) rememberMetadata(state.metadata, provider, id, row, secret);
        }
      }

      state.pages++;
      if (provider === 'anthropic') {
        if (typeof body.has_more !== 'boolean') throw Error();
        if (!body.has_more) return listed(true);
        cursor = actualTextModel(body.last_id) ?? '';
        if (!cursor || !rows.length || !bodySchema(rows.at(-1)) || rows.at(-1)?.id !== cursor) throw Error();
      } else if (provider === 'gemini') {
        if (body.nextPageToken === undefined || body.nextPageToken === '') {
          return listed(true);
        }
        if (typeof body.nextPageToken !== 'string' || !/^[!-~]{1,512}$/.test(body.nextPageToken) || !rows.length) throw Error();
        cursor = body.nextPageToken;
      } else {
        return listed(true);
      }
      if (cursor.includes(secret) || cursors.has(cursor)) throw Error();
      cursors.add(cursor);
      if (state.pages >= maxPages || state.entries >= maxEntries ||
          state.bytes + maxResponseBytes > maxBytes) return listed(false);
      if (signal.aborted) return {status:'unavailable', reason:'transport-unavailable'};
      state.cursor = cursor;
      if (page + 1 >= batchPages || state.bytes - startedAtBytes + maxResponseBytes > batchBytes ||
          !acquireNextPage()) return listed(false);
    } catch { return { status: 'unavailable', reason: 'invalid-response' }; }
  }
  return listed(false);
}
