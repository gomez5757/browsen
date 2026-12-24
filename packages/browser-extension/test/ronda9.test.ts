import { afterEach, expect, it, vi } from 'vitest';
import { redactSensitiveText } from '../src/mv3/redact-sensitive.js';

afterEach(() => vi.unstubAllGlobals());

it('hides real accounts and identity numbers, and leaves what only looks like one', () => {
  for (const text of ['DNI 12345678Z', 'DNI 12345678 Z', 'DNI 12345678 z', '12345678Z_nomina.pdf', 'DNI_12345678Z.pdf', 'factura_ES9121000418450200051332.pdf',
    'ES91 2100 0418 4502 0005 1332', 'GB82 WEST 1234 5698 7654 32', 'IBAN FR1420041010050500013M02606 y luego texto', 'tarjeta_4111111111111111'])
    expect(redactSensitiveText(text), text).toContain('[REDACTED]');
  for (const text of ['EU27 pide mano dura para este caso', '12.345.678 y gastos', '12345678 A', 'ab12cdef-1234-4abc-8def-1234567890ab_large.jpg'])
    expect(redactSensitiveText(text), text).toBe(text);
});
