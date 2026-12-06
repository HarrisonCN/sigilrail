import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it } from 'vitest';
import { executionDiagnosticId, executionDiagnosticRequest, executionDiagnosticSpan, executionDiagnosticSync, outsideExecutionDiagnostics } from '../src/security/execution-diagnostics.js';

it('keeps bounded trace IDs local across concurrent requests and emits only numeric timings and phase metadata', async () => {
  const sink = channel('sigilrail.execution.diagnostic.v1');
  const events: unknown[] = [];
  const subscribe = (event: unknown) => events.push(event);
  const fake = (id: string) => {
    const req = { headers: { 'x-sigilrail-diagnostic-id': id, authorization: 'Bearer private-token' } } as unknown as IncomingMessage;
    const res = Object.assign(new EventEmitter(), { statusCode: 200 }) as unknown as ServerResponse;
    return { req, res };
  };
  const id = '1'.repeat(32);
  const noSubscriber = fake(id);
  expect(executionDiagnosticRequest('admission', noSubscriber.req, noSubscriber.res, executionDiagnosticId)).toBeUndefined();
  sink.subscribe(subscribe);
  try {
    const bad = fake('bearer-or-other-secret');
    expect(executionDiagnosticRequest('gateway', bad.req, bad.res, executionDiagnosticId)).toBeUndefined();
    const ids = [id, '2'.repeat(32)];
    await Promise.all(ids.map(async tag => {
      const { req, res } = fake(tag);
      await executionDiagnosticRequest('anchor', req, res, async () => {
        await Promise.resolve();
        expect(executionDiagnosticId()).toBe(tag);
        await outsideExecutionDiagnostics(async () => {
          await Promise.resolve();
          expect(executionDiagnosticId()).toBeUndefined();
        });
        expect(executionDiagnosticId()).toBe(tag);
        const end = executionDiagnosticSpan('anchor', 'durable-commit');
        expect(() => executionDiagnosticSync('anchor', 'sqlite-write', () => { throw new Error('confidential'); })).toThrow();
        end?.();
        end?.('closed');
        res.emit('finish'); res.emit('close');
      });
    }));
    expect(executionDiagnosticId()).toBeUndefined();
    for (const tag of ids) {
      expect(events.filter(e => (e as { id: string }).id === tag)).toMatchObject([
        { phase: 'sqlite-write', outcome: 'failed', cpuUs: expect.any(Number) },
        { phase: 'durable-commit', outcome: 'ok', durationMs: expect.any(Number) },
        { phase: 'request', outcome: 'response', status: 200 },
      ]);
    }
    expect(events).toHaveLength(6);
    expect(JSON.stringify(events)).not.toMatch(/private-token|confidential|other-secret/);
  } finally { sink.unsubscribe(subscribe); }
});
