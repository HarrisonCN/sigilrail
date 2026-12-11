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
