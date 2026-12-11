import { expect, it } from 'vitest';
import { OrderedAdmissionCoordinator } from '../src/runtime/ordered-admission.js';
import { bindGatewayOriginalGroup } from '../src/security/gateway-original-group.js';

it('bounds authenticated waiters, rotates tenants and removes cancelled and expired requests before intent', async () => {
  const unexpected = () => { throw new Error('Taking a capacity turn cannot read or advance a floor'); };
  const group = bindGatewayOriginalGroup(unexpected, { admissionFloor: unexpected, installAdmissionFloor: unexpected },
    new OrderedAdmissionCoordinator(4));
  const deadline = performance.now() + 2000, controller = new AbortController();
  const take = (key: string, tenant = 'one', until = deadline, signal = controller.signal) =>
    group.reserveWhenReady(key, tenant, until, signal);
  const a = await take('a'), b = await take('b');
  const same = take('same'), other = take('other', 'two');
  expect(take('same', 'two')).toBeUndefined();
  expect(take('overflow')).toBeUndefined();
  a!();
  const next = await other;
  const abort = new AbortController(), cancelled = take('cancel', 'two', deadline, abort.signal);
  abort.abort();
  expect(await cancelled).toBeUndefined();
  const expired = take('expires', 'two', performance.now() + 8);
  expect(await expired).toBeUndefined();
  b!();
  const last = await same;
  expect(last).toBeTypeOf('function');
  next!(); last!();
});

it('admits three waiting originals behind a singleton without exceeding the four-slot bound', async () => {
  const unexpected = () => { throw new Error('Cancelled singleton cannot submit'); };
  const owner = new OrderedAdmissionCoordinator(4);
  const controller = new AbortController(), until = performance.now() + 2000;
  const blocker = await owner.enter('floor-maintenance', until, controller.signal);
  if (blocker.status !== 'owned') throw new Error('Expected exclusive floor owner');
  const group = bindGatewayOriginalGroup(unexpected, { admissionFloor: () => undefined, installAdmissionFloor: unexpected }, owner);
  const running = new AbortController();
  const take = (key: string) => group.reserveWhenReady(key, 'tenant', until, controller.signal);
  const first = await take('first');
  try {
    const result = group.claim({ stream: '00000000-0000-4000-8000-000000000001', domain: 'domain', tenant: 'tenant', subject: 'caller',
      workload: 'operation', protocol: 'connect', operation: 'inventory.lookup', operationKey: 'first', requestDigest: 'a'.repeat(64),
      executionId: '00000000-0000-4000-8000-000000000002' }, undefined,
      { signal: running.signal, deadlineMs: until, isEligible: () => true });
    const waiting = [take('second'), take('third'), take('fourth')];
    expect(waiting.every(item => item instanceof Promise)).toBe(true);
    expect(take('fifth')).toBeUndefined();
    controller.abort();
    running.abort();
    expect(await Promise.all(waiting)).toEqual([undefined, undefined, undefined]);
    await expect(result).rejects.toThrow('unavailable');
  } finally { first?.(); blocker.release(); }
});
