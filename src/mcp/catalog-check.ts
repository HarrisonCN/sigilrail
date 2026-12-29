/** Read-only point-in-time check of one running Sigilrail loopback MCP catalog. */
import { PROTOCOL_VERSIONS } from './compat.js';
import { TOOL_CATALOG_CHANGED } from './tool-cursor.js';
import { ERR_UNSUPPORTED_PROTOCOL_VERSION, META_CLIENT_CAPABILITIES, META_CLIENT_INFO, META_PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION } from './modern.js';

const MAX_PAGES = 20;
const MAX_ENTRIES = 2048;
const MAX_BYTES = 1024 * 1024;
const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type Reason = 'invalid-input' | 'authentication-refused' | 'rate-limited' | 'unavailable' | 'invalid-catalog' | 'limit-exceeded' | 'catalog-changed' | 'unsupported-protocol';
const OTHER_CATALOGS = [
  { method: 'resources/list', field: 'resources', identity: 'uri', changeReason: 'resource-catalog-changed' },
  { method: 'resources/templates/list', field: 'resourceTemplates', identity: 'uriTemplate', changeReason: 'resource-template-catalog-changed' },
  { method: 'prompts/list', field: 'prompts', identity: 'name', changeReason: 'prompt-catalog-changed' },
] as const;
type OtherCatalog = (typeof OTHER_CATALOGS)[number]['field'];
type OtherExpectations = Partial<Record<OtherCatalog, readonly string[]>>;
type DirectoryCounts = { count: number; missingCount: number; unexpectedCount: number };
type SchemaField = 'inputSchema' | 'outputSchema';
type SchemaExpectation = { inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown> | null };
type SchemaMismatch = { name: string; fields: SchemaField[] };
type Result =
  | { status: 'match' | 'mismatch'; toolCount: number; missing: string[]; unexpectedCount: number; nonemptyCatalogs?: OtherCatalog[]; catalogs?: Partial<Record<OtherCatalog, DirectoryCounts>>; schemaMismatches?: SchemaMismatch[] }
  | { status: 'error'; reason: Reason };

class CheckError extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}

// The expectations are explicit identifiers, compared literally, never resolved as
// URLs or printed. An omitted directory is not checked; [] requires emptiness.
function parseOtherExpectations(json: string): OtherExpectations {
  if (typeof json !== 'string' || json.length > 65536) throw new CheckError('invalid-input');
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new CheckError('invalid-input'); }
  if (!record(value) || !Object.keys(value).length) throw new CheckError('invalid-input');
  const result: OtherExpectations = {};
  let count = 0;
  for (const [field, entries] of Object.entries(value)) {
    const catalog = OTHER_CATALOGS.find(c => c.field === field);
    if (!catalog || !Array.isArray(entries) || count + entries.length > 64 ||
        entries.some(id => typeof id !== 'string' || !id.length || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id)) ||
        new Set(entries).size !== entries.length) throw new CheckError('invalid-input');
    count += entries.length;
    result[catalog.field] = entries;
  }
  return result;
}

// Only compare a caller-supplied subset of the exact expected tool names.
// No schema compilation or reference resolution: this is metadata equality.
function parseSchemaExpectations(json: string, expected: readonly string[]): Map<string, SchemaExpectation> {
  if (typeof json !== 'string' || Buffer.byteLength(json) > 65536) throw new CheckError('invalid-input');
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new CheckError('invalid-input'); }
  if (!record(value)) throw new CheckError('invalid-input');
  const entries = Object.entries(value);
  if (!entries.length || entries.length > expected.length) throw new CheckError('invalid-input');
  const result = new Map<string, SchemaExpectation>();
  for (const [name, schema] of entries) {
    if (!expected.includes(name) || !record(schema) ||
        !Object.keys(schema).length || Object.keys(schema).some(field => field !== 'inputSchema' && field !== 'outputSchema') ||
        ('inputSchema' in schema && (!record(schema.inputSchema) || schema.inputSchema.type !== 'object')) ||
        ('outputSchema' in schema && schema.outputSchema !== null && !record(schema.outputSchema))) {
      throw new CheckError('invalid-input');
    }
    result.set(name, schema as SchemaExpectation);
  }
  return result;
}

// Both sides are already parsed JSON within the existing input/response byte
// bounds. Avoid recursive schema traversal. Object member order does not
// matter, while ordered arrays and primitive values must match literally.
function sameJson(left: unknown, right: unknown): boolean {
  const pending: [unknown, unknown][] = [[left, right]];
  while (pending.length) {
    const [a, b] = pending.pop()!;
    if (a === b) continue;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) pending.push([a[i], b[i]]);
    } else if (record(a) && record(b)) {
      const keys = Object.keys(a);
      if (keys.length !== Object.keys(b).length) return false;
      for (const key of keys) {
        if (!Object.hasOwn(b, key)) return false;
        pending.push([a[key], b[key]]);
      }
    } else return false;
  }
  return true;
}

export async function checkMcpToolCatalog(
  address: string, key: string | undefined, expected: readonly string[], expectEmpty = false, expectToolsOnly = false, stateless = false, expectCatalog?: string,
  expectToolSchemas?: string,
): Promise<Result> {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(address);
  if (!match || Number(match[1]) > 65535 || !key || !/^[A-Za-z0-9._~+\/=-]{1,512}$/.test(key) ||
      (expectEmpty ? expected.length !== 0 : expected.length === 0) || expected.length > 64 ||
      new Set(expected).size !== expected.length || expected.some(name => !NAME.test(name))) {
    return { status: 'error', reason: 'invalid-input' };
  }

  let directoryExpectations: OtherExpectations | undefined;
  if (expectCatalog !== undefined) {
    if (expectToolsOnly) return { status: 'error', reason: 'invalid-input' };
    try { directoryExpectations = parseOtherExpectations(expectCatalog); }
    catch { return { status: 'error', reason: 'invalid-input' }; }
  }
  let schemaExpectations: Map<string, SchemaExpectation> | undefined;
  if (expectToolSchemas !== undefined) {
    try { schemaExpectations = parseSchemaExpectations(expectToolSchemas, expected); }
    catch { return { status: 'error', reason: 'invalid-input' }; }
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
    const changeReason = message.method === 'tools/list' ? TOOL_CATALOG_CHANGED :
      OTHER_CATALOGS.find(c => c.method === message.method)?.changeReason;
    if (changeReason && record(message.params) && typeof message.params.cursor === 'string' && value.result === undefined &&
        record(value.error) && value.error.code === -32602 && record(value.error.data) &&
        value.error.data.reason === changeReason) throw new CheckError('catalog-changed');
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

  async function compareOtherCatalogs(firstId: number, expectations: OtherExpectations): Promise<Partial<Record<OtherCatalog, DirectoryCounts>>> {
    const counts: Partial<Record<OtherCatalog, DirectoryCounts>> = {};
    for (const { method, field, identity } of OTHER_CATALOGS) {
      const wanted = expectations[field];
      if (wanted === undefined) continue;
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const { result: listing } = await post({ method, params: cursor === undefined ? {} : { cursor } }, firstId++);
        const entries = listing?.[field];
        if (!Array.isArray(entries)) throw new CheckError('invalid-catalog');
        for (const entry of entries) {
          if (!record(entry) || typeof entry.name !== 'string' || !entry.name.length) throw new CheckError('invalid-catalog');
          const id = entry[identity];
          if (typeof id !== 'string' || !id.length || ids.has(id)) throw new CheckError('invalid-catalog');
          ids.add(id);
          if (ids.size > MAX_ENTRIES) throw new CheckError('limit-exceeded');
        }
        const next = listing?.nextCursor;
        if (next === undefined) {
          const missingCount = wanted.filter(id => !ids.has(id)).length;
          counts[field] = { count: ids.size, missingCount, unexpectedCount: ids.size - wanted.length + missingCount };
          break;
        }
        if (typeof next !== 'string' || !next.length || next.length > 256 || cursors.has(next) || !entries.length) {
          throw new CheckError('invalid-catalog');
        }
        cursors.add(next);
        cursor = next;
      }
      if (!counts[field]) throw new CheckError('limit-exceeded');
    }
    return counts;
  }

  try {
    const { result } = await post(stateless ? { method: 'server/discover', params: {} } : {
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 'sigilrail-tool-check', version: '1' } },
    }, 1);
    if (!record(result?.capabilities) || !record(result.capabilities.tools) ||
        (expectToolsOnly && (!record(result.capabilities.resources) || !record(result.capabilities.prompts))) ||
        ((directoryExpectations?.resources !== undefined || directoryExpectations?.resourceTemplates !== undefined) && !record(result.capabilities.resources)) ||
        (directoryExpectations?.prompts !== undefined && !record(result.capabilities.prompts))) {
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
    const schemaMismatches: SchemaMismatch[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { result: listing } = await post({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, page + 2);
      if (!Array.isArray(listing?.tools)) throw new CheckError('invalid-catalog');
      for (const tool of listing.tools) {
        if (!record(tool) || typeof tool.name !== 'string' || !NAME.test(tool.name) || names.has(tool.name) ||
            !record(tool.inputSchema) || tool.inputSchema.type !== 'object') throw new CheckError('invalid-catalog');
        names.add(tool.name);
        if (names.size > MAX_ENTRIES) throw new CheckError('limit-exceeded');
        const wanted = schemaExpectations?.get(tool.name);
        if (wanted) {
          const fields: SchemaField[] = [];
          if (wanted.inputSchema !== undefined && !sameJson(wanted.inputSchema, tool.inputSchema)) fields.push('inputSchema');
          if (wanted.outputSchema !== undefined) {
            if (tool.outputSchema !== undefined && !record(tool.outputSchema)) throw new CheckError('invalid-catalog');
            if (wanted.outputSchema === null ? tool.outputSchema !== undefined : !sameJson(wanted.outputSchema, tool.outputSchema))
              fields.push('outputSchema');
          }
          if (fields.length) schemaMismatches.push({ name: tool.name, fields });
        }
      }
      const next = listing.nextCursor;
      if (next === undefined) {
        const missing = expected.filter(name => !names.has(name)).sort();
        const unexpectedCount = names.size - expected.length + missing.length;
        const nonemptyCatalogs = expectToolsOnly ? await checkOtherCatalogs(page + 3) : undefined;
        const catalogs = directoryExpectations ? await compareOtherCatalogs(page + 3, directoryExpectations) : undefined;
        const directoryMismatch = catalogs && Object.values(catalogs).some(c => c.missingCount || c.unexpectedCount);
        return { status: missing.length || unexpectedCount || nonemptyCatalogs?.length || directoryMismatch || schemaMismatches.length ? 'mismatch' : 'match',
          toolCount: names.size, missing, unexpectedCount, ...(nonemptyCatalogs ? { nonemptyCatalogs } : {}), ...(catalogs ? { catalogs } : {}),
          ...(schemaExpectations ? { schemaMismatches: schemaMismatches.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) } : {}) };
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
