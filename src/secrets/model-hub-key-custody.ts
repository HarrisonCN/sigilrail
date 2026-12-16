import { createSecretKey, hkdfSync, type KeyObject } from 'node:crypto';

type VaultKeys = { key: KeyObject; integrityKey: KeyObject };

// Both stores require the same canonical 256-bit encoding, not the same key
// schedule. Only native keys leave this module; raw buffers are synchronous,
// short-lived and wiped even if validation, derivation or import throws.
function withRoot<T extends KeyObject | VaultKeys>(encoded: string | undefined, use: (root: Buffer) => T): T {
  if (!encoded || !/^[A-Za-z0-9_-]{43}$/.test(encoded)) throw new Error('Invalid store key');
  const root = Buffer.from(encoded, 'base64url');
  try {
    if (root.length !== 32 || root.toString('base64url') !== encoded) throw new Error('Invalid store key');
    return use(root);
  } finally { root.fill(0); }
}

export function importVaultKeys(encoded: string, storeId: string): VaultKeys {
  return withRoot(encoded, root => {
    const derive = (purpose: 'encryption' | 'integrity') => {
      const bytes = Buffer.from(hkdfSync('sha256', root, storeId, 'sigilrail:model-hub:vault:v1:' + purpose, 32));
      try { return createSecretKey(bytes); } finally { bytes.fill(0); }
    };
    return {key: derive('encryption'), integrityKey: derive('integrity')};
  });
}

// v1 SI snapshots and owner bindings use the integrity key directly, without HKDF.
export function importUniversalIntegrityKey(encoded: string | undefined): KeyObject {
  return withRoot(encoded, root => createSecretKey(root));
}
