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
  const granted: string[] = [];
  void Promise.resolve(other).then(release => { if (release) granted.push('two'); });
  void Promise.resolve(same).then(release => { if (release) granted.push('one'); });
  a!();
  await Promise.resolve();
  expect(granted).toEqual([]);
  const abort = new AbortController(), cancelled = take('cancel', 'two', deadline, abort.signal);
  abort.abort();
  expect(await cancelled).toBeUndefined();
  const expired = take('expires', 'two', performance.now() + 8);
  expect(await expired).toBeUndefined();
  b!();
  const next = await other;
  expect(granted).toEqual(['two']);
  next!();
  const last = await same;
  expect(last).toBeTypeOf('function');
  expect(granted).toEqual(['two', 'one']);
  last!();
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

it('isolates ownership, claim scope and queued cancellation across tenants for both group routes', async () => {
  const unexpected = () => { throw new Error('An unowned claim must not reach Admission'); };
  const group = bindGatewayOriginalGroup(unexpected, { admissionFloor: unexpected, installAdmissionFloor: unexpected },
    new OrderedAdmissionCoordinator(4));
  const deadlineMs = performance.now() + 2000, controller = new AbortController();
  const first = group.reserve('first', 'tenant-a')!;
  expect(group.reserve('other', 'tenant-b')).toBeUndefined();
  const second = group.reserve('second', 'tenant-a')!;
  await expect(group.claim({ stream: '00000000-0000-4000-8000-000000000001', domain: 'domain', tenant: 'tenant-b',
    subject: 'caller', workload: 'operation', protocol: 'connect', operation: 'inventory.lookup',
    operationKey: 'first', requestDigest: 'a'.repeat(64), executionId: '00000000-0000-4000-8000-000000000002' },
    undefined, { deadlineMs, signal: controller.signal, isEligible: () => true })).rejects.toThrow('Original unavailable');
  first();
  second();
  const hold = await group.reserveWhenReady('held', 'tenant-a', deadlineMs, controller.signal);
  const cancel = new AbortController();
  const waiting = group.reserveWhenReady('other', 'tenant-b', deadlineMs, cancel.signal);
  expect(waiting).toBeInstanceOf(Promise);
  const pair = ['b1', 'b2'].map(key => group.reserveWhenReady(key, 'tenant-b', deadlineMs, controller.signal));
  cancel.abort();
  expect(await waiting).toBeUndefined();
  expect(group.faulted()).toBe(false);
  hold!();
  const grants = await Promise.all(pair);
  expect(grants.every(release => typeof release === 'function')).toBe(true);
  for (const release of grants) release!();
});
