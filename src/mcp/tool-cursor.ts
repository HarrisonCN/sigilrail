/** A tools/list continuation is valid only for the same caller and effective catalog view. */
import { createHash } from 'node:crypto';
import { adaptTool } from './compat.js';
import { toMcpTool, type ToolIndex } from './naming.js';

export const TOOL_CATALOG_CHANGED = 'tool-catalog-changed';

function encodeToolCursor(offset: number, revision: string): string {
  return `t1.${offset}.${revision}`;
}

function decodeToolCursor(value: unknown): { offset: number; revision: string } | undefined {
  if (typeof value !== 'string' || value.length > 84) return undefined;
  const match = /^t1\.([1-9][0-9]{0,15})\.([0-9a-f]{64})$/.exec(value);
  if (!match) return undefined;
  const offset = Number(match[1]);
  return Number.isSafeInteger(offset) ? { offset, revision: match[2]! } : undefined;
}

/** This describes a list, not a credential or permission to invoke any tool. */
function toolCatalogRevision(
  clientId: string | undefined, protocolVersion: string, pageSize: number, toolFingerprint: string,
  chains: readonly Record<string, unknown>[],
): string {
  return createHash('sha256')
    .update(JSON.stringify([clientId, protocolVersion, pageSize, toolFingerprint, chains]))
    .digest('hex');
}

export function listToolPage(
  value: unknown, index: ToolIndex, clientId: string | undefined, protocolVersion: string,
  pageSize: number, fingerprint: string, chains: Record<string, unknown>[],
) {
  const cursor = decodeToolCursor(value);
  if (value !== undefined && !cursor) {
    return { error: { code: -32602, message: 'Invalid tools cursor; restart listing without a cursor' } };
  }
  const offset = cursor?.offset ?? 0;
  const revision = cursor || index.list.length > pageSize
    ? toolCatalogRevision(clientId, protocolVersion, pageSize, fingerprint, chains)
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
  if (next < index.list.length && revision) return { result: { tools, nextCursor: encodeToolCursor(next, revision) } };
  tools.push(...chains);
  return { result: { tools } };
}
