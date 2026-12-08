import { afterEach, expect, it, vi } from 'vitest';
import { main } from '../src/bitwarden.js';

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function bw(status: string, session = 'bw-session-SECRET') {
  return vi.fn(async (args: string[]) => args[0] === 'status' ? JSON.stringify({ status }) : `${session}\n`);
}

it('unlocks with the user terminal and hands the session to the daemon without printing it', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const run = bw('locked');
  const send = vi.fn(async () => ({ saved: true }));
  await main([], run, send);
  expect(run.mock.calls).toEqual([[['status']], [['unlock', '--raw'], true]]);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'cli:bitwarden', session: 'bw-session-SECRET', mode: 'interactive' });
  expect(log.mock.calls).toEqual([['Bitwarden desbloqueado para Browsen.']]);
});

it('asks for bw login first when Bitwarden has no account', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const run = bw('unauthenticated');
  const send = vi.fn();
  await main([], run, send);
  expect(run).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  expect(log.mock.calls).toEqual([['Primero inicia sesión en Bitwarden con: bw login']]);
  expect(process.exitCode).toBe(1);
});

it('forgets the stored session and fails clearly when unlocking gives nothing', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const send = vi.fn(async () => ({ saved: false }));
  await main(['olvidar'], bw('locked'), send);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'cli:bitwarden', session: null, mode: 'interactive' });
  await expect(main([], bw('locked', ''), send)).rejects.toThrow('No se pudo desbloquear Bitwarden.');
  await expect(main(['otra'], bw('locked'), send)).rejects.toThrow('Uso: browsen bitwarden');
  const failing = vi.fn(async () => { throw new Error('bw-session-SECRET'); });
  await expect(main([], bw('locked'), failing)).rejects.toThrow('No se pudo entregar la sesión a Browsen.');
});
