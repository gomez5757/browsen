import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startBackgroundFixtures } from './background-fixtures.mjs';

const same = (a, b) => String(a) === String(b);
const millis = value => typeof value === 'string' ? Date.parse(value) : value;

// Human events identify exact sequence numbers. Windows use inclusive seq,
// monotonic millisecond or ISO timestamp bounds, optionally scoped to a HWND.
function isHuman(event, windows, marks) {
  if (event.human === true || event.source === 'human' || event.humanActivation === true) return true;
  const matches = mark => mark.hwnd == null || same(mark.hwnd, event.hwnd);
  return marks.some(mark => mark === event.seq || (mark.seq === event.seq && matches(mark)))
    || windows.some(w => {
      if (!matches(w)) return false;
      if (w.startSeq != null) return w.startSeq <= event.seq && event.seq <= w.endSeq;
      const start = w.startMs ?? w.start;
      const end = w.endMs ?? w.end;
      const time = typeof start === 'string' ? millis(event.timestamp) : event.monotonicMs ?? event.timestamp;
      return millis(start) <= time && time <= millis(end);
    });
}

export function evaluateForegroundTrace(events, {
  decoyHwnd = events[0]?.hwnd, humanWindows = [], humanEvents = [], requireStopped = false,
} = {}) {
  const lost = { passed: false, inconclusive: true, reason: 'OBSERVER_EVENT_LOST' };
  const stopped = events.at(-1)?.kind === 'stopped';
  const samples = stopped ? events.slice(0, -1) : events;
  if ((requireStopped && !stopped) || samples.length < 2 ||
      samples[0]?.kind !== 'heartbeat' || samples.at(-1)?.kind !== 'heartbeat') return lost;

  let previousTime = -Infinity;
  for (const [i, event] of events.entries()) {
    if (event?.seq !== i + 1 || !event.hwnd || same(event.hwnd, 0) ||
        (i < samples.length && !['heartbeat', 'foreground_change'].includes(event.kind))) return lost;
    if (event.monotonicMs != null) {
      if (!Number.isFinite(event.monotonicMs) || event.monotonicMs < previousTime) return lost;
      previousTime = event.monotonicMs;
    }
  }

  let previous = decoyHwnd;
  let stolen = false;
  let restored = false;
  let human = false;
  for (const event of samples) {
    if (same(previous, event.hwnd)) continue;
    previous = event.hwnd;
    if (same(previous, decoyHwnd)) {
      if (stolen) restored = true;
    } else if (isHuman(event, humanWindows, humanEvents)) {
      human = true;
    } else {
      stolen = true;
    }
  }
  const reason = restored ? 'focus_jump_and_restore' : stolen ? 'focus_stolen'
    : human ? 'human_activation' : 'stable';
  return { passed: !stolen, inconclusive: false, reason };
}

function checkEvaluator() {
  const trace = [1, 2, 1, 1].map((hwnd, i) => ({
    hwnd, seq: i + 1, kind: i === 0 || i === 3 ? 'heartbeat' : 'foreground_change',
  }));
  const cases = [
    evaluateForegroundTrace(trace),
    evaluateForegroundTrace(trace, { humanEvents: [2] }),
    evaluateForegroundTrace(trace.filter(event => event.seq !== 2)),
  ];
  if (cases[0].passed || cases[0].reason !== 'focus_jump_and_restore' ||
      !cases[1].passed || cases[1].reason !== 'human_activation' ||
      cases[2].passed || !cases[2].inconclusive) throw new Error('Foreground self-check failed');
  return cases.map(result => result.reason);
}

async function probeFixtures() {
  const fixtures = await startBackgroundFixtures();
  try {
    const { urls, origins } = fixtures;
    const checks = { popup: 'window.open', banner: '/slow', slow: 'Slow banner ready',
      redirect: 'New document', document: 'New document', spa: 'pushState', decoy: 'BROWSEN_DECOY_MARKER_' };
    await Promise.all(Object.entries(checks).map(async ([name, marker]) => {
      const response = await fetch(urls[name], { signal: AbortSignal.timeout(5000) });
      if (!response.ok || !(await response.text()).includes(marker) ||
          (name === 'redirect' && response.url !== urls.document)) throw new Error('Fixture failed: ' + name);
    }));
    return { origins, checked: Object.keys(checks) };
  } finally {
    await fixtures.close();
  }
}

function parseTrace(text) {
  try {
    return text.trim().split(/\r?\n/).map(line => JSON.parse(line));
  } catch {
    return []; // A truncated JSONL record invalidates the entire trial.
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    json: { type: 'boolean' }, offline: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    real: { type: 'boolean' }, trace: { type: 'string' }, decoy: { type: 'string' },
    duration: { type: 'string', default: '2' },
  } });
  const offline = values.offline || values['dry-run'];
  if ([offline, values.real, values.trace].filter(Boolean).length > 1) throw new Error('Conflicting modes');
  if (values.trace) {
    const events = parseTrace(await readFile(values.trace, 'utf8'));
    return { mode: 'trace', ...evaluateForegroundTrace(events, { decoyHwnd: values.decoy }) };
  }
  const checks = checkEvaluator();
  if (offline) return { passed: true, mode: 'offline', checks };
  if (values.real) {
    // Passive OS observation only. Do not start a browser or change the foreground.
    const seconds = Number(values.duration);
    if (!(seconds > 0 && seconds <= 86400)) throw new Error('Invalid duration');
    const script = fileURLToPath(new URL('./watch-foreground.ps1', import.meta.url));
    const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script,
      '-JsonLines', '-DurationSeconds', String(seconds)],
    { windowsHide: true, encoding: 'utf8', timeout: seconds * 1000 + 15000 });
    const events = child.status === 0 ? parseTrace(child.stdout) : [];
    return { mode: 'real', count: events.length, ...evaluateForegroundTrace(events,
      { decoyHwnd: values.decoy, requireStopped: true }) };
  }
  return { passed: true, mode: 'local', checks, ...await probeFixtures() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await main();
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ passed: false, error: error.message }));
    process.exitCode = 1;
  }
}
