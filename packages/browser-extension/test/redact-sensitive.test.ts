import { expect, it } from 'vitest';
import {
  extractUrlSecrets, isSecretName, isSensitiveValue, luhnValid, REDACTED, redactSensitiveText, screenshotValueSource,
} from '../src/mv3/redact-sensitive.js';

it('detects camelCase, snake_case and localized secret field names without false positives', () => {
  for (const name of ['password', 'billingIban', 'user_dni', 'creditCardNumber', 'apiToken', 'cvv1', 'one-time-code', 'API key', 'api_key', 'apiKey', 'Authorization', 'cc-exp']) {
    expect(isSecretName(name), name).toBe(true);
  }
  for (const safe of ['Discard', 'Field cVcaAa00aaAaA', 'Arabic', 'Customer name', 'Order total']) {
    expect(isSecretName(safe), safe).toBe(false);
  }
});

it('validates Luhn card numbers and distinguishes sensitive values', () => {
  expect(luhnValid('4111111111111111')).toBe(true);
  expect(luhnValid('4111111111111112')).toBe(false);
  expect(luhnValid('1234')).toBe(false);
  expect(isSensitiveValue('•*●')).toBe(true);
  expect(isSensitiveValue('•*●', { bullets: false })).toBe(false);
  expect(isSensitiveValue('eyJabc.def.ghi')).toBe(true);
  expect(isSensitiveValue('alice@example.test')).toBe(true);
  expect(isSensitiveValue('1234-5678-9012-3456')).toBe(true);
  expect(isSensitiveValue('ES76 2077 0024 0031 0257 5766')).toBe(true);
  expect(isSensitiveValue('12345678-Z')).toBe(true);
  expect(isSensitiveValue('x 1234567-l')).toBe(true);
  expect(isSensitiveValue('4111111111111112')).toBe(false);
  expect(isSensitiveValue('+34 612 345 678')).toBe(false);
  expect(isSensitiveValue('Ana García')).toBe(false);
});

it('redacts secrets and strips invisible chars while optionally preserving newlines', () => {
  expect(redactSensitiveText('a\0b\u202Ec\u034Fd\nsecond')).toBe('abcd second');
  expect(redactSensitiveText('Line 1\r\n\u200BLine 2\tOK\0', { preserveNewlines: true })).toBe('Line 1\nLine 2 OK');
  expect(redactSensitiveText('token=opaque; Bearer secret123; alice+1@ex.test; 12345678-Z; 4111111111111111'))
    .toBe(`token=${REDACTED}; ${REDACTED}; ${REDACTED}; ${REDACTED}; ${REDACTED}`);
  expect(redactSensitiveText('Visit https://u:p@app.test/?token=abc&ok=1'))
    .toBe(`Visit https://app.test/?token=${REDACTED}&ok=1`);
  expect(redactSensitiveText('Order 4111111111111112 for 42,50 EUR')).toBe('Order 4111111111111112 for 42,50 EUR');
});

it('keeps plain text and catches sensitive values in both text and screenshot matching', () => {
  const screenshot = new Function('return ' + screenshotValueSource())() as (value: string) => boolean;
  for (const safe of ['Discard', 'Arabic', 'Field cVcaAa00aaAaA', '+34 612 345 678', '4111111111111112', 'Envío preparado']) {
    expect(redactSensitiveText(safe)).toBe(safe);
    expect(screenshot(safe)).toBe(false);
  }
  for (const value of ['a@example.test', 'eyJabc.def.ghi', '4111111111111111', '1234 5678 9012 3456',
    '4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1', 'ES76 2077 0024 0031 0257 5766', '12345678-Z', 'X 1234567-L', 'user@\u200Bexample.test']) {
    expect(redactSensitiveText(value)).toBe(REDACTED);
    expect(screenshot(value)).toBe(true);
  }
  expect(redactSensitiveText('Antes\u00A0después\uFE0F')).toBe('Antes después');
  for (const key of ['sessionId', 'SESSION_ID', 'jsessionid', 'phpsessid', 'aspsessionid', 'API-key', 'accessToken',
    'refresh_secret', 'idToken', 'auth_code', 'private-key', 'clientSecret', 'passwd', 'pwd', 'Contraseña', 'contrasena',
    'credential', 'totp', 'token', 'secret', 'password', 'Authorization']) {
    expect(redactSensitiveText(key + '=opaque-value'), key).toBe(key + '=' + REDACTED);
    expect(screenshot(key + '=opaque-value'), key).toBe(true);
  }
});

it('extracts distinct decoded secrets from URL credentials, query and fragment, longest first', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.fixture';
  expect(extractUrlSecrets('https://long%20user:password%21@site.test/?token=dup-value'
    + '&page=public&state=abc&data=' + jwt + '#/route?access_token=dup-value&sessionId=opaque-session-99'))
    .toEqual([jwt, 'opaque-session-99', 'long user', 'password!', 'dup-value']);
  expect(extractUrlSecrets('https://site.test/#token%3Dencoded%2520secret')).toEqual(['encoded secret']);
  expect(extractUrlSecrets('not a URL')).toEqual([]);
});
