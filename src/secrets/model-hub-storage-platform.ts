type DurableModelStore = 'Model Hub encrypted credential store' | 'Universal Model Key store' | 'Model Hub lifetime budget store';

/** This safe diagnostic names a feature but never its configured path or secret. */
export class UnsupportedModelHubStoragePlatform extends Error {
  constructor(store: DurableModelStore) {
    super(`${store} is unavailable on native Windows: no verified Windows private-storage backend. Use private local POSIX storage on a supported host. On Windows, use environment-backed or temporary memory provider credentials and an authorized Gateway API key instead; neither enables Universal Model Key issuance.`);
    this.name = 'UnsupportedModelHubStoragePlatform';
  }
}

/** Shared with manager-facing guidance. A supported OS still needs a provisioned, verified store. */
export function blocksNativeWindowsStorage(): boolean {
  return process.platform === 'win32';
}

export function requireModelHubStoragePlatform(store: DurableModelStore): void {
  if (blocksNativeWindowsStorage()) throw new UnsupportedModelHubStoragePlatform(store);
}
