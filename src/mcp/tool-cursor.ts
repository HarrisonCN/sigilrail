/** Catalog continuations bind the caller and effective view without granting access. */
import { createHash } from 'node:crypto';
import { adaptTool } from './compat.js';
import { toMcpTool, type ToolIndex } from './naming.js';

export const TOOL_CATALOG_CHANGED = 'tool-catalog-changed';
const RESOURCE_CATALOG_CHANGED = 'resource-catalog-changed';
const RESOURCE_TEMPLATE_CATALOG_CHANGED = 'resource-template-catalog-changed';

function decodeCatalogCursor(value: unknown, kind: 't1' | 'r1' | 'm1'): { offset: number; revision: string } | undefined {
  if (typeof value !== 'string' || value.length > 84) return undefined;
  const match = /^(t1|r1|m1)\.([1-9][0-9]{0,15})\.([0-9a-f]{64})$/.exec(value);
  if (!match || match[1] !== kind) return undefined;
  const offset = Number(match[2]);
  return Number.isSafeInteger(offset) ? { offset, revision: match[3]! } : undefined;
}

/** This describes a list, not a credential or permission to invoke any tool. */
function catalogRevision(
  clientId: string | undefined, protocolVersion: string, pageSize: number, view: readonly unknown[],
): string {
  return createHash('sha256')
    .update(JSON.stringify([clientId, protocolVersion, pageSize, ...view]))
    .digest('hex');
}

export function listToolPage(
  value: unknown, index: ToolIndex, clientId: string | undefined, protocolVersion: string,
  pageSize: number, fingerprint: string, chains: Record<string, unknown>[],
) {
  const cursor = decodeCatalogCursor(value, 't1');
  if (value !== undefined && !cursor) {
    return { error: { code: -32602, message: 'Invalid tools cursor; restart listing without a cursor' } };
  }
  const offset = cursor?.offset ?? 0;
  const revision = cursor || index.list.length > pageSize
    ? catalogRevision(clientId, protocolVersion, pageSize, [fingerprint, chains])
    : undefined;
  if (cursor && (revision !== cursor.revision || offset >= index.list.length || offset % pageSize !== 0)) {
    return { error: {
      code: -32602,
      message: 'Tool catalog continuation is no longer current; restart listing without a cursor',
      data: { reason: TOOL_CATALOG_CHANGED },
    } };
  }
  const page = index.list.slice(offset, offset + pageSize);
  const tools = page.map(t => adaptTool(toMcpTool(t), protocolVersion));
  const next = offset + page.length;
  if (next < index.list.length && revision) return { result: { tools, nextCursor: `t1.${next}.${revision}` } };
  tools.push(...chains);
  return { result: { tools } };
}

function resourceFingerprint(resources: readonly unknown[]): string {
  // Hash separately to avoid allocating a serialized copy of the full catalog.
  const hash = createHash('sha256');
  for (const resource of resources) hash.update(JSON.stringify(resource)).update('\n');
  return hash.digest('hex');
}

export function listResourcePage(
  value: unknown, resources: readonly unknown[], clientId: string | undefined, protocolVersion: string, pageSize: number,
  key: 'resources' | 'resourceTemplates',
) {
  const templates = key === 'resourceTemplates';
  const kind = templates ? 'm1' : 'r1';
  const cursor = decodeCatalogCursor(value, kind);
  if (value !== undefined && !cursor) {
    return { error: { code: -32602, message: templates
      ? 'Invalid resource templates cursor; restart listing without a cursor'
      : 'Invalid resources cursor; restart listing without a cursor' } };
  }
  const offset = cursor?.offset ?? 0;
  const revision = cursor || resources.length > pageSize
    ? catalogRevision(clientId, protocolVersion, pageSize, [resourceFingerprint(resources)])
    : undefined;
  if (cursor && (revision !== cursor.revision || offset >= resources.length || offset % pageSize !== 0)) {
    return { error: {
      code: -32602,
      message: templates
        ? 'Resource template catalog continuation is no longer current; restart listing without a cursor'
        : 'Resource catalog continuation is no longer current; restart listing without a cursor',
      data: { reason: templates ? RESOURCE_TEMPLATE_CATALOG_CHANGED : RESOURCE_CATALOG_CHANGED },
    } };
  }
  const page = resources.slice(offset, offset + pageSize);
  const next = offset + page.length;
  return { result: { [key]: page,
    ...(next < resources.length && revision ? { nextCursor: `${kind}.${next}.${revision}` } : {}) } };
}
