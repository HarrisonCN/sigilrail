import { expect, it } from 'vitest';
import { OrderedAdmissionCoordinator } from '../src/runtime/ordered-admission.js';

it('admits distinct scoped originals FIFO with a single persistent floor owner', async () => {
  const coordinator = new OrderedAdmissionCoordinator(3);
  const a = new AbortController(), b = new AbortController(), c = new AbortController();
  const until = performance.now() + 1000;
  const first = await coordinator.enter('tenant-a/original-a', until, a.signal);
  if (first.status !== 'owned') throw Error('Missing first owner');
  const second = coordinator.enter('tenant-b/original-b', until, b.signal);
  const third = coordinator.enter('tenant-a/original-c', until, c.signal);
  expect(await coordinator.enter('tenant-b/original-b', until, b.signal)).toEqual({ status: 'busy' });
  expect(await coordinator.enter('tenant-b/original-d', until, b.signal)).toEqual({ status: 'busy' });
  // Cancelling policy or client transport cannot prematurely release an owned turn.
  let entered = false;
  void second.then(() => { entered = true; });
  a.abort();
  await Promise.resolve();
  expect(entered).toBe(false);
  first.release();
  const next = await second;
  if (next.status !== 'owned') throw Error('Missing next owner');
  first.release(); // Repeat cleanup has no impact on the current owner.
  b.abort();
  c.abort();
  expect(await third).toEqual({ status: 'expired' });
  next.release();
  const fourth = await coordinator.enter('tenant-b/original-d', until, new AbortController().signal);
  expect(fourth.status).toBe('owned');
  if (fourth.status === 'owned') fourth.release();
});

it('expires queued originals without transferring ownership or extending the deadline', async () => {
  const coordinator = new OrderedAdmissionCoordinator(2), signal = new AbortController().signal;
  const owner = await coordinator.enter('first', performance.now() + 500, signal);
  if (owner.status !== 'owned') throw Error('Missing owner');
  const expired = coordinator.enter('second', performance.now() + 5, signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(await expired).toEqual({ status: 'expired' });
  owner.release();
});

it('counts active and queued tenant slots, rotates at release and immediately reclaims cancelled capacity', async () => {
  const coordinator = new OrderedAdmissionCoordinator(4, true);
  const until = performance.now() + 2000;
  const cancel = new AbortController();
  const enter = (key: string, tenant: string | null, signal = new AbortController().signal) =>
    coordinator.enter(key, until, signal, tenant);
  const first = await enter('a1', 'a');
  if (first.status !== 'owned') throw Error('Missing first owner');
  const a2 = enter('a2', 'a');
  expect(await enter('a3', 'a')).toEqual({ status: 'busy' });
  const b1 = enter('b1', 'b', cancel.signal);
  const op = enter('reconcile', null);
  expect(await enter('c1', 'c')).toEqual({ status: 'busy' });
  cancel.abort();
  expect(await b1).toEqual({ status: 'expired' });
  const b2 = enter('b2', 'b');
  first.release();
  for (const turn of [op, b2, a2]) {
    const owner = await turn;
    expect(owner.status).toBe('owned');
    if (owner.status === 'owned') owner.release();
  }
});
