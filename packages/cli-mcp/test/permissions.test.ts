import { afterEach, expect, it, vi } from 'vitest';
import { requestBridge } from '../src/bridge.js';
import { main } from '../src/permissions.js';

vi.mock('../src/bridge.js', () => ({ requestBridge: vi.fn() }));
const request = vi.mocked(requestBridge);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  request.mockReset();
});

it('shows the permission level of the selected browser', async () => {
  vi.stubEnv('BROWSEN_BROWSER', 'brave');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  request.mockResolvedValue({ level: 'ask_sensitive' });
  await main([]);
  expect(log).toHaveBeenCalledWith('Preguntar lo delicado (ask_sensitive)');
  expect(request).toHaveBeenCalledExactlyOnceWith({
    type: 'cli:exec', action: 'permissions.get', mode: 'interactive', args: {}, browser: 'brave',
  });
});

it('passes a raise request through the daemon and directs lowering to the popup', async () => {
  request.mockRejectedValue(new Error('PERMISSION_LOWERING_REQUIRES_POPUP'));
  await expect(main(['subir', 'ask_sensitive'])).rejects.toThrow('menú de la extensión');
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: 'permissions.raise', args: { level: 'ask_sensitive' },
  }));
  await expect(main(['subir', 'unknown'])).rejects.toThrow('Uso');
  expect(request).toHaveBeenCalledOnce();
});
