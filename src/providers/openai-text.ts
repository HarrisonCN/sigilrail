import { normalizeTokenUsage, type TokenCounts } from '../observability/token-normalize.js';
import type { ModelInference } from './model-hub-config.js';

const endpoint = 'https://api.openai.com/v1/responses';
const maxResponseBytes = 256 * 1024;
type InferenceResult =
  | { status: 'completed' | 'incomplete'; requestedModel: string; actualModel: string | null; text: string; usage: TokenCounts }
  | { status: 'unknown'; reason: 'transport' | 'malformed-response' }
  | { status: 'failed'; reason: 'provider-rejected' | 'provider-failed'; usage?: TokenCounts };

const bodySchema = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

async function readResponse(response: Response): Promise<unknown> {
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
    return JSON.parse(json + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Fixed, single-destination, non-streaming OpenAI text adapter. Never replays a request. */
export async function runOpenAiText(args: ModelInference, secret: string, options: {
  maxOutputTokens: number;
  signal: AbortSignal;
}): Promise<InferenceResult> {
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ model: args.model, input: args.input, max_output_tokens: options.maxOutputTokens, store: false }),
      redirect: 'manual',
      signal: options.signal,
    });
  } catch {
    return { status: 'unknown', reason: 'transport' };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // Only explicit request refusals have a known non-success outcome; 5xx, proxy statuses,
    // redirects, or undocumented statuses may follow a provider-side execution.
    return [400, 401, 403, 404, 422, 429].includes(response.status)
      ? { status: 'failed', reason: 'provider-rejected' }
      : { status: 'unknown', reason: 'transport' };
  }

  let out: unknown;
  try { out = await readResponse(response); }
  catch { return { status: 'unknown', reason: 'malformed-response' }; }
  if (!bodySchema(out) || out.object !== 'response') return { status: 'unknown', reason: 'malformed-response' };
  const usage = normalizeTokenUsage('openai-responses', out);
  if (out.status === 'failed' || out.status === 'cancelled') return { status: 'failed', reason: 'provider-failed', usage };
  if ((out.status !== 'completed' && out.status !== 'incomplete') || !Array.isArray(out.output)) {
    return { status: 'unknown', reason: 'malformed-response' };
  }
  const parts: string[] = [];
  for (const item of out.output) {
    if (!bodySchema(item) || item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!bodySchema(part)) continue;
      if (part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
      else if (part.type === 'refusal' && typeof part.refusal === 'string') parts.push(part.refusal);
    }
  }
  const actualModel = typeof out.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(out.model) ? out.model : null;
  return { status: out.status, requestedModel: args.model, actualModel, text: parts.join('\n'), usage };
}
