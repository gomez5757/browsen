import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The standalone Node benchmark has no TypeScript declarations.
import { evaluateForegroundTrace } from '../../../scripts/bench/background-matrix.mjs';
// @ts-expect-error The HTTP fixtures run directly in Node.
import { startBackgroundFixtures } from '../../../scripts/bench/background-fixtures.mjs';

const bench = fileURLToPath(new URL('../../../scripts/bench/', import.meta.url));
const sample = (seq: number, hwnd: number, kind = 'foreground_change') =>
  ({ seq, hwnd, kind, monotonicMs: seq * 10 });
const first = sample(1, 10, 'heartbeat');
const away = sample(2, 20);
const back = sample(3, 10);
const last = sample(4, 10, 'heartbeat');
const trace = [first, away, back, last];

describe('foreground observer', () => {
  it('keeps a transient jump even if the last heartbeat is on the decoy', () => {
    expect(evaluateForegroundTrace(trace, { decoyHwnd: '10' })).toEqual({
      passed: false, inconclusive: false, reason: 'focus_jump_and_restore',
    });
    expect(evaluateForegroundTrace([first, away, sample(3, 20, 'heartbeat')]))
      .toMatchObject({ passed: false, reason: 'focus_stolen' });
  });

  it('attributes only matching changes to the human', () => {
    const humanWindows = [{ startMs: 15, endMs: 25, hwnd: 20 }];
    for (const options of [{ humanWindows }, { humanEvents: [2] }]) {
      expect(evaluateForegroundTrace(trace, options))
        .toMatchObject({ passed: true, reason: 'human_activation' });
    }
    expect(evaluateForegroundTrace([first, away, back, sample(4, 30), sample(5, 30, 'heartbeat')],
      { humanWindows })).toMatchObject({ passed: false, reason: 'focus_stolen' });
  });

  it('invalidates gaps, observer errors and incomplete coverage', () => {
    for (const events of [
      [first, back, last], [first, { ...away, kind: 'observer_error' }, back, last],
      [away, back, last], [sample(1, 10), sample(2, 10, 'heartbeat')], [first, away], [first],
    ]) {
      expect(evaluateForegroundTrace(events)).toEqual({
        passed: false, inconclusive: true, reason: 'OBSERVER_EVENT_LOST',
      });
    }
  });

  it.runIf(process.platform === 'win32')('stops cleanly on a pre-existing signal file', () => {
    const script = bench + 'watch-foreground.ps1';
    const dir = mkdtempSync(join(tmpdir(), 'browsen-stop-'));
    const stopFile = join(dir, 'stop');
    writeFileSync(stopFile, '');
    try {
      const runOnce = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script,
        '-StopFile', stopFile], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
      let child = runOnce();
      if (child.status !== 0 && /"reason":"Observer stalled"/.test(child.stdout)) child = runOnce();
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr || child.stdout).toBe(0);
      const events = child.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      expect(events.length).toBeGreaterThanOrEqual(3);
      expect(events[0].kind).toBe('heartbeat');
      expect(events.at(-2).kind).toBe('heartbeat');
      expect(events.at(-1).kind).toBe('stopped');
      events.forEach((event, i) => {
        expect(event.seq).toBe(i + 1);
        expect(Object.keys(event)).toEqual(expect.arrayContaining(['timestamp', 'monotonicMs', 'hwnd', 'pid', 'title']));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 65000);
});

it('serves distinct origins and can hold a slow resource without blocking another branch', async () => {
  const { origins, urls, stats, barrier, close } = await startBackgroundFixtures();
  try {
    expect(new Set(Object.values(origins)).size).toBe(3);
    for (const origin of Object.values(origins)) expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const gate = barrier('banner');
    const pending = fetch(urls.slow + '?gate=banner');
    await gate.arrived;
    const popup = await (await fetch(urls.popup + '?delay=47&trigger=click')).text();
    expect(popup).toContain(`setTimeout(() => window.open('${urls.document}', '_blank'), 47)`);
    expect(popup).toContain('onclick = launch');
    expect(await (await fetch(urls.banner + '?delay=80')).text()).toContain(urls.slow + '?delay=80');
    expect((await fetch(urls.redirect)).url).toBe(urls.document);
    expect(await (await fetch(urls.decoy)).text()).toContain('BROWSEN_DECOY_MARKER_');
    expect(stats.pending).toBe(1);
    gate.release();
    expect(await (await pending).text()).toBe('Slow banner ready');
    const start = performance.now();
    expect(await (await fetch(urls.slow + '?delay=80')).text()).toContain('Slow banner');
    expect(performance.now() - start).toBeGreaterThanOrEqual(60);
    expect(stats.pending).toBe(0);
  } finally {
    await close();
  }
});

it('runs the local gate as a process and emits one JSON report', () => {
  const child = spawnSync(process.execPath, [bench + 'background-matrix.mjs', '--json'],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr || child.stdout).toBe(0);
  expect(JSON.parse(child.stdout)).toMatchObject({
    passed: true, mode: 'local', checked: expect.arrayContaining(['popup', 'slow', 'banner']),
  });
}, 35000);
