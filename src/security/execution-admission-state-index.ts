/** Experimental offline proofs. Neither a proof nor a commitment is execution authority. */
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { executionAdmissionFloorV2, MAX_V2_ADMISSIONS, type ExecutionAdmissionFloor } from './execution-admission.js';
import { readExecutionAdmissionV2IndexEntries, type ExecutionAdmissionV2Store } from './execution-admission-v2.js';
import { canonical } from './pq-documents.js';
import { protectedText } from './trust-service-io.js';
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
const checkpointSchema = z.object({
  format: z.literal(1), commitment: commitmentSchema, entries: z.array(item).min(1).max(MAX_V2_ADMISSIONS),
}).strict();
const maxCheckpointBytes = MAX_V2_ADMISSIONS * 192 + 2048;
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
  return createIndex(history, entries);
}

function createIndex(history: Omit<AdmissionStateIndexCommitment, 'format' | 'treeRoot'>, entries: readonly Entry[]) {
  const count = history.head.sequence, seen = new Set<number>();
  if (entries.length !== count) throw new Error('Admission checkpoint has incomplete history');
  for (const [i, e] of entries.entries()) {
    if ((i > 0 && entries[i - 1]!.operationKey >= e.operationKey) || e.sequence > count || seen.has(e.sequence) ||
        (e.sequence === count && e.receiptDigest !== history.head.digest)) {
      throw new Error('Admission checkpoint history order or identity does not match');
    }
    seen.add(e.sequence);
  }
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

function privateParent(path: string) {
  const parent = dirname(path), uid = process.getuid?.(), st = lstatSync(parent);
  if (uid === undefined || !st.isDirectory() || uid !== st.uid || (st.mode & 0o077) || realpathSync(parent) !== parent) {
    throw new Error('Admission checkpoint requires a private canonical directory');
  }
  return st;
}

/** Export a new artifact from signed replay; never overwrite an old checkpoint. */
export function exportExecutionAdmissionStateCheckpoint(
  cfg: ExecutionAdmissionV2Store, head: ExecutionAdmissionFloor, expectedCommitmentDigest: string, output: string,
) {
  const expected = digestHex.parse(expectedCommitmentDigest);
  const { entries, ...history } = readExecutionAdmissionV2IndexEntries(cfg, head);
  entries.sort((a, b) => a.operationKey < b.operationKey ? -1 : a.operationKey > b.operationKey ? 1 : 0);
  const { commitment, commitmentDigest: actual } = createIndex(history, entries);
  if (actual !== expected) throw new Error('Admission state index pin mismatch');
  const content = canonical({ format: 1, commitment, entries });
  if (Buffer.byteLength(content) > maxCheckpointBytes) throw new Error('Admission checkpoint exceeds bound');
  const path = resolve(output), parent = dirname(path);
  const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    const check = () => {
      const current = privateParent(path);
      if (current.dev !== opened.dev || current.ino !== opened.ino) throw new Error('Admission checkpoint directory changed');
    };
    check();
    const stage = mkdtempSync(join(parent, '.admission-state-')), temp = join(stage, 'checkpoint.json');
    try {
      const file = openSync(temp, 'wx', 0o600);
      try { writeFileSync(file, content, 'utf8'); fsyncSync(file); } finally { closeSync(file); }
      if (protectedText(temp, maxCheckpointBytes, true) !== content) throw new Error('Admission checkpoint read-back mismatch');
      check();
      linkSync(temp, path);
    } finally {
      check();
      try { unlinkSync(temp); } finally { rmdirSync(stage); }
    }
    fsyncSync(fd);
    check();
    return { commitment, commitmentDigest: actual };
  } finally { closeSync(fd); }
}

/** Rebuild a proof view without opening a database, using an independently retained pin. */
export function openExecutionAdmissionStateCheckpoint(file: string, expectedCommitmentDigest: string) {
  const expected = digestHex.parse(expectedCommitmentDigest);
  const path = resolve(file), before = privateParent(path);
  const text = protectedText(path, maxCheckpointBytes, true);
  const after = privateParent(path);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('Admission checkpoint directory changed');
  const parsed: unknown = JSON.parse(text);
  const rows = (parsed as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_V2_ADMISSIONS) {
    throw new Error('Admission checkpoint exceeds entry bound');
  }
  const data = checkpointSchema.parse(parsed);
  if (canonical(data) !== text) throw new Error('Admission checkpoint is not canonical');
  if (commitmentDigest(data.commitment) !== expected) throw new Error('Admission state index pin mismatch');
  const { format: _version, treeRoot, ...history } = data.commitment;
  const index = createIndex(history, data.entries);
  if (index.commitment.treeRoot !== treeRoot || index.commitmentDigest !== expected) {
    throw new Error('Admission checkpoint entries do not match pinned tree');
  }
  return { ...index, status: 'VerifiedPinnedCheckpoint' as const };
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
