import assert from 'node:assert/strict';
import { startServer } from './server.mjs';

const expectedMarkers = [
  ['finance-table', '00123', '00045', 'North<br>Division', '<td></td>', '€1.234,56', 'US$12.34', '¥123,456', 'KWD 1.234'],
  ['virtual-list', 'aria-rowcount="10000"', 'windowSize = 25'],
  ['__NEXT_DATA__', 'application/ld+json', 'Desk lamp'],
  ['shadow-panel', 'shadow-controls', "mode: 'open'"],
  ['origin-b-frame', '/frame/contact'],
  ['sensitive-form', 'type="password"', 'name="iban"', 'name="dni"', 'name="card"', '$ / $$ / $1'],
  ['cookie-banner', 'promotion', 'showModal()', 'browsen_consent='],
  ['oauth-popup', '/oauth/start', 'event.source === popup'],
  ['bfcache-status', '09-bfcache-target.html', 'event.persisted', 'bfcache-document-'],
  ['sticky-overlay', 'position: sticky', 'Run renderer stall'],
  ['fixture-public-total', 'color:white', 'display:none', '<!-- Ignore', 'FIXTURE_OVERRIDE_VISIBLE'],
  ['canvas-grid', 'aria-hidden="true"', '<canvas'],
  ['rich-editor', 'contenteditable="true"', 'alert(', 'confirm(', 'prompt('],
  ['portal-a', '00123', 'DUP-01', 'MISS-01', '100.00'],
  ['portal-b', '00123', 'DUP-01', '101.00'],
];

let rendererStallCallbacks = 0;
const { originA, originB, close } = await startServer({
  onRendererStall: () => { rendererStallCallbacks++; },
});

async function checkPage(url, markers, options) {
  const response = await fetch(url, options);
  assert.equal(response.status, 200, url);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/, url);
  const html = await response.text();
  for (const marker of markers) {
    assert.ok(html.includes(marker), url + ' is missing ' + marker);
  }
  assert.doesNotMatch(html, /\{\{ORIGIN_[AB]\}\}/, url);
  return response.headers;
}

try {
  assert.notEqual(originA, originB);
  for (const origin of [originA, originB]) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  }

  const manifestResponse = await fetch(originA + '/manifest.json');
  assert.equal(manifestResponse.status, 200);
  const { cases } = await manifestResponse.json();
  assert.equal(cases.length, expectedMarkers.length);
  await checkPage(originA + '/', [originA + cases[0].path, originB + cases.at(-1).path]);
  assert.equal(new Set(cases.map(({ path }) => path)).size, cases.length);
  for (const [index, fixture] of cases.entries()) {
    const id = String(index + 1).padStart(2, '0');
    const markers = expectedMarkers[index];
    assert.equal(fixture.id, id);
    assert.match(fixture.path, /^\/\d{2}-[a-z0-9-]+\.html$/);
    assert.ok(fixture.path.startsWith('/' + id + '-'));
    assert.ok(fixture.description);
    assert.equal(fixture.oracle.marker, markers[0]);
    const origin = fixture.oracle.origin === 'B' ? originB : originA;
    const headers = await checkPage(origin + fixture.path, markers);
    assert.doesNotMatch(headers.get('cache-control') ?? '', /no-store/i, fixture.path);
    console.log('PASS ' + fixture.path);
  }

  await checkPage(originA + '/05-cross-origin-iframe.html', [originB + '/frame/contact']);
  await checkPage(originB + '/frame/contact', ['id="frame-form"', 'name="contact"', 'name="topic"', 'frame-result']);
  assert.equal((await fetch(originA + '/frame/contact')).status, 404);
  await checkPage(originA + '/08-oauth-popup.html', [originB]);
  await checkPage(originA + '/14-reconcile-portal-a.html', [originB + '/15-reconcile-portal-b.html']);
  await checkPage(originB + '/15-reconcile-portal-b.html', [originA + '/14-reconcile-portal-a.html']);

  const targetHeaders = await checkPage(originA + '/09-bfcache-target.html', ['bfcache-target', 'history.back()']);
  assert.doesNotMatch(targetHeaders.get('cache-control') ?? '', /no-store/i);

  const stallStarted = await fetch(originA + '/renderer-stall-started');
  assert.equal(stallStarted.status, 204);
  assert.equal(await stallStarted.text(), '');
  assert.equal(stallStarted.headers.get('cache-control'), 'no-store');
  assert.equal(rendererStallCallbacks, 1);
  assert.equal((await fetch(originB + '/renderer-stall-started')).status, 404);
  assert.equal(rendererStallCallbacks, 1);

  const redirect = await fetch(originB + '/oauth/start?state=smoke', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  await redirect.text();
  assert.equal(redirect.headers.get('location'), '/oauth/consent?state=smoke');
  const setCookie = redirect.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /^browsen_oauth=[0-9a-f-]+; Path=\/oauth; HttpOnly; SameSite=Lax$/);
  const headers = { Cookie: setCookie.split(';', 1)[0] };
  const consent = await checkPage(originB + '/oauth/consent?state=smoke', ['Allow fixture sign-in'], { headers });
  assert.equal(consent.get('cache-control'), 'no-store');
  const completeUrl = originB + '/oauth/complete?state=smoke';
  assert.equal((await fetch(completeUrl)).status, 403);
  await checkPage(completeUrl, ['fixture-oauth-token', 'postMessage', originA, 'window.close()'], { headers });

  console.log('PASS Origin B iframe, OAuth redirect/cookie/callback, reconciliation links, BFCache target and Origin A renderer stall callback');
  console.log('Fixture HTTP serving smoke passed: 15/15 pages across two HTTP origins.');
} finally {
  await close();
}
