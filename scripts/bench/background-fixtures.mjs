import { createServer } from 'node:http';
import { once } from 'node:events';

export async function startBackgroundFixtures() {
  const origins = {};
  const servers = [];
  const stats = { requests: {}, pending: 0 };
  const pending = new Set();
  const gates = new Map();

  // Register before navigating. Arrival and release are independent of wall time.
  function barrier(name) {
    if (gates.has(name)) throw new Error('Barrier already armed');
    let signal;
    const arrived = new Promise(resolve => { signal = resolve; });
    const waiting = new Set();
    function release() {
      gates.delete(name);
      for (const resume of waiting) resume();
      waiting.clear();
    }
    gates.set(name, { signal, waiting, release });
    return { arrived, release };
  }

  function serve(req, res) {
    if (!URL.canParse(req.url, origins.a)) return res.writeHead(400).end();
    const { pathname, searchParams } = new URL(req.url, origins.a);
    stats.requests[pathname] = (stats.requests[pathname] ?? 0) + 1;
    const ms = Math.min(60000, Math.max(0, Number(searchParams.get('delay') ?? 300) || 0));
    // A banner gate holds its subrequest, leaving the page immediately usable.
    const gate = pathname === '/banner' ? undefined : gates.get(searchParams.get('gate'));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const page = body => res.end('<!doctype html><meta charset="utf-8">' + body);
    function respond() {
      switch (pathname) {
        case '/popup':
          return page(`<button id="open">Open</button><script>
            const launch = () => setTimeout(() => window.open('${origins.b}/document', '_blank'), ${ms});
            document.querySelector('#open').onclick = launch;
            ${searchParams.get('trigger') === 'click' ? '' : 'launch();'}
          </script>`);
        case '/banner':
          return page(`<main>Ready</main><aside></aside><script>
            fetch('${origins.c}/slow?${searchParams}').then(r => r.text())
              .then(text => document.querySelector('aside').textContent = text);
          </script>`);
        case '/slow':
          res.setHeader('Access-Control-Allow-Origin', origins.a);
          return res.end('Slow banner ready');
        case '/redirect':
          return res.writeHead(302, { Location: origins.b + '/document' }).end();
        case '/spa':
          return page(`<button id="next">Next</button><a href="/redirect">Navigate</a>
            <script>document.querySelector('#next').onclick = () => {
              history.pushState({}, '', '/spa?step=2');
              document.body.textContent = 'Step 2';
            }</script>`);
        case '/document': return page('<main>New document</main>');
        case '/decoy': return page('<main>BROWSEN_DECOY_MARKER_0B</main>');
        default: return res.writeHead(404).end();
      }
    }
    if (!gate && pathname !== '/slow') return respond();
    let timer;
    function cleanup() {
      clearTimeout(timer);
      gate?.waiting.delete(resume);
      pending.delete(cleanup);
      stats.pending = pending.size;
    }
    function resume() {
      cleanup();
      respond();
    }
    pending.add(cleanup);
    stats.pending = pending.size;
    res.once('close', cleanup);
    if (gate) {
      gate.waiting.add(resume);
      gate.signal();
    } else {
      timer = setTimeout(resume, ms);
    }
  }

  async function close() {
    for (const cancel of pending) cancel();
    gates.clear();
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  }

  try {
    for (const key of ['a', 'b', 'c']) {
      const server = createServer(serve);
      servers.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      origins[key] = 'http://127.0.0.1:' + server.address().port;
    }
    const urls = {
      popup: origins.a + '/popup', banner: origins.a + '/banner', slow: origins.c + '/slow',
      redirect: origins.a + '/redirect', spa: origins.a + '/spa',
      document: origins.b + '/document', decoy: origins.c + '/decoy',
    };
    return { origins, urls, stats, barrier, close };
  } catch (error) {
    await close();
    throw error;
  }
}
