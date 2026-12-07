/** Experimental offline proofs. Neither a proof nor a commitment is execution authority. */
import { z } from 'zod';
import { executionAdmissionFloorV2, MAX_V2_ADMISSIONS, type ExecutionAdmissionFloor } from './execution-admission.js';
import { readExecutionAdmissionV2IndexEntries, type ExecutionAdmissionV2Store } from './execution-admission-v2.js';
import { digestHex, hash } from './witness-v2.js';

const maxLevels = Math.ceil(Math.log2(MAX_V2_ADMISSIONS));
const item = z.object({
  operationKey: digestHex, receiptDigest: digestHex, sequence: z.number().int().min(1).max(MAX_V2_ADMISSIONS),
}).strict();
const member = z.object({
  entry: item, position: z.number().int().min(0).max(MAX_V2_ADMISSIONS - 1), siblings: z.array(digestHex).max(maxLevels),
}).strict();
const proofSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('present'), member }).strict(),
  z.object({ kind: z.literal('absent'), lower: member.nullable(), upper: member.nullable() }).strict(),
]);
const commitmentSchema = z.object({
  format: z.literal(1), admissionRoot: digestHex, migrationDigest: digestHex, head: executionAdmissionFloorV2, treeRoot: digestHex,
}).strict();
type Entry = z.infer<typeof item>;
type Membership = z.infer<typeof member>;
export type AdmissionStateIndexProof = z.infer<typeof proofSchema>;
export type AdmissionStateIndexCommitment = z.infer<typeof commitmentSchema>;

const leaf = (entry: Entry) => hash(['sigilrail-admission-state-leaf:v1', entry.operationKey, entry.sequence, entry.receiptDigest]);
const branch = (left: string, right: string) => hash(['sigilrail-admission-state-branch:v1', left, right]);
const commitmentDigest = (commitment: AdmissionStateIndexCommitment) =>
  hash({ domain: 'sigilrail-admission-state-index:v1', commitment });

/** Derive commitment from full original signed replay at a separately retained exact head. */
export function buildExecutionAdmissionStateIndex(cfg: ExecutionAdmissionV2Store, head: ExecutionAdmissionFloor) {
  const { entries, ...history } = readExecutionAdmissionV2IndexEntries(cfg, head);
  entries.sort((a, b) => a.operationKey < b.operationKey ? -1 : a.operationKey > b.operationKey ? 1 : 0);
  const levels = [entries.map(leaf)];
  while (levels.at(-1)!.length > 1) {
    const row = levels.at(-1)!;
    const parents: string[] = [];
    for (let i = 0; i < row.length; i += 2) parents.push(branch(row[i]!, row[i + 1] ?? row[i]!));
    levels.push(parents);
  }
  const commitment = commitmentSchema.parse({ format: 1, ...history, treeRoot: levels.at(-1)![0] });
  const proveMember = (position: number): Membership => {
    const siblings: string[] = [];
    let at = position;
    for (const row of levels.slice(0, -1)) {
      siblings.push(row[at ^ 1] ?? row[at]!);
      at = Math.floor(at / 2);
    }
    return { position, entry: { ...entries[position]! }, siblings };
  };
  return {
    commitment,
    commitmentDigest: commitmentDigest(commitment),
    prove(operationKey: string): AdmissionStateIndexProof {
      const key = digestHex.parse(operationKey);
      let start = 0, end = entries.length;
      while (start < end) {
        const mid = Math.floor((start + end) / 2);
        if (entries[mid]!.operationKey < key) start = mid + 1;
        else end = mid;
      }
      if (entries[start]?.operationKey === key) return { kind: 'present', member: proveMember(start) };
      return { kind: 'absent', lower: start > 0 ? proveMember(start - 1) : null,
        upper: start < entries.length ? proveMember(start) : null };
    },
  };
}

function checkMember(value: Membership, count: number, root: string): boolean {
  if (value.position >= count || value.entry.sequence > count) return false;
  let at = value.position, width = count, node = leaf(value.entry);
  let level = 0;
  while (width > 1) {
    const sibling = value.siblings[level++];
    if (!sibling || ((at ^ 1) >= width && sibling !== node)) return false;
    node = at % 2 === 0 ? branch(node, sibling) : branch(sibling, node);
    at = Math.floor(at / 2);
    width = Math.ceil(width / 2);
  }
  return value.siblings.length === level && node === root;
}

/** Never learn the external commitment pin from the proof channel or from an unverified replica. */
export function verifyExecutionAdmissionStateProof(
  expectedCommitmentDigest: string, operationKey: string, commitment: unknown, proof: unknown,
): { kind: 'present'; entry: Entry } | { kind: 'absent' } {
  const pin = digestHex.parse(expectedCommitmentDigest);
  const key = digestHex.parse(operationKey);
  const root = commitmentSchema.parse(commitment);
  if (commitmentDigest(root) !== pin) throw new Error('Admission state index pin mismatch');
  // Preflight length to avoid traversing an oversized parsed array.
  const unparsed = proof as { member?: Membership; lower?: Membership; upper?: Membership } | null;
  if ([unparsed?.member, unparsed?.lower, unparsed?.upper].some(x => Array.isArray(x?.siblings) && x.siblings.length > maxLevels)) {
    throw new Error('Admission state proof exceeds bound');
  }
  const parsed = proofSchema.parse(proof);
  const count = root.head.sequence;
  const valid = (value: Membership) => checkMember(value, count, root.treeRoot);
  if (parsed.kind === 'present') {
    if (parsed.member.entry.operationKey !== key || !valid(parsed.member)) throw new Error('Invalid admission membership proof');
    return { kind: 'present', entry: parsed.member.entry };
  }
  const { lower, upper } = parsed;
  if ((!lower && !upper) || (lower && (lower.entry.operationKey >= key || !valid(lower))) ||
      (upper && (upper.entry.operationKey <= key || !valid(upper))) ||
      (lower && upper ? lower.position + 1 !== upper.position :
        lower ? lower.position !== count - 1 : upper?.position !== 0)) {
    throw new Error('Invalid admission nonmembership proof');
  }
  return { kind: 'absent' };
}
