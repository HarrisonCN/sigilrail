/** A tools/list continuation is valid only for the same caller and effective catalog view. */
import { createHash } from 'node:crypto';

export const TOOL_CATALOG_CHANGED = 'tool-catalog-changed';

export function encodeToolCursor(offset: number, revision: string): string {
  return `t1.${offset}.${revision}`;
}

export function decodeToolCursor(value: unknown): { offset: number; revision: string } | undefined {
  if (typeof value !== 'string' || value.length > 84) return undefined;
  const match = /^t1\.([1-9][0-9]{0,15})\.([0-9a-f]{64})$/.exec(value);
  if (!match) return undefined;
  const offset = Number(match[1]);
  return Number.isSafeInteger(offset) ? { offset, revision: match[2]! } : undefined;
}

/** This describes a list, not a credential or permission to invoke any tool. */
export function toolCatalogRevision(
  clientId: string | undefined, protocolVersion: string, pageSize: number, toolFingerprint: string,
  chains: readonly Record<string, unknown>[],
): string {
  return createHash('sha256')
    .update(JSON.stringify([clientId, protocolVersion, pageSize, toolFingerprint, chains]))
    .digest('hex');
}
