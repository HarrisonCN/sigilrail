import { randomUUID } from 'node:crypto';
import { modelProviderIds, type ModelProviderId } from './model-hub-config.js';

export const providerSecretPattern = /^[!-~]{16,512}$/;
const makeSlot = () => ({ revision: randomUUID(), secret: undefined as string | undefined });

type CredentialStatus = {provider: ModelProviderId; configured: boolean; revision: string};
export interface ProviderCredentialStore {
  read(provider: ModelProviderId): { secret: string; revision: string } | undefined;
  status(provider: ModelProviderId): CredentialStatus;
  replace(provider: ModelProviderId, expected: string, secret?: string): CredentialStatus | undefined;
  clear(): void;
}

/** One bounded process-local slot per compiled provider. No untrusted identifiers, storage, timers, or provider transport. */
export class MemoryProviderCredentials implements ProviderCredentialStore {
  readonly #slots = new Map(modelProviderIds.map(id => [id, makeSlot()]));

  read(provider: ModelProviderId): { secret: string; revision: string } | undefined {
    const { secret, revision } = this.#slots.get(provider)!;
    return secret === undefined ? undefined : { secret, revision };
  }

  status(provider: ModelProviderId) {
    const { secret, revision } = this.#slots.get(provider)!;
    return { provider, configured: secret !== undefined, revision };
  }

  replace(provider: ModelProviderId, expected: string, secret?: string) {
    if (this.#slots.get(provider)!.revision !== expected) return undefined;
    if (secret !== undefined && !providerSecretPattern.test(secret)) throw new Error('Invalid provider credential');
    this.#slots.set(provider, { revision: randomUUID(), secret });
    return this.status(provider);
  }

  clear() {
    for (const provider of modelProviderIds) this.#slots.set(provider, makeSlot());
  }
}
