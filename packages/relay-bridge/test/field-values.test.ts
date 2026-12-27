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
  ['integer', '1.000', 1000],
  ['integer', '1 234 567', 1234567],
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
    raw: { account: '[REDACTED]', date: 'ayer' }, notFound: ['optional'],
  });
});

it('explains a field withheld for its sensitive label instead of dropping it silently', () => {
  const fields = {
    cuenta: { label: 'Cuenta destino', type: 'iban' as const },
    clave: { label: 'Contraseña', type: 'text' as const, required: true },
    iban: { label: 'IBAN cuenta', type: 'iban' as const },
    nif: { label: 'NIF titular', type: 'nif' as const },
    nota: { label: 'Nota', type: 'text' as const },
  };
  expect(formatFields(fields, [null, null, null, '', null])).toEqual({ values: {},
    errors: { cuenta: 'SENSITIVE_LABEL', clave: 'SENSITIVE_LABEL', iban: 'SENSITIVE_LABEL' }, notFound: ['nif', 'nota'] });
});

it('reports SENSITIVE_LABEL for a ref the page withheld, even when not required', () => {
  expect(formatFields({ destino: { ref: 'e7', type: 'text' as const } }, [0])).toEqual({ values: {}, errors: { destino: 'SENSITIVE_LABEL' } });
});

// Found by the final tester on 2026-12-18: fields in a frame from another origin came back as MISSING, which says nothing.
it('says when a field could only be in a frame from another origin, and how to read it', () => {
  const fields = {
    byRef: { ref: 'e16', type: 'iban' as const },
    needed: { label: 'IBAN principal', type: 'iban' as const, required: true },
    optional: { label: 'Nota', type: 'text' as const },
  };
  const result = formatFields(fields, [1, 1, 1]);
  expect(result).toMatchObject({ values: {}, errors: { byRef: 'CROSS_ORIGIN_FRAME', needed: 'CROSS_ORIGIN_FRAME' } });
  expect(result.errors).not.toHaveProperty('optional');
  expect(result.hint).toMatch(/browsen_open/);
  expect(formatFields(fields, [null, null, null])).not.toHaveProperty('hint');
});

// Found by the final tester on 2026-12-18: with any foreign frame on the page, a secret label of the page itself
// came back as CROSS_ORIGIN_FRAME or as nothing, and an optional label in such a frame came back with no hint.
it('keeps SENSITIVE_LABEL over a foreign frame and hints for optional labels too', () => {
  const fields = {
    secret: { label: 'API Secret Key', type: 'text' as const, required: true },
    quiet: { label: 'Clave secreta webhook', type: 'text' as const },
  };
  expect(formatFields(fields, [1, 1])).toEqual({ values: {}, errors: { secret: 'SENSITIVE_LABEL', quiet: 'SENSITIVE_LABEL' } });
  expect(formatFields({ nota: { label: 'Nota', type: 'text' as const } }, [1]))
    .toEqual({ values: {}, errors: {}, hint: expect.stringMatching(/browsen_open/) });
});

// Found by the tester on 2026-12-25: 1.459 euros could be one euro and a half, and "50 cts" came back as a currency.
it.each(['€1.459', '50 cts', '1,459 €', '1,459 EUR', '1,234', '-1,234', '(1,459 €)', '(-120,00 €)'])('does not guess the amount %s', text => {
  expect(checkField('amount', text)).toEqual({ error: 'INVALID_FORMAT' });
});
it.each([
  ['$1,459', 1459, 'USD'],
  ['€1,459', 1459, 'EUR'],
  ['0,459 €', 0.459, 'EUR'],
  ['1,459.00 €', 1459, 'EUR'],
  ['(120,00 €)', -120, 'EUR'],
  ['($45.50)', -45.5, 'USD'],
  ['(1.234,56 EUR)', -1234.56, 'EUR'],
  ['(0,00 €)', 0, 'EUR'],
  ['(120,00) €', -120, 'EUR'],
  ['€(120,00)', -120, 'EUR'],
  ['$(45.50)', -45.5, 'USD'],
  ['(120,00) EUR', -120, 'EUR'],
  ['€ -120,00', -120, 'EUR'],
  ['EUR -120,00', -120, 'EUR'],
])('still reads the amount %s', (text, amount, currency) => {
  expect(checkField('amount', text)).toEqual({ value: { amount, currency: currency === 'USD' ? '$' : currency } });
});
