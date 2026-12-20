import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { PiiScrubber } from '../src/pii/scrubber.js';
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
