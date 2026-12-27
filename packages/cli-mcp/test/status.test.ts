import { afterEach, describe, expect, it, vi } from 'vitest';

const withBridgeMock = vi.fn();

vi.mock('../src/bridge.js', () => ({
  exchange: vi.fn(),
  handshake: vi.fn(),
  withBridge: (...args: unknown[]) => withBridgeMock(...args),
}));

import { main } from '../src/status.js';

describe('browsen status', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    withBridgeMock.mockReset();
  });

  it('prints plain Spanish status line', async () => {
    withBridgeMock.mockResolvedValue({
      connectedExtensions: 2,
      browsers: ['chrome', 'brave'],
      panicActive: false,
      pid: 4321,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await main([]);
    expect(log).toHaveBeenCalledWith(
      'Browsen en marcha (PID 4321). Extensiones conectadas: 2 (chrome, brave). Parada de emergencia: inactiva.',
    );
  });

  it('prints structured JSON with --json', async () => {
    const payload = {
      connectedExtensions: 1,
      browsers: ['chrome'],
      panicActive: true,
      pid: 9876,
    };
    withBridgeMock.mockResolvedValue(payload);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await main(['--json']);
    expect(log).toHaveBeenCalledWith(JSON.stringify(payload));
  });

  it('rejects unknown arguments', async () => {
    await expect(main(['--unknown'])).rejects.toThrow('Uso: browsen status [--json]');
  });
});
