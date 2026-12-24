import { spawnSync } from 'node:child_process';
import type { KeyStore } from './codec.js';

const attributes = ['-s', 'org.browsen.vault.v1', '-a', 'master'];
const options = { encoding: 'utf8', timeout: 15_000, maxBuffer: 4096 } as const;

export const keychain: KeyStore = {
  load() {
    const result = spawnSync('/usr/bin/security', ['find-generic-password', ...attributes, '-w'], options);
    if (result.status === 44) return null; // errSecItemNotFound
    if (result.status !== 0) throw new Error('Keychain unavailable');
    return result.stdout.trim();
  },
  create(base64) {
    // Interactive input keeps the key out of argv. Never update an existing item.
    if (!/^[a-zA-Z0-9+/]{43}=$/.test(base64)) throw new Error('Invalid key');
    const input = 'add-generic-password ' + attributes.join(' ') + ' -w ' + base64 + '\n';
    const result = spawnSync('/usr/bin/security', ['-i'], { ...options, input });
    if (result.status !== 0) throw new Error('Keychain unavailable');
  },
};
