import { describe, expect, it } from 'vitest';
import { downloadWatch, uploadLocal } from '../src/io/files.js';
import { PiiScrubber } from '../src/pii/scrubber.js';
import { sanitizeOutput } from '../src/security/log-sanitizer.js';
import { scrubText } from '../src/data/scrub.js';

describe('secret redaction', () => {
  it.each([
    '4532-1234-5678-9010',
    '4532 1234 5678 9010',
    '4111-1111 1111-1111',
    '4111\u00a01111\u202f1111\u00a01111',
    '1234 5678 90123',
    '1234 5678 9012 3456 789',
    'ES91 2100 0418 4502 0005 1332',
    'DE89 3704 0044 0532 0130 00',
    'eyJfixture.eyJclaims.signature_fixture',
    'sk-fixture-key-for-testing_only',
    '12345678-Z',
    'X1234567-L',
  ])('redacts all of %s before creating a reference', secret => {
    const destination = { sessionId: 'session', sourceOrigin: 'https://shop.test', targetField: 'field' };
    const scrubber = new PiiScrubber();
    const input = 'Before <' + secret + '> after';
    const scrubbed = scrubber.scrub(input, destination, Date.now() + 1000);
    expect(scrubbed).toMatch(/^Before <browsen_pii_[\da-f-]+> after$/);
    expect(scrubber.reinjectOpaqueRef(scrubbed.slice(8, -7), destination)).toBe(secret);
    expect(sanitizeOutput(input)).toBe('Before <[REDACTED]> after');
  });

  it('merges overlaps within a bearer token and between labelled phone and card matches', () => {
    expect(sanitizeOutput('Bearer eyJfixture.eyJclaims.signature_fixture; token=4532-1234-5678-9010'))
      .toBe('Bearer [REDACTED]; token=[REDACTED]');
  });

  // Found in the real phase on 2026-12-19: Packagist download counts and France 24 news slugs came back redacted.
  it('keeps thousands counts and dated news slugs, but still hides phones and DNI', () => {
    for (const text of ['308 726 432 downloads', '1 234 567 890 views', '308.726.432 descargas',
      'https://www.france24.com/es/am%C3%A9rica-latina/20251218-d%C3%ADa-internacional-del-migrante', '20251218-día internacional']) {
      expect(sanitizeOutput(text)).toBe(text);
    }
    expect(sanitizeOutput('Llama al 612 345 678 o al 912 345 678')).toBe('Llama al [REDACTED] o al [REDACTED]');
    expect(sanitizeOutput('DNI 12345678-Z y NIE X1234567L.')).toBe('DNI [REDACTED] y NIE [REDACTED].');
  });

  // Found in the real phase on 2026-12-19: every tool reply passes scrubText, which took package versions on GitHub for emails.
  it('keeps package versions out of the email rule, but still hides addresses', () => {
    for (const text of ['release @hono/deno@1.0.5', '"packageManager": "pnpm@9.15.0"', 'deno@1.0']) expect(scrubText(text)).toBe(text);
    expect(scrubText('Escribe a ana.lopez@correo.example.es o a 1234@gmail.com')).toBe('Escribe a [REDACTED] o a [REDACTED]');
  });

  it('redacts both halves of URL credentials while preserving the destination', () => {
    expect(sanitizeOutput('https://fixture-user:sk-fixture-key@host.test/report'))
      .toBe('https://[REDACTED]@host.test/report');
  });
});

describe('file access', () => {
  it.each([
    '..\\../report.pdf', '%2e%2e%2freport.pdf', '%252e%252e%255creport.pdf',
    'C:\\Windows\\report.pdf', '\\\\server\\share\\report.pdf', 'report\u0000.pdf',
    'dir/CON.txt', 'NUL', 'PRN.pdf', 'AUX.txt', 'COM9.pdf', 'LPT1.pdf', '%43ON.txt',
    'report.pdf.EXE', 'report.bat', 'report.ps1', 'report.cmd', 'report.vbs', 'report.pdf%2eexe',
  ])('rejects unsafe upload path %j before reading from disk', async path => {
    await expect(uploadLocal('unused-fixture-root', path, 100)).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it.each(['%2e%2e%2freport.pdf', 'report.pdf.exe'])('rejects unsafe download filename %s', async filename => {
    await expect(downloadWatch(1, 'unused-fixture-root', new Set([1]),
      async () => ({ id: 1, filename, state: 'complete' }))).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });
});
