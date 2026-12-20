/**
 * Streamable HTTP channel — the current MCP HTTP transport (protocol 2025-03-26+).
 *
 *  - Every client→server message is a `POST <url>` with
 *    `Accept: application/json, text/event-stream`.
 *  - The server answers `202 Accepted` (notifications / responses), a single
 *    `application/json` body, or a `text/event-stream` that carries the
 *    response (plus any server requests/notifications sent before it).
 *  - A session id returned in `Mcp-Session-Id` on `initialize` is echoed on
 *    every later request; the negotiated version goes in `MCP-Protocol-Version`.
 *  - `close()` ends the session with `DELETE` (best effort).
 *
 * 13.6.0: after `notifications/initialized` the channel opens the standalone
 * `GET` stream for unsolicited server messages (`notifications/tools/list_changed`,
 * `resources/updated`, `message`, server requests). A server without one (405 or a
 * non-SSE answer) is fine; a dropped stream is re-opened with `Last-Event-ID`
 * (bounded retries, the counter resets once an event arrives).
 *
 * @module transport/streamable-http
 */

import type { McpServerConfig } from '../utils/types.js';
import { logger } from '../utils/logger.js';
import {
  errMessage,
  expandRecord,
  toMessages,
  type ChannelOptions,
  type JsonRpcId,
  type JsonRpcMessage,
  type UpstreamChannel,
} from './channel.js';
import { readSseStream } from './sse-parser.js';

// Fits the default 16 MiB decoded multimodal policy plus base64 and the RPC
// envelope. This transport limit also applies when that policy is not enabled.
const MAX_JSON_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 16 * 1024;
const MAX_STANDALONE_RETRY_HINT_MS = 60_000;
let responseReaders: Promise<typeof import('./bounded-json.js')> | undefined;
const loadResponseReaders = () => responseReaders ??= import('./bounded-json.js');

export class StreamableHttpChannel implements UpstreamChannel {
  readonly kind = 'streamable-http';
  onmessage?: (message: JsonRpcMessage) => void;
  onclose?: (error: Error) => void;

  private readonly url: URL;
  private readonly headers: Record<string, string>;
  private readonly fetch: typeof globalThis.fetch;
  private sessionId?: string;
  private protocolVersion?: string;
  private closed = false;
  private loss?: Error;
  get closeReason(): Error | undefined {
    return this.loss;
  }
  /** 13.6.0: standalone GET stream (unsolicited server messages). */
  private getStream?: AbortController;
  private lastEventId?: string;
  private getRetryHintMs = 0;
  private getRetryTimer?: ReturnType<typeof setTimeout>;
  /** Open POST requests, keyed by JSON-RPC request id when they carry one. */
  private readonly inflight = new Map<JsonRpcId | symbol, AbortController>();

  constructor(
    private readonly config: McpServerConfig,
    private readonly options: ChannelOptions,
  ) {
    if (!config.url) throw new Error(`Server "${config.id}" has no url configured`);
    this.url = new URL(config.url);
    this.headers = expandRecord(config.headers);
    this.fetch = options.upstreamTls?.fetchFor(config) ?? globalThis.fetch;
  }

  async start(): Promise<void> {
    // Nothing to open: the session starts with the `initialize` POST.
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  private requestHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...this.headers, ...extra };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) h['mcp-protocol-version'] = this.protocolVersion;
    return h;
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (this.closed || this.loss) throw new Error('Streamable HTTP channel is closed');

    const key: JsonRpcId | symbol =
      message.method !== undefined && message.id !== undefined && message.id !== null ? message.id : Symbol('post');
    const abort = new AbortController();
    this.inflight.set(key, abort);
    // Notifications and replies have no proxy request deadline to release their POST resources.
    const timer = typeof key === 'symbol' ? setTimeout(() => abort.abort(), this.options.connectTimeoutMs) : undefined;
    timer?.unref();
    const done = () => {
      clearTimeout(timer);
      if (this.inflight.get(key) === abort) this.inflight.delete(key);
    };

    let res: Response;
    try {
      res = await this.fetch(this.url, {
        method: 'POST',
        headers: this.requestHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        }),
        body: JSON.stringify(message),
        redirect: 'error',
        signal: abort.signal,
      });
    } catch (err) {
      done();
      if (abort.signal.aborted) throw new Error('Request aborted');
      // The server is unreachable: whatever session it held is gone.
      const e = new Error(`POST ${this.url.origin}${this.url.pathname} failed: ${errMessage(err)}`);
      this.loseSoon(e);
      throw e;
    }

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (res.status === 404 && this.sessionId && message.method !== 'initialize') {
      done();
      await res.body?.cancel().catch(() => {});
      // 13.3.0: the server rejected the session before processing the request — safe to resend on a new session
      const e: Error & { unsent?: boolean; sessionExpired?: boolean } = new Error('MCP session expired (HTTP 404)');
      e.unsent = true;
      e.sessionExpired = true;
      this.loseSoon(e);
      throw e;
    }
    if (!res.ok) {
      try {
        const { readBoundedText } = await loadResponseReaders();
        const text = (await readBoundedText(res, MAX_ERROR_RESPONSE_BYTES).catch(() => '')).slice(0, 200);
        throw new Error(`MCP server returned HTTP ${res.status}${text ? `: ${text}` : ''}`);
      } finally {
        done();
      }
    }
    if (res.status === 202 || !res.body) {
      done();
      await res.body?.cancel().catch(() => {});
      if (message.method === 'notifications/initialized') this.openGetStream(0);
      return;
    }

    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      // Deliver events as they arrive; keep the stream open in the background.
      void readSseStream(res.body, (ev) => {
        if (ev.event !== 'message' || !ev.data) return;
        this.deliver(ev.data);
      })
        .catch((err) => {
          if (!abort.signal.aborted) logger.debug(`[${this.config.id}] response stream error: ${errMessage(err)}`);
        })
        .finally(done);
      return;
    }

    try {
      let parsed: unknown;
      try {
        const { readBoundedJson } = await loadResponseReaders();
        parsed = await readBoundedJson(res, MAX_JSON_RESPONSE_BYTES);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        logger.debug(`[${this.config.id}] ignoring non-JSON message`);
        return;
      }
      for (const m of toMessages(parsed)) this.onmessage?.(m);
    } finally {
      done();
    }
  }

  private deliver(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      logger.debug(`[${this.config.id}] ignoring non-JSON message`);
      return;
    }
    for (const m of toMessages(parsed)) this.onmessage?.(m);
  }

  /** 13.6.0: open (or re-open after a drop) the standalone GET stream. Never throws. */
  private openGetStream(attempt: number): void {
    if (this.closed || this.loss || this.getStream || this.getRetryTimer) return;
    const abort = new AbortController();
    this.getStream = abort;
    const retry = () => {
      if (this.getStream === abort) this.getStream = undefined;
      if (this.closed || this.loss || abort.signal.aborted || attempt >= 5) return;
      // Honor upstream pacing without arming an unbounded timer or retrying
      // earlier than requested. The POST / tool dispatch path is unaffected.
      if (this.getRetryHintMs > MAX_STANDALONE_RETRY_HINT_MS) return;
      const delay = Math.max(this.getRetryHintMs, Math.min(5000, 250 * 2 ** attempt));
      this.getRetryTimer = setTimeout(() => {
        this.getRetryTimer = undefined;
        this.openGetStream(attempt + 1);
      }, delay);
      this.getRetryTimer.unref?.();
    };
    void (async () => {
      let res: Response;
      try {
        res = await this.fetch(this.url, {
          method: 'GET',
          headers: this.requestHeaders({ Accept: 'text/event-stream', ...(this.lastEventId ? { 'Last-Event-ID': this.lastEventId } : {}) }),
          redirect: 'error',
          signal: abort.signal,
        });
      } catch (err) {
        if (!abort.signal.aborted) logger.debug(`[${this.config.id}] GET stream failed: ${errMessage(err)}`);
        return retry();
      }
      const ct = res.headers.get('content-type') ?? '';
      if (!res.ok || !res.body || !ct.includes('text/event-stream')) {
        // 405 = the server offers no standalone stream (allowed by the spec); anything else: give up quietly.
        await res.body?.cancel().catch(() => {});
        if (this.getStream === abort) this.getStream = undefined;
        if (res.status !== 405) logger.debug(`[${this.config.id}] no GET stream (HTTP ${res.status})`);
        return;
      }
      try {
        await readSseStream(res.body, (ev) => {
          attempt = 0;
          if ((ev.event === undefined || ev.event === 'message') && ev.data) this.deliver(ev.data);
        }, {
          onLastEventId: (id) => { this.lastEventId = id; },
          onRetry: (ms) => { this.getRetryHintMs = ms; },
        });
      } catch (err) {
        if (!abort.signal.aborted) logger.debug(`[${this.config.id}] GET stream error: ${errMessage(err)}`);
      }
      retry();
    })();
  }

  abandon(id: JsonRpcId): void {
    this.inflight.get(id)?.abort();
    this.inflight.delete(id);
  }

  /**
   * 13.3.0: report the loss after the failing send() has settled, so the session layer sees THIS request's own error
   * (and its `unsent` flag) first; the other in-flight requests then fail with the plain loss.
   */
  private loseSoon(err: Error): void {
    if (this.closed || this.loss) return;
    this.loss = err;
    setImmediate(() => {
      if (this.closed) return;
      this.abortAll();
      this.onclose?.(err);
    });
  }

  private abortAll(): void {
    clearTimeout(this.getRetryTimer);
    this.getRetryTimer = undefined;
    this.getStream?.abort();
    this.getStream = undefined;
    for (const c of this.inflight.values()) c.abort();
    this.inflight.clear();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortAll();
    if (!this.sessionId || this.loss) return;
    // Politely end the session; servers may answer 405 if they do not support it.
    try {
      const res = await this.fetch(this.url, {
        method: 'DELETE',
        headers: this.requestHeaders(),
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.killGraceMs),
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // best effort
    }
  }
}
