import { afterEach, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';

vi.unmock('../src/mv3/page-scripts.js');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('reads page scripts only from the packaged page/scripts.json, once, and retries after a failure', async () => {
  const getURL = vi.fn((path: string) => `chrome-extension://browsen/${path}`);
  const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ json: async () => ({ readList: '(function(){return 1})' }) });
  vi.stubGlobal('chrome', { runtime: { getURL } });
  vi.stubGlobal('fetch', fetch);
  const { pageScript } = await import('../src/mv3/page-scripts.js');
  await expect(pageScript('readList')).rejects.toThrow('PAGE_SCRIPT_MISSING');
  await expect(pageScript('readList')).resolves.toBe('(function(){return 1})');
  await pageScript('readList');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith('chrome-extension://browsen/page/scripts.json');
  await expect(pageScript('missing' as 'readList')).rejects.toThrow('PAGE_SCRIPT_MISSING');
  await expect(pageScript(1)).rejects.toThrow('PAGE_SCRIPT_MISSING');
});

it('sends one complete operation with its helpers, arguments and receiver', async () => {
  const toolOp = 'function(e,...a){let f=x=>x+1;switch(e){case 0:return f(a[0]);default:{return this.title}}}';
  vi.stubGlobal('chrome', { runtime: { getURL: String } });
  vi.stubGlobal('fetch', async () => ({ json: async () => ({ toolOp }) }));
  const { pageScript } = await import('../src/mv3/page-scripts.js');
  const [first, last] = await Promise.all([pageScript(0), pageScript(25)]);
  expect(first).not.toContain('default:');
  expect(last).not.toContain('case 0:');
  expect(runInNewContext(`(${first})(0, 41)`)).toBe(42);
  expect(runInNewContext(`(${last}).call({title:"example"}, 25)`)).toBe('example');
  await expect(pageScript(17)).rejects.toThrow('PAGE_SCRIPT_MISSING');
});

it('reads what a field holds, but not a password or a card', async () => {
  const { readText } = await import('../src/page/steps.js');
  const field = (values: object) => ({ tagName: 'INPUT', type: 'text', name: '', id: '', autocomplete: '', placeholder: '', labels: [], getAttribute: () => null, innerText: '', textContent: '', ...values });
  const read = (values: object) => readText.call(field(values) as never);
  expect(read({ value: 'Ana', name: 'nombre' })).toBe('Ana');
  expect(read({ value: 'hunter2', type: 'password' })).toBe('[REDACTED]');
  expect(read({ value: 'hunter2', labels: [{ textContent: 'Clave de acceso' }] })).toBe('[REDACTED]');
  expect(read({ value: '4111', autocomplete: 'cc-number' })).toBe('[REDACTED]');
  expect(read({ tagName: 'SELECT', selectedOptions: [{ text: 'España' }] })).toBe('España');
  expect(read({ tagName: 'P', innerText: 'Hola' })).toBe('Hola');
  const typed = (values: object) => readText.call(field(values) as never, ' Ana\n García ');
  expect(typed({ name: 'nombre' })).toBe('Ana García');
  expect(typed({ tagName: 'DIV', type: undefined })).toBe('Ana García');
  for (const values of [{ type: 'password' }, { autocomplete: 'cc-number' }, { labels: [{ textContent: 'Clave de acceso' }] }]) expect(typed(values)).toBe('');
});
