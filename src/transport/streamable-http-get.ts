/** Standalone upstream MCP notification stream, loaded only for initialized HTTP sessions. */
import { logger } from '../utils/logger.js';
import { errMessage } from './channel.js';
import { readSseStream } from './sse-parser.js';

const MAX_RETRY_HINT_MS = 60_000;

export class StandaloneGetStream {
  private stream?: AbortController;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private lastEventId?: string;
  private retryHintMs = 0;

  constructor(
    private readonly id: string,
    private readonly url: URL,
    private readonly fetch: typeof globalThis.fetch,
    private readonly headers: (extra: Record<string, string>) => Record<string, string>,
    private readonly deliver: (data: string) => void,
  ) {}

  open(attempt = 0): void {
    if (this.closed || this.stream || this.retryTimer) return;
    const abort = new AbortController();
    this.stream = abort;
    const retry = () => {
      if (this.stream === abort) this.stream = undefined;
      if (this.closed || abort.signal.aborted || attempt >= 5 || this.retryHintMs > MAX_RETRY_HINT_MS) return;
      // Do not retry earlier than requested, nor arm an unbounded timer.
      const delay = Math.max(this.retryHintMs, Math.min(5000, 250 * 2 ** attempt));
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.open(attempt + 1);
      }, delay);
      this.retryTimer.unref?.();
    };
    void (async () => {
      let res: Response;
      try {
        res = await this.fetch(this.url, {
          method: 'GET',
          headers: this.headers({ Accept: 'text/event-stream', ...(this.lastEventId ? { 'Last-Event-ID': this.lastEventId } : {}) }),
          redirect: 'error',
          signal: abort.signal,
        });
      } catch (err) {
        if (!abort.signal.aborted) logger.debug(`[${this.id}] GET stream failed: ${errMessage(err)}`);
        return retry();
      }
      const ct = res.headers.get('content-type') ?? '';
      if (!res.ok || !res.body || !ct.includes('text/event-stream')) {
        // 405 means the upstream does not offer a standalone stream.
        await res.body?.cancel().catch(() => {});
        if (this.stream === abort) this.stream = undefined;
        if (res.status !== 405) logger.debug(`[${this.id}] no GET stream (HTTP ${res.status})`);
        return;
      }
      try {
        await readSseStream(res.body, (ev) => {
          attempt = 0;
          if (ev.event === 'message' && ev.data) this.deliver(ev.data);
        }, {
          onLastEventId: (id) => { this.lastEventId = id; },
          onRetry: (ms) => { this.retryHintMs = ms; },
        });
      } catch (err) {
        if (!abort.signal.aborted) logger.debug(`[${this.id}] GET stream error: ${errMessage(err)}`);
      }
      retry();
    })();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.stream?.abort();
    this.stream = undefined;
  }
}
