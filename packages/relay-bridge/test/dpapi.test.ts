import { expect, it } from 'vitest';
import { createDpapiCodec } from '../src/security/dpapi.js';

it.runIf(process.platform === 'win32')('encrypts and decrypts with Windows CurrentUser DPAPI', () => {
  const dpapi = createDpapiCodec();
  const clear = Buffer.from('canary-dpapi-$');
  const encrypted = dpapi.protect(clear);
  expect(encrypted.includes(clear)).toBe(false);
  expect(dpapi.unprotect(encrypted)).toEqual(clear);
}, 20_000);
