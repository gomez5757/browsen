import { parseArgs } from 'node:util';
import { expect, it } from 'vitest';
import { explain } from '../src/cli-errors.js';

const status = (connectedExtensions: number) => async () => ({ connectedExtensions, panicActive: true, pid: 1 });
const say = (message: string, extensions = 1) => explain(new Error(message), status(extensions));
const parse = (...args: string[]) => {
  try { parseArgs({ args, options: { account: { type: 'string' }, json: { type: 'boolean' } } }); } catch (error) { return explain(error); }
  throw new Error('expected a failure');
};

it('explains an error code in Spanish with what to do, and keeps the code', async () => {
  expect(await say('INVALID_LOGIN_URL')).toMatch(/https:\/\/.*\(INVALID_LOGIN_URL\)$/);
  expect(await say('LOGIN_ACTION_FAILED')).toMatch(/^No se ha podido entrar.*\(LOGIN_ACTION_FAILED\)$/);
  expect(await say('ACTION_NOT_ALLOWED')).toContain('--interactive');
  expect(await say('BROWSER_NOT_CONNECTED:brave')).toMatch(/browsen status \(BROWSER_NOT_CONNECTED:brave\)$/);
  expect(await say('TAB_CLOSED')).toBe('Browsen no ha podido hacerlo. (TAB_CLOSED)');
  expect(await say('The bridge disconnected without replying.')).toMatch(/^Browsen no ha confirmado/);
  expect(await say('Uso: browsen status')).toBe('Uso: browsen status');
});

it('tells a stop from Browsen with no browser at all', async () => {
  expect(await say('PANIC_ACTIVE')).toMatch(/^Browsen está parado/);
  expect(await say('PANIC_ACTIVE:brave')).toContain('(PANIC_ACTIVE:brave)');
  expect(await say('PANIC_ACTIVE', 0)).toMatch(/^No hay ningún navegador conectado/);
  expect(await explain(new Error('PANIC_ACTIVE'), async () => { throw new Error('down'); })).toMatch(/^Browsen está parado/);
});

it('explains a wrong option in Spanish', async () => {
  expect(await parse('--nada')).toBe('No existe la opción --nada. Mira las que hay añadiendo --help a la orden.');
  expect(await parse('--account')).toBe('Falta el valor de la opción --account. Escríbelo detrás, así: --account=valor');
  expect(await parse('--json=1')).toBe('La opción --json no lleva ningún valor.');
  expect(await parse('sobra')).toContain('Sobra «sobra»');
});
