/** A single irreversible floor owner and a bounded FIFO of authorized originals. */
export class OrderedAdmissionCoordinator {
  #pending: Array<{ key: string; until: number; signal: AbortSignal; remove(): void; settle(turn: AdmissionTurn): void }> = [];
  #keys = new Set<string>();
  #held = false;

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4) throw new Error('Invalid ordered admission capacity');
  }

  enter(key: string, until: number, signal: AbortSignal): Promise<AdmissionTurn> {
    if (!Number.isFinite(until) || signal.aborted || performance.now() >= until) return Promise.resolve({ status: 'expired' });
    if (this.#keys.has(key) || this.#keys.size >= this.capacity) return Promise.resolve({ status: 'busy' });
    this.#keys.add(key);
    return new Promise(settle => {
      const cancel = () => {
        const i = this.#pending.indexOf(slot);
        if (i === -1) return; // Cannot release an in-flight irreversible floor owner.
        this.#pending.splice(i, 1);
        slot.remove();
        this.#keys.delete(key);
        settle({ status: 'expired' });
      };
      const timer = setTimeout(cancel, Math.max(1, Math.ceil(until - performance.now())));
      timer.unref();
      const slot = { key, until, signal, settle, remove() {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      } };
      this.#pending.push(slot);
      signal.addEventListener('abort', cancel, { once: true });
      this.#advance();
    });
  }

  #advance() {
    if (this.#held) return;
    for (let slot = this.#pending.shift(); slot; slot = this.#pending.shift()) {
      slot.remove();
      if (slot.signal.aborted || performance.now() >= slot.until) {
        this.#keys.delete(slot.key);
        slot.settle({ status: 'expired' });
        continue;
      }
      this.#held = true;
      const key = slot.key;
      let released = false;
      slot.settle({ status: 'owned', release: () => {
        if (released) return;
        released = true;
        this.#keys.delete(key);
        this.#held = false;
        this.#advance();
      } });
      return;
    }
  }
}

type AdmissionTurn = { status: 'owned'; release(): void } | { status: 'busy' | 'expired' };
