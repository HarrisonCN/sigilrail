import { expect, it, vi } from 'vitest';
import { readBoundedJson, readBoundedText, ResponseTooLarge } from '../src/transport/bounded-json.js';
import { StreamableHttpChannel } from '../src/transport/streamable-http.js';

it('reads complete UTF-8 bytes at the bound without a Content-Length header', async () => {
  const bytes = new TextEncoder().encode('{"text":"预览🎨"}');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split Unicode across chunks as a real network stream can.
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const result = await readBoundedJson(new Response(body), bytes.length);
  expect(result).toEqual({ text: '预览🎨' });
});

it('cancels a decoded body instead of returning partial text beyond the byte ceiling', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('标准'));
      controller.enqueue(new TextEncoder().encode('文本'));
    },
    cancel,
  });
  const response = new Response(body, { headers: { 'content-length': '6' } });
  await expect(readBoundedText(response, 8)).rejects.toBeInstanceOf(ResponseTooLarge);
  expect(cancel).toHaveBeenCalledOnce();
});

it('refuses a response declared above the transport envelope and keeps the channel usable', async () => {
  const cancel = vi.fn();
  const declared = {
    body: new ReadableStream<Uint8Array>({ cancel }),
    headers: { 'content-type': 'application/json', 'content-length': String(32 * 1024 * 1024 + 1) },
  };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(declared.body, { headers: declared.headers }))
    .mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 2, result: { status: 'ok' } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const channel = new StreamableHttpChannel({
    id: 'fixture', name: 'Fixture', transport: 'streamable-http', url: 'http://127.0.0.1:4071/mcp',
  }, {
    connectTimeoutMs: 2000, killGraceMs: 10,
    upstreamTls: { fetchFor: () => fetcher as unknown as typeof fetch, websocketOptions: () => ({}) },
  });
  const received = vi.fn();
  channel.onmessage = received;
  try {
    await channel.start();
    await expect(channel.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'preview' } }))
      .rejects.toBeInstanceOf(ResponseTooLarge);
    expect(cancel).toHaveBeenCalledOnce();
    expect(received).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(channel.closeReason).toBeUndefined();
    await channel.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(received).toHaveBeenCalledExactlyOnceWith({ jsonrpc: '2.0', id: 2, result: { status: 'ok' } });
  } finally { await channel.close(); }
});
