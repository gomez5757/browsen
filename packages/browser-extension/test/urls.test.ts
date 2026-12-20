import { describe, expect, it } from 'vitest';
import { extractUrlSecrets, redactUrl } from '../src/mv3/urls.js';

describe('redactUrl', () => {
  it.each(['commit', 'commits', 'tree', 'blob', 'pull', 'issues'])('preserves public identifiers in /%s/', prefix => {
    const url = `https://git.example.test/team/repo/${prefix}/1a2b3c4d5e6f708192abcef09123d456abcdef09`;
    expect(redactUrl(url)).toBe(url);
    expect(extractUrlSecrets(url)).toEqual([]);
  });

  it.each(['reset', 'token', 'magic', 'invite', 'verify', 'auth', 'session', 'key', 'secret', 'oauth', 'callback'])(
    'redacts short credentials in /%s/', prefix => {
      const base = `https://example.test/${prefix}/`;
      expect(redactUrl(base + 'a4V%2B9%2FqZ')).toBe(base + 'REDACTED');
      expect(extractUrlSecrets(base + 'a4V%2B9%2FqZ')).toEqual(['a4V+9/qZ']);
    },
  );
  it('strips embedded credentials', () => {
    expect(redactUrl('https://user:pass@site.test')).toBe('https://site.test/');
  });

  it('redacts opaque path secrets and keeps ordinary slugs', () => {
    expect(redactUrl('https://example.test/reset/3e2c1859f12c011a/continue')).toBe('https://example.test/reset/REDACTED/continue');
    expect(redactUrl('https://example.test/files/eyJabcdefgh.eyJijklmnop.signature')).toBe('https://example.test/files/REDACTED');
    expect(redactUrl('https://example.test/files/1a2b3c4d5e6f708192abcef09123d456')).toBe('https://example.test/files/REDACTED');
    expect(redactUrl('https://example.test/articles/how-to-prepare-a-report-for-next-month')).toBe(
      'https://example.test/articles/how-to-prepare-a-report-for-next-month',
    );
    expect(redactUrl('https://example.test/download/annual-financial-report')).toBe(
      'https://example.test/download/annual-financial-report',
    );
  });

  it.each([
    'accessToken', 'refreshToken', 'idToken', 'apiKey', 'APIKey', 'clientSecret', 'sessionId',
    'authCode', 'userPassword', 'privateKey', 'oauthToken', 'csrfToken', 'xsrfToken',
    'code_challenge', 'code_verifier', 'id_token', 'access_token', 'refresh_token', 'session_state', 'auth_code',
    'refresh-token', 'connect.sid', 'auth.token',
    'phpsessid', 'aspsessionid', 'jsessionid', 'jwt', 'bearer', 'credential', 'ticket', 'otp',
    'nonce', 'state', 'sig', 'signature', 'assertion', 'samlresponse', 'SAMLResponse',
  ])('redacts the %s query parameter', key => {
    const url = new URL(redactUrl(`https://site.test/search?${key}=secret&page=2`));
    expect(url.searchParams.get(key)).toBe('REDACTED');
    expect(url.searchParams.get('page')).toBe('2');
  });

  it('redacts a JWT by value and keeps other values of the same parameter', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.fake_signature';
    const url = new URL(redactUrl(`https://site.test/?data=public&data=${jwt}&data=eyJexample`));
    expect(url.searchParams.getAll('data')).toEqual(['public', 'REDACTED', 'eyJexample']);
  });

  it('redacts nested OIDC parameters in a bank login ReturnUrl', () => {
    const raw = 'https://bank.test/login?ReturnUrl=%2Fconnect%2Fauthorize%2Fcallback%3Fclient_id%3Dbol-bff%26code_challenge%3Dsample%26nonce%3Dexample%26state%3Dopaque%26culture%3Des';
    const url = new URL(redactUrl(raw));
    expect(url.searchParams.get('ReturnUrl')).toBe(
      '/connect/authorize/callback?client_id=bol-bff&code_challenge=REDACTED&nonce=REDACTED&state=REDACTED&culture=es',
    );
  });

  it('redacts an absolute callback URL inside a redirect', () => {
    const raw = 'https://login.test/?redirect=' + encodeURIComponent('https://site.test/cb?code=secret&view=1');
    expect(new URL(redactUrl(raw)).searchParams.get('redirect')).toBe('https://site.test/cb?code=REDACTED&view=1');
  });

  it('redacts a double-encoded redirect and keeps its encoding', () => {
    const destination = '/callback?code=secret&term=a%20b';
    const raw = 'https://login.test/?redirect_uri=' + encodeURIComponent(encodeURIComponent(destination));
    expect(new URL(redactUrl(raw)).searchParams.get('redirect_uri')).toBe(
      encodeURIComponent('/callback?code=REDACTED&term=a%20b'),
    );
  });

  it.each([
    ['/callback?view=1#access_token=sample', '/callback?view=1'],
    ['/callback#access_token=sample', '/callback'],
    [`/callback?view=1#${'a'.repeat(60)}`, '/callback?view=1'],
    ['/callback?view=1#results', '/callback?view=1#results'],
  ])('applies the fragment policy to a nested relative URL %s', (value, safe) => {
    const raw = 'https://site.test/?returnUrl=' + encodeURIComponent(value);
    expect(new URL(redactUrl(raw)).searchParams.get('returnUrl')).toBe(safe);
  });

  it('redacts uninspected URLs at depth three and keeps plain values', () => {
    const nested = new URLSearchParams({
      next: '/redirect', data: '/deep?token=sample', pair: 'custom=sample',
      anchor: '/deep#sample', page: '2',
    });
    const wrap = (path: string, value: string) => path + encodeURIComponent(value);
    const raw = wrap('https://site.test/?next=', wrap('/one?next=', wrap('/two?next=', '/three?' + nested)));
    let url = new URL(redactUrl(raw));
    for (let i = 0; i < 3; i++) url = new URL(url.searchParams.get('next')!, raw);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      next: 'REDACTED', data: 'REDACTED', pair: 'REDACTED', anchor: 'REDACTED', page: '2',
    });
  });

  it('redacts nested JWTs and queries through three levels, including query-only redirects', () => {
    const jwt = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjM0NSJ9.';
    const second = '/router?target=' + encodeURIComponent(`data=${jwt}&view=1`);
    const raw = 'https://site.test/?fallback=' + encodeURIComponent('/route?next=' + encodeURIComponent(second));
    const first = new URL(new URL(redactUrl(raw)).searchParams.get('fallback')!, raw);
    const router = new URL(first.searchParams.get('next')!, raw);
    expect(router.searchParams.get('target')).toBe('data=REDACTED&view=1');
  });

  it('keeps benign nested values and malformed escapes intact when redacting a neighboring value', () => {
    const query = 'redirect=%2fcb%3fview%3d1%26term%3da%2520b&next=%25bad&target=tab%3Dmain&term=a%20b';
    expect(redactUrl(`https://site.test/?${query}`)).toBe(`https://site.test/?${query}`);
    expect(redactUrl(`https://site.test/?${query}&code=secret`)).toBe(`https://site.test/?${query}&code=REDACTED`);
  });

  it('strips session matrix parameters and keeps unrelated matrix parameters', () => {
    expect(redactUrl('https://site.test/reports;JSESSIONID=secret;view=wide/file;jsessionid;sid=session;sessionId=other'))
      .toBe('https://site.test/reports;view=wide/file');
  });

  it('strips OAuth and long fragments', () => {
    expect(redactUrl('https://site.test/callback#access_token=secret')).toBe('https://site.test/callback');
    expect(redactUrl(`https://site.test/callback#${'a'.repeat(60)}`)).toBe('https://site.test/callback');
  });

  it.each(['access_token%3Dsecret', 'token%3dsecret', 'eyJabc.def', 'result-eyJabc.def.ghi'])(
    'strips secret fragments such as %s',
    fragment => expect(redactUrl('https://site.test/callback#' + fragment)).toBe('https://site.test/callback'),
  );

  it.each([
    ['blob:https://site.test:8443/id?accessToken=secret#fragment', 'blob:https://site.test:8443'],
    ['blob:HTTPS://site.test:443/id', 'blob:HTTPS://site.test:443'],
    ['BLOB:https://user:pass@site.test/id', 'blob:https://site.test'],
    ['blob:https://site.test?accessToken=secret', 'blob:https://site.test'],
    ['blob:null/private-id', 'blob:'],
    ['blob:file:///private/file', 'blob:'],
    ['DATA:text/plain;base64,c2VjcmV0', 'data:'],
    [' data:text/plain,secret', 'data:'],
  ])('keeps only safe information from %s', (raw, expected) => {
    expect(redactUrl(raw)).toBe(expected);
  });

  it.each(['', 'not a URL', 'https://[', '//site.test'])('returns an empty string for invalid URL %j', raw => {
    expect(redactUrl(raw)).toBe('');
  });

  it.each(['https://site.test/?page=2&sort=asc', 'https://site.test/search?term=a%20b&page=2#results'])(
    'preserves benign URL %s',
    raw => expect(redactUrl(raw)).toBe(raw),
  );
});

// Found in the real phase on 2026-12-19: RTVE and France 24 news links lost their slug and gave 404.
it('keeps dated news slugs in links, but still hides token-like segments', () => {
  for (const url of ['https://www.rtve.es/noticias/20261218/gobierno-aprueba-presupuestos-2027-congreso/17366799.shtml',
    'https://www.france24.com/es/am%C3%A9rica-latina/20251218-elecciones-chile-2025-segunda-vuelta-resultados']) {
    expect(redactUrl(url)).toBe(url);
  }
  expect(redactUrl('https://site.test/reset/aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI')).toBe('https://site.test/reset/REDACTED');
});
