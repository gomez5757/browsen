import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initialize, initialized, listTools } from './catalog-budget.mjs';

const script = fileURLToPath(import.meta.url);
const bin = fileURLToPath(new URL('../../packages/cli-mcp/dist/bin.js', import.meta.url));

export function percentileUpperRank(values, p) {
  if (!(p > 0 && p <= 1)) throw new RangeError('Expected 0 < p <= 1');
  return values.length ? [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1] : null;
}

export function minOf2Legacy(samples) {
  const pair = samples.slice(0, 2);
  return pair.length === 2 && pair.every(s => !failed(s)) ? Math.min(...pair.map(s => s.latencyMs)) : null;
}

const failed = sample => sample.exitCode !== 0 || Boolean(sample.error);

export function summarizeSamples(samples) {
  const failures = samples.filter(failed);
  const values = samples.filter(s => !s.warmup && !failed(s)).map(s => s.latencyMs);
  const rank = p => percentileUpperRank(values, p);
  return {
    count: values.length, failures: failures.length, firstFailure: failures[0] ?? null,
    p50: rank(.5), p95: rank(.95), min: values.length ? Math.min(...values) : null,
    max: rank(1), iqr: values.length ? rank(.75) - rank(.25) : null,
  };
}

export function measureStatus(binPath = bin) {
  const command = [process.execPath, binPath, 'status'];
  const start = performance.now();
  const result = spawnSync(command[0], command.slice(1), {
    encoding: 'utf8', windowsHide: true, timeout: 20000,
    env: { ...process.env, BROWSEN_NO_AUTOSTART: '1' },
  });
  const latencyMs = performance.now() - start;
  const extensions = result.stdout?.match(/Extensiones conectadas: (\d+)/);
  const error = result.error?.message ?? (result.status === 0 && extensions ? null :
    result.stderr?.trim() || 'Invalid status response');
  return {
    command, env: { BROWSEN_NO_AUTOSTART: '1' }, cwd: process.cwd(), latencyMs,
    exitCode: result.status, signal: result.signal, error, rssBytes: null,
    state: error ? 'daemon_down' : Number(extensions[1]) ? 'connected' : 'daemon_no_ext',
  };
}

// A separate Node process runs the compiled stdio entry point. IPC carries only
// measurements, leaving the protocol streams untouched.
async function probe(kind) {
  const start = performance.now();
  const mod = kind === 'mcp' ? await import('../../packages/cli-mcp/dist/mcp-server.js')
    : await import('../../packages/native-host/dist/host-main.js');
  const importsMs = performance.now() - start;
  process.send({ importsMs, importRssBytes: process.memoryUsage.rss() });
  process.once('message', () => process.send({ rssBytes: process.memoryUsage.rss() }));
  if (kind === 'mcp') await mod.main(['--mode', 'interactive']);
  else await mod.runHost(process.stdin, process.stdout);
}

export function measureProcess(kind = 'mcp') {
  const command = [process.execPath, script, '--probe', kind];
  return new Promise(resolve => {
    const start = performance.now();
    const child = spawn(command[0], command.slice(1), {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    const sample = { command, cwd: process.cwd(), kind, error: null, rssBytes: null, importRssBytes: null };
    const phasesMs = { spawn: null, imports: null, connection: null, execution: null, close: null };
    let ready, connected, completed;
    let stderr = '';
    let buffer = Buffer.alloc(0);
    const fail = error => {
      sample.error ??= error.message;
      child.kill();
    };
    const timer = setTimeout(() => fail(new Error('Probe timeout after 15000 ms')), 15000);
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const send = request => child.stdin.write(JSON.stringify(request) + '\n');
    child.on('message', message => {
      if (message.rssBytes) {
        sample.rssBytes = message.rssBytes;
        child.stdin.end();
        return;
      }
      ready = performance.now();
      phasesMs.imports = message.importsMs;
      phasesMs.spawn = ready - start - phasesMs.imports;
      sample.importRssBytes = message.importRssBytes;
      if (kind === 'mcp') send(initialize);
      else {
        // Exercise frame parsing and the rejection path without connecting to a real browser.
        connected = ready;
        child.stdin.write(Buffer.from([2, 0, 0, 0, 123, 125]));
      }
    });
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        if (kind === 'mcp') {
          if (!buffer.includes(10)) return;
          const reply = JSON.parse(buffer.toString());
          buffer = Buffer.alloc(0);
          if (reply.error) throw new Error(JSON.stringify(reply.error));
          if (reply.id === 1 && reply.result?.protocolVersion) {
            connected = performance.now();
            phasesMs.connection = connected - ready;
            send(initialized);
            send(listTools);
            return;
          }
          if (reply.id !== 2 || !reply.result?.tools?.length) throw new Error('Invalid tools/list');
        } else {
          if (buffer.length < 4 || buffer.length < 4 + buffer.readUInt32LE()) return;
          if (JSON.parse(buffer.subarray(4).toString()).code !== 'INVALID_HANDSHAKE') {
            throw new Error('Unexpected native host reply');
          }
        }
        completed = performance.now();
        phasesMs.execution = completed - connected;
        sample.readyMs = completed - start;
        child.send('rss');
      } catch (error) { fail(error); }
    });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      const end = performance.now();
      if (completed) phasesMs.close = end - completed;
      if (exitCode !== 0 || !sample.rssBytes) sample.error ??= stderr.trim() || 'Incomplete probe';
      resolve({ ...sample, latencyMs: end - start, phasesMs, exitCode, signal, stderr });
    });
  });
}

export async function runtimeMatrix({ samples = 5, warmup = 1, offline = false } = {}) {
  const status = offline ? null : measureStatus();
  const rows = [];
  for (let i = 0; i < samples + warmup; i++) {
    rows.push({ index: i, warmup: i < warmup, ...await measureProcess() });
  }
  const summary = summarizeSamples(rows);
  return { state: status?.state ?? 'offline', status, samples: rows, summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === '--probe') {
    if (!['mcp', 'native-host'].includes(args[1])) throw new Error('Invalid probe');
    if (process.send) await probe(args[1]);
    else {
      const sample = await measureProcess(args[1]);
      console.log(JSON.stringify(sample));
      if (failed(sample)) process.exitCode = 1;
    }
  } else {
    const options = {};
    while (args.length) {
      const arg = args.shift();
      if (arg === '--json') continue;
      if (arg === '--offline') options.offline = true;
      else if (arg === '--samples' || arg === '--warmup') {
        const n = Number(args.shift());
        if (!Number.isSafeInteger(n) || n < (arg === '--samples' ? 1 : 0)) throw new Error('Invalid ' + arg);
        options[arg.slice(2)] = n;
      } else throw new Error('Unknown option: ' + arg);
    }
    const report = await runtimeMatrix(options);
    console.log(JSON.stringify(report, null, process.argv.includes('--json') ? 0 : 2));
    if (report.summary.failures) process.exitCode = 1;
  }
}
