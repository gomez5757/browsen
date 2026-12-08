import { expect, it } from 'vitest';
import { checkField, formatFields } from '../src/data/field-values.js';

type TestCase = [Parameters<typeof checkField>[0], string, unknown];

it.each<TestCase>([
  ['text', '  uno\n dos ', 'uno dos'],
  ['date', '05/03/2026', '2026-03-05'],
  ['date', '5-3-26', '2026-03-05'],
  ['date', '5 de marzo de 2026', '2026-03-05'],
  ['date', '2024-02-29', '2024-02-29'],
  ['amount', '1.234,56 EUR', { amount: 1234.56, currency: 'EUR' }],
  ['amount', '1,234.56', 1234.56],
  ['amount', '-12,00 EUR', { amount: -12, currency: 'EUR' }],
  ['amount', '€ 1 234,56', { amount: 1234.56, currency: 'EUR' }],
  ['integer', '-12', -12],
  // Ministerio del Interior DNI example, with the same algorithm applied to X/Y/Z.
  ['nif', '12.345.678-z', '12345678Z'],
  ['nie', 'X1234567L', 'X1234567L'],
  ['nie', 'Y1234567X', 'Y1234567X'],
  ['nie', 'Z1234567R', 'Z1234567R'],
  ['cif', 'B12345674', 'B12345674'],
  ['cif', 'P2807900B', 'P2807900B'], // Ayuntamiento de Madrid.
  ['cif', 'Q2826000H', 'Q2826000H'], // Agencia Tributaria.
  ['iban', 'ES91 2100 0418 4502 0005 1332', 'ES9121000418450200051332'], // SWIFT IBAN Registry.
  ['iban', 'GB29 NWBK 6016 1331 9268 19', 'GB29NWBK60161331926819'],
  ['email', 'Ana+aviso@Example.COM', 'Ana+aviso@example.com'],
  ['phone', '0034 612 345 678', '+34612345678'],
  ['phone', '91 789 13 11', '+34917891311'],
  ['postal_code', '01001', '01001'],
])('normalizes %s %s', (type, raw, value) => expect(checkField(type, raw)).toEqual({ value }));

it.each<TestCase>([
  ['date', '31/04/2026', 'INVALID_FORMAT'],
  ['date', '29 de febrero de 2025', 'INVALID_FORMAT'],
  ['amount', '1.23.4', 'INVALID_FORMAT'],
  ['amount', '1,234.56.78', 'INVALID_FORMAT'],
  ['integer', '9007199254740992', 'INVALID_FORMAT'],
  ['integer', '1.5', 'INVALID_FORMAT'],
  ['nif', '12345678A', 'INVALID_CHECKSUM'],
  ['nif', '1234567Z', 'INVALID_FORMAT'],
  ['nie', 'X1234567Z', 'INVALID_CHECKSUM'],
  ['nie', 'A1234567L', 'INVALID_FORMAT'],
  ['cif', 'B12345675', 'INVALID_CHECKSUM'],
  ['cif', 'B1234567D', 'INVALID_CHECKSUM'],
  ['cif', 'Q28260008', 'INVALID_CHECKSUM'],
  ['cif', 'I12345674', 'INVALID_FORMAT'],
  ['iban', 'ES91 2100 0418 4502 0005 1333', 'INVALID_CHECKSUM'],
  ['iban', 'ES91 2100 0418 4502 0005 133', 'INVALID_FORMAT'],
  ['email', 'ana..test@example.com', 'INVALID_FORMAT'],
  ['email', 'ana@test', 'INVALID_FORMAT'],
  ['phone', '+33612345678', 'INVALID_FORMAT'],
  ['phone', '123456789', 'INVALID_FORMAT'],
  ['postal_code', '1001', 'INVALID_FORMAT'],
])('rejects %s %s', (type, raw, error) => expect(checkField(type, raw)).toEqual({ error }));

it('omits empty optional fields and keeps raw candidates only on validation failure', () => {
  expect(formatFields({
    amount: { type: 'amount' }, required: { type: 'integer', required: true }, optional: { type: 'date' },
    duplicate: { type: 'text' }, id: { type: 'nif' }, account: { type: 'iban' }, date: { type: 'date' },
  }, ['42', null, null, false, '12345678Z', 'incorrect', 'ayer'])).toEqual({
    // Identifiers that pass their check are returned; a failed one stays masked.
    values: { amount: 42, id: '12345678Z' },
    errors: { required: 'MISSING', duplicate: 'AMBIGUOUS', account: 'INVALID_FORMAT', date: 'INVALID_FORMAT' },
    raw: { account: '[REDACTED]', date: 'ayer' },
  });
});
