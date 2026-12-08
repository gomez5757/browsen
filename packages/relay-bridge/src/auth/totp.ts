import { createHmac } from 'node:crypto';

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';
export interface TotpOptions {
  algorithm?: TotpAlgorithm;
  digits?: 6 | 8;
  period?: number;
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function decodeBase32(secret: string): Buffer {
  const normalized = secret.replace(/[\s-]/g, '');
  if (!/^[A-Za-z2-7]+=*$/.test(normalized)) throw new Error('Invalid Base32 secret');
  const symbols = normalized.replace(/=+$/, '').toUpperCase();
  const padding = normalized.length - symbols.length;
  const expectedPadding = (8 - symbols.length % 8) % 8;
  if (![0, 2, 4, 5, 7].includes(symbols.length % 8) || (padding && padding !== expectedPadding)) {
    throw new Error('Invalid Base32 length');
  }

  const bytes = Buffer.alloc(Math.floor(symbols.length * 5 / 8));
  let pending = 0;
  let bits = 0;
  let index = 0;
  for (const symbol of symbols) {
    pending = (pending << 5) | alphabet.indexOf(symbol);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = pending >> bits;
      pending &= (1 << bits) - 1;
    }
  }
  if (pending !== 0) throw new Error('Invalid Base32 trailing bits');
  return bytes;
}

function settings({ algorithm = 'SHA1', digits = 6, period = 30 }: TotpOptions) {
  if (!['SHA1', 'SHA256', 'SHA512'].includes(algorithm) || (digits !== 6 && digits !== 8) ||
      !Number.isSafeInteger(period) || period < 1) throw new Error('Invalid TOTP settings');
  return { algorithm, digits, period };
}

export function generateTotp(secret: string | Buffer, timestampMs: number, options: TotpOptions = {}): string {
  const { algorithm, digits, period } = settings(options);
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || secret.length === 0) {
    throw new Error('Invalid TOTP input');
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(timestampMs) / 1000n / BigInt(period));
  const digest = createHmac(algorithm, typeof secret === 'string' ? decodeBase32(secret) : secret)
    .update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const value = (digest.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits);
  return String(value).padStart(digits, '0');
}

export interface TotpConfig extends Required<TotpOptions> {
  secret: string;
  account: string;
  issuer?: string;
}

export function parseTotpUri(uri: string): TotpConfig {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'otpauth:' || url.host !== 'totp' || url.username || url.password || url.hash) {
      throw new Error();
    }
    const param = (name: string): string | undefined => {
      const values = url.searchParams.getAll(name);
      if (values.length > 1 || values[0] === '') throw new Error();
      return values[0];
    };
    const label = decodeURIComponent(url.pathname.slice(1));
    const separator = label.indexOf(':');
    const labelIssuer = separator >= 0 ? label.slice(0, separator).trim() : undefined;
    const account = label.slice(separator + 1).trim();
    const issuer = param('issuer') ?? labelIssuer;
    const secret = param('secret');
    if (!account || account.includes(':') || !secret || labelIssuer === '' ||
        (labelIssuer !== undefined && issuer !== labelIssuer)) throw new Error();
    decodeBase32(secret);
    const algorithm = param('algorithm')?.toUpperCase() ?? 'SHA1';
    const digits = param('digits') ?? '6';
    const period = param('period') ?? '30';
    if ((algorithm !== 'SHA1' && algorithm !== 'SHA256' && algorithm !== 'SHA512') ||
        (digits !== '6' && digits !== '8') || !/^\d+$/.test(period)) throw new Error();
    return {
      account, ...(issuer === undefined ? {} : { issuer }), secret,
      ...settings({ algorithm, digits: digits === '6' ? 6 : 8, period: Number(period) }),
    };
  } catch {
    throw new Error('Invalid otpauth TOTP URI');
  }
}
