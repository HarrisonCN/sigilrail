import { expect, it } from 'vitest';
import { issueBudgetLease, verifyBudgetLease } from '../src/security/original-budget-lease.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';

it('requires both signatures, exact binding, role and original request lifetime', () => {
  const keys = hybridKeygen('ml-dsa-65', 'native'), start = performance.now();
  const binding = { root: hash('generation'), caller: hash('caller'), request: hash('exact ordered claims') };
  const doc = issueBudgetLease('admission', binding, keys.privateKey);
  const verify = (value: unknown) => verifyBudgetLease('admission', value, binding, keys.publicKey, start);
  expect(verify(doc).id).toBe(doc.payload.id);
  for (const component of ['ed25519', 'mldsa'] as const) {
    const altered = structuredClone(doc);
    altered.signature[component] = '';
    expect(() => verify(altered)).toThrow();
  }
  for (const field of ['caller', 'root', 'request'] as const) {
    expect(() => verifyBudgetLease('admission', doc, { ...binding, [field]: hash('other') }, keys.publicKey, start)).toThrow();
  }
  expect(() => verifyBudgetLease('anchor', doc, binding, keys.publicKey, start)).toThrow();
  expect(() => verifyBudgetLease('admission', doc, binding, keys.publicKey, start - 1000)).toThrow();
});
