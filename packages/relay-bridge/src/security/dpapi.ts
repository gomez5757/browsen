import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export interface SecretCodec {
  protect(value: Buffer): Buffer;
  unprotect(value: Buffer): Buffer;
}

const script = (operation: 'Protect' | 'Unprotect') => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Write([Convert]::ToBase64String($result))
`;

export function createDpapiCodec({ testMode = false } = {}): SecretCodec {
  if (testMode) {
    return { protect: value => Buffer.from(value), unprotect: value => Buffer.from(value) };
  }
  if (process.platform !== 'win32') throw new Error('DPAPI requires Windows');
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  const transform = (operation: 'Protect' | 'Unprotect', value: Buffer): Buffer => {
    try {
      const result = execFileSync(powershell, [
        '-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(script(operation), 'utf16le').toString('base64'),
      ], {
        input: value.toString('base64'), encoding: 'utf8', windowsHide: true,
        timeout: 15_000, maxBuffer: 32 * 1024 * 1024, stdio: 'pipe',
      });
      return Buffer.from(result, 'base64');
    } catch {
      throw new Error('DPAPI operation failed');
    }
  };

  return {
    protect: value => transform('Protect', value),
    unprotect: value => transform('Unprotect', value),
  };
}
