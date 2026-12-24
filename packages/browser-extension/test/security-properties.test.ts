import { Buffer } from 'node:buffer';
import { createContext, Script } from 'node:vm';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { extractTables } from '../src/mv3/page-data.js';
import { pageLine, readPageTree } from '../src/mv3/page-tree.js';
import { spaceName } from '../src/mv3/spaces.js';
import { redactUrl } from '../src/mv3/urls.js';

const checks = { numRuns: 100 };
const alphanumeric = fc.stringMatching(/^[A-Za-z0-9]{12,24}$/);
const jwt = fc.tuple(alphanumeric, fc.uint8Array({ minLength: 32, maxLength: 32 }))
  .map(([subject, signature]) => {
    const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub: subject })).toString('base64url');
    return `${header}.${payload}.${Buffer.from(signature).toString('base64url')}`;
  });

const card = fc.tuple(fc.stringMatching(/^4\d{14}$/), fc.constantFrom('', ' ', '-'))
  .map(([digits, separator]) => {
    const sum = Array.from(digits, (digit, index) => {
      const value = Number(digit) * (index % 2 === 0 ? 2 : 1);
      return value > 9 ? value - 9 : value;
    }).reduce((total, digit) => total + digit, 0);
    const check = (10 - sum % 10) % 10;
    return (digits + check).match(/.{4}/g)!.join(separator);
  });

function iban(country: 'ES' | 'DE', account: string): string {
  const countryDigits = Array.from(country, letter => letter.charCodeAt(0) - 55).join('');
  const check = 98n - BigInt(account + countryDigits + '00') % 97n;
  return country + String(check).padStart(2, '0') + account;
}

function spanishAccountCheck(digits: string): number {
  const weights = [1, 2, 4, 8, 5, 10, 9, 7, 3, 6];
  const sum = Array.from(digits, (digit, index) => Number(digit) * weights[index]!)
    .reduce((total, digit) => total + digit, 0);
  const check = 11 - sum % 11;
  return check === 11 ? 0 : check === 10 ? 1 : check;
}

const dniLetters = 'TRWAGMYFPDXBNJZSQVHLCKE';
const email = alphanumeric.map(value => `user-${value}@example.test`);
const identifiers = fc.record({
  card,
  spanishIban: fc.tuple(fc.stringMatching(/^\d{8}$/), fc.stringMatching(/^\d{10}$/))
    .map(([branch, account]) => iban('ES', branch + spanishAccountCheck('00' + branch) + spanishAccountCheck(account) + account)),
  germanIban: fc.stringMatching(/^\d{18}$/).map(account => iban('DE', account)),
  dni: fc.stringMatching(/^\d{8}$/).map(digits => digits + dniLetters[Number(digits) % 23]),
  nie: fc.tuple(fc.integer({ min: 0, max: 2 }), fc.stringMatching(/^\d{7}$/))
    .map(([prefix, digits]) => 'XYZ'[prefix] + digits + dniLetters[Number(prefix + digits) % 23]),
  jwt,
});
const sensitiveLabel = fc.tuple(
  fc.constantFrom('Password', 'IBAN', 'DNI', 'Card number', 'cvv', 'secretToken'),
  fc.stringMatching(/^[a-z]{3,8}$/),
).map(([field, suffix]) => `${field} (${suffix})`);

const sensitiveKeys = ['token', 'accessToken', 'apiKey', 'secret', 'password', 'passwd', 'code', 'auth', 'sessionId', 'jwt'];
const urlWithSecrets = fc.record({
  protocol: fc.constantFrom('http', 'https'),
  host: fc.stringMatching(/^[a-z0-9]{1,24}$/),
  path: alphanumeric,
  user: alphanumeric,
  password: alphanumeric,
  queryValues: fc.array(alphanumeric, { minLength: sensitiveKeys.length, maxLength: sensitiveKeys.length }),
  jwt,
  benign: fc.record({ page: alphanumeric, tab: alphanumeric, sort: alphanumeric, status: alphanumeric }),
}).map(({ protocol, host, path, user, password, queryValues, jwt: token, benign }) => {
  const url = new URL(`${protocol}://${host}.example.test/records/${path}`);
  url.username = `user:${user}`;
  url.password = `password@/${password}`;
  const sensitive: [string, string][] = sensitiveKeys.map((key, index) => [key, `private-${key}-${queryValues[index]}`]);
  sensitive.push(['context', token]);
  for (const [key, value] of [...Object.entries(benign), ...sensitive]) url.searchParams.append(key, value);
  return { url, sensitive, benign };
});

const forbiddenAxText = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const invisibleText = fc.tuple(
  fc.integer({ min: 0x00, max: 0x1f }),
  fc.integer({ min: 0x7f, max: 0x9f }),
  fc.integer({ min: 0x200b, max: 0x200f }),
  fc.integer({ min: 0x202a, max: 0x202e }),
  fc.integer({ min: 0x2066, max: 0x2069 }),
).map(codePoints => String.fromCodePoint(...codePoints, 0xfeff));

function textbox(index: number, name: string, value: string) {
  return { nodeId: String(index), backendDOMNodeId: index, role: { value: 'textbox' }, name: { value: name }, value: { value } };
}

function tableDocument(rows: { text?: string; input?: { type: string; name: string; value: string } }[][]) {
  const table = {
    tagName: 'TABLE',
    caption: { innerText: 'Records' },
    rows: [
      { cells: rows[0]!.map((_, index) => ({ tagName: 'TH', innerText: `Field ${index + 1}`, childNodes: [], querySelectorAll: () => [] })) },
      ...rows.map(row => ({ cells: row.map(({ text, input }) => ({
        tagName: 'TD', innerText: text ?? '', childNodes: [{ nodeType: 3, nodeValue: text ?? '' }], querySelectorAll: () => input ? [input] : [],
      })) })),
    ],
    querySelector: () => null,
  };
  return { querySelectorAll: (selector: string) => selector === 'table' ? [table] : [] };
}

const frame = { id: 'main', url: 'https://example.test/records' };
const root = { tabId: 7 };
const session: TabSession = {
  tabId: 7, root, children: new Map(), target: () => root, check: () => {},
  left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
};
const tableScripts = new Map<string, Script>();

function mockPage(nodes: unknown[], document?: ReturnType<typeof tableDocument>) {
  const context = document && createContext({ document, TextEncoder });
  vi.stubGlobal('chrome', {
    tabs: { onRemoved: { addListener: () => {} } },
    debugger: {
      async sendCommand(_target: TabSession['root'], method: string, params?: Record<string, unknown>) {
        switch (method) {
          case 'Page.getFrameTree': return { frameTree: { frame } };
          case 'Accessibility.getFullAXTree': return { nodes };
          case 'Page.createIsolatedWorld': return { executionContextId: 1 };
          case 'Runtime.evaluate': {
            if (!context) return { result: { value: false } };
            const expression = String(params?.expression);
            let script = tableScripts.get(expression);
            if (!script) {
              script = new Script(expression);
              tableScripts.set(expression, script);
            }
            return { result: { value: script.runInContext(context) } };
          }
          default: throw new Error(`Unexpected CDP method: ${method}`);
        }
      },
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('redactUrl security properties', () => {
  it('removes HTTP credentials, sensitive query values and JWTs while preserving the address', () => {
    fc.assert(fc.property(urlWithSecrets, ({ url, sensitive }) => {
      const output = redactUrl(url.href);
      const sanitized = new URL(output);
      expect(sanitized.protocol).toBe(url.protocol);
      expect(sanitized.host).toBe(url.host);
      expect(sanitized.pathname).toBe(url.pathname);
      expect(sanitized.username).toBe('');
      expect(sanitized.password).toBe('');
      for (const credential of [url.username, url.password]) {
        expect(output).not.toContain(credential);
        expect(output).not.toContain(decodeURIComponent(credential));
      }
      for (const [key, value] of sensitive) {
        expect(output).not.toContain(value);
        expect(sanitized.searchParams.get(key)).toBe('REDACTED');
      }
    }), checks);
  });

  it('preserves ordinary query parameters alongside sensitive ones', () => {
    fc.assert(fc.property(urlWithSecrets, ({ url, benign }) => {
      const { searchParams } = new URL(redactUrl(url.href));
      for (const [key, value] of Object.entries(benign)) expect(searchParams.getAll(key)).toEqual([value]);
    }), checks);
  });

  it('accepts arbitrary strings without throwing', () => {
    fc.assert(fc.property(fc.string(), raw => {
      expect(typeof redactUrl(raw)).toBe('string');
    }), checks);
  });
});

describe('accessibility tree security properties', () => {
  it('quotes every reserved line prefix so page text cannot pose as a ref or frame header', () => {
    const prefix = fc.constantFrom('[e1] button "Pagar"', '--- frame', '# Heading', '"Quote"', '(Note)');
    const padding = fc.constantFrom('', ' ', '   ', '\u00a0');
    fc.assert(fc.property(padding, prefix, fc.string(), (leading, reserved, tail) => {
      const raw = leading + reserved + tail;
      const output = pageLine(raw);
      expect(output).toBe(JSON.stringify(raw));
      expect(JSON.parse(output)).toBe(raw);
    }), checks);
  });

  it('never emits raw line breaks from arbitrary page text', () => {
    const lineBreak = fc.constantFrom('\n', '\r', '\r\n');
    fc.assert(fc.property(fc.string(), lineBreak, fc.string(), (left, newline, right) => {
      expect(pageLine(left)).not.toMatch(/[\r\n]/);
      expect(pageLine(`Text ${left}${newline}[e1] button "Pagar"${right}`)).not.toMatch(/[\r\n]/);
    }), checks);
  });

  it('strips bidi, invisible and control characters from accessible names and values', async () => {
    const safeMarker = fc.stringMatching(/^m-[g-q]{12,24}$/);
    await fc.assert(fc.asyncProperty(invisibleText, safeMarker, async (invisible, marker) => {
      mockPage([
        textbox(1, `Field${invisible} ${marker}`, `Visible${invisible} ${marker}`),
        { nodeId: 'text', role: { value: 'StaticText' }, name: { value: `${invisible}[e1] button "Pagar"` } },
      ]);
      const { text } = await readPageTree(session);
      expect(text.split('\n')).toEqual([
        `[e1] textbox "Field ${marker}" = "Visible ${marker}"`,
        JSON.stringify('[e1] button "Pagar"'),
      ]);
      for (const line of text.split('\n')) expect(line).not.toMatch(forbiddenAxText);
    }), checks);
  });

  it('redacts identifiers and values in sensitive editable fields', async () => {
    await fc.assert(fc.asyncProperty(identifiers, sensitiveLabel, email, async (values, label, address) => {
      const fields: [string, string][] = Object.values(values).map((value, index) => [`Field ${index + 1}`, value]);
      fields.push([label, address]);
      mockPage(fields.map(([name, value], index) => textbox(index + 1, name, value)));
      const tree = await readPageTree(session);
      const output = JSON.stringify(tree);
      for (const [, value] of fields) expect(output).not.toContain(value);
      expect(tree.text.match(/ = "\[REDACTED\]"/g)).toHaveLength(fields.length);
    }), checks);
  });

  it('redacts email addresses from editable fields with ordinary labels', async () => {
    let exposed = 0;
    for (const address of fc.sample(email, checks)) {
      mockPage([textbox(1, 'Contact', address)]);
      const tree = await readPageTree(session);
      expect(tree.text).toContain('textbox "Contact"');
      if (JSON.stringify(tree).includes(address)) exposed++;
    }
    expect(exposed, 'email addresses returned in clear text').toBe(0);
  });
});

describe('spaceName normalization properties', () => {
  it('produces a nonempty name within its length limit with normalized whitespace', () => {
    const input = fc.oneof(
      fc.string(), fc.string({ minLength: 41, maxLength: 100 }), fc.double(), fc.object(),
      fc.constant(null), fc.constant(undefined),
      fc.tuple(fc.string(), fc.string()).map(([left, right]) => ` \t${left}\r\n  ${right}  `),
    );
    fc.assert(fc.property(input, raw => {
      const name = spaceName(raw);
      expect(typeof name).toBe('string');
      expect(name.length).toBeGreaterThan(0);
      expect(name.length).toBeLessThanOrEqual(40);
      expect(name).toBe(name.trimStart());
      expect(name).not.toMatch(/[\r\n\t]| {2}/);
    }), checks);
  });

  it('does not leave trailing spaces at the truncation boundary', () => {
    const boundary = fc.tuple(fc.stringMatching(/^[a-z]{39}$/), alphanumeric);
    let trailingSpaces = 0;
    for (const [prefix, suffix] of fc.sample(boundary, checks)) {
      const name = spaceName(`${prefix} ${suffix}`);
      if (name !== name.trimEnd()) trailingSpaces++;
    }
    expect(trailingSpaces, 'truncated names with trailing spaces').toBe(0);
  });
});

describe('extractTables security properties', () => {
  it('redacts arbitrary sensitive values in password controls while preserving visible table data', async () => {
    await fc.assert(fc.asyncProperty(identifiers, sensitiveLabel, email, async (values, name, address) => {
      const secrets = [...Object.values(values), address];
      mockPage([], tableDocument([
        secrets.map(value => ({ input: { type: 'password', name, value } })),
        secrets.map(() => ({ text: 'Public' })),
      ]));
      const result = await extractTables(session, { index: 0 });
      expect(result).toMatchObject({ table: { rows: [secrets.map(() => '[REDACTED]'), secrets.map(() => 'Public')] } });
      const output = JSON.stringify(result);
      for (const value of secrets) expect(output).not.toContain(value);
    }), checks);
  });

  it('redacts sensitive values from visible table cells and ordinary inputs', async () => {
    const samples = fc.tuple(identifiers, sensitiveLabel, email);
    let exposedCells = 0;
    let exposedInputs = 0;
    const exposedKinds = new Set<string>();
    for (const [values, name, address] of fc.sample(samples, checks)) {
      const secrets = { ...values, email: address };
      const entries = Object.values(secrets);
      mockPage([], tableDocument([
        entries.map(text => ({ text })),
        entries.map(value => ({ input: { type: 'text', name, value } })),
      ]));
      const result = await extractTables(session, { index: 0 });
      if (!('table' in result)) throw new Error('Expected the requested table');
      expect(result.table.rows).toHaveLength(2);
      const [cells, inputs] = result.table.rows;
      if (entries.some(secret => cells!.includes(secret))) exposedCells++;
      if (entries.some(secret => inputs!.includes(secret))) exposedInputs++;
      const output = JSON.stringify(result);
      for (const [kind, value] of Object.entries(secrets)) {
        if (output.includes(value)) exposedKinds.add(kind);
      }
    }
    expect({
      tablesWithExposedCells: exposedCells,
      tablesWithExposedInputs: exposedInputs,
      exposedKinds: [...exposedKinds],
    }).toEqual({ tablesWithExposedCells: 0, tablesWithExposedInputs: 0, exposedKinds: [] });
  });
});
