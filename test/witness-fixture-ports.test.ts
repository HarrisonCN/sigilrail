import { Server } from 'node:net';
import { expect, it, vi } from 'vitest';
import { distinctLoopbackPorts } from './helpers/witness-deployment.js';

it('keeps the first fixture port reserved until the second bind, then releases both', async () => {
  const original = Server.prototype.listen;
  const servers: Server[] = [];
  const previousListening: boolean[] = [];
  const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    previousListening.push(servers.every(server => server.listening));
    servers.push(this);
    return Reflect.apply(original, this, args);
  });
  try {
    const [authority, witness] = await distinctLoopbackPorts();
    expect(previousListening).toEqual([true, true]);
    expect(authority).not.toBe(witness);
    expect(servers.map(server => server.listening)).toEqual([false, false]);
  } finally { spy.mockRestore(); }
});
