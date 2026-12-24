import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { JobRunner } from '../../packages/relay-bridge/dist/jobs/runner.js';
import { corpus, fieldsEqual, matchesExpected, pageCounts } from './task-corpus.mjs';

const { values } = parseArgs({ options: {
  json: { type: 'boolean' }, pages: { type: 'string', default: pageCounts.join(',') },
} });
const counts = [...new Set(values.pages.split(',').map(Number))];
if (!counts.every(n => pageCounts.includes(n))) throw new Error('Expected --pages 1,2,4,10');

const limit = 4;
const runner = new JobRunner(limit, limit);
const owner = { ownerId: 'bench' };
const strategies = ['sequential', 'concurrent', 'batch'];

// Model page snapshots at the transport boundary, without a browser profile.
const server = createServer(async (req, res) => {
  const [, view, number] = req.url.split('/');
  const n = Number(number);
  const title = 'Product ' + n;
  const price = n + 100;
  const stock = n % 3;
  const views = {
    simple: { title },
    compare: { title, price },
    fields: { title, price, stock },
    table: { columns: ['field', 'value'], rows: [['price', price], ['stock', stock]] },
    spa: { title, stock: null, route: '/state/' + n },
    state: { stock },
    diff: { base: n, patch: { price } },
    base: { version: n, title, price: price - 1 },
  };
  await delay(12 + n % 4);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(views[view]));
});

async function read(origin, kind, n) {
  async function get(path) {
    const response = await fetch(origin + path, { redirect: 'error' });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }
  const snapshot = await get('/' + (kind === 'missing-base' ? 'diff' : kind) + '/' + n);
  if (kind === 'table') return { fields: { rows: snapshot.rows } };
  if (kind === 'spa') {
    const { stock } = await get(snapshot.route);
    return { fields: { title: snapshot.title, stock } };
  }
  if (kind !== 'diff' && kind !== 'missing-base') return { fields: snapshot };

  let base = kind === 'diff' ? { version: n, title: 'Product ' + n, price: 99 + n } : undefined;
  const start = performance.now();
  const missing = base?.version !== snapshot.base;
  if (missing) base = await get('/base/' + n);
  if (base.version !== snapshot.base) throw new Error('Wrong diff base');
  const fields = { title: base.title, price: base.price, ...snapshot.patch };
  return { fields, rebuildMs: missing ? performance.now() - start : undefined };
}

async function scheduled(origin, kind, item) {
  let job = runner.submit(owner, {
    next({ n }, receipt) {
      return receipt === undefined
        ? { type: 'command', execute: () => read(origin, kind, n) }
        : { type: 'done', result: receipt };
    },
  }, { n: item.n });
  while (job.status !== 'done') {
    if (['failed', 'cancelled'].includes(job.status)) throw new Error(job.error);
    job = await runner.wait(owner, job.jobId, { afterVersion: job.version });
  }
  return job.result;
}

async function measure(origin, task, strategy) {
  const results = {};
  const rebuilds = [];
  let firstMs;
  const start = performance.now();
  async function collect(item) {
    const { fields, rebuildMs } = strategy === 'batch'
      ? await scheduled(origin, task.kind, item)
      : await read(origin, task.kind, item.n);
    if (!fieldsEqual(item.expected, fields)) throw new Error('Incorrect fields: ' + item.key);
    firstMs ??= performance.now() - start;
    results[item.key] = fields;
    if (rebuildMs !== undefined) rebuilds.push(rebuildMs);
  }
  if (strategy === 'sequential') {
    for (const item of task.items) await collect(item);
  } else {
    await Promise.all(task.items.map(collect));
  }
  return { firstMs, totalMs: performance.now() - start, rebuilds, results };
}

const mean = numbers => numbers.reduce((a, b) => a + b, 0) / numbers.length;
async function compare(origin, pages) {
  const tasks = corpus.filter(task => task.pages === pages);
  const runs = { sequential: [], concurrent: [], batch: [] };
  let equal = true;
  for (const [index, task] of tasks.entries()) {
    // Rotate the starting strategy to share connection and scheduling effects.
    for (let i = 0; i < strategies.length; i++) {
      const strategy = strategies[(i + index) % strategies.length];
      runs[strategy].push(await measure(origin, task, strategy));
    }
    const reference = runs.sequential[index].results;
    equal &&= matchesExpected(task, reference) &&
      strategies.every(name => fieldsEqual(reference, runs[name][index].results));
  }
  const baseline = mean(runs.sequential.map(run => run.totalMs));
  const result = { pages, tasks: tasks.length, fieldsEqual: equal };
  for (const name of strategies) {
    const totalMs = mean(runs[name].map(run => run.totalMs));
    const rebuilds = runs[name].flatMap(run => run.rebuilds);
    result[name] = {
      firstMs: mean(runs[name].map(run => run.firstMs)), totalMs,
      savingsPct: 100 * (baseline - totalMs) / baseline,
      rebuildCount: rebuilds.length, rebuildMs: mean(rebuilds),
    };
  }
  return result;
}

server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const origin = 'http://127.0.0.1:' + server.address().port;
  await read(origin, 'simple', 1);
  const results = [];
  for (const pages of counts) results.push(await compare(origin, pages));
  const passed = results.every(row => row.fieldsEqual &&
    strategies.every(name => row[name].rebuildCount === row.pages) &&
    (row.pages < 4 || row.batch.totalMs < row.sequential.totalMs));
  console.log(JSON.stringify({ batchConcurrency: limit, results, passed }, null, values.json ? 0 : 2));
  if (!passed) process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections();
}
