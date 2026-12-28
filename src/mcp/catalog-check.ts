/** Read-only point-in-time check of one running Sigilrail loopback MCP catalog. */
import { PROTOCOL_VERSIONS } from './compat.js';
import { TOOL_CATALOG_CHANGED } from './tool-cursor.js';
import { ERR_UNSUPPORTED_PROTOCOL_VERSION, META_CLIENT_CAPABILITIES, META_CLIENT_INFO, META_PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION } from './modern.js';

const MAX_PAGES = 20;
const MAX_TOOLS = 2048;
const MAX_BYTES = 1024 * 1024;
const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type Reason = 'invalid-input' | 'authentication-refused' | 'rate-limited' | 'unavailable' | 'invalid-catalog' | 'limit-exceeded' | 'catalog-changed' | 'unsupported-protocol';
const OTHER_CATALOGS = [
  { method: 'resources/list', field: 'resources', identity: 'uri' },
  { method: 'resources/templates/list', field: 'resourceTemplates', identity: 'uriTemplate' },
  { method: 'prompts/list', field: 'prompts', identity: 'name' },
] as const;
type OtherCatalog = (typeof OTHER_CATALOGS)[number]['field'];
type Result =
  | { status: 'match' | 'mismatch'; toolCount: number; missing: string[]; unexpectedCount: number; nonemptyCatalogs?: OtherCatalog[] }
  | { status: 'error'; reason: Reason };

class CheckError extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}

export async function checkMcpToolCatalog(
  address: string, key: string | undefined, expected: readonly string[], expectEmpty = false, expectToolsOnly = false, stateless = false,
): Promise<Result> {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(address);
  if (!match || Number(match[1]) > 65535 || !key || !/^[A-Za-z0-9._~+\/=-]{1,512}$/.test(key) ||
      (expectEmpty ? expected.length !== 0 : expected.length === 0) || expected.length > 64 ||
      new Set(expected).size !== expected.length || expected.some(name => !NAME.test(name))) {
    return { status: 'error', reason: 'invalid-input' };
  }

  const signal = AbortSignal.timeout(6000);
  let remaining = MAX_BYTES;
  let session: string | undefined;
  let version: string | undefined = stateless ? MODERN_PROTOCOL_VERSION : undefined;

  const headers = (): Record<string, string> => ({
    authorization: 'Bearer ' + key,
    accept: 'application/json, text/event-stream',
    'cache-control': 'no-store',
    ...(session ? { 'mcp-session-id': session } : {}),
    ...(version ? { 'mcp-protocol-version': version } : {}),
  });

  async function responseJson(res: Response): Promise<unknown> {
    // The local Sigilrail Gateway answers these operations in JSON. Do not
    // connect a background event stream or parse an arbitrary upstream reply.
    const body = res.body;
    if (!body || res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      void body?.cancel().catch(() => undefined);
      throw new CheckError('invalid-catalog');
    }
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        remaining -= value.byteLength;
        if (remaining < 0) throw new CheckError('limit-exceeded');
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return JSON.parse(text);
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      if (error instanceof CheckError) throw error;
      throw new CheckError(signal.aborted ? 'unavailable' : 'invalid-catalog');
    } finally {
      reader.releaseLock();
    }
  }

  const post = async (message: Record<string, unknown>, id?: number): Promise<{ result?: Record<string, unknown> }> => {
    const wireMessage = stateless ? { ...message, params: {
      ...(record(message.params) ? message.params : {}), _meta: {
        [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
        [META_CLIENT_INFO]: { name: 'sigilrail-tool-check', version: '1' },
        [META_CLIENT_CAPABILITIES]: {},
      },
    } } : message;
    const res = await fetch(address, {
      method: 'POST', headers: { ...headers(), 'content-type': 'application/json',
        ...(stateless ? { 'mcp-method': String(message.method) } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), ...wireMessage }),
      signal, redirect: 'error',
    });
    if (res.status !== (id === undefined ? 202 : 200)) {
      // Explicit stateless mode never falls forward to a different revision or
      // falls back to a handshake. Only a recognized modern refusal refines
      // the ordinary unavailable result; it is still within the byte budget.
      if (stateless && res.status === 400) {
        const value = await responseJson(res);
        if (record(value) && value.jsonrpc === '2.0' && value.id === id && record(value.error) &&
            value.error.code === ERR_UNSUPPORTED_PROTOCOL_VERSION && record(value.error.data) &&
            value.error.data.requested === MODERN_PROTOCOL_VERSION)
          throw new CheckError('unsupported-protocol');
        throw new CheckError('unavailable');
      }
      void res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403) throw new CheckError('authentication-refused');
      if (res.status === 429) throw new CheckError('rate-limited');
      throw new CheckError('unavailable');
    }
    if (id === undefined) {
      void res.body?.cancel().catch(() => undefined);
      return {};
    }
    // Adopt a well-formed session even if its initialization response is malformed:
    // the finally block will attempt to close it without logging the identifier.
    const sessionId = res.headers.get('mcp-session-id') ?? undefined;
    if (stateless && sessionId !== undefined) {
      void res.body?.cancel().catch(() => undefined);
      throw new CheckError('invalid-catalog');
    }
    if (!stateless && id === 1 && sessionId && /^[\x21-\x7e]{1,160}$/.test(sessionId)) session = sessionId;
    const value = await responseJson(res);
    if (!record(value) || value.jsonrpc !== '2.0' || value.id !== id) {
      throw new CheckError('invalid-catalog');
    }
    if (message.method === 'tools/list' && id > 2 && value.result === undefined &&
        record(value.error) && value.error.code === -32602 && record(value.error.data) &&
        value.error.data.reason === TOOL_CATALOG_CHANGED) throw new CheckError('catalog-changed');
    if (!record(value.result) || 'error' in value || (stateless && value.result.resultType !== 'complete')) {
      throw new CheckError('invalid-catalog');
    }
    return { result: value.result };
  };

  // The opt-in compares directory emptiness, not resource/prompt invocation
  // authorization. Only an empty terminal page proves an empty list. A valid
  // nonempty first page disproves emptiness, so there is no need to fetch
  // extra pages or reveal their identifiers.
  async function checkOtherCatalogs(firstId: number): Promise<OtherCatalog[]> {
    const nonempty: OtherCatalog[] = [];
    for (const [offset, { method, field, identity }] of OTHER_CATALOGS.entries()) {
      const { result: listing } = await post({ method, params: {} }, firstId + offset);
      const entries = listing?.[field];
      if (!Array.isArray(entries) || entries.some(entry =>
        !record(entry) || typeof entry.name !== 'string' || entry.name.length === 0 ||
        typeof entry[identity] !== 'string' || entry[identity].length === 0)) throw new CheckError('invalid-catalog');
      const next = listing?.nextCursor;
      if (next !== undefined && (typeof next !== 'string' || next.length === 0 || next.length > 256 || !entries.length)) {
        throw new CheckError('invalid-catalog');
      }
      if (entries.length) nonempty.push(field);
    }
    return nonempty;
  }

  try {
    const { result } = await post(stateless ? { method: 'server/discover', params: {} } : {
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 'sigilrail-tool-check', version: '1' } },
    }, 1);
    if (!record(result?.capabilities) || !record(result.capabilities.tools) ||
        (expectToolsOnly && (!record(result.capabilities.resources) || !record(result.capabilities.prompts)))) {
      throw new CheckError('invalid-catalog');
    }
    if (stateless) {
      if (!Array.isArray(result.supportedVersions) || !result.supportedVersions.every(v => typeof v === 'string'))
        throw new CheckError('invalid-catalog');
      if (!result.supportedVersions.includes(MODERN_PROTOCOL_VERSION)) throw new CheckError('unsupported-protocol');
    } else {
      const negotiated = result.protocolVersion;
      if (!session || typeof negotiated !== 'string' || !(PROTOCOL_VERSIONS as readonly string[]).includes(negotiated))
        throw new CheckError('invalid-catalog');
      version = negotiated;
      await post({ method: 'notifications/initialized' });
    }

    const names = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { result: listing } = await post({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, page + 2);
      if (!Array.isArray(listing?.tools)) throw new CheckError('invalid-catalog');
      for (const tool of listing.tools) {
        if (!record(tool) || typeof tool.name !== 'string' || !NAME.test(tool.name) || names.has(tool.name) ||
            !record(tool.inputSchema) || tool.inputSchema.type !== 'object') throw new CheckError('invalid-catalog');
        names.add(tool.name);
        if (names.size > MAX_TOOLS) throw new CheckError('limit-exceeded');
      }
      const next = listing.nextCursor;
      if (next === undefined) {
        const missing = expected.filter(name => !names.has(name)).sort();
        const unexpectedCount = names.size - expected.length + missing.length;
        const nonemptyCatalogs = expectToolsOnly ? await checkOtherCatalogs(page + 3) : undefined;
        return { status: missing.length || unexpectedCount || nonemptyCatalogs?.length ? 'mismatch' : 'match',
          toolCount: names.size, missing, unexpectedCount, ...(nonemptyCatalogs ? { nonemptyCatalogs } : {}) };
      }
      if (typeof next !== 'string' || next.length === 0 || next.length > 256 || cursors.has(next) || !listing.tools.length) {
        throw new CheckError('invalid-catalog');
      }
      cursors.add(next);
      cursor = next;
    }
    throw new CheckError('limit-exceeded');
  } catch (error) {
    return { status: 'error', reason: error instanceof CheckError ? error.reason : 'unavailable' };
  } finally {
    if (session) {
      try {
        const res = await fetch(address, { method: 'DELETE', headers: headers(), redirect: 'error', signal: AbortSignal.timeout(500) });
        void res.body?.cancel().catch(() => undefined);
      } catch {
        // Cleanup is best effort; the Gateway also expires abandoned sessions.
      }
    }
  }
}
