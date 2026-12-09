import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bindGatewayAdmissionRecovery } from '../src/security/gateway-admission-recovery.js';
import { executionAdmissionReceiptDigest, issueExecutionAdmissionReceiptV2 } from '../src/security/execution-admission.js';
import { hybridKeygen } from '../src/security/pq.js';

const io = vi.hoisted(() => ({ roots: vi.fn(), wire: vi.fn(), anchor: vi.fn() }));
vi.mock('../src/security/execution-admission-service.js', () => ({ executionAdmissionClientRoots: io.roots }));
vi.mock('../src/security/trust-service-io.js', () => ({ bindTrustRequest: io.wire }));
vi.mock('../src/security/execution-admission-recovery-anchor.js', () => ({ bindGatewayRecoveryAnchor: io.anchor }));

const digest = (c: string) => c.repeat(64);
const genesis = { sequence: 1, digest: digest('0') };
const keys = hybridKeygen('ml-dsa-65', 'native');
const roots = { publicKey: keys.publicKey, witnessId: 'witness', stream: randomUUID() };
const migrationDigest = digest('1');
const signed = (overrides: Partial<Parameters<typeof issueExecutionAdmissionReceiptV2>[0]> = {}) =>
  issueExecutionAdmissionReceiptV2({
    format: 2, witnessId: roots.witnessId, stream: roots.stream, domain: 'domain', tenant: 'tenant',
    subject: 'subject', workload: 'workload', protocol: 'graphql', operation: 'submit',
    operationKey: digest('2'), requestDigest: digest('3'), executionId: randomUUID(),
    sequence: 2, previousReceiptDigest: genesis.digest, observedAt: Date.now(),
    migrationDigest, sealedSegmentDigest: null, ...overrides,
  }, roots, keys.privateKey);
const receipt = signed();
const target = { sequence: 2, digest: executionAdmissionReceiptDigest(receipt) };
const endpoint = (id: string) => ({ endpoint: id, roots, migrationDigest }) as unknown as Parameters<typeof bindGatewayAdmissionRecovery>[1];
const head = vi.fn(), call = vi.fn(), scoped = vi.fn();
const floor = (value: typeof target) => ({ payload: { floor: value } });
const init = () => bindGatewayAdmissionRecovery({ historyFile: 'history', anchorReaderFile: 'anchor' }, endpoint('write'), endpoint('read'), []);
const signal = () => new AbortController().signal;

beforeEach(() => {
  vi.resetAllMocks();
  io.roots.mockReturnValue(endpoint('history'));
  io.wire.mockImplementation((id) => ({ port: 4000, certificateFingerprint: 'same-cert', credentialDigest: id, call }));
  io.anchor.mockReturnValue({ genesis, start: 1, head, scoped });
  head.mockResolvedValue(floor(target));
  call.mockResolvedValue({ receipts: [receipt] });
  scoped.mockReturnValue(true);
});

describe('Gateway historical recovery verification', () => {
  it('installs only the exact independently observed signed history, never an activation', async () => {
    const abort = signal();
    expect(await init()(undefined, abort)).toEqual({ floor: target, verifiedReceipts: 1 });
    expect(call).toHaveBeenCalledExactlyOnceWith('/v2/recovery-history', 64 * 1024, { prior: genesis, limit: 1 }, 200, abort);
    expect(head.mock.calls).toEqual([[genesis, abort], [genesis, abort]]);
  });

  it('makes no history call when already current and refuses a different digest at the same sequence', async () => {
    const recover = init();
    expect(await recover(target, signal())).toEqual({ floor: target, verifiedReceipts: 0 });
    head.mockResolvedValue(floor({ ...target, digest: digest('f') }));
    await expect(recover(target, signal())).rejects.toThrow('floor mismatch');
    expect(call).not.toHaveBeenCalled();
  });

  it('binds history to the migration and requires separate credentials on one pinned endpoint', () => {
    io.roots.mockReturnValue({ ...endpoint('history'), migrationDigest: digest('f') });
    expect(init).toThrow('history pin differs');
    io.roots.mockReturnValue(endpoint('write'));
    expect(init).toThrow('credentials are not independent');
    io.roots.mockReturnValue(endpoint('history'));
    io.wire.mockImplementation((id) => ({ port: 4000, certificateFingerprint: id, credentialDigest: id, call }));
    expect(init).toThrow('credentials are not independent');
    expect(io.anchor).not.toHaveBeenCalled();
  });

  it.each([[1, 0], [1, 10], [512, 513]])('refuses unsupported history from %i to %i before fetching',
    async (prior, next) => {
      head.mockResolvedValue(floor({ ...target, sequence: next }));
      await expect(init()({ ...genesis, sequence: prior }, signal())).rejects.toThrow('supported unsealed history window');
      expect(call).not.toHaveBeenCalled();
    });

  it('refuses incomplete history even when the Anchor head is available', async () => {
    call.mockResolvedValue({ receipts: [] });
    await expect(init()(genesis, signal())).rejects.toThrow('Incomplete Gateway recovery history');
  });

  it('refuses receipts outside the authorized scope or the exact retained chain', async () => {
    scoped.mockReturnValueOnce(false);
    await expect(init()(genesis, signal())).rejects.toThrow('Invalid Gateway recovery history');
    for (const other of [signed({ previousReceiptDigest: digest('f') }), signed({ migrationDigest: digest('f') }),
      signed({ sealedSegmentDigest: digest('f') }), signed({ sequence: 3 }), signed({ observedAt: Date.now() + 60_000 })]) {
      call.mockResolvedValue({ receipts: [other] });
      await expect(init()(genesis, signal())).rejects.toThrow('Invalid Gateway recovery history');
    }
  });

  it('refuses a history terminal different from the independently pinned head', async () => {
    head.mockResolvedValue(floor({ ...target, digest: digest('f') }));
    await expect(init()(genesis, signal())).rejects.toThrow('Independent Gateway recovery floor changed');
    expect(head).toHaveBeenCalledTimes(1);
  });

  it('refuses an independent head change or cancellation before returning a floor', async () => {
    head.mockResolvedValueOnce(floor(target)).mockResolvedValueOnce(floor({ ...target, sequence: 3 }));
    await expect(init()(genesis, signal())).rejects.toThrow('Independent Gateway recovery floor changed');
    const controller = new AbortController();
    head.mockResolvedValueOnce(floor(target)).mockImplementationOnce(async () => {
      controller.abort();
      return floor(target);
    });
    await expect(init()(genesis, controller.signal)).rejects.toThrow('Independent Gateway recovery floor changed');
  });
});
