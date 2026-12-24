import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createWindowsCodec } from './dpapi.js';
import { keychain } from './keychain.js';
import { libsecret } from './libsecret.js';

export interface SecretCodec {
  seal(plaintext: Buffer, context: string): Buffer;
  unseal(blob: Buffer, context: string): Buffer;
}

export interface KeyStore {
  // Return null only for an absent entry. Errors (including locked stores) must throw.
  load(): string | null;
  create(base64: string): void;
}

export function locked(): Error {
  return Object.assign(new Error('VAULT_LOCKED'), { code: 'VAULT_LOCKED' });
}

export function binding(context: string): Buffer {
  if (typeof context !== 'string' || !context.length) throw new Error('INVALID_CONTEXT');
  return Buffer.from(JSON.stringify(['browsen', 1, context]));
}

function masterKey(store: KeyStore, create: boolean): Buffer {
  try {
    let encoded = store.load();
    if (encoded === null && create) {
      store.create(randomBytes(32).toString('base64'));
      encoded = store.load();
    }
    if (!encoded) throw locked();
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded) throw locked();
    return key;
  } catch {
    throw locked();
  }
}

export function createSecretCodec(store?: KeyStore): SecretCodec {
  if (!store && process.platform === 'win32') return createWindowsCodec();
  const backend = store ?? (process.platform === 'darwin' ? keychain :
    process.platform === 'linux' ? libsecret : undefined);
  if (!backend) throw locked();
  return {
    seal(plaintext, context) {
      const aad = binding(context);
      const nonce = randomBytes(12);
      const key = masterKey(backend, true);
      try {
        const cipher = createCipheriv('aes-256-gcm', key, nonce);
        cipher.setAAD(aad);
        return Buffer.concat([Buffer.of(1), nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      } finally {
        key.fill(0);
      }
    },
    unseal(blob, context) {
      if (blob[0] !== 1 || blob.length < 29) throw new Error('INVALID_BLOB');
      const aad = binding(context);
      const key = masterKey(backend, false);
      try {
        const cipher = createDecipheriv('aes-256-gcm', key, blob.subarray(1, 13), { authTagLength: 16 });
        cipher.setAAD(aad);
        cipher.setAuthTag(blob.subarray(-16));
        return Buffer.concat([cipher.update(blob.subarray(13, -16)), cipher.final()]);
      } finally {
        key.fill(0);
      }
    },
  };
}
