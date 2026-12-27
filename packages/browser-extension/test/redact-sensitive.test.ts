import { expect, it } from 'vitest';
import { screenshotMatcher } from '../src/page/text.js';
import {
  extractUrlSecrets, isSecretName, isSensitiveValue, luhnValid, mayBeSensitive, REDACTED, redactSensitiveText, screenshotValueSource,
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
  const screenshot = new Function('return ' + screenshotValueSource(screenshotMatcher.toString()))() as (value: string) => boolean;
  for (const safe of ['Discard', 'Arabic', 'Field cVcaAa00aaAaA', '+34 612 345 678', '4111111111111112', 'Envío preparado']) {
    expect(redactSensitiveText(safe)).toBe(safe);
    expect(screenshot(safe)).toBe(false);
  }
  for (const value of ['a@example.test', 'eyJabc.def.ghi', '4111111111111111', '1234 5678 9012 3456',
    '4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1', 'ES76 2077 0024 0031 0257 5766', '12345678-Z', 'X 1234567-L', 'user@\u200Bexample.test']) {
    expect(redactSensitiveText(value)).toBe(REDACTED);
    expect(screenshot(value)).toBe(true);
  }
  // Found by the tester on 2026-12-17: provider keys were redacted in text only for OpenAI and never in screenshots.
  for (const value of ['sk-proj-Abc123def456ghi789', 'sk-live-0123456789abcdef', 'ghp_1234567890abcdef1234567890abcdef1234',
    'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz', 'AKIAIOSFODNN7EXAMPLE', 'sk_live_51Habcdefghijklmn',
    'xoxb-1234567890-abcdefghij', 'AIzaSyA1234567890abcdefghijklmnopqrstuv', 'npm_abcdefghijklmnopqrstuvwxyz0123456789']) {
    expect(redactSensitiveText(`Clave: ${value}.`), value).toBe(`Clave: ${REDACTED}.`);
    expect(screenshot(value), value).toBe(true);
  }
  for (const safe of ['mask-image-gradient-long', 'task-runner-2026', 'AKIA', 'ghp_short']) expect(screenshot(safe), safe).toBe(false);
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

// Found in the real phase on 2026-12-19 (Vue docs, GitHub, France 24): readable text came back redacted.
it('keeps headings, package versions and dated slugs, but still hides credentials, emails and DNI', () => {
  for (const text of ['Basic Usage', 'basic setup', 'release @hono/deno@1.0.5', 'npm i vue@3.5.13',
    'https://www.france24.com/es/am%C3%A9rica-latina/20251218-d%C3%ADa-internacional', '20251218-día internacional']) {
    expect(redactSensitiveText(text), text).toBe(text);
  }
  expect(redactSensitiveText('Authorization: Basic dXNlcjpwYXNz')).toBe(`Authorization: ${REDACTED}`);
  expect(redactSensitiveText('Basic dXNlcjpwYXNz')).toBe(REDACTED);
  expect(redactSensitiveText('bearer abcdef')).toBe(REDACTED);
  expect(redactSensitiveText('Escribe a ana@example.es')).toBe(`Escribe a ${REDACTED}`);
  expect(redactSensitiveText('DNI 12345678-Z.')).toBe(`DNI ${REDACTED}.`);
  // A field value that is a package version is no address either.
  expect(isSensitiveValue('pnpm@9.15.0')).toBe(false);
  expect(isSensitiveValue('ana@example.es')).toBe(true);
});

it('keeps the fast text and JSON-string hints conservative for every secret family', () => {
  for (const secret of ['user@example.es', 'eyJabc.def.ghi', 'bEaReR opaque', 'bAsIc dXNlcjpwYXNz',
    'token=opaque', 'Authorization: opaque', 'https://u:p@app.test/?state=opaque',
    'sk-proj-Abc123def456ghi789', 'ghp_1234567890abcdef1234567890abcdef1234',
    'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz', 'AKIAIOSFODNN7EXAMPLE',
    'ASIAIOSFODNN7EXAMPLE', 'rk_test_abcdefghij', 'xoxb-1234567890-abcdefghij',
    'AIzaSyA1234567890abcdefghijklmnopqrstuv', 'npm_abcdefghijklmnopqrstuvwxyz0123456789',
    'ES76 2077 0024 0031 0257 5766', '12345678-Z', '12.345.678-Z', 'X 1234567-L',
    '4111111111111111', '1234-5678-9012-3456', '4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1',
    'user@\u200Bexample.test', 'tok\u034Fen=opaque']) {
    expect(mayBeSensitive(secret), secret).toBe(true);
    const wrapped = 'prefix "' + secret + '" suffix';
    expect(mayBeSensitive(wrapped, 8, 8 + secret.length), secret).toBe(true);
    expect(redactSensitiveText(secret), secret).not.toBe(secret);
  }
  expect(mayBeSensitive('token=opaque "public"', 14, 20)).toBe(false);
  expect(mayBeSensitive('public " token=opaque', 0, 6)).toBe(false);
});

it('redacts every provider prefix beside punctuation and Unicode text', () => {
  const tokens = [
    'sk-abcdefgh12345678', ...['p', 'o', 'u', 's', 'r'].map(c => 'gh' + c + '_' + 'a'.repeat(30)),
    'github_pat_' + 'a'.repeat(22), ...['AKIA', 'ASIA'].map(prefix => prefix + 'A1'.repeat(8)),
    ...['s', 'r'].flatMap(c => ['live', 'test'].map(mode => c + 'k_' + mode + '_' + 'a'.repeat(10))),
    ...['a', 'b', 'p', 'o', 's', 'r'].map(c => 'xox' + c + '-' + 'a'.repeat(10)),
    'AIza' + 'a'.repeat(35), 'npm_' + 'a'.repeat(36),
  ];
  for (const token of tokens) {
    for (const boundary of ['|', 'é', 'λ']) {
      const value = boundary + token + boundary;
      expect(mayBeSensitive(value), value).toBe(true);
      expect(redactSensitiveText(value), value).toBe(boundary + REDACTED + boundary);
    }
  }
  expect(redactSensitiveText(tokens.join('~'))).toBe(tokens.map(() => REDACTED).join('~'));
});

// Found on 2026-12-23: one UUID in six has a stretch that reads like an IBAN, so links to orders came back broken.
it.each(['ad36d230-3530-484d-8f23-1ab0a19673e3', 'c0a1b2c3-ab12-4abc-8def-0123456789ab', '00000000-0000-4000-ab12-0123456789ab'])(
  'keeps the id %s and still hides an account number', id => {
    const text = `Pedido ${id} de hoy, https://a.test/pedidos/${id}/ver`;
    expect(redactSensitiveText(text)).toBe(text);
    expect(isSensitiveValue(id)).toBe(false);
    for (const iban of ['ES91 2100 0418 4502 0005 1332', 'ES91-2100-0418-4502-0005-1332', 'cuenta-ES9121000418450200051332', '20261223-ES9121000418450200051332', 'Recibo-2026-ES9121000418450200051332', '12345678-DE89370400440532013000', 'GB82WEST12345698765432']) {
      expect(redactSensitiveText(`Pedido ${id}: ${iban}`)).not.toContain(iban.slice(-8));
      expect((0, eval)(screenshotValueSource(screenshotMatcher.toString()))(iban)).toBe(true);
    }
    expect((0, eval)(screenshotValueSource(screenshotMatcher.toString()))(id)).toBe(false);
    expect(redactSensitiveText('Ingresos de 12.345.678 y gastos, 12.345.678-Z')).toBe('Ingresos de 12.345.678 y gastos, [REDACTED]');
  });

it('leaves the rules of a password and a count of tokens alone, found by the tester on 2026-12-24', () => {
  for (const text of ['Contraseña: mínimo 8 caracteres', 'Token: 3 fichas por jugador']) {
    expect(redactSensitiveText(text)).toBe(text);
    expect((0, eval)(screenshotValueSource(screenshotMatcher.toString()))(text)).toBe(false);
  }
  expect(redactSensitiveText('Token: 3f9a81')).toBe('Token: [REDACTED]');
  expect(redactSensitiveText('password:   hunter2')).not.toContain('hunter2');
});

// Found by the tester on 2026-12-24: the account took the words after it, and what was left of the password showed.
it.each([
  ['ES9121000418450200051332 pass Tr0mb0n!Azul77', '[REDACTED] pass Tr0mb0n!Azul77'],
  ['ES9121000418450200051332 clave Tr0mb0n', '[REDACTED] clave Tr0mb0n'],
  ['ES91 2100 0418 4502 0005 1332 Gómez 45 euros', '[REDACTED] Gómez 45 euros'],
  ['GB29 NWBK 6016 1331 9268 19 pass x', '[REDACTED] pass x'],
  ['gb29nwbk60161331926819 clave', '[REDACTED] clave'],
  ['goto localhost:8303/perfil?email=a.b@example.org&ver=2', 'goto localhost:8303/perfil?email=[REDACTED]&ver=2'],
])('hides only the private part of %j', (text, clean) => { expect(redactSensitiveText(text)).toBe(clean); });

it('redacts encoded Bearer session secrets while keeping innocent Basic phrases', () => {
  const canary = 'CANARY_JWT_TOKEN_1234567890';
  for (const input of [
    `https://app.example.test/img/photo-Bearer%20${canary}.jpg`,
    `https://app.example.test/img/photo-Bearer%2520${canary}.jpg`,
    `https://app.example.test/img/photo-Bearer%252520${canary}.jpg`,
    `https://app.example.test/img/photo-Bearer+${canary}.jpg`,
    `https://app.example.test/img/photo-%42earer%20${canary}.jpg`,
    `{"detail":"Bearer%20${canary}"}`,
    `{"detail":"Bearer%2520${canary}"}`,
  ]) {
    expect(mayBeSensitive(input), input).toBe(true);
    expect(redactSensitiveText(input), input).not.toContain(canary);
  }
  expect(redactSensitiveText('Basic%20Usage')).toBe('Basic%20Usage');
  expect(redactSensitiveText('Basic%20dXNlcjpwYXNz')).toBe(REDACTED);
});

it('keeps 13-digit Unix millisecond timestamps while still redacting Luhn-valid cards', () => {
  for (const text of ['changed-1766836249123', 'changed-1700000000004', 'ts=1700000000000', '1999999999999']) {
    expect(redactSensitiveText(text), text).toBe(text);
  }
  for (const card of ['4111111111119', '4111111111111111']) {
    expect(redactSensitiveText(card), card).toBe(REDACTED);
  }
});
