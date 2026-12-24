import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { binding, locked, type SecretCodec as RecordCodec } from './codec.js';

export interface SecretCodec {
  protect(value: Buffer): Buffer;
  unprotect(value: Buffer): Buffer;
}

const script = (operation: 'Protect' | 'Unprotect') => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$parts = [Console]::In.ReadToEnd().Split(':')
$bytes = [Convert]::FromBase64String($parts[0])
$entropy = $null
if ($parts.Length -eq 2) { $entropy = [Convert]::FromBase64String($parts[1]) }
$result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Write([Convert]::ToBase64String($result))
`;

export function createDpapiCodec({ testMode = false } = {}): SecretCodec {
  if (testMode) {
    return { protect: value => Buffer.from(value), unprotect: value => Buffer.from(value) };
  }
  if (process.platform !== 'win32') throw new Error('DPAPI requires Windows');

  return {
    protect: value => transform('Protect', value),
    unprotect: value => transform('Unprotect', value),
  };
}

function transform(operation: 'Protect' | 'Unprotect', value: Buffer, entropy?: Buffer): Buffer {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    try {
      const result = execFileSync(powershell, [
        '-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(script(operation), 'utf16le').toString('base64'),
      ], {
        input: value.toString('base64') + (entropy ? ':' + entropy.toString('base64') : ''),
        encoding: 'utf8', windowsHide: true,
        timeout: 15_000, maxBuffer: 32 * 1024 * 1024, stdio: 'pipe',
      });
      return Buffer.from(result, 'base64');
    } catch {
      throw new Error('DPAPI operation failed');
    }
}

// DPAPI v1 starts with DWORD 1 and the provider GUID. New records use
// optional entropy so stripping the header cannot bypass the context check.
const legacy = Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb', 'hex');
const header = Buffer.from('BRDP01');

export function createWindowsCodec(): RecordCodec {
  if (process.platform !== 'win32') throw locked();
  return {
    seal(value, context) {
      const aad = binding(context);
      try { return Buffer.concat([header, transform('Protect', value, aad)]); }
      catch { throw locked(); }
    },
    unseal(blob, context) {
      const aad = binding(context);
      if (blob.subarray(0, legacy.length).equals(legacy)) return transform('Unprotect', blob);
      if (!blob.subarray(0, header.length).equals(header)) throw new Error('INVALID_BLOB');
      return transform('Unprotect', blob.subarray(header.length), aad);
    },
  };
}
