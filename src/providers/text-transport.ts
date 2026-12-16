import type { TokenCounts } from '../observability/token-normalize.js';

export const maxResponseBytes = 256 * 1024;
export type InferenceResult =
  | { status: 'completed' | 'incomplete'; requestedModel: string; actualModel: string | null; text: string; usage: TokenCounts }
  | { status: 'unknown'; reason: 'transport' | 'malformed-response' }
  | { status: 'failed'; reason: 'provider-rejected' | 'provider-failed'; usage?: TokenCounts };

export const bodySchema = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export async function readBoundedProviderJson(response: Response, onRead?: (bytes:number) => void): Promise<unknown> {
  const size = Number(response.headers.get('content-length'));
  if (!response.body || size > maxResponseBytes || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    if (response.body) await response.body.cancel().catch(() => undefined);
    throw new Error('Invalid response envelope');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxResponseBytes) throw new Error('Response limit exceeded');
      json += decoder.decode(part.value, { stream: true });
    }
    onRead?.(bytes);
    return JSON.parse(json + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface TextRequest {
  endpoint: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
}
export type TextOptions = { maxOutputTokens: number; signal: AbortSignal };

/** Only called by compiled adapters, never with a caller-provided destination or headers. */
export async function exchangeText(request: TextRequest, signal: AbortSignal,
  decode: (body: unknown) => InferenceResult): Promise<InferenceResult> {
  let response: Response;
  try {
    response = await fetch(request.endpoint, {
      method: 'POST',
      headers: { ...request.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(request.payload),
      redirect: 'manual',
      signal,
    });
  } catch {
    return { status: 'unknown', reason: 'transport' };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // Transport failures and undocumented statuses can follow provider-side work.
    return [400, 401, 403, 404, 422, 429].includes(response.status)
      ? { status: 'failed', reason: 'provider-rejected' }
      : { status: 'unknown', reason: 'transport' };
  }

  try { return decode(await readBoundedProviderJson(response)); }
  catch { return { status: 'unknown', reason: 'malformed-response' }; }
}

export function actualTextModel(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : null;
}
