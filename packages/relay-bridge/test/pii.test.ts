import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { hideLabelled, isSensitive, scrubText } from '../src/data/scrub.js';
import { PiiScrubber, redactSessionSecrets, registerSessionSecret, trackScopedSecrets } from '../src/pii/scrubber.js';
import { BatchedRecorder, ConsoleBuffer, replaceLiteral, sanitizeOutput } from '../src/security/log-sanitizer.js';

const destination = { sessionId: 'session', sourceOrigin: 'https://shop.test', targetField: 'payment-form/iban' };
const refs = (text: string) => [...text.matchAll(/browsen_pii_[\da-f-]+/g)].map(match => match[0]);

it('scrubs DNI, NIE, IBAN, card, phone, password and bearer values into single-use refs', () => {
  const scrubber = new PiiScrubber();
  const values = ['12345678Z', 'X1234567L', 'ES91 2100 0418 4502 0005 1332', '4111 1111 1111 1111',
    '+34 612 345 678', 'my canary $& password', 'auth-canary'];
  const input = values.slice(0, -2).join(', ') + `; password="${values[5]}"; Bearer ${values[6]}`;
  const scrubbed = scrubber.scrub(input, destination, Date.now() + 1000);
  for (const value of values) expect(scrubbed).not.toContain(value);
  const opaque = refs(scrubbed);
  expect(opaque).toHaveLength(values.length);
  for (const [index, ref] of opaque.entries()) {
    expect(scrubber.reinjectOpaqueRef(ref, { ...destination, sourceOrigin: 'https://other.test' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, { ...destination, sourceOrigin: 'https://shop.test:444' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, { ...destination, targetField: 'other' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, { ...destination, sessionId: 'other' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, destination)).toBe(values[index]);
    expect(scrubber.reinjectOpaqueRef(ref, destination)).toBeUndefined();
  }
});

it('refuses expired or cleared PII refs', () => {
  vi.useFakeTimers();
  try {
    const scrubber = new PiiScrubber();
    const [expired, cleared] = refs(scrubber.scrub('12345678Z, X1234567L', destination, Date.now() + 100));
    vi.advanceTimersByTime(100);
    expect(scrubber.reinjectOpaqueRef(expired!, destination)).toBeUndefined();
    const [active] = refs(scrubber.scrub('12345678Z', destination, Date.now() + 100));
    scrubber.clearSession(destination.sessionId);
    expect(scrubber.reinjectOpaqueRef(active!, destination)).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(cleared!, destination)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('preserves dollar substitutions as literal text for arbitrary replacements', () => {
  fc.assert(fc.property(fc.string(), fc.string({ minLength: 1 }), fc.string(), (text, search, replacement) => {
    const literal = "$&$1$$`$'" + replacement;
    expect(replaceLiteral(text, search, literal)).toBe(text.split(search).join(literal));
  }));
  expect(replaceLiteral('$1 pays $1', '$1', '$&')).toBe('$& pays $&');
});

it('emits zero labeled or registered canaries in text, errors or ffmpeg records', () => {
  fc.assert(fc.property(fc.uuid(), fc.uuid(), (id, other) => {
    const password = `canary-${id} $&`;
    const secret = `private-${other}`;
    const record = `ffmpeg: password="${password}", Bearer ${id}, input=${secret}`;
    for (const source of [record, new Error(record)]) {
      const result = sanitizeOutput(source, [secret]);
      expect(result).toBe('ffmpeg: password="[REDACTED]", Bearer [REDACTED], input=[REDACTED]');
    }
  }));
});

it('wraps the circular buffer and sanitizes before retaining entries', () => {
  const buffer = new ConsoleBuffer(2, ['canary']);
  buffer.push('old');
  buffer.push('password=my-password');
  buffer.push(new Error('ffmpeg canary'));
  expect(buffer.snapshot()).toEqual(['password=[REDACTED]', 'ffmpeg [REDACTED]']);
});

it('caps frame rate, drops frames under backpressure and flushes sanitized batches', async () => {
  const clock = vi.spyOn(performance, 'now');
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const write = vi.fn(async () => gate);
  try {
    const recorder = new BatchedRecorder({ fps: 10, maxPending: 1, write, knownSecrets: ['canary'] });
    clock.mockReturnValue(0);
    expect(recorder.record('frame canary')).toBe(true);
    await Promise.resolve();
    expect(write).toHaveBeenCalledWith(['frame [REDACTED]']);
    clock.mockReturnValue(99);
    expect(recorder.record('too fast')).toBe(false);
    clock.mockReturnValue(100);
    expect(recorder.record('Bearer redacted')).toBe(true);
    clock.mockReturnValue(200);
    expect(recorder.record('too much pending')).toBe(false);
    resume();
    await recorder.close();
    expect(recorder.droppedFrames).toBe(2);
    expect(write).toHaveBeenLastCalledWith(['Bearer [REDACTED]']);
  } finally {
    resume();
    clock.mockRestore();
  }
});

it('redacts provider keys recognisable by their prefix', () => {
  for (const value of ['sk-proj-Abc123def456ghi789', 'sk-live-0123456789abcdef', 'ghp_1234567890abcdef1234567890abcdef1234',
    'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz', 'AKIAIOSFODNN7EXAMPLE', 'sk_live_51Habcdefghijklmn',
    'xoxb-1234567890-abcdefghij', 'AIzaSyA1234567890abcdefghijklmnopqrstuv', 'npm_abcdefghijklmnopqrstuvwxyz0123456789']) {
    expect(sanitizeOutput(`clave ${value} fin`), value).not.toContain(value);
  }
});

it('hides OAuth and signed-link parameters inside URL-like text such as tab titles', () => {
  const title = 'mock.test/authorize?client=app&state=48ec4203-d836-4b51&code=abc123&lang=es#sig=zz9';
  const out = sanitizeOutput(title);
  for (const secret of ['48ec4203-d836-4b51', 'abc123', 'zz9']) expect(out).not.toContain(secret);
  expect(out).toContain('client=app');
  expect(out).toContain('lang=es');
  expect(sanitizeOutput('Order state: pending, code review done')).toBe('Order state: pending, code review done');
  // Found by the tester on 2026-12-17: a title with a bare "state=" after a space kept the value.
  for (const bare of ['Callback OAuth state=tok_ficticio_9911&code=cod_22', 'state=tok_ficticio_9911']) {
    const shown = sanitizeOutput(bare);
    expect(shown).not.toContain('tok_ficticio_9911');
    expect(shown).not.toContain('cod_22');
    expect(shown).toMatch(/^(?:Callback OAuth )?state=/);
  }
});

// Found by the tester on 2026-12-17: an inline recipe id whose last UUID group was all digits came back as [REDACTED].
it('keeps ids whose UUID groups are all digits but still hides a whole UUID used as a token', () => {
  for (const id of ['inline-8c1d0e2f-1a2b-4c3d-8e9f-123456789012', 'p_12345678-1234-4234-8234-123456789012'])
    expect(sanitizeOutput(`{"recipeId":"${id}"}`)).toBe(`{"recipeId":"${id}"}`);
  expect(sanitizeOutput('token=8c1d0e2f-1a2b-4c3d-8e9f-123456789012')).not.toContain('123456789012');
  expect(sanitizeOutput('Llamar al 612345678901')).not.toContain('612345678901');
});

// Found by a tester on 2026-12-23: a number before a date was read as a phone and both were hidden.
it('keeps dates next to a number and still hides phones beside a date', () => {
  for (const text of ['Factura 4 2026-01-05 enviada', 'Mesa 5 2026-01-05 21:30', 'Total 1500 2026-01-05 21:30', 'Ref 88 23.12.2026 10:00', 'Pedido 1234567 05/01/2026 45,00 €', 'Pedido 1234567 2026/01/05', 'Factura 2026-0012 05/01/2026']) expect(sanitizeOutput(text)).toBe(text);
  expect(sanitizeOutput('Llama al 612345678 05/01/2026')).not.toContain('612345678');
  expect(sanitizeOutput('Llama al 612345678 2026-01-05')).not.toContain('612345678');
  expect(sanitizeOutput('Llama al 612 345 678 el 2026-01-05')).not.toContain('612 345 678');
  for (const secret of ['612 345 678', '91 123 45 67', '612-345-678', '2100 0418 4502', '4111 1111 1111 1111']) {
    expect(sanitizeOutput(`2026-01-05 ${secret}`)).toMatch(/^2026-01-05 \D+$/);
  }
});

it.each(['+34\u00a0600\u00a0123\u00a0456', '600\u202f123\u202f456', '600\u2011123\u2011456', '12345678\u00a0Z', '12.345.678-Z', 'X-1234567-L', 'ES91\u00a02100\u00a00418\u00a04502\u00a00005\u00a01332'])(
  'hides %s written with no-break spaces or hyphens', value => {
    expect(sanitizeOutput(`Antes ${value} después`)).toBe('Antes [REDACTED] después');
    expect(sanitizeOutput('Descargas 308\u00a0726\u00a0432')).toBe('Descargas 308\u00a0726\u00a0432');
  });

it.each(['Salario 25.000–30.000 €', 'Salario 25.000-30.000 €', 'Ingresos de 12.345.678 y gastos', 'de 10.000.000 a 20.000.000', 'entre 1000000 y 2000000 o más',
  'Temporada 2019–2020 2021', 'extracto-20261223193000.pdf', 'https://a.test/ab12cdef0123456789abcdef01234567.pdf'])('leaves %s alone', text => {
  expect(sanitizeOutput(text)).toBe(text);
});

it('takes Spanish password fields as secret, but not keywords', () => {
  expect(['Clave', 'nueva clave', 'clave_usuario', 'clave de acceso', 'repite tu clave'].map(isSensitive)).toEqual([true, true, true, true, true]);
  expect(['Clave de producto', 'claveSat', 'indicadorClave', 'Datos clave', 'Punto clave'].map(isSensitive)).toEqual([false, false, false, false, false]);
  expect(['contrasena', 'contraseña', 'nuevaClave', 'clave'].map(isSensitive)).toEqual([true, true, true, true]);
  expect(['palabras_clave', 'palabraClave', 'enclave'].map(isSensitive)).toEqual([false, false, false]);
});

// Found on 2026-12-23: the owner of a tab the page opened came back as [REDACTED] and the agent lost that tab.
it('does not take an id for an account number', () => {
  for (const id of ['ad36d230-3530-484d-8f23-1ab0a19673e3', 'c0a1b2c3-ab12-4abc-8def-0123456789ab']) {
    expect(sanitizeOutput(`/${id} de hoy`)).toBe(`/${id} de hoy`);
    expect(sanitizeOutput(`token=${id}`)).toBe('token=[REDACTED]');
    expect(sanitizeOutput(`${id} ES91 2100 0418 4502 0005 1332`)).toBe(`${id} [REDACTED]`);
  }
});

// Found by the tester on 2026-12-23: passwords and codes written beside their label reached the agent.
it('hides a password, PIN, CVV or social security number told by its label', () => {
  for (const [text, secret] of [['| Contraseña | Gato-Verde#2931 |', 'Gato-Verde'], ['Contraseña\nLuna-Roja#77', 'Luna-Roja'], ['Clave: Perro9912', 'Perro9912'],
    ['CVV 737', '737'], ['PIN | 4821', '4821'], ['{"cvv":"737","pin":4821,"clave":"Gato#1"}', '737'], ['{"pin":4821}', '4821'], ['{"clave":"Gato#1"}', 'Gato#1'],
    ['{\\"cvv\\":\\"737\\"}', '737'], ['Seguridad Social 28/12345678/40', '12345678']] as const) {
    expect(scrubText(text), text).not.toContain(secret);
  }
  expect(scrubText('<input type="password" name="p" value="Gato#1">')).toBe('<input type="password" name="p" value="[REDACTED]">');
  expect(hideLabelled(['Contraseña', 'abc', 'x'])).toEqual(['Contraseña', '[REDACTED]', 'x']);
});

// Found by the tester on 2026-12-23: with their number hidden, one invoice could not be told from another.
it('leaves JSON that still parses after hiding a bare number', () => {
  expect(JSON.parse(scrubText('{"pin":4821,"cvv": 737 ,"n":2}'))).toEqual({ pin: '[REDACTED]', cvv: '[REDACTED]', n: 2 });
});

it('keeps invoice, ISBN, bar code and order numbers, and still hides phones and cards beside them', () => {
  for (const text of ['Factura F-2026-00001', '2026-00001', 'ISBN 978-84-376-0494-7', 'EAN 8480000123459', 'Pedido 404-1234567-1234567', '600 000 000 pesetas',
    'Clave | Valor', 'Palabras clave: turismo', 'pin de solapa', 'Contraseña olvidada']) expect(scrubText(text), text).toBe(text);
  for (const secret of ['612 345 987', '+34 698 765 432', '4111 1111 1111 1111', '4111111111111111'])
    expect(scrubText(`F-2026-00001 ${secret} fin`), secret).not.toContain(secret);
});

// Found by the tester on 2026-12-24.
it('hides secrets told in a sentence, private keys, recovery codes and seed phrases', () => {
  for (const [text, secret] of [['Tu contraseña es Tr0mbon!Azul_77', 'Tr0mbon'], ['Tu contraseña temporal: Xy7#kLp9qW', 'Xy7#'], ['Contraseña temporal\nXy7#kLp9qW', 'Xy7#'], ['mi contraseña es Tr0mbon!Azul_77, el', 'Tr0mbon'],
    ['Usuario lucia / pass: hunter2secreto', 'hunter2'], ['DNI, clave: Tr0mbon!Azul_77', 'Tr0mbon'], ['aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'wJalr'], ['aws_secret_access_key\nwJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'bPxRf'],
    ['Contraseña temporal\n\nXy7#kLp9qW', 'Xy7#'], ['Secreto AWS | wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'wJalr'], ['Tu PIN es 4821', '4821'], ['Código de verificación: 493 817', '493'], ['Codigo verificacion | 493 817', '493'], ['Banco: tu código es 493817', '493817'], ['{"otp":"493817"}', '493817'], ['Pasaporte | PAA123456', 'PAA123456'],
    ['-----BEGIN PRIVATE KEY----- MIIEvQIB\nADAN -----END PRIVATE KEY-----', 'MIIE'], ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz', 'b3Blb'],
    ['Recovery codes: 8f3k-29dl, x7pq-mm41', 'mm41'], ['Frase semilla: abandon ability able about above absent absorb abstract absurd abuse access accident', 'accident']] as const) {
    expect(scrubText(text), text).not.toContain(secret);
  }
});

it('leaves what follows a list of recovery codes', () => {
  expect(scrubText('Recovery codes: 8f3k-29dl, x7pq-mm41\n\n- Hola')).toBe('Recovery codes: [REDACTED]\n\n- Hola');
});

it('keeps the refs after a password label, file numbers, local addresses and ordinary text', () => {
  for (const text of ['[e1] textbox "Contraseña"\n[e2] button "Permitir"', '- [e1] textbox "Contraseña"\n- [e2] button "Entrar"', 'Expediente 2026/000045678', 'IP 192.168.1.20', 'Codigo postal | 28013',
    'La contraseña es obligatoria', 'Password must have 8 characters', 'Contraseña olvidada 2026', 'Codigo de producto 493817', 'Pass 3 of 12', 'Clave catastral 9872023VH5797S0001WX', 'Pasaporte caducado en 2026'])
    expect(scrubText(text), text).toBe(text);
});

it('hides passwords in tables, in longer sentences and codes told backwards, found by the tester on 2026-12-24', () => {
  for (const [text, secret] of [['Usuario | Contraseña\nlucia | Verano2026!\nmarco | caballoazul', 'caballoazul'], ['Usuario\tClave\nlucia\tcaballoazul', 'caballoazul'],
    ['Usuario | Contraseña\n\nlucia | Verano2026!', 'Verano2026!'], ['La contraseña del wifi es casa1234', 'casa1234'], ['Contraseña del wifi: MiCasa2026', 'MiCasa2026'],
    ['Tu contraseña es caballoazul', 'caballoazul'], ['493817 es tu código de verificación', '493817'], ['Usa 493817 para iniciar sesión', '493817'],
    ['G-493817 is your Google verification code', '493817']] as const) expect(scrubText(text), text).not.toContain(secret);
  expect(scrubText('Usuario | Contraseña\nlucia | caballoazul\n\nTotal: 3\nHoy | 3')).toBe('Usuario | Contraseña\nlucia | [REDACTED]\n\nTotal: 3\nHoy | 3');
});

it('does not hide what only stands near a password word', () => {
  for (const text of ['Código | Unidades | Clave\n\n10234 | 5000 | FER-2026\n\n10235 | 12000 | FER-2027', 'Contraseña: mínimo 8 caracteres', 'Palabra clave: hipoteca2026',
    'Token: 3 fichas por jugador', 'Tu contraseña es segura', 'Tu contraseña es obligatoria', 'Tu contraseña es incorrecta.', 'Your password is required',
    'Usa 2026 para la fecha', '1500 es el total'])
    expect(scrubText(text), text).toBe(text);
  const seed = 'mnemonic: abandon ability able about above absent absorb abstract absurd abuse access accident';
  expect(scrubText(`${seed}\nUsuario | Correo`)).toBe('mnemonic: [REDACTED]\nUsuario | Correo');
});

// Found by the tester on 2026-12-24: the source of a page and its cells kept passwords the text did not.
it('hides passwords in the source of a page and keys told by a plain label', () => {
  const html = '<p>Contraseña: Patata#2026!x</p><p>Clave de acceso: zorro-verde-99</p>\n<table>\n<tr>\n<th>Servicio</th>\n<th>Usuario</th>\n<th>Contraseña</th></tr>\n<tr><td>Router</td>\n<td>admin</td><td>Sandia.verde</td></tr></table><dl><dt>Password</dt><dd>Higo!88qq</dd></dl><p>Total: 3</p>';
  for (const text of [html, JSON.stringify({ body: html })]) {
    const clean = scrubText(text);
    for (const secret of ['Patata', 'zorro', 'Sandia', 'Higo']) expect(clean, secret).not.toContain(secret);
    for (const kept of ['Router', 'admin', 'Total: 3', 'Servicio']) expect(clean, kept).toContain(kept);
  }
  for (const text of ['Secret key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'Secreto: wJalrXUtnFEMI/K7MDENG']) expect(scrubText(text)).not.toContain('wJalr');
  expect(scrubText('Secreto: el ingrediente es la canela')).toBe('Secreto: el ingrediente es la canela');
});

// Found by the tester on 2026-12-24: the tree writes each piece of a value on its own line.
it('hides values cut in lines and leaves lists of numbers alone', () => {
  const tree = 'DNI\n1234\n5678Z\nfin\nIBAN\nES91 2100\n0418 4502\n0005 1332\nfin\nTarjeta\n4111\n1111\n1111\n1111\n[e2] button "Pagar"\nTel\n612\n345\n678\ny correo\nana\n@\ncorreo-falso.es\nContraseña:\nPata\nta#2026\n[e3] button "Copiar"\nDNI 12345\n678Z';
  expect(scrubText(tree)).toBe('DNI\n[REDACTED]\nfin\nIBAN\n[REDACTED]\nfin\nTarjeta\n[REDACTED]\n[e2] button "Pagar"\nTel\n[REDACTED]\ny correo\n[REDACTED]\nContraseña:\n[REDACTED]\n[REDACTED]\n[e3] button "Copiar"\nDNI [REDACTED]');
  for (const text of ['1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16', 'Ventas\n4210\n3875\n5120\n4433\n3990', '2024\n2025\n2026\nA', 'Precio\n612\n345\n678', 'Contraseña:\n[REDACTED]\nEntrar', 'Hola\n@ana\nweb.es'])
    expect(scrubText(text), text).toBe(text);
  const start = performance.now();
  scrubText('4111\n'.repeat(20_000)); scrubText('a.b\n'.repeat(20_000)); scrubText('<a b="'.repeat(8_000) + '</p>');
  expect(performance.now() - start).toBeLessThan(3_000);
});

it('reads tables inside cells and headers with ">" in an attribute, and keeps reference numbers', () => {
  expect(scrubText('Grupo | Password\ninterior\n | mangoverde')).toBe('Grupo | Password\ninterior\n | [REDACTED]');
  const html = '<table><tr><th>Grupo</th><th data-x="a>b">Password</th></tr><tr><td><table><tr><td>interior</td></tr></table></td><td>mangoverde</td></tr></table>';
  for (const text of [html, JSON.stringify({ html })]) { expect(scrubText(text)).not.toContain('mangoverde'); expect(scrubText(text)).toContain('interior'); }
  for (const text of ['Factura F-2026000123', 'Referencia ABC-998877665 · Total 12,50 €']) expect(scrubText(text)).toBe(text);
  for (const text of ['TEL-612345678', 'Llama al 612345678', 'Móvil-612345678']) expect(scrubText(text)).not.toContain('612345678');
});

it('hides an AWS secret key beside its id and an account number written across cells, and keeps order numbers', () => {
  expect(scrubText('AWS AKIAIOSFODNN7EXAMPLE secreto wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).not.toContain('wJalr');
  expect(scrubText('AWS [REDACTED] secreto wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).not.toContain('wJalr');
  expect(scrubText('AWS commit 0b86649cc2ceb1d6daa48e1f762aa83669f1ab12')).toContain('0b86649');
  expect(scrubText('ES91 | 2100 | 0418 | 4502 | 0005 | 1332')).not.toMatch(/2100|0418|4502|1332/);
  expect(scrubText('ES90 | 2100 | 0418 | 4502 | 0005 | 1332')).toContain('4502');
  for (const text of ['Pedido 123456789', 'Referencia 2026000451. Total 3 €', 'Pedido nº 123456789']) expect(scrubText(text)).toBe(text);
  for (const text of ['Pedido 612345678', 'Pedido +34 612 345 678', 'Llama al 912345678']) expect(scrubText(text)).toContain('[REDACTED]');
});

// Found by the tester on 2026-12-24.
it('hides JSON keys that only hold a secret word, a wifi key and a recovery key, and keeps file numbers', () => {
  const hidden = (text: string) => scrubText(text).replaceAll('[REDACTED]', '#');
  for (const key of ['pass', 'passw', 'userPass', 'passwordConfirm', 'clave_wifi', 'codigo_sms', 'secreto'])
    expect(hidden(`{"${key}":"MiRed2026casa","ok":1}`)).toBe(`{"${key}":"#","ok":1}`);
  expect(hidden('- term: Clave WiFi\n- Clave WiFi: MiRed2026casa')).not.toContain('MiRed2026casa');
  expect(hidden('Recovery key: A1B2-C3D4-E5F6-G7H8')).toBe('Recovery key: #');
  for (const plain of ['Pedido 2026-000123456', 'Expediente 612345678/2026', '{"passwordRequired":true}', '{"compass":"north"}', '{"clave":true}'.replace('clave', 'bypass')])
    expect(hidden(plain)).toBe(plain);
});

// Found by the tester on 2026-12-24.
it('hides an id inside a file name, a wifi column and "userPass="', () => {
  expect(scrubText('DNI_48293017G.csv')).toBe('DNI_[REDACTED].csv');
  expect(scrubText('userPass=Sandia-77!x')).not.toContain('Sandia');
  expect(scrubText('Red | Clave WiFi\nCasa | MiRed2026casa')).not.toContain('MiRed2026casa');
  expect(scrubText('{"passcode":"4821x","recoveryKey":"A1B2-C3D4"}')).toBe('{"passcode":"[REDACTED]","recoveryKey":"[REDACTED]"}');
});

// Found by the tester on 2026-12-24.
it.each([
  ['Titular Ana · Clave de acceso: 849201', '849201'],
  ['PIN de la tarjeta: 4821', '4821'],
  ['PIN del cajero 4821', '4821'],
  ['Clave de firma: 772210', '772210'],
  ['Clave secreta\nzapato77azul', 'zapato77azul'],
  ['Nueva contraseña → K9!mango.Rojo', 'K9!mango.Rojo'],
  ['ES9121000418450200051332 clave Tr0mb0n!Azul77', 'Azul77'],
  ['sesion=SUPERSECRETA999', 'SUPERSECRETA999'],
  ['Cliente | Teléfono\nAna | 212345678', '212345678'],
  ['Móvil | Contacto | Tfno.\n600000000 | Ana | 100234567', '100234567'],
  ['Clave de acceso online: 318842', '318842'],
  ['Clave de un solo uso: 318842', '318842'],
  ['Clave permanente → 318842', '318842'],
  ['PIN de tu tarjeta Visa: 7391', '7391'],
  ['PIN tarjeta | 7391', '7391'],
  ['Número secreto: 7391', '7391'],
  ['Contraseña wifi: Zorro#Azul12', 'Azul12'],
  ['Contraseña wifi\nzapato77azul', 'zapato77azul'],
  ['Contrasena - Zorro#Azul12', 'Azul12'],
  ['Passcode: 318842', '318842'],
  ['Kennwort: Zorro#Azul12', 'Azul12'],
  ['Secret code: zapato77azul', 'zapato77azul'],
  ['token Zorro#Azul12', 'Azul12'],
  ['credentials: Pera#9911zz', '9911zz'],
  ['DNI 12 345 678 Z', '345 678'],
  ['pwd Zorro#Azul12', 'Azul12'],
])('hides the secret of %j', (text, secret) => { expect(sanitizeOutput(text)).not.toContain(secret); });

it('hides every value of a list or an object of secrets, and the JSON still reads', () => {
  const out = sanitizeOutput('{"passwords":["Kiwi!4455qq","Mango$7788ww"],"credentials":[{"user":"marta","p":"Pera#9911zz"}],"tokens":["abcDEF123456ghiJKL"],"auth":{"state":"ready","p":"Lima-3344bb"},"usage":{"tokens":{"input":12}},"nombre":"Ana"}');
  expect(JSON.parse(out)).toEqual({ passwords: ['[REDACTED]', '[REDACTED]'], credentials: [{ user: '[REDACTED]', p: '[REDACTED]' }],
    tokens: ['[REDACTED]'], auth: { state: 'ready', p: '[REDACTED]' }, usage: { tokens: { input: 12 } }, nombre: 'Ana' });
  expect(sanitizeOutput('{"pedido":"100200300400"}')).toBe('{"pedido":"100200300400"}');
  expect(sanitizeOutput('{"orderId":100200300401}')).toBe('{"orderId":100200300401}');
  const more = sanitizeOutput('{"secret":{"a":"zorro","b":["pera"]},"recovery_codes":["ab12-cd34"],"apiKey":{"value":"girasoles"},"accessToken":{"value":"abcDEF123456"},"password":{"v":"Kiwi"},"fin":1}');
  expect(JSON.parse(more)).toEqual({ secret: { a: '[REDACTED]', b: ['[REDACTED]'] }, recovery_codes: ['[REDACTED]'], apiKey: { value: '[REDACTED]' },
    accessToken: { value: '[REDACTED]' }, password: { v: '[REDACTED]' }, fin: 1 });
  expect(sanitizeOutput('Quedan 12 345 678 A pagar')).toBe('Quedan 12 345 678 A pagar');
});

it('hides an address whose at sign is written as %40', () => {
  expect(scrubText('http://a.test/u/marta%40example.org/perfil?cc=pepe%40example.org&ver=2')).toBe('http://a.test/u/[REDACTED]/perfil?cc=[REDACTED]&ver=2');
  expect(scrubText('https://medium.com/%40juan/react%4018.2.0')).toBe('https://medium.com/%40juan/react%4018.2.0');
});

it.each([
  '¿Contraseña olvidada? Recupérala aquí',
  'Clave de producto: 43211503',
  'Contraseña - mínimo 8 caracteres',
  'El token ERC-721 y el token v2-beta1',
  'Pin de color rojo\n1234 vendidos',
  'Pines de Pinterest: 4821',
])('leaves %j in sight', text => { expect(sanitizeOutput(text)).toBe(text); });

it.each([
  'Cliente | Teléfono | Pedido | Unidades | Nº factura\nAna | x | 100234567 | 600000000 | 202600123',
  'Nº pedido\tUnidades vendidas\tFactura\n100234567\t700000000\t202600123',
])('leaves order numbers and units of a table in sight', text => { expect(sanitizeOutput(text)).toBe(text); });

it.each([
  ['{"sessionToken":"abcDEF123456ghiJKL789"}', 'abcDEF123456ghiJKL789'],
  ['{\\"sessionToken\\":\\"abcDEF123456ghiJKL789\\"}', 'abcDEF123456ghiJKL789'],
  ['<label>Clave de firma <input name=firma value="hx72Qp9a"></label>', 'hx72Qp9a'],
  ['<label for=f>Clave de firma</label><input id=f value=hx72Qp9a>', 'hx72Qp9a'],
  ['acceso pw=Secreta123! listo', 'Secreta123!'],
  ["localStorage.setItem('password','Girasol#2026!x')", 'Girasol'],
  ['<p>Partido: <span>4111 1111</span> <b>1111 1111</b></p>', '4111'],
  ['IBAN ES91 2100 [REDACTED]', '2100'],
  ['acceso passwd Secreta123! listo', 'Secreta123!'],
  ['sessionStorage.setItem("pwd", "Girasol#2026!x")', 'Girasol'],
  ["localStorage['password']='Mimosa#77!qz'", 'Mimosa'],
  ["localStorage.setItem('clave',`Azahar#88!kk`)", 'Azahar'],
  ['IBAN\nES91\n2100\n0418 4502 0005 1332', '2100'],
  ['IBAN\nES91\n2100\n[REDACTED]', 'ES91'],
  ['Partida\n4111\n-\n1111\n-\n1111\n-\n1111\nfin', '4111'],
  ['Copia wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY y fin', 'wJalr'],
  ['Copia je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY y fin', 'je7Mt'],
  ['1111 2222 3333 4444', '3333'],
])('hides the secret in %j', (text, secret) => { expect(sanitizeOutput(text)).not.toContain(secret); });

it.each([
  '{"nextPageToken":"CAUQAA1234567"}',
  '{"invalidToken":"El token no es correcto"}',
  '<label>Palabra clave <input name=q value="iphone15"></label>',
  'Envio SEUR 612000111222',
  "localStorage.setItem('theme','oscuro-2026')",
  '<p><span>4111 1111</span> <b>1111 1112</b></p>',
  'Eje 0 100 200 300 400',
  '2021 2022 2023 2024 2025 2026',
  "localStorage.setItem('shipping','standard')",
  'Ruta usr/local/share/applications/Browsen2026x1',
  '83669f1a9c0b4d2e8f7a6b5c4d3e2f1a0b9c8d7e',
])('leaves %j as it is', text => { expect(sanitizeOutput(text)).toBe(text); });

it('keeps the number that names a listing photo, and still hides phones and cards in other addresses', () => {
  for (const url of ['https://img4.idealista.com/blur/WEB_LISTING/0/id.pro.es.image.master/ab/cd/1234567890.jpg',
    'https://static.fotocasa.es/images/612345678.webp?rule=original']) expect(scrubText(url), url).toBe(url);
  for (const text of ['https://wa.me/34612345678', 'https://shop.test/a.jpg?tel=612345678', 'llama al 612345678.jpg',
    'https://shop.test/612345678.jpg/perfil', 'https://cdn.test/user/612345678/avatar.jpg',
    'https://612345678.cdn.test/avatar.jpg']) expect(scrubText(text), text).not.toContain('612345678');
  expect(scrubText('https://cdn.test/user/4111111111111111/avatar.png')).not.toContain('4111111111111111');
});

it('redacts encoded Bearer session secrets across %20, +, %2520 and iterative decoding layers', () => {
  const canary = 'CANARY_JWT_TOKEN_1234567890';
  const cases = [
    `https://app.example.test/img/photo-Bearer%20${canary}.jpg`,
    `https://app.example.test/img/photo-Bearer%2520${canary}.jpg`,
    `https://app.example.test/img/photo-Bearer%252520${canary}.jpg`,
    `https://app.example.test/img/photo-Bearer+${canary}.jpg`,
    `https://app.example.test/img/photo-%42earer%20${canary}.jpg`,
    `{"title":"Aviso","detail":"Clave filtrada: Bearer%20${canary}","url":"https://x.test/"}`,
    `{"title":"Aviso","detail":"Clave filtrada: Bearer%2520${canary}","url":"https://x.test/"}`,
  ];
  for (const input of cases) expect(sanitizeOutput(input), input).not.toContain(canary);
  registerSessionSecret(`Bearer ${canary}`);
  for (const input of cases) expect(redactSessionSecrets(input), input).not.toContain(canary);
  const untrack = trackScopedSecrets(new Set(['scoped secret val']));
  try {
    for (const encoded of ['scoped secret val', 'scoped%20secret%20val', 'scoped+secret+val', 'scoped%2520secret%2520val', 'scoped%252520secret%252520val']) {
      expect(redactSessionSecrets(`url?x=${encoded}`), encoded).not.toContain('secret');
    }
  } finally { untrack(); }
});

it('keeps 13-digit Unix millisecond timestamps while still redacting real phones and cards', () => {
  for (const text of ['changed-1766836249123', 'changed-1700000000004', 'ts=1700000000000', '1999999999999', 'ts=1400000000000']) {
    expect(sanitizeOutput(text), text).toBe(text);
  }
  for (const secret of ['4111111111119', '4111111111111111', '+1700000000000', 'Tel: 1700000000000', '612345678', '+34 612 345 678']) {
    expect(sanitizeOutput(secret), secret).toContain('[REDACTED]');
  }
});
