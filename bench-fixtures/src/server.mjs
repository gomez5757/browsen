import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const pages = new URL('../pages/', import.meta.url);
const manifestSource = await readFile(new URL('../manifest.json', import.meta.url), 'utf8');
const manifest = JSON.parse(manifestSource);
const pagePaths = new Set([
  ...manifest.cases.map(({ path }) => path),
  '/09-bfcache-target.html',
]);

function respond(response, status, body, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'private, max-age=0',
    ...headers,
  });
  response.end(body);
}

function listen(server, port) {
  return new Promise((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolvePort(server.address().port);
    });
  });
}

function stop(server) {
  return new Promise((resolveClose) => {
    server.close(resolveClose);
    server.closeAllConnections();
  });
}

const iframe = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Origin B contact form</title>
<h1>Origin B contact form</h1>
<form id="frame-form">
  <label>Contact <input name="contact" required></label>
  <label>Topic <select name="topic"><option>Billing</option><option>Support</option></select></label>
  <label><input type="checkbox" name="copy"> Send me a copy</label>
  <button>Save contact</button>
</form>
<output id="frame-result" aria-live="polite"></output>
<script>
  document.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    document.querySelector('output').textContent = 'Saved: ' + values.get('contact') +
      ' / ' + values.get('topic') + (values.has('copy') ? ' / copy' : '');
  });
</script></html>`;

export async function startServer({ portA = 0, portB = 0, onRendererStall } = {}) {
  let originA;
  let originB;
  const session = randomUUID();

  async function route(req, res, origin) {
    if (req.headers.host !== new URL(origin).host) {
      return respond(res, 400, 'Invalid host');
    }
    if (req.method !== 'GET') {
      return respond(res, 405, 'Method not allowed', { Allow: 'GET' });
    }
    const url = new URL(req.url, origin);
    const { pathname } = url;
    if (origin === originA && pathname === '/renderer-stall-started') {
      respond(res, 204, '', { 'Cache-Control': 'no-store' });
      onRendererStall?.();
      return;
    }
    if (pagePaths.has(pathname)) {
      const html = await readFile(new URL(pathname.slice(1), pages), 'utf8');
      return respond(res, 200, html.replaceAll('{{ORIGIN_A}}', originA).replaceAll('{{ORIGIN_B}}', originB));
    }
    if (pathname === '/manifest.json') {
      return respond(res, 200, manifestSource, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    if (pathname === '/') {
      const links = manifest.cases.map(({ path, description, oracle }) => {
        const target = oracle.origin === 'B' ? originB : originA;
        return `<li><a href="${target}${path}">${description}</a></li>`;
      });
      return respond(res, 200, `<!doctype html><html lang="en"><meta charset="utf-8">
        <title>Browsen fixtures</title><h1>Browsen fixtures</h1><ol>${links.join('')}</ol></html>`);
    }
    if (origin === originB && pathname === '/frame/contact') {
      return respond(res, 200, iframe);
    }
    if (origin === originB && pathname.startsWith('/oauth/')) {
      const state = url.searchParams.get('state') ?? '';
      const headers = { 'Cache-Control': 'no-store' };
      if (!/^[a-zA-Z0-9-]{1,100}$/.test(state)) {
        return respond(res, 400, 'Invalid state', headers);
      }
      if (pathname === '/oauth/start') {
        return respond(res, 302, '', {
          ...headers,
          Location: '/oauth/consent?state=' + state,
          'Set-Cookie': `browsen_oauth=${session}; Path=/oauth; HttpOnly; SameSite=Lax`,
        });
      }
      if (!req.headers.cookie?.split(/;\s*/).includes('browsen_oauth=' + session)) {
        return respond(res, 403, 'Start the mock sign-in first', headers);
      }
      if (pathname === '/oauth/consent') {
        return respond(res, 200, `<!doctype html><html lang="en"><meta charset="utf-8">
          <title>Mock OAuth consent</title><h1>Mock OAuth consent</h1>
          <p>Approve sign-in to this local fixture.</p>
          <form action="/oauth/complete">
            <input type="hidden" name="state" value="${state}">
            <button>Allow fixture sign-in</button>
          </form></html>`, headers);
      }
      if (pathname === '/oauth/complete') {
        return respond(res, 200, `<!doctype html><html lang="en"><meta charset="utf-8">
          <title>Mock OAuth complete</title><p>Mock OAuth complete</p>
          <script>
            if (window.opener) {
              window.opener.postMessage({
                type: 'browsen-fixture-oauth',
                state: ${JSON.stringify(state)},
                token: 'fixture-oauth-token'
              }, ${JSON.stringify(originA)});
              window.close();
            }
          </script></html>`, headers);
      }
    }
    respond(res, 404, 'Fixture not found');
  }

  const serve = (getOrigin) => createServer((req, res) => {
    route(req, res, getOrigin()).catch((error) => {
      console.error('Fixture request failed:', error);
      respond(res, 500, 'Fixture request failed');
    });
  });
  const serverA = serve(() => originA);
  const serverB = serve(() => originB);
  try {
    originA = `http://${host}:${await listen(serverA, portA)}`;
    originB = `http://${host}:${await listen(serverB, portB)}`;
  } catch (error) {
    await Promise.all([stop(serverA), stop(serverB)]);
    throw error;
  }
  return {
    originA,
    originB,
    close: () => Promise.all([stop(serverA), stop(serverB)]),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { originA, originB } = await startServer();
  console.log(JSON.stringify({ originA, originB }));
}
