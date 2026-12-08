import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { requestBridge } from './bridge.js';

const usage = 'Uso: browsen login <url> [--account=<pista>] [--browser=chrome|brave|edge]';

export async function main(args: string[]): Promise<void> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return;
  }
  const { positionals, values, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: { account: { type: 'string' }, browser: { type: 'string' } },
  });
  const [url] = positionals;
  const { account, browser } = values;
  if (!url || positionals.length !== 1 || account?.trim() === '' ||
      tokens.filter(token => token.kind === 'option' && token.name === 'browser').length > 1 ||
      (browser !== undefined && !['chrome', 'brave', 'edge'].includes(browser))) throw new Error(usage);

  let deadline: number | undefined;
  for (;;) {
    try {
      const result = await requestBridge({
        type: 'cli:exec', action: 'auth.silent_login', mode: 'interactive',
        args: { url, ...(account !== undefined ? { accountHint: account } : {}) },
        ...(browser !== undefined ? { browser } : {}),
      });
      console.log(JSON.stringify(result, null, 2));
      if (typeof result === 'object' && result !== null && 'status' in result && result.status === 'handover_required') {
        process.exitCode = 2;
      }
      return;
    } catch (error) {
      // The extension may still be reconnecting after the daemon starts.
      if (!(error instanceof Error) ||
          !/^(?:NO_EXTENSION_CONNECTED|BROWSER_NOT_CONNECTED:[a-z]+)$/.test(error.message)) throw error;
      deadline ??= Date.now() + 6000;
      if (Date.now() >= deadline) throw error;
      await delay(200);
    }
  }
}
