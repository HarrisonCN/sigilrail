import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Fixed-schema, in-process diagnostics. The caller-supplied ID is never used in a security decision. */
export const executionDiagnosticHeader = 'x-sigilrail-diagnostic-id';
const events = channel('sigilrail.execution.diagnostic.v1');
const context = new AsyncLocalStorage<string>();

export function executionDiagnosticId() {
  return events.hasSubscribers ? context.getStore() : undefined;
}

export function outsideExecutionDiagnostics<T>(run: () => T): T {
  return context.getStore() ? context.exit(run) : run();
}

export function executionDiagnosticRequest<T>(role: 'gateway' | 'admission' | 'anchor', req: IncomingMessage, res: ServerResponse, run: () => T): T {
  const id = events.hasSubscribers ? req.headers[executionDiagnosticHeader] : undefined;
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return run();
  return context.run(id, () => {
    const end = executionDiagnosticSpan(role, 'request');
    res.once('finish', () => end?.('response', res.statusCode));
    res.once('close', () => end?.('closed'));
    return run();
  });
}

export function executionDiagnosticSpan(role: 'gateway' | 'admission' | 'anchor' | 'transport', phase: string) {
  const id = executionDiagnosticId();
  if (!id) return undefined;
  const start = performance.now();
  let ended = false;
  return (outcome = 'ok', status?: number, cpuUs?: number) => {
    if (ended) return;
    ended = true;
    events.publish({ id, role, phase, durationMs: performance.now() - start, outcome, status, cpuUs });
  };
}

export function executionDiagnosticMark(role: 'gateway' | 'admission' | 'anchor', phase: string, outcome: string, status?: number) {
  executionDiagnosticSpan(role, phase)?.(outcome, status);
}

/** Synchronous CPU is inclusive process CPU. Async phases use elapsed time only. */
export function executionDiagnosticSync<T>(role: 'gateway' | 'admission' | 'anchor', phase: string, run: () => T): T {
  const end = executionDiagnosticSpan(role, phase);
  if (!end) return run();
  const began = process.cpuUsage();
  let outcome = 'failed';
  try {
    const result = run();
    outcome = 'ok';
    return result;
  } finally {
    const cpu = process.cpuUsage(began);
    end(outcome, undefined, cpu.user + cpu.system);
  }
}
