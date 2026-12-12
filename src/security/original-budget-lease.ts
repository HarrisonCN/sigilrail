import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { executionAdmissionNonce } from './execution-admission.js';
import { canonical } from './pq-documents.js';
import { hybridSign, hybridVerify, type HybridPrivateKey, type HybridPublicKey } from './pq.js';
import { trustTime } from './trust-store.js';
import { digestHex } from './witness-v2.js';

type Role = 'anchor' | 'admission';
const domain = (role: Role) => 'sigilrail-' + role + '-original-reservation:v1\n';
const lease = z.object({
  payload: z.object({ root: digestHex, caller: digestHex, request: digestHex, id: executionAdmissionNonce,
    issuedAt: trustTime, expiresAt: trustTime }).strict(),
  signature: z.object({ alg: z.literal('ed25519+ml-dsa-65'), ed25519: z.string().length(88), mldsa: z.string().length(4412) }).strict(),
}).strict();
type Binding = { root: string; caller: string; request: string };

export function issueBudgetLease(role: Role, binding: Binding, key: HybridPrivateKey) {
  const issuedAt = Date.now();
  const payload = { ...binding, id: randomBytes(32).toString('base64url'), issuedAt, expiresAt: issuedAt + 1000 };
  return { payload, signature: hybridSign(key, domain(role) + canonical(payload), 'native') };
}

export function verifyBudgetLease(role: Role, document: unknown, binding: Binding, key: HybridPublicKey, started: number) {
  const { payload: p, signature } = lease.parse(document);
  const valid = () => performance.now() - started < 1000 && Date.now() >= p.issuedAt && Date.now() < p.expiresAt;
  if (p.root !== binding.root || p.caller !== binding.caller || p.request !== binding.request ||
      p.expiresAt - p.issuedAt !== 1000 || !hybridVerify(key, domain(role) + canonical(p), signature, 'native').ok || !valid()) {
    throw new Error('Untrusted original budget reservation');
  }
  return { id: p.id, valid };
}
